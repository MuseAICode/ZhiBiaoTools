// 在 export-section 沙箱中把一个 AI 小节的正文单独转换成 Word（路线图第 8 步 8.10g1；docs/SERVER_DESIGN.md 第 7.9 节），取代桌面版
// contentGenerationOutput.cjs 的 convertContentSections / previewContentSection 调用的 openXmlHelperService.createRestrictedHtmlDocx
// （非整本转换：whole_document 为 false，配图从资源目录读取，时限 2 分钟）。正文生成任务的小节 Word 转换（8.10g3）调用；
// 小节 Word 预览（8.12c，src/export/sectionPreviewJob.ts）沿用。
//
// 流程与整本导出相同（src/export/document.ts 的 runExportSandbox）：新建之前按模板的输入规则检查大小与数量（超过时直接失败，不创建
// 沙箱）→ 新建 export-section 沙箱（断网）→ copyIn 放 request.json 与本项目可见的配图（assets/<产物 id>，按需从对象存储流式读取）→
// 执行模板登记的 export 命令 → copyOut（归档按模板校验）→ 校验输出内容（src/export/output.ts）→ 销毁。不更新任务进度。
//
// - 交给沙箱的只有调用方给出的小节 HTML（入库时已经白名单规范化的正文，或其修复副本）、规范化后的配置和产物表中登记的配图；
// - 失败一律抛 JobError（代码与原因与整本导出相同，不采用沙箱输出的文字），中止抛 JobInterruptedError；
// - 无法写入 Word 的配图由助手在原位改为文字提示、不使本节转换失败（与桌面版相同），原因按服务端的事实给出（sectionImageWarnings）。
import type { ObjectStore } from '../files/objectStore.ts';
import { SANDBOX_TEMPLATES } from '../sandbox/templates.ts';
import type { ExportFormat } from '../templates/exportFormat.ts';
import {
  buildDocumentRequest,
  checkDocumentInputSize,
  runExportSandbox,
  type DocumentExportAsset,
  type DocumentExportContext,
  type DocumentExportOptions,
} from './document.ts';
import type { ExportImageWarning } from './documentHtml.ts';
import { validateExportOutput, type ExportOutput } from './output.ts';

/** 引用了、但不是本项目可见的图片产物（已被删除或替换等）：不放入沙箱，助手原位提示。与整本导出相同。 */
export const SECTION_IMAGE_NOT_AVAILABLE_REASON = '图片不属于本项目或已被删除，无法读取';
/** 放入了、但助手无法嵌入（内容无法识别或已损坏）。与整本导出相同。 */
export const SECTION_IMAGE_NOT_EMBEDDABLE_REASON = '图片内容无法识别或已损坏';
/** 放入了的 WebP 配图在沙箱中转成 PNG 失败（8.12c 起小节转换与整本导出一样转换 WebP）。与整本导出相同。 */
export const SECTION_WEBP_CONVERT_FAILED_REASON = 'WebP 图片转换失败';

export interface ContentSectionDocxInput {
  /** 一个小节的正文（受限 HTML，不含目录标题，与桌面版相同）。 */
  html: string;
  /** 规范化后的模板配置。 */
  exportFormat: ExportFormat;
  /** 正文引用的、本项目可见的图片产物。 */
  assets: readonly DocumentExportAsset[];
}

/** 在新建的 export-section 沙箱中转换一个小节，返回校验过的 docx 与结果。沙箱在 finally 中销毁。 */
export async function renderContentSectionDocx(
  context: DocumentExportContext,
  objectStore: Pick<ObjectStore, 'get'>,
  input: ContentSectionDocxInput,
  options: DocumentExportOptions = {},
): Promise<ExportOutput> {
  const request = buildDocumentRequest(input);
  checkDocumentInputSize(request, input.assets, SANDBOX_TEMPLATES['export-section'].input);
  return runExportSandbox(
    context,
    objectStore,
    { template: 'export-section', request, assets: input.assets, validate: validateExportOutput, progress: false },
    options,
  );
}

/**
 * 转换器返回的无法写入的配图（按文档顺序的引用）→ 原因。助手的原因文字不采用：放入了的 WebP 按“转换失败”、
 * 其他放入了的配图按“无法识别”，没有放入的按“不可见”。
 */
export function sectionImageWarnings(refs: readonly string[], assets: readonly Pick<DocumentExportAsset, 'id' | 'mime'>[]): ExportImageWarning[] {
  const mimes = new Map(assets.map((asset) => [asset.id, asset.mime]));
  return refs.map((assetRef) => {
    const mime = mimes.get(assetRef);
    const reason = mime === undefined ? SECTION_IMAGE_NOT_AVAILABLE_REASON : mime === 'image/webp' ? SECTION_WEBP_CONVERT_FAILED_REASON : SECTION_IMAGE_NOT_EMBEDDABLE_REASON;
    return { assetRef, reason };
  });
}
