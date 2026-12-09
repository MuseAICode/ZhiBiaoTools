// 格式自检的自检 Word 与测量（路线图第 8 步 8.10h2；docs/SERVER_DESIGN.md 第 7.72 节），取代桌面版 contentGenerationLayout.cjs 的
// runContentLayoutCheck 中的检测与复查（inspect：exporter.build({ layoutCheck: true }) → readWordLayout → analyzeLayout）：
// - 组装：整本组装的自检模式（src/export/documentHtml.ts 的 assembleDocumentHtml + layoutCheck，与桌面版逐条相同）。AI 小节读调用方
//   给出的工作区当前正文（补写之后的复查要读补写结果），配图引用经 ContentImageAssets 换成图片产物 id；有问题时整本失败；
// - 导出：在新建的 export-document 沙箱中转换整本（与整本导出相同的模板、输入规则与失败代码，不更新任务进度）。AI 小节引用的配图
//   必须全部是本项目可见的图片产物（桌面版图片文件不存在时自检失败），人工正文中的图片与整本导出相同（不可见的原位提示）；
// - 测量：render-layout 沙箱（8.8c 的 renderWordLayout，版式 JSON 已按不可信输入校验）；
// - 分析：analyzeLayout（8.10h1），模板为横向且两栏时按两栏分析（与桌面版相同）。
// 失败一律抛 JobError（代码与原因由组装、export 与 render-layout 各自决定，不采用沙箱输出的文字），与桌面版自检失败时任务失败相同；
// 中止抛 JobInterruptedError。runContentLayoutCheck 按格式自检的状态决定检测或复查（与桌面版相同）。
//
// 本模块不读工作区：各节正文由调用方经 run.readFiles 读出后传入，接入任务（读取、同一轮使用同一份目录与模板快照、状态随检查点
// 保存）随 8.10h4。
import { buildDocumentRequest, checkDocumentInputSize, runExportSandbox, type DocumentExportContext, type DocumentExportOptions } from '../export/document.ts';
import { assembleDocumentHtml, DocumentHtmlError, type DocumentLayoutCheck, type DocumentSnapshot } from '../export/documentHtml.ts';
import { listTechnicalPlanExportImages } from '../export/documentStore.ts';
import type { ObjectStore } from '../files/objectStore.ts';
import { validateExportOutput } from '../export/output.ts';
import { JobError, JobInterruptedError, type JobContext } from '../jobs/definitions.ts';
import { renderWordLayout, type RenderLayoutOptions } from '../render/wordLayout.ts';
import type { ExportFormat } from '../templates/exportFormat.ts';
import {
  analyzeLayout,
  createLayoutCheckState,
  layoutCheckInspected,
  layoutCheckRechecked,
  type LayoutCheckState,
  type LayoutGap,
  type LayoutResultSection,
} from './contentLayoutCheck.ts';
import type { ContentImageAssets } from './contentSectionImageRender.ts';
import { contentImageWorkspacePath } from './contentSubmission.ts';

/** AI 小节引用的配图不是本项目可见的图片产物（已被删除或替换）：自检失败。 */
export const LAYOUT_IMAGE_UNAVAILABLE_CODE = 'TECHNICAL_PLAN_LAYOUT_IMAGE_UNAVAILABLE';
export const LAYOUT_IMAGE_UNAVAILABLE_MESSAGE = '格式自检失败：正文中的部分配图已被删除或替换，无法导出自检文档';

export type ContentLayoutInspectionContext = DocumentExportContext &
  Pick<JobContext<unknown>, 'db' | 'tenant'> & { readonly objectStore?: Pick<ObjectStore, 'get'> | null | undefined };

export interface ContentLayoutInspectionInput {
  readonly projectId: string;
  /** 本轮使用的目录快照（同一轮的检测与复查用同一份，与桌面版相同）。 */
  readonly snapshot: DocumentSnapshot;
  /** 本轮使用的模板配置（规范化后的）。 */
  readonly exportFormat: ExportFormat;
  /** AI 小节的工作区当前正文与配图的产物 id。 */
  readonly layoutCheck: DocumentLayoutCheck;
  /** 本轮目标小节（只为目标小节的图片块安排补写）。 */
  readonly targetIds: ReadonlySet<string>;
}

export type ContentLayoutInspectionOptions = DocumentExportOptions & RenderLayoutOptions;

/** 配图引用（原文）→ 图片产物 id：只认工作区内的相对路径且是配图工具写入的（ContentImageAssets 中有对应关系）。 */
export function layoutImageArtifactResolver(assets: Pick<ContentImageAssets, 'artifactId'>): (reference: string) => string | undefined {
  return (reference) => {
    const path = contentImageWorkspacePath(reference);
    return path === null ? undefined : assets.artifactId(path);
  };
}

/** 模板为横向且两栏时按两栏分析（与桌面版 page.orientation === 'landscape' && page.two_column 相同）。 */
export function layoutTwoColumn(exportFormat: Pick<ExportFormat, 'page'>): boolean {
  return exportFormat.page.orientation === 'landscape' && exportFormat.page.two_column === true;
}

/** 导出自检 Word、测量并找出需要补写的留白（见文件头）。 */
export async function inspectContentLayout(
  context: ContentLayoutInspectionContext,
  input: ContentLayoutInspectionInput,
  options: ContentLayoutInspectionOptions = {},
): Promise<LayoutGap[]> {
  const objectStore = context.objectStore;
  if (!objectStore) throw new JobError('EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试');
  let document;
  try {
    document = assembleDocumentHtml(input.snapshot, { layoutCheck: input.layoutCheck });
  } catch (error) {
    if (error instanceof DocumentHtmlError) throw new JobError(error.code, error.message, { cause: error });
    throw error;
  }
  let assets;
  try {
    assets = await listTechnicalPlanExportImages(context.db, context.tenant, input.projectId, document.assetRefs);
  } catch (error) {
    throw new JobError('TECHNICAL_PLAN_FAILED', '读取技术方案材料失败', { cause: error });
  }
  const visible = new Set(assets.map((asset) => asset.id));
  if (document.layoutAssetRefs.some((ref) => !visible.has(ref))) throw new JobError(LAYOUT_IMAGE_UNAVAILABLE_CODE, LAYOUT_IMAGE_UNAVAILABLE_MESSAGE);
  if (context.signal.aborted) throw new JobInterruptedError();

  const request = buildDocumentRequest({ html: document.html, exportFormat: input.exportFormat, assets });
  checkDocumentInputSize(request, assets);
  const exportOptions = options.createRetryDelaysMs ? { createRetryDelaysMs: options.createRetryDelaysMs } : {};
  const output = await runExportSandbox(
    context,
    objectStore,
    { template: 'export-document', request, assets, validate: validateExportOutput, progress: false },
    exportOptions,
  );
  if (context.signal.aborted) throw new JobInterruptedError();
  const layout = await renderWordLayout(context, output.docx, exportOptions);
  if (context.signal.aborted) throw new JobInterruptedError();
  return analyzeLayout(layout, document.layoutSources, input.targetIds, layoutTwoColumn(input.exportFormat));
}

/**
 * 按格式自检的状态检测或复查（与桌面版 runContentLayoutCheck 相同）：没有状态时从 checking 开始；checking 时检测，有留白进入补写、
 * 否则完成；rechecking 时复查后完成（仍有的留白记入 remaining_gaps）；supplementing 与 completed 原样返回、不检测。
 */
export async function runContentLayoutCheck(input: {
  readonly state: LayoutCheckState | null;
  /** 本轮结果中的小节（按结果的顺序，留白按这个顺序归到各节）。 */
  readonly sections: readonly LayoutResultSection[];
  inspect(): Promise<LayoutGap[]>;
}): Promise<LayoutCheckState> {
  const state = input.state ?? createLayoutCheckState();
  if (state.status === 'checking') return layoutCheckInspected(state, input.sections, await input.inspect());
  if (state.status === 'rechecking') return layoutCheckRechecked(state, await input.inspect());
  return state;
}
