// 技术方案接口（路线图第 5 步 5.11~5.13）。需要登录，组织取自会话；先经 requireProject 校验项目属于本组织、未删除、
// kind 是 technical-plan，不符一律 404。组织内成员都可以查看和编辑（组织内共享，第 9 节第 2 项），可见性、写权限与删除
// 可见性由 RLS 保证。对应桌面版 technicalPlan.loadState / updateStep / clear / saveGenerationConfig / saveBidAnalysisConfig /
// saveContentGenerationOptions / importTenderDocument / removeTenderDocument / importOriginalPlanDocument /
// removeOriginalPlanDocument / readTenderMarkdown / readTenderSourceMarkdown / selectBidSection / saveOutline / saveGlobalFacts /
// saveChapterContent / resetContentGeneration。
//
// GET    /api/projects/:projectId/technical-plan                                    完整状态（任务状态随第 6 步）
// PATCH  /api/projects/:projectId/technical-plan/step                               切换页面步骤
// PATCH  /api/projects/:projectId/technical-plan/generation-config                  局部保存生成配置（切换单 / 多标段时清空下游）
// PUT    /api/projects/:projectId/technical-plan/bid-analysis-config                保存招标解析模式与选中的解析项
// PUT    /api/projects/:projectId/technical-plan/content-options                    保存正文生成选项
// POST   /api/projects/:projectId/technical-plan/tender-files                       导入招标文件（追加，挂已上传的 tender 文件，待解析）
// DELETE /api/projects/:projectId/technical-plan/tender-files/:fileId               移除一份招标文件（原件进回收站）
// GET    /api/projects/:projectId/technical-plan/tender-files/:fileId/markdown      一份招标文件的 Markdown 原文（附件下载）
// GET    /api/projects/:projectId/technical-plan/tender-markdown                    当前投标范围的招标正文（合并、按标段裁剪，附件下载）
// PUT    /api/projects/:projectId/technical-plan/original-plan                      上传原方案（替换，旧原件进回收站）
// DELETE /api/projects/:projectId/technical-plan/original-plan                      移除原方案（原件进回收站）
// PUT    /api/projects/:projectId/technical-plan/bid-section                        选择投标范围
// PUT    /api/projects/:projectId/technical-plan/outline                            保存目录（reason 协议，见 Store）
// PUT    /api/projects/:projectId/technical-plan/global-facts                       保存全局事实（同时清空正文阶段）
// PUT    /api/projects/:projectId/technical-plan/chapters/:nodeId                   手工保存一节正文
// GET    /api/projects/:projectId/technical-plan/chapters/:nodeId/body              读取一节 AI 正文（规范化的受限 HTML 与配图产物 id，8.10a）
// DELETE /api/projects/:projectId/technical-plan/content-generation                 重置正文阶段（保留目录、全局事实和生成配置）
// DELETE /api/projects/:projectId/technical-plan                                    清空（招标文件与原方案进回收站）
// POST   /api/projects/:projectId/technical-plan/bid-section-extraction             开始多标段识别（入队 bid-section-extraction）
// POST   /api/projects/:projectId/technical-plan/bid-analysis                       开始招标解析（入队 bid-analysis）
// POST   /api/projects/:projectId/technical-plan/global-facts-generation            开始生成全局事实（入队 global-facts-generation，agent 队列，8.7c1）
// POST   /api/projects/:projectId/technical-plan/global-facts-adjustment            AI 调整全局事实（入队 global-facts-adjustment，{ requirement }，8.7c2）
// POST   /api/projects/:projectId/technical-plan/outline-generation                 开始生成目录（入队 outline-generation，{ noTechnicalScoreMode? }，8.7e1）
// POST   /api/projects/:projectId/technical-plan/outline-selection                  确认一级目录（{ jobId, selectedIds, changes? }，目录生成随即继续，8.7e1）
// POST   /api/projects/:projectId/technical-plan/outline-adjustment                 AI 调整目录（入队 outline-adjustment，{ requirement }，8.7d）
// POST   /api/projects/:projectId/technical-plan/section-rewrite                    修改小节（入队 content-section-rewrite，{ nodeId, requirement? }，8.11d2）
// POST   /api/projects/:projectId/technical-plan/section-rewrite/retry              重试失败的小节修改（8.11d2）
// POST   /api/projects/:projectId/technical-plan/export                             整本导出 Word（入队 technical-plan-export，7.4h）
// GET    /api/projects/:projectId/technical-plan/export/:requestId                  整本导出的状态（pending / ready / expired）、提示、消息与缺失配图的小节清单
// GET    /api/projects/:projectId/technical-plan/export/:requestId/content          导出的 docx（附件下载）
// POST   /api/projects/:projectId/technical-plan/chapters/:nodeId/preview           小节 Word 预览（入队 technical-plan-section-preview，8.12d）
// GET    /api/projects/:projectId/technical-plan/section-preview/:jobId             小节预览的状态（pending / ready / failed / expired）
// GET    /api/projects/:projectId/technical-plan/section-preview/:jobId/content     预览的 docx（附件下载，交给 docx-editor 只读显示）
//
// 导入招标文件、上传原方案后自动入队文档解析（6.6，src/parse/）。多标段识别与招标解析是任务（6.11，src/technicalPlan/jobs.ts），结果由任务
// 经 Store 函数写入，进度、取消、暂停、继续经 /api/jobs 与 SSE；与桌面版相同，招标文件变化（导入、移除）和清空时取消本项目进行中的技术方案
// 任务。疑似多标段检测（桌面版 checkBidSections）由解析任务在 worker 中算出，在 GET 的 bidSectionDetection 中返回。
// 全局事实生成在 agent 沙箱中执行（8.7c1，src/technicalPlan/jobs.ts），全局事实的写法与引用的知识库文档取已保存的生成配置，请求体不采用。
// 全局事实调整（8.7c2）接着生成的会话与工作区；导入、移除招标文件，切换单 / 多标段，选择投标范围，目录被清空与清空时另丢弃这个会话
// （工作区快照，桌面版 deleteGlobalFactsAgentTask）。
// openBidTemplate 随第 8 步（它打开的投标模板由模板提取生成，模板提取随第 8 步）。
//
// 整本导出 Word（7.4h，取代桌面版 export.word 的技术方案整本导出与 export.openFile）：POST 经 enqueueTechnicalPlanExport 取快照入队
// （没有目录、没有有效模板、标题超过六级 400，快照过大 413，本项目已有未结束的整本导出 409 JOB_LOCKED，均不入队），按用户限流
// （technicalPlanExportPerUser，超出 429，在取快照之前计数）；进度与结果经任务的 SSE，任务成功后按 requestId 取状态（提示与消息）
// 并下载。请求属于项目、本组织内成员可见（RLS），不属于这个项目的与不存在的一样 404；每个项目只保留最近一次：新的导出入队后
// 旧的请求被删除（404），旧的产物被替换或 7 天后清理（410）。桌面版保存后“打开文件”在 Web 版就是浏览器下载这个附件。
// 不计费、不检查余额（第 7 步决定事项第 7 项）。
//
// 小节 Word 预览（8.12d，取代桌面版 technicalPlan.previewContentWord）：POST 按用户限流（sectionPreviewPerUser，超出 429）后入队
// （没有正文 404 SECTION_PREVIEW_EMPTY、没有有效模板 400，均不入队），取消本人排队中的旧预览；进度经任务的 SSE，成功后按任务 id
// 取状态并下载。只有发起人能取状态与下载，同组织的其他成员（含所有者）与不存在的一样 404；每人每个项目只保留最近一次、24 小时后
// 清理（410）。已有更新的预览（SECTION_PREVIEW_SUPERSEDED）与被取代而取消都在 failed 的 error 中说明，不是系统错误。不计费。
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { tenantOf } from '../auth/hooks.ts';
import {
  TECHNICAL_PLAN_BID_ANALYSIS_MODES,
  TECHNICAL_PLAN_BID_ITEM_IDS,
  TECHNICAL_PLAN_BID_SECTION_MODES,
  TECHNICAL_PLAN_EXPORT_TEMPLATE_SCOPES,
  TECHNICAL_PLAN_GLOBAL_FACTS_MODES,
  TECHNICAL_PLAN_HTML_IMAGE_TYPES_MAX,
  TECHNICAL_PLAN_IMAGE_QUANTITIES,
  TECHNICAL_PLAN_KEY_MAX,
  TECHNICAL_PLAN_OUTLINE_EXPANSION_MODES,
  TECHNICAL_PLAN_OUTLINE_MODES,
  TECHNICAL_PLAN_STEPS,
  TECHNICAL_PLAN_TABLE_REQUIREMENTS,
  TECHNICAL_PLAN_TITLE_MAX,
  TECHNICAL_PLAN_WORDS_MAX,
} from '../db/migrations/0018_technical_plan.ts';
import { TECHNICAL_PLAN_CONTENT_MAX, TECHNICAL_PLAN_FACT_CONTENT_MAX, TECHNICAL_PLAN_FACT_ID_MAX } from '../db/migrations/0019_technical_plan_outline.ts';
import { findArtifact } from '../artifacts/store.ts';
import type { RateLimitDecision } from '../auth/rateLimit.ts';
import { DOCX_MIME } from '../db/migrations/0027_template_preview.ts';
import type { Database, TechnicalPlanBidItemId, TechnicalPlanStep } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { enqueueTechnicalPlanExport } from '../export/documentJob.ts';
import { enqueueSectionPreview, findSectionPreviewJob } from '../export/sectionPreviewJob.ts';
import { findSectionPreview } from '../export/sectionPreviewStore.ts';
import { SECTION_REWRITE_REQUIREMENT_MAX } from '../technicalPlan/contentSectionRewriteJob.ts';
import { findTechnicalPlanExportRequest, type TechnicalPlanExportRequestRecord } from '../export/documentRequestStore.ts';
import { attachmentDisposition, sanitizeDisplayName } from '../files/filename.ts';
import { fileTimestamp } from '../xlsx/displayTime.ts';
import type { ObjectStore } from '../files/objectStore.ts';
import { storageDisabled } from '../knowledgeBase/content.ts';
import type { JobServiceDependencies } from '../jobs/service.ts';
import { isFinalStatus, type JobRecord } from '../jobs/store.ts';
import { jobBody } from '../jobs/view.ts';
import { enqueueDocumentParses } from '../parse/enqueue.ts';
import { PROJECT_ID_PARAMS, requireProject } from '../projects/access.ts';
import {
  TECHNICAL_PLAN_FACT_GROUPS_MAX,
  TECHNICAL_PLAN_OUTLINE_NODES_MAX,
  TECHNICAL_PLAN_OUTLINE_SAVE_REASONS,
} from '../technicalPlan/outline.ts';
import { OUTLINE_ATTRIBUTES, OUTLINE_CONTENT_MODES, OUTLINE_SELECTION_ITEMS_MAX } from '../technicalPlan/outlineAgent.ts';
import {
  cancelTechnicalPlanJobs,
  discardTechnicalPlanSessions,
  startBidAnalysis,
  startBidSectionExtraction,
  startGlobalFactsAdjustment,
  startGlobalFactsGeneration,
  confirmOutlineSelection,
  startContentGeneration,
  startContentGenerationRetry,
  startSectionRewrite,
  startSectionRewriteRetry,
  startOutlineAdjustment,
  startOutlineGeneration,
} from '../technicalPlan/jobs.ts';
import {
  clearTechnicalPlan,
  findTenderFileMarkdown,
  importTenderFiles,
  loadTechnicalPlan,
  readTenderMarkdown,
  removeOriginalPlan,
  removeTenderFile,
  resetContentGeneration,
  saveBidAnalysisConfigReporting,
  getSectionBody,
  saveChapterContent,
  saveContentGenerationOptions,
  saveGenerationConfigReporting,
  saveGlobalFacts,
  saveOutline,
  selectBidSection,
  setOriginalPlan,
  GLOBAL_FACTS_ADJUSTMENT_REQUIREMENT_MAX,
  TECHNICAL_PLAN_REFERENCE_DOCUMENTS_MAX,
  TECHNICAL_PLAN_TENDER_FILES_MAX,
  updateStep,
  type BidAnalysisConfigInput,
  type ContentGenerationOptions,
  type GenerationConfigPatch,
  type SaveOutlineInput,
} from '../technicalPlan/store.ts';

export interface TechnicalPlanRouteDependencies {
  db: Kysely<Database>;
  /** 读取招标文件的 Markdown 用；未配置时读取已解析的文件返回 503（还没有 Markdown 时除外）。 */
  objectStore: ObjectStore | null;
  /** 导入后入队文档解析任务（6.6）、整本导出任务（7.4h）。 */
  jobs: JobServiceDependencies;
  /** 整本导出的入队按用户限流（7.4h）。 */
  exportLimiter: { consume(key: string): Promise<RateLimitDecision> };
  /** 小节 Word 预览的入队按用户限流（8.12d）。 */
  sectionPreviewLimiter: { consume(key: string): Promise<RateLimitDecision> };
}

const UUID = { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' } as const;

const FILE_PARAMS = {
  type: 'object',
  properties: { ...PROJECT_ID_PARAMS.properties, fileId: UUID },
  required: ['projectId', 'fileId'],
  additionalProperties: false,
} as const;

// 调整要求：长度按字符检查，去掉首尾空白后不能为空由服务检查（400）。
/** 全局事实调整与目录调整的请求体（要求的字数上限相同）。 */
const GLOBAL_FACTS_ADJUSTMENT_SCHEMA = {
  type: 'object',
  properties: { requirement: { type: 'string', maxLength: GLOBAL_FACTS_ADJUSTMENT_REQUIREMENT_MAX } },
  required: ['requirement'],
  additionalProperties: false,
} as const;

const OUTLINE_GENERATION_SCHEMA = {
  type: 'object',
  properties: { noTechnicalScoreMode: { type: 'boolean' } },
  additionalProperties: false,
} as const;

/** 正文生成（8.10b1）：regenerate 为全文重新生成。 */
const CONTENT_GENERATION_SCHEMA = {
  type: 'object',
  properties: { regenerate: { type: 'boolean' } },
  additionalProperties: false,
} as const;

/** 修改小节（8.11d2）：小节 id 与修改要求（可以省略或为空，至多 2000 字，业务代码去掉首尾空白后再检查）。 */
const SECTION_REWRITE_SCHEMA = {
  type: 'object',
  properties: { nodeId: UUID, requirement: { type: 'string', maxLength: SECTION_REWRITE_REQUIREMENT_MAX } },
  required: ['nodeId'],
  additionalProperties: false,
} as const;

/** 没有参数的请求体（失败后重试，8.10b2）。 */
const EMPTY_BODY_SCHEMA = { type: 'object', properties: {}, additionalProperties: false } as const;

/** 一级目录确认：选择与修改的条数不超过待确认的一级目录数（OUTLINE_SELECTION_ITEMS_MAX），取值由业务代码再按待确认的内容校验。 */
const OUTLINE_SELECTION_SCHEMA = {
  type: 'object',
  properties: {
    jobId: UUID,
    selectedIds: { type: 'array', minItems: 1, maxItems: OUTLINE_SELECTION_ITEMS_MAX, items: UUID },
    changes: {
      type: 'array',
      maxItems: OUTLINE_SELECTION_ITEMS_MAX,
      items: {
        type: 'object',
        properties: {
          id: UUID,
          attr: { type: 'string', enum: [...OUTLINE_ATTRIBUTES] },
          contentMode: { type: 'string', enum: [...OUTLINE_CONTENT_MODES] },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  },
  required: ['jobId', 'selectedIds'],
  additionalProperties: false,
} as const;

const STEP_SCHEMA = {
  type: 'object',
  properties: { step: { type: 'string', enum: [...TECHNICAL_PLAN_STEPS] } },
  required: ['step'],
  additionalProperties: false,
} as const;

const BID_TASK_IDS = { type: 'array', maxItems: TECHNICAL_PLAN_BID_ITEM_IDS.length, items: { type: 'string', enum: [...TECHNICAL_PLAN_BID_ITEM_IDS] } } as const;
const WORDS = { type: 'integer', minimum: 0, maximum: TECHNICAL_PLAN_WORDS_MAX } as const;

const CONTENT_OPTIONS = {
  type: 'object',
  properties: {
    imageQuantity: { type: 'integer', enum: [...TECHNICAL_PLAN_IMAGE_QUANTITIES] },
    useAiImages: { type: 'boolean' },
    useMermaidImages: { type: 'boolean' },
    useHtmlImages: { type: 'boolean' },
    htmlImageOptimization: { type: 'boolean' },
    wordCountRepair: { type: 'boolean' },
    layoutCheck: { type: 'boolean' },
    useSingleImageLayout: { type: 'boolean' },
    useImageTextLayout: { type: 'boolean' },
    useThreeImagesLayout: { type: 'boolean' },
    useFourImagesLayout: { type: 'boolean' },
    htmlImageTypes: { type: 'string', maxLength: TECHNICAL_PLAN_HTML_IMAGE_TYPES_MAX },
    tableRequirement: { type: 'string', enum: [...TECHNICAL_PLAN_TABLE_REQUIREMENTS] },
  },
  additionalProperties: false,
} as const;

// 每个字段都可省略（局部保存）；与桌面版相同，contentGenerationOptions、outlineWordControlOptions 给出时整份替换。
const GENERATION_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    bidAnalysisMode: { type: 'string', enum: [...TECHNICAL_PLAN_BID_ANALYSIS_MODES] },
    bidAnalysisSelectedTaskIds: BID_TASK_IDS,
    bidSectionMode: { type: 'string', enum: [...TECHNICAL_PLAN_BID_SECTION_MODES] },
    outlineMode: { type: 'string', enum: [...TECHNICAL_PLAN_OUTLINE_MODES] },
    outlineExpansionMode: { type: 'string', enum: [...TECHNICAL_PLAN_OUTLINE_EXPANSION_MODES] },
    outlineWordControlOptions: {
      type: 'object',
      properties: { minimumWords: WORDS, maximumWords: WORDS, sectionWords: WORDS },
      additionalProperties: false,
    },
    referenceKnowledgeDocumentIds: { type: 'array', maxItems: TECHNICAL_PLAN_REFERENCE_DOCUMENTS_MAX, items: UUID },
    globalFactsMode: { type: 'string', enum: [...TECHNICAL_PLAN_GLOBAL_FACTS_MODES] },
    exportTemplateId: { anyOf: [UUID, { type: 'null' }] },
    exportTemplateScope: { type: 'string', enum: [...TECHNICAL_PLAN_EXPORT_TEMPLATE_SCOPES] },
    contentGenerationOptions: CONTENT_OPTIONS,
  },
  additionalProperties: false,
} as const;

const BID_ANALYSIS_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: [...TECHNICAL_PLAN_BID_ANALYSIS_MODES] },
    selectedTaskIds: BID_TASK_IDS,
    bidSectionMode: { type: 'string', enum: [...TECHNICAL_PLAN_BID_SECTION_MODES] },
  },
  required: ['mode', 'selectedTaskIds'],
  additionalProperties: false,
} as const;

const CONTENT_OPTIONS_SCHEMA = {
  type: 'object',
  properties: { contentGenerationOptions: CONTENT_OPTIONS },
  required: ['contentGenerationOptions'],
  additionalProperties: false,
} as const;

const TENDER_FILES_SCHEMA = {
  type: 'object',
  properties: { fileIds: { type: 'array', minItems: 1, maxItems: TECHNICAL_PLAN_TENDER_FILES_MAX, items: UUID } },
  required: ['fileIds'],
  additionalProperties: false,
} as const;

const ORIGINAL_PLAN_SCHEMA = {
  type: 'object',
  properties: { fileId: UUID },
  required: ['fileId'],
  additionalProperties: false,
} as const;

const BID_SECTION_SCHEMA = {
  type: 'object',
  properties: { sectionId: { type: 'string', minLength: 1, maxLength: TECHNICAL_PLAN_KEY_MAX } },
  required: ['sectionId'],
  additionalProperties: false,
} as const;

// 目录的结构与字段由 Store 逐项校验（与桌面版 Renderer 的 TechnicalPlanOutlineData 相同）；节点带正文，请求体上限放宽。
const OUTLINE_BODY_LIMIT = 16 * 1024 * 1024;

const OUTLINE_SCHEMA = {
  type: 'object',
  properties: {
    outlineData: { anyOf: [{ type: 'object' }, { type: 'null' }] },
    reason: { type: 'string', enum: [...TECHNICAL_PLAN_OUTLINE_SAVE_REASONS] },
    affectedNodeIds: { type: 'array', maxItems: TECHNICAL_PLAN_OUTLINE_NODES_MAX, items: UUID },
  },
  required: ['outlineData', 'reason'],
  additionalProperties: false,
} as const;

// 与桌面版 Renderer 的 GlobalFactGroup 相同；updated_at 由服务端决定，请求中的忽略。
const GLOBAL_FACTS_BODY_LIMIT = 16 * 1024 * 1024;

const GLOBAL_FACTS_SCHEMA = {
  type: 'object',
  properties: {
    globalFacts: {
      type: 'array',
      maxItems: TECHNICAL_PLAN_FACT_GROUPS_MAX,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', maxLength: TECHNICAL_PLAN_FACT_ID_MAX },
          group_id: { type: 'string', maxLength: TECHNICAL_PLAN_FACT_ID_MAX },
          title: { type: 'string', maxLength: TECHNICAL_PLAN_TITLE_MAX },
          content: { type: 'string', maxLength: TECHNICAL_PLAN_FACT_CONTENT_MAX },
          updated_at: { type: 'string', maxLength: 64 },
        },
        required: ['title', 'content'],
        additionalProperties: false,
      },
    },
  },
  required: ['globalFacts'],
  additionalProperties: false,
} as const;

// 只重新解析其中的项（taskIds）或全部重新解析（forceRerun）；请求体可以省略。
const BID_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    taskIds: { ...BID_TASK_IDS, minItems: 1 },
    forceRerun: { type: 'boolean' },
  },
  additionalProperties: false,
} as const;

const CHAPTER_PARAMS = {
  type: 'object',
  properties: { ...PROJECT_ID_PARAMS.properties, nodeId: UUID },
  required: ['projectId', 'nodeId'],
  additionalProperties: false,
} as const;

// 单节正文最多 TECHNICAL_PLAN_CONTENT_MAX 字（Store 按 Unicode 字符再查一次），UTF-8 下中文 3 字节，另留转义的余量。
const CHAPTER_BODY_LIMIT = 4 * 1024 * 1024 + 64 * 1024;

const CHAPTER_SCHEMA = {
  type: 'object',
  properties: { content: { type: 'string', maxLength: TECHNICAL_PLAN_CONTENT_MAX } },
  required: ['content'],
  additionalProperties: false,
} as const;

type ProjectParams = { Params: { projectId: string } };
type ChapterParams = { Params: { projectId: string; nodeId: string } };
type ExportParams = { Params: { projectId: string; requestId: string } };

const EXPORT_PARAMS = {
  type: 'object',
  properties: { ...PROJECT_ID_PARAMS.properties, requestId: UUID },
  required: ['projectId', 'requestId'],
  additionalProperties: false,
} as const;

function exportNotFound(): AppError {
  return new AppError(404, 'EXPORT_NOT_FOUND', '导出记录不存在或已被新的导出取代');
}

function exportExpired(): AppError {
  return new AppError(410, 'EXPORT_EXPIRED', '导出的 Word 已过期或已被新的导出替换，请重新导出');
}

/** 下载文件名：<项目名称>_YYYYMMDD_HHMMSS.docx（同桌面版 export.word 的默认文件名；时间为完成时间，按北京时间）。 */
export function technicalPlanExportFileName(request: TechnicalPlanExportRequestRecord): string {
  const name = request.projectName?.trim() ? request.projectName : '标书文档';
  return sanitizeDisplayName(`${name}_${fileTimestamp(request.completedAt ?? request.createdAt)}.docx`);
}

type SectionPreviewParams = { Params: { projectId: string; jobId: string } };

const SECTION_PREVIEW_PARAMS = {
  type: 'object',
  properties: { ...PROJECT_ID_PARAMS.properties, jobId: UUID },
  required: ['projectId', 'jobId'],
  additionalProperties: false,
} as const;

function sectionPreviewExpired(): AppError {
  return new AppError(410, 'SECTION_PREVIEW_EXPIRED', '预览已过期或已被新的预览替换，请重新生成');
}

/** 下载文件名不含小节标题（标题可能在生成预览之后改动）：小节预览_YYYYMMDD_HHMMSS.docx，时间为任务创建时间，按北京时间。 */
export function sectionPreviewFileName(job: Pick<JobRecord, 'createdAt'>): string {
  return `小节预览_${fileTimestamp(job.createdAt)}.docx`;
}

type FileParams = { Params: { projectId: string; fileId: string } };

/** 与 /api/artifacts/:artifactId/content 相同：一律附件、nosniff、sandbox CSP，Markdown 原文不会在本站内被当作页面渲染。 */
function markdownHeaders(reply: FastifyReply): FastifyReply {
  return reply
    .header('content-type', 'text/markdown; charset=utf-8')
    .header('content-disposition', attachmentDisposition('content.md'))
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox");
}

export async function registerTechnicalPlanRoutes(app: FastifyInstance, deps: TechnicalPlanRouteDependencies): Promise<void> {
  const { db } = deps;

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('cache-control', 'no-store');
    return payload;
  });

  function enforce(reply: FastifyReply, decision: RateLimitDecision): void {
    if (decision.allowed) return;
    reply.header('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    throw new AppError(429, 'TOO_MANY_REQUESTS', '请求过于频繁，请稍后再试');
  }

  /** 校验项目并返回小写的 projectId。 */
  async function project(request: FastifyRequest<ProjectParams>): Promise<string> {
    return (await requireProject(db, tenantOf(request), request.params.projectId, 'technical-plan')).id;
  }

  /**
   * 招标文件变化、清空后取消进行中的技术方案任务。桌面版在提交前取消；这里在提交后取消，提交与取消之间旧任务的写入因签名不符被拒绝，
   * 响应中的状态在取消后重新读取，与桌面版一致。取消之后丢弃目录与全局事实的会话（下游已清空，桌面版 clearDownstreamFromTender /
   * clearTechnicalPlan 的 deleteOutlineAgentTask 与 deleteGlobalFactsAgentTask）。
   */
  async function cancelJobs(request: FastifyRequest, projectId: string): Promise<void> {
    await cancelTechnicalPlanJobs(deps.jobs, tenantOf(request), projectId);
    await discardSession(request, projectId);
  }

  /**
   * 丢弃目录与全局事实的会话（8.7c2 / 8.7d，桌面版 deleteOutlineAgentTask 与 deleteGlobalFactsAgentTask）：下游被清空（目录、全局事实）
   * 之后调用。
   */
  async function discardSession(request: FastifyRequest, projectId: string): Promise<void> {
    await discardTechnicalPlanSessions(db, tenantOf(request), deps.objectStore, projectId);
  }

  app.get<ProjectParams>('/:projectId/technical-plan', { schema: { params: PROJECT_ID_PARAMS } }, async (request) =>
    loadTechnicalPlan(db, tenantOf(request), await project(request)),
  );

  app.patch<ProjectParams & { Body: { step: TechnicalPlanStep } }>(
    '/:projectId/technical-plan/step',
    { schema: { params: PROJECT_ID_PARAMS, body: STEP_SCHEMA } },
    async (request) => updateStep(db, tenantOf(request), await project(request), request.body.step),
  );

  app.patch<ProjectParams & { Body: GenerationConfigPatch }>(
    '/:projectId/technical-plan/generation-config',
    { schema: { params: PROJECT_ID_PARAMS, body: GENERATION_CONFIG_SCHEMA } },
    async (request) => {
      const projectId = await project(request);
      const { state, downstreamCleared } = await saveGenerationConfigReporting(db, tenantOf(request), projectId, request.body);
      if (!downstreamCleared) return state;
      await discardSession(request, projectId);
      return loadTechnicalPlan(db, tenantOf(request), projectId);
    },
  );

  app.put<ProjectParams & { Body: BidAnalysisConfigInput }>(
    '/:projectId/technical-plan/bid-analysis-config',
    { schema: { params: PROJECT_ID_PARAMS, body: BID_ANALYSIS_CONFIG_SCHEMA } },
    async (request) => {
      const projectId = await project(request);
      const { state, downstreamCleared } = await saveBidAnalysisConfigReporting(db, tenantOf(request), projectId, request.body);
      if (!downstreamCleared) return state;
      await discardSession(request, projectId);
      return loadTechnicalPlan(db, tenantOf(request), projectId);
    },
  );

  app.put<ProjectParams & { Body: { contentGenerationOptions: Partial<ContentGenerationOptions> } }>(
    '/:projectId/technical-plan/content-options',
    { schema: { params: PROJECT_ID_PARAMS, body: CONTENT_OPTIONS_SCHEMA } },
    async (request) => saveContentGenerationOptions(db, tenantOf(request), await project(request), request.body.contentGenerationOptions),
  );

  app.post<ProjectParams & { Body: { fileIds: string[] } }>(
    '/:projectId/technical-plan/tender-files',
    { schema: { params: PROJECT_ID_PARAMS, body: TENDER_FILES_SCHEMA } },
    async (request) => {
      const projectId = await project(request);
      const result = await importTenderFiles(db, tenantOf(request), projectId, request.body.fileIds);
      await enqueueDocumentParses(deps.jobs, tenantOf(request), projectId, 'technical-plan-tender', result.addedFileIds);
      if (result.addedCount === 0) return result;
      await cancelJobs(request, projectId);
      return { ...result, state: await loadTechnicalPlan(db, tenantOf(request), projectId) };
    },
  );

  app.delete<FileParams>('/:projectId/technical-plan/tender-files/:fileId', { schema: { params: FILE_PARAMS } }, async (request) => {
    const projectId = await project(request);
    await removeTenderFile(db, tenantOf(request), projectId, request.params.fileId);
    await cancelJobs(request, projectId);
    return loadTechnicalPlan(db, tenantOf(request), projectId);
  });

  app.get<FileParams>('/:projectId/technical-plan/tender-files/:fileId/markdown', { schema: { params: FILE_PARAMS } }, async (request, reply) => {
    const { artifact } = await findTenderFileMarkdown(db, tenantOf(request), await project(request), request.params.fileId);
    markdownHeaders(reply);
    // 与桌面版相同：还没有解析出 Markdown 时返回空内容。
    if (!artifact) return reply.send('');
    if (!deps.objectStore) throw storageDisabled();
    const object = await deps.objectStore.get(artifact.storageKey);
    if (!object) {
      request.log.error({ artifactId: artifact.id }, 'artifact object is missing from object storage');
      return reply.send('');
    }
    return reply.header('content-length', String(artifact.size)).send(object.body);
  });

  app.get<ProjectParams>('/:projectId/technical-plan/tender-markdown', { schema: { params: PROJECT_ID_PARAMS } }, async (request, reply) => {
    const markdown = await readTenderMarkdown(db, tenantOf(request), await project(request), deps.objectStore);
    // 与桌面版读取的 tender.md 相同：非空时末尾带一个换行。
    return markdownHeaders(reply).send(markdown ? `${markdown}\n` : '');
  });

  app.put<ProjectParams & { Body: { fileId: string } }>(
    '/:projectId/technical-plan/original-plan',
    { schema: { params: PROJECT_ID_PARAMS, body: ORIGINAL_PLAN_SCHEMA } },
    async (request) => {
      const projectId = await project(request);
      const state = await setOriginalPlan(db, tenantOf(request), projectId, request.body.fileId);
      // 新上传的原方案（待解析）入队；已是本项目原方案的文件不重复入队。
      const plan = state.originalPlanFile;
      if (plan && plan.id === request.body.fileId.toLowerCase() && plan.status === 'pending') {
        await enqueueDocumentParses(deps.jobs, tenantOf(request), projectId, 'technical-plan-original-plan', [plan.id]);
      }
      return state;
    },
  );

  app.delete<ProjectParams>('/:projectId/technical-plan/original-plan', { schema: { params: PROJECT_ID_PARAMS } }, async (request) =>
    removeOriginalPlan(db, tenantOf(request), await project(request)),
  );

  app.put<ProjectParams & { Body: { sectionId: string } }>(
    '/:projectId/technical-plan/bid-section',
    { schema: { params: PROJECT_ID_PARAMS, body: BID_SECTION_SCHEMA } },
    async (request) => {
      const projectId = await project(request);
      await selectBidSection(db, tenantOf(request), projectId, request.body.sectionId, deps.objectStore);
      await discardSession(request, projectId);
      return loadTechnicalPlan(db, tenantOf(request), projectId);
    },
  );

  app.put<ProjectParams & { Body: SaveOutlineInput }>(
    '/:projectId/technical-plan/outline',
    { schema: { params: PROJECT_ID_PARAMS, body: OUTLINE_SCHEMA }, bodyLimit: OUTLINE_BODY_LIMIT },
    async (request) => {
      const projectId = await project(request);
      const state = await saveOutline(db, tenantOf(request), projectId, request.body);
      // 目录被清空（桌面版 outlineData 为 null 时删除持久任务）：全局事实的会话不再续用。
      if (state.outlineData !== null) return state;
      await discardSession(request, projectId);
      return loadTechnicalPlan(db, tenantOf(request), projectId);
    },
  );

  app.put<ProjectParams & { Body: { globalFacts: unknown[] } }>(
    '/:projectId/technical-plan/global-facts',
    { schema: { params: PROJECT_ID_PARAMS, body: GLOBAL_FACTS_SCHEMA }, bodyLimit: GLOBAL_FACTS_BODY_LIMIT },
    async (request) => saveGlobalFacts(db, tenantOf(request), await project(request), request.body.globalFacts),
  );

  app.put<ChapterParams & { Body: { content: string } }>(
    '/:projectId/technical-plan/chapters/:nodeId',
    { schema: { params: CHAPTER_PARAMS, body: CHAPTER_SCHEMA }, bodyLimit: CHAPTER_BODY_LIMIT },
    async (request) => saveChapterContent(db, tenantOf(request), await project(request), request.params.nodeId, request.body.content),
  );

  // AI 正文只经正文生成任务写入（8.10c 起），这里只读；配图经 GET /api/artifacts/:id/content 按附件读取。以 JSON 返回，不作为页面渲染。
  app.get<ChapterParams>('/:projectId/technical-plan/chapters/:nodeId/body', { schema: { params: CHAPTER_PARAMS } }, async (request) => {
    const body = await getSectionBody(db, tenantOf(request), await project(request), request.params.nodeId);
    if (!body) throw new AppError(404, 'TECHNICAL_PLAN_SECTION_BODY_NOT_FOUND', '该小节还没有 AI 正文');
    return { nodeId: body.nodeId, html: body.html, imageArtifactIds: body.imageArtifactIds, updatedAt: body.updatedAt.toISOString() };
  });

  app.delete<ProjectParams>('/:projectId/technical-plan/content-generation', { schema: { params: PROJECT_ID_PARAMS } }, async (request) =>
    resetContentGeneration(db, tenantOf(request), await project(request)),
  );

  app.delete<ProjectParams>('/:projectId/technical-plan', { schema: { params: PROJECT_ID_PARAMS } }, async (request) => {
    const projectId = await project(request);
    const result = await clearTechnicalPlan(db, tenantOf(request), projectId);
    await cancelJobs(request, projectId);
    return result;
  });

  app.post<ProjectParams>('/:projectId/technical-plan/bid-section-extraction', { schema: { params: PROJECT_ID_PARAMS } }, async (request, reply) => {
    const job = await startBidSectionExtraction(deps.jobs, tenantOf(request), await project(request));
    return reply.code(202).send({ job: jobBody(job) });
  });

  app.post<ProjectParams & { Body: { taskIds?: TechnicalPlanBidItemId[]; forceRerun?: boolean } }>(
    '/:projectId/technical-plan/bid-analysis',
    {
      schema: { params: PROJECT_ID_PARAMS, body: BID_ANALYSIS_SCHEMA },
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply) => {
      const job = await startBidAnalysis(deps.jobs, tenantOf(request), await project(request), request.body);
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  app.post<ProjectParams>('/:projectId/technical-plan/global-facts-generation', { schema: { params: PROJECT_ID_PARAMS } }, async (request, reply) => {
    const job = await startGlobalFactsGeneration(deps.jobs, tenantOf(request), await project(request));
    return reply.code(202).send({ job: jobBody(job) });
  });

  app.post<ProjectParams & { Body: { requirement: string } }>(
    '/:projectId/technical-plan/global-facts-adjustment',
    { schema: { params: PROJECT_ID_PARAMS, body: GLOBAL_FACTS_ADJUSTMENT_SCHEMA } },
    async (request, reply) => {
      const job = await startGlobalFactsAdjustment(deps.jobs, tenantOf(request), await project(request), request.body);
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  app.post<ProjectParams & { Body: { noTechnicalScoreMode?: boolean } }>(
    '/:projectId/technical-plan/outline-generation',
    {
      schema: { params: PROJECT_ID_PARAMS, body: OUTLINE_GENERATION_SCHEMA },
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply) => {
      const job = await startOutlineGeneration(deps.jobs, tenantOf(request), await project(request), request.body);
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  app.post<ProjectParams & { Body: { regenerate?: boolean } }>(
    '/:projectId/technical-plan/content-generation',
    {
      schema: { params: PROJECT_ID_PARAMS, body: CONTENT_GENERATION_SCHEMA },
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply) => {
      const job = await startContentGeneration(deps.jobs, tenantOf(request), await project(request), request.body);
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  // 失败后重试（8.10b2，桌面版 retryFailedSections）：没有参数，regenerate 沿用失败的任务。
  app.post<ProjectParams & { Body: Record<string, never> }>(
    '/:projectId/technical-plan/content-generation/retry',
    {
      schema: { params: PROJECT_ID_PARAMS, body: EMPTY_BODY_SCHEMA },
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply) => {
      const job = await startContentGenerationRetry(deps.jobs, tenantOf(request), await project(request));
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  // 修改小节（8.11d2，桌面版 startContentGeneration({ targetItemId, requirement })）：章节重写任务，接着正文会话。
  app.post<ProjectParams & { Body: { nodeId: string; requirement?: string } }>(
    '/:projectId/technical-plan/section-rewrite',
    { schema: { params: PROJECT_ID_PARAMS, body: SECTION_REWRITE_SCHEMA } },
    async (request, reply) => {
      const job = await startSectionRewrite(deps.jobs, tenantOf(request), await project(request), request.body);
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  // 失败后重试小节修改（8.11d2）：没有参数，小节与修改要求沿用失败的任务。
  app.post<ProjectParams & { Body: Record<string, never> }>(
    '/:projectId/technical-plan/section-rewrite/retry',
    {
      schema: { params: PROJECT_ID_PARAMS, body: EMPTY_BODY_SCHEMA },
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply) => {
      const job = await startSectionRewriteRetry(deps.jobs, tenantOf(request), await project(request));
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  app.post<ProjectParams & { Body: { jobId: string; selectedIds: string[]; changes?: { id: string; attr?: string; contentMode?: string }[] } }>(
    '/:projectId/technical-plan/outline-selection',
    { schema: { params: PROJECT_ID_PARAMS, body: OUTLINE_SELECTION_SCHEMA } },
    async (request) => {
      const job = await confirmOutlineSelection(deps.jobs, tenantOf(request), await project(request), request.body);
      return { job: jobBody(job) };
    },
  );

  app.post<ProjectParams & { Body: { requirement: string } }>(
    '/:projectId/technical-plan/outline-adjustment',
    { schema: { params: PROJECT_ID_PARAMS, body: GLOBAL_FACTS_ADJUSTMENT_SCHEMA } },
    async (request, reply) => {
      const job = await startOutlineAdjustment(deps.jobs, tenantOf(request), await project(request), request.body);
      return reply.code(202).send({ job: jobBody(job) });
    },
  );

  app.post<ProjectParams>('/:projectId/technical-plan/export', { schema: { params: PROJECT_ID_PARAMS } }, async (request, reply) => {
    const context = tenantOf(request);
    const projectId = await project(request);
    enforce(reply, await deps.exportLimiter.consume(context.userId));
    const enqueued = await enqueueTechnicalPlanExport(deps.jobs, context, projectId);
    return reply.code(202).send({ requestId: enqueued.request.id, job: jobBody(enqueued.job) });
  });

  /** 本项目的整本导出请求与结果产物（产物已被替换或清理时为 null）。 */
  async function exportOf(request: FastifyRequest<ExportParams>) {
    const context = tenantOf(request);
    const projectId = await project(request);
    const record = await findTechnicalPlanExportRequest(db, context, request.params.requestId.toLowerCase());
    if (!record || record.projectId !== projectId) throw exportNotFound();
    const artifact = record.result === null ? null : await findArtifact(db, context, record.result.artifactId);
    return { record, artifact };
  }

  app.get<ExportParams>('/:projectId/technical-plan/export/:requestId', { schema: { params: EXPORT_PARAMS } }, async (request) => {
    const { record, artifact } = await exportOf(request);
    const status = record.result === null ? 'pending' : artifact ? 'ready' : 'expired';
    return {
      id: record.id,
      status,
      fileName: status === 'ready' ? technicalPlanExportFileName(record) : null,
      size: artifact?.size ?? null,
      warnings: record.result?.warnings ?? [],
      message: record.result?.message ?? null,
      // 有图片没能导出的小节清单（8.12a）：前端在导出完成时醒目提示，标题与图注按纯文本显示。
      missingImages: record.result?.missingImages ?? [],
      createdAt: record.createdAt.toISOString(),
      completedAt: record.completedAt?.toISOString() ?? null,
    };
  });

  // 与文件下载相同：一律附件、nosniff、sandbox CSP，由 api 从对象存储流式转发。
  app.get<ExportParams>('/:projectId/technical-plan/export/:requestId/content', { schema: { params: EXPORT_PARAMS } }, async (request, reply) => {
    if (!deps.objectStore) throw storageDisabled();
    const { record, artifact } = await exportOf(request);
    if (record.result === null) throw new AppError(409, 'EXPORT_NOT_READY', 'Word 尚未导出完成');
    if (!artifact) throw exportExpired();
    const object = await deps.objectStore.get(artifact.storageKey);
    if (!object) {
      request.log.error({ artifactId: artifact.id }, 'technical plan export object is missing from object storage');
      throw exportExpired();
    }
    reply
      .header('content-type', DOCX_MIME)
      .header('content-length', String(artifact.size))
      .header('content-disposition', attachmentDisposition(technicalPlanExportFileName(record)))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox");
    // cache-control 由本插件的 onSend 统一设为 no-store。
    return reply.send(object.body);
  });

  app.post<ChapterParams>('/:projectId/technical-plan/chapters/:nodeId/preview', { schema: { params: CHAPTER_PARAMS } }, async (request, reply) => {
    const context = tenantOf(request);
    const projectId = await project(request);
    enforce(reply, await deps.sectionPreviewLimiter.consume(context.userId));
    const { job, superseded } = await enqueueSectionPreview(deps.jobs, context, { projectId, sectionId: request.params.nodeId.toLowerCase() });
    return reply.code(202).send({ job: jobBody(job), supersededJobIds: superseded.map((item) => item.id) });
  });

  /** 本人的预览任务与结果产物（尚未生成、已被替换或过期时为 null）。 */
  async function sectionPreviewOf(request: FastifyRequest<SectionPreviewParams>) {
    const context = tenantOf(request);
    const target = { projectId: await project(request), jobId: request.params.jobId.toLowerCase() };
    const job = await findSectionPreviewJob(db, context, target);
    if (!job) throw new AppError(404, 'SECTION_PREVIEW_NOT_FOUND', '预览不存在');
    return { job, finished: isFinalStatus(job.status), artifact: await findSectionPreview(db, context, target) };
  }

  app.get<SectionPreviewParams>('/:projectId/technical-plan/section-preview/:jobId', { schema: { params: SECTION_PREVIEW_PARAMS } }, async (request) => {
    const { job, finished, artifact } = await sectionPreviewOf(request);
    // 产物先于任务状态写入：有产物即可下载，不等任务标为成功。
    const status = artifact ? 'ready' : !finished ? 'pending' : job.status === 'succeeded' ? 'expired' : 'failed';
    return {
      id: job.id,
      status,
      fileName: artifact ? sectionPreviewFileName(job) : null,
      size: artifact?.size ?? null,
      error: status !== 'failed' ? null : job.errorCode ? { code: job.errorCode, message: job.errorMessage } : { code: 'JOB_CANCELLED', message: '预览已取消' },
      createdAt: job.createdAt.toISOString(),
      completedAt: job.finishedAt?.toISOString() ?? null,
    };
  });

  app.get<SectionPreviewParams>('/:projectId/technical-plan/section-preview/:jobId/content', { schema: { params: SECTION_PREVIEW_PARAMS } }, async (request, reply) => {
    if (!deps.objectStore) throw storageDisabled();
    const { job, finished, artifact } = await sectionPreviewOf(request);
    if (!artifact) {
      if (finished && job.status === 'succeeded') throw sectionPreviewExpired();
      throw new AppError(409, 'SECTION_PREVIEW_NOT_READY', '预览尚未生成');
    }
    const object = await deps.objectStore.get(artifact.storageKey);
    if (!object) {
      request.log.error({ artifactId: artifact.id }, 'section preview object is missing from object storage');
      throw sectionPreviewExpired();
    }
    reply
      .header('content-type', DOCX_MIME)
      .header('content-length', String(artifact.size))
      .header('content-disposition', attachmentDisposition(sectionPreviewFileName(job)))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox");
    return reply.send(object.body);
  });
}
