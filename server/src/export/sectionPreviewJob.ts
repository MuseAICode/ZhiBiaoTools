// 小节 Word 预览任务（路线图第 8 步 8.12c；取代桌面版 technicalPlanIpc 的 preview-content-word → previewContentSection），export 队列，
// 项目级，不调用模型（不计费、不检查余额）。接口（8.12d）先经 requireProject 校验项目，再调用 enqueueSectionPreview 入队。
//
// - 入队：任务参数只有小节编号（目录节点 id）；不用 lock_key，新建的同一事务中取消本用户排队中的旧预览，执行中的继续
//   （src/jobs/store.ts 的 supersedeQueued，与模板样张相同），同一用户任何时候最多一个排队中的预览；
// - 执行：读**执行时**已入库的正文（technical_plan_section_bodies，入库时经受限 HTML 白名单）与当前所选模板 → 预览副本
//   （src/export/sectionPreview.ts：缺图处显示“图片生成中”）→ 只把本项目可见的图片产物放入 export-section 沙箱转换（WebP 先转成
//   PNG）→ 存为本人在本项目中的预览产物（8.12b：只有创建者可以访问、只保留最近一次、计入组织存储配额）。接口按任务取结果。
//   不打开 agent 沙箱，不读工作区、快照与检查点；
// - 没有正文时失败为 SECTION_PREVIEW_EMPTY（桌面版返回空，页面显示同样的文字）；执行中的旧任务较晚完成、本人已有较新的预览时，
//   结果不保存，失败为 SECTION_PREVIEW_SUPERSEDED；
// - 可续跑：worker 崩溃或关闭后从头重新执行（读那时的最新正文）；产物已写入时直接结束；
// - 任务日志只写阶段与张数，不写小节标题、正文和图注。
import type { TenantContext } from '../db/tenant.ts';
import { AppError } from '../errors.ts';
import { JobError, JobInterruptedError, type JobTypeDefinition } from '../jobs/definitions.ts';
import { enqueueJobSuperseding, type JobServiceDependencies } from '../jobs/service.ts';
import { findJob, type InsertedJob, type JobRecord } from '../jobs/store.ts';
import { CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE } from '../technicalPlan/contentWriting.ts';
import { getSectionBody, readContentExportFormat } from '../technicalPlan/store.ts';
import { listTechnicalPlanExportImages } from './documentStore.ts';
import { renderContentSectionDocx } from './section.ts';
import { sectionPreviewHtml } from './sectionPreview.ts';
import { findSectionPreview, writeSectionPreviewArtifact } from './sectionPreviewStore.ts';

export const SECTION_PREVIEW_JOB_TYPE = 'technical-plan-section-preview';

export const SECTION_PREVIEW_EMPTY_CODE = 'SECTION_PREVIEW_EMPTY';
/** 与桌面版页面的文字相同（ContentWordPreview.tsx）。 */
export const SECTION_PREVIEW_EMPTY_MESSAGE = '该小节尚无可预览正文';
export const SECTION_PREVIEW_SUPERSEDED_CODE = 'SECTION_PREVIEW_SUPERSEDED';
export const SECTION_PREVIEW_SUPERSEDED_MESSAGE = '已有更新的预览，本次结果未保存';

export interface SectionPreviewParams {
  sectionId: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseParams(raw: unknown): SectionPreviewParams {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new TypeError('小节预览任务参数不合法');
  const { sectionId, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof sectionId !== 'string' || !UUID_PATTERN.test(sectionId)) throw new TypeError('小节预览任务参数不合法');
  return { sectionId };
}

export interface SectionPreviewJobOptions {
  /** 沙箱数已达上限时重试创建前的等待（毫秒），见 src/export/document.ts。 */
  createRetryDelaysMs?: readonly number[];
}

export function createSectionPreviewJob(options: SectionPreviewJobOptions = {}): JobTypeDefinition<SectionPreviewParams> {
  return {
    type: SECTION_PREVIEW_JOB_TYPE,
    queue: 'export',
    resumable: true,
    parseParams,
    async run(context) {
      const { db, tenant, projectId } = context;
      if (projectId === null) throw new JobError('TECHNICAL_PLAN_FAILED', '小节预览任务没有所属项目');
      const target = { projectId, jobId: context.jobId };
      if (await findSectionPreview(db, tenant, target)) {
        await context.log('小节预览已生成');
        return;
      }
      const objectStore = context.objectStore;
      if (!objectStore) throw new JobError('EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试');

      const body = await getSectionBody(db, tenant, projectId, context.params.sectionId);
      if (!body || !body.html.trim()) throw new JobError(SECTION_PREVIEW_EMPTY_CODE, SECTION_PREVIEW_EMPTY_MESSAGE);
      const exportFormat = await readContentExportFormat(db, tenant, projectId);
      if (!exportFormat) throw new JobError(CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE);
      const assets = await listTechnicalPlanExportImages(db, tenant, projectId, body.imageArtifactIds);
      const visible = new Set(assets.map((asset) => asset.id));
      const copy = sectionPreviewHtml(body.html, (assetRef) => visible.has(assetRef));
      if (context.signal.aborted) throw new JobInterruptedError();
      await context.log('开始生成小节预览', { imageCount: assets.length, pendingImageCount: copy.pendingImages });

      const output = await renderContentSectionDocx(context, objectStore, { html: copy.html, exportFormat, assets }, {
        ...(options.createRetryDelaysMs ? { createRetryDelaysMs: options.createRetryDelaysMs } : {}),
      });
      if (context.signal.aborted) throw new JobInterruptedError();
      await context.setProgress(90);
      let artifact;
      try {
        artifact = await writeSectionPreviewArtifact(db, tenant, objectStore, target, output.docx);
      } catch (error) {
        if (error instanceof AppError) throw new JobError(error.code, error.message, { cause: error });
        throw error;
      }
      if (!artifact) throw new JobError(SECTION_PREVIEW_SUPERSEDED_CODE, SECTION_PREVIEW_SUPERSEDED_MESSAGE);
      await context.log('小节预览已生成', { blockCount: output.blockCount, imageWarnings: output.imageWarnings.length });
    },
  };
}

export const sectionPreviewJob = createSectionPreviewJob();

/** 本人在本项目中的预览任务；不存在、别人的（同组织的成员能看到任务本身，但不能取预览）、其他项目与其他类型的任务一律返回 null。 */
export async function findSectionPreviewJob(
  db: JobServiceDependencies['db'],
  context: TenantContext,
  target: { projectId: string; jobId: string },
): Promise<JobRecord | null> {
  const job = await findJob(db, context, target.jobId);
  return job && job.type === SECTION_PREVIEW_JOB_TYPE && job.projectId === target.projectId && job.userId === context.userId ? job : null;
}

/**
 * 入队（8.12d 的接口调用，路由先校验项目）。返回新任务与被取代（取消）的排队中旧预览。入队前就能确定的错误直接抛出、不入队，也不
 * 取代旧的预览：没有正文（含小节不在本项目）404，没有有效模板 400；任务执行时按当时的正文与模板再核对一次。
 */
export async function enqueueSectionPreview(
  deps: JobServiceDependencies,
  context: TenantContext,
  input: { projectId: string; sectionId: string },
): Promise<InsertedJob> {
  const body = await getSectionBody(deps.db, context, input.projectId, input.sectionId);
  if (!body || !body.html.trim()) throw new AppError(404, SECTION_PREVIEW_EMPTY_CODE, SECTION_PREVIEW_EMPTY_MESSAGE);
  if (!(await readContentExportFormat(deps.db, context, input.projectId))) {
    throw new AppError(400, CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE);
  }
  return enqueueJobSuperseding(deps, context, {
    type: SECTION_PREVIEW_JOB_TYPE,
    projectId: input.projectId,
    lockKey: null,
    params: { sectionId: input.sectionId },
    supersedeQueued: true,
  });
}
