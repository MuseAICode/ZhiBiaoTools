// 正文生成的正文写作阶段（路线图第 8 步 8.10c3c1；docs/SERVER_DESIGN.md 第 7.50 节），取代桌面版 contentGenerationAgent.cjs 的
// runContentGenerationAgent 中写作阶段的部分（initializeContent、generationPrompt、validateContentStageSubmission、continueTask 的
// 写作分支）与 contentGenerationTask.cjs 中写作阶段的保存（onProgress、Agent 完成后的 section_words）：
// - 交接（桌面版 planningHandoff）：基础编排在同一会话中刚完成（本次执行编排、或续跑时会话停在编排阶段）时，提示词带编排交接的说明；
//   接着上一次正文生成的会话、本轮没有编排时为目录变更后的局部生成（桌面版 reuseSession && !resuming && !planningHandoff），先清空
//   上一轮的任务文件与程序清单（桌面版 clearTaskArtifacts）；
// - 材料（contentWriting.ts 的 buildContentWritingFiles，按已保存的编排、模板、全局事实与知识库由服务端生成）登记为受保护文件；工作区中
//   已有的其他 AI 小节的正文登记为受保护文件（桌面版 listSectionFiles + baseline.setGroup），本轮目标的正文交给 Agent（解除登记）；
// - 提示词（createContentWritingPrompt）启用 generate-sections、check-word-count、fix-submission-issues 与五个配图工具（list-section-images、
//   apply-section-images、generate-section-images、render-html-image、render-mermaid-image，8.10d5c），都在 longTools 中由执行者执行：
//   写作材料、目标与字数要求取服务端生成的材料，不读工作区的副本；图片保护（check-word-count 进入）与各工具共用；入口的请求带上生成
//   配置中的“HTML 配图版式优化”（配图工具桩的说明按它给出）；
// - 提交校验（contentSubmission.ts 的 inspectContentSubmission，经 run.readFiles 读取）不通过时，修复提示词按最近一次检查的完整问题清单
//   给出（contentSubmissionRepair），小节问题经 run.writeFiles 写进 程序清单/提交校验问题.json，fix-submission-issues 据此修复；
// - 通过后各目标小节以**提交校验读到的同一份内容**经 8.10a 的白名单逐节入库（saveContentWritingResult：带输入签名，同一事务中写入正文与
//   运行进度中的字数），全文重新生成时即替换旧正文；
// - 可续跑：每条提示词之后保存检查点（任务状态中的 writing：本轮目标、交接方式、generate-sections 的计数、图片保护的状态），暂停或 worker
//   失联后续接会话，写作要求已发出时只发“继续之前的任务”；
// - 图片保护（8.10d4）：check-word-count 进入保护时记录各目标小节的图片结构与原始图片块，写进 程序记录/图片保护记录.json 并登记为受保护
//   文件（原件在 worker 的内存中，登记随检查点保存）；提交校验与 fix-submission-issues 的复查在保护开始后比对图片块。续跑后记录的原件
//   不可用时按当前文件补建（桌面版“旧任务缺少记录时按当前文件补建”）；
// - 配图（8.10d5c）：写作材料与提示词按生成配置给出配图要求（8.10c3c1 起的“无图”处理已去掉）。generate-section-images 的生图模型取
//   平台的默认生图模型（8.10d5a 的 resolveDefaultImageModel，每次执行时读取）；没有指定或不可用时 AI 图逐张失败、交回 Agent，并在任务
//   日志中写明是平台配置原因（8.10d3b）。生图与源码、正文的模型调用都经 context.ai，计入本任务的费用与轮数上限（8.3a）；
// - 配图产物（8.10d5b，contentImageArtifacts.ts）：检查点另存工作区图片与图片产物的对应关系（ContentImageAssets）、generate-section-images
//   的生成次数与参与本轮写作的任务（本任务与失败后重试所接续的任务）。提交校验另检查正文引用的工作区图片都有对应的产物；入库时把
//   img 的 data-app-asset-ref 换成产物 id，并在同一事务中作废没有被任何小节引用的配图——对应关系中的，以及参与本轮写作的任务创建的
//   （迁移 0049 的 job_id：含 worker 在图片已入库、检查点尚未保存时崩溃遗留的，与经网关入库的 AI 图，#136 用户决定），之后由清理任务
//   删除、不再计入组织存储配额。
// - 从已保存的正文恢复对应关系（8.10d5c，#141 用户决定 2，contentImageArtifacts.ts 的 restoreContentImageAssets）：首次进入写作阶段时，
//   工作区各 AI 小节引用的图片中内容与本项目已入库的配图完全相同的记入对应关系，未改动小节的配图直接复用、不重新生成、不重复收费。
//
// - 原方案底稿（8.11b1，originalMaterial.ts）：项目有原方案时读出原方案算来源哈希，本轮目标中有效底稿（目录节点的 content）与原图的
//   对应关系放进写作材料，提示词与写作要求带上 hasOriginalPlan；全文已有字数在首次进入写作阶段时算出、存进写作状态，续跑与之后各阶段
//   重新生成材料时沿用（材料与工作区中的副本相同）。原方案读不到时任务失败（与桌面版开始时的检查相同）。
// - 原图（8.11b2，originalImageCopies.ts）：首次进入写作阶段时把本轮有效底稿用到的原图复制为本任务的图片产物、写进工作区 原图/ 并登记
//   为受保护文件（续跑沿用副本），对应关系记进写作状态的 images；原图副本路径经 restoredImageRefs 交给配图工具；提交校验与入库前（含之后
//   各阶段的重新入库）核对各目标小节正文中的原图与底稿逐一相同。
// 日志只写阶段、节数与字数，不写正文、任务文件与模型输出。
import type { AgentPromptTool } from '../agent/entry.ts';
import type { AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import { AppError } from '../errors.ts';
import { resolveDefaultImageModel, resolveJobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError, type JobContext } from '../jobs/definitions.ts';
import {
  captureContentImageRecords,
  createContentImageProtection,
  CONTENT_IMAGE_RECORD_FILE,
  parseContentImageProtectionState,
  parseContentImageRecords,
  serializeContentImageRecords,
  type ContentImageProtection,
  type ContentImageProtectionState,
  type ContentImageRecords,
} from './contentImageProtection.ts';
import { CONTENT_PLANNING_STAGE, type ContentWordControl, type LeafContext, type StoredContentPlan } from './contentPlanning.ts';
import { createContentSectionEditActivity } from './contentSectionEditing.ts';
import { bindContentImageArtifacts, contentImageArtifactIssues, restoreContentImageAssets } from './contentImageArtifacts.ts';
import { createGenerateSectionsExecutor, GENERATE_SECTIONS_TOOL, parseGenerateSectionsState, type GenerateSectionsState } from './contentSectionGeneration.ts';
import {
  createGenerateSectionImagesExecutor,
  GENERATE_SECTION_IMAGES_TOOL,
  parseGenerateSectionImagesState,
  type GenerateSectionImagesState,
} from './contentSectionImageGeneration.ts';
import {
  createContentImageAssets,
  createContentImageServices,
  createRenderSectionImagesExecutor,
  parseContentImageAssetsState,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL,
  type ContentImageAssets,
  type ContentImageAssetsState,
  type ContentImageServices,
} from './contentSectionImageRender.ts';
import { APPLY_SECTION_IMAGES_TOOL, createApplySectionImagesExecutor, createListSectionImagesExecutor, LIST_SECTION_IMAGES_TOOL } from './contentSectionImageTools.ts';
import { contentSectionWritingMaterials } from './contentSectionWriting.ts';
import {
  contentSubmissionRepair,
  contentSubmissionReport,
  inspectContentSubmission,
  CONTENT_SUBMISSION_ISSUES_FILE,
  type ContentSectionIssue,
  type ContentSectionSummary,
  type ContentSubmissionFile,
  type ContentSubmissionIssue,
  type ContentSubmissionTarget,
} from './contentSubmission.ts';
import { createSubmissionFixExecutor, SUBMISSION_FIX_TOOL } from './contentSubmissionFix.ts';
import { CHECK_WORD_COUNT_TOOL, CONTENT_WORD_COUNT_FILE, createCheckWordCountExecutor, readContentSectionFiles } from './contentWordCount.ts';
import {
  buildContentRunSummary,
  buildContentWritingFiles,
  contentSectionFile,
  contentTaskFileSchemas,
  createContentWritingPrompt,
  CONTENT_RESULT_FILE,
  CONTENT_RESULT_JSON_SCHEMA,
  CONTENT_WRITING_INPUT_FILES,
  CONTENT_WRITING_STAGE,
  taskFilePath,
  type ContentTaskFileKey,
  type ContentWritingFile,
} from './contentWriting.ts';
import { SectionBodyRejectedError } from './sectionBodies.ts';
import { assertOriginalImages, copyOriginalImages, originalImageIssues, type OriginalImageCopy } from './originalImageCopies.ts';
import {
  existingContentWords,
  expectedOriginalImageAssetRefs,
  originalMaterialState,
  originalPlanSourceHash,
  restoredImageRefs,
  type RestoredSectionContent,
} from './originalMaterial.ts';
import { originalImageReferences } from './originalPlanRestoration.ts';
import {
  listSavedSectionImages,
  readContentWritingSources,
  readGlobalFactsSources,
  readOriginalImages,
  saveContentGenerationRuntime,
  saveContentWritingResult,
  type OriginalImageArtifact,
  type TechnicalPlanState,
} from './store.ts';

export const CONTINUE_PROMPT = '继续之前的任务';
/** 写作阶段的材料的受保护文件分组。 */
export const CONTENT_WRITING_INPUT_GROUP = 'content-writing-inputs';
/** 本轮目标之外、工作区中已有的小节正文（与桌面版 BASELINE_GROUPS.sections 相同）。 */
export const CONTENT_SECTIONS_GROUP = 'content-sections';
/** 图片保护记录的受保护文件分组（8.10d4）。 */
export const CONTENT_IMAGE_RECORD_GROUP = 'content-image-record';
/** 写作阶段的序号（基础编排为 0）。 */
export const CONTENT_WRITING_STAGE_INDEX = 1;
/** 结果清单至多读这么多字节。 */
export const CONTENT_RESULT_READ_MAX_BYTES = 4 * 1024 * 1024;
/** 与桌面版 planningTools + 写作阶段的业务工具相同（顶层任务的 report-failure 即 request-termination）。 */
export const CONTENT_WRITING_TOOLS: readonly AgentPromptTool[] = [
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'json-validation',
  'ask-user',
  'request-termination',
  GENERATE_SECTIONS_TOOL,
  LIST_SECTION_IMAGES_TOOL,
  GENERATE_SECTION_IMAGES_TOOL,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL,
  APPLY_SECTION_IMAGES_TOOL,
  CHECK_WORD_COUNT_TOOL,
  SUBMISSION_FIX_TOOL,
];
/**
 * 新一轮清空的任务文件与程序清单（桌面版 clearTaskArtifacts 删除 任务/ 与 程序清单/ 两个目录；Web 版的 removeFiles 只删文件，逐个删除
 * 桌面版 TASK_FILES 与 LIST_FILES 中的文件）。
 */
const TASK_ARTIFACT_KEYS: readonly ContentTaskFileKey[] = ['sections', 'images', 'renderHtml', 'renderMermaid', 'applyImages', 'repair'];
export const CONTENT_TASK_ARTIFACT_FILES: readonly string[] = Object.freeze([
  ...TASK_ARTIFACT_KEYS.map((key) => taskFilePath(key)),
  '程序清单/正文图片清单.json',
  CONTENT_WORD_COUNT_FILE,
  '程序清单/一致性修复结果.json',
  CONTENT_SUBMISSION_ISSUES_FILE,
  // Web 版另加：上一轮的图片保护记录（桌面版存在工作区外的任务目录，8.10d4）。
  CONTENT_IMAGE_RECORD_FILE,
]);
/** 失败后重试的次数超过检查点能记下的任务数（见 ContentWritingState.jobIds）。 */
export const CONTENT_RETRY_LIMIT_CODE = 'TECHNICAL_PLAN_CONTENT_RETRY_LIMIT';
export const CONTENT_RETRY_LIMIT_MESSAGE = '正文生成的失败重试次数过多，请重新生成正文';

/** checkpoint 中写作阶段的状态。 */
export interface ContentWritingState {
  /** 本轮目标（目录顺序）。 */
  readonly targetIds: readonly string[];
  /** 编排交接（桌面版 planningHandoff）。 */
  readonly planningHandoff: boolean;
  /** 目录变更后的局部生成（见文件头）。 */
  readonly localRegeneration: boolean;
  readonly generate: GenerateSectionsState;
  readonly protection: ContentImageProtectionState;
  /** 工作区图片与图片产物的对应关系（8.10d5b；没有这一项的旧检查点为空）。 */
  readonly images: ContentImageAssetsState;
  /** generate-section-images 的生成次数（8.10d3b 的 state()，8.10d5b；没有这一项的旧检查点为空）。 */
  readonly imageGeneration: GenerateSectionImagesState;
  /** 参与本轮写作的任务（本任务与失败后重试所接续的任务，按加入顺序；8.10d5b，入库时作废它们创建、没有被引用的配图）。 */
  readonly jobIds: readonly string[];
  /** 正文已入库（之后进入字数校正，8.10e5a）。 */
  readonly saved?: true;
  /** 项目有原方案时，首次进入写作阶段时全文已有正文的字数（8.11b1，写作要求中的 existingTotalWords；没有原方案或旧检查点时没有）。 */
  readonly existingTotalWords?: number;
}

/** 参与本轮写作的任务至多这么多个（每次失败后重试加一个）。 */
export const CONTENT_WRITING_JOBS_MAX = 1_000;
/** 任务 id（数据库中为 uuid，入库时由 store.ts 再核对）。 */
const isJobId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64;

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
}

/** 解析 checkpoint 中写作阶段的状态（没有时为 null；形状不对时任务失败）。 */
export function parseContentWritingState(raw: unknown): ContentWritingState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw)) throw invalidCheckpoint();
  const { targetIds, planningHandoff, localRegeneration, generate, protection, images, imageGeneration, jobIds, saved, existingTotalWords } = raw;
  if (
    (existingTotalWords !== undefined && (!Number.isSafeInteger(existingTotalWords) || (existingTotalWords as number) < 0)) ||
    !Array.isArray(targetIds) || !targetIds.every((id) => typeof id === 'string') ||
    typeof planningHandoff !== 'boolean' || typeof localRegeneration !== 'boolean' ||
    (jobIds !== undefined && (!Array.isArray(jobIds) || jobIds.length > CONTENT_WRITING_JOBS_MAX || !jobIds.every(isJobId))) ||
    (saved !== undefined && saved !== true)
  ) {
    throw invalidCheckpoint();
  }
  try {
    return {
      targetIds: targetIds as string[],
      planningHandoff,
      localRegeneration,
      generate: parseGenerateSectionsState(generate),
      protection: parseContentImageProtectionState(protection),
      images: parseContentImageAssetsState(images),
      imageGeneration: parseGenerateSectionImagesState(imageGeneration),
      jobIds: [...new Set((jobIds as string[] | undefined) ?? [])],
      ...(saved === true ? { saved: true as const } : {}),
      ...(existingTotalWords !== undefined ? { existingTotalWords: existingTotalWords as number } : {}),
    };
  } catch (error) {
    if (error instanceof TypeError) throw invalidCheckpoint();
    throw error;
  }
}

/** 写作阶段开始时的运行进度（桌面版 startContentGenerationStage）。 */
export function contentRuntimeForWriting(previous: Record<string, unknown> | null, now: Date): Record<string, unknown> {
  return { ...(previous ?? {}), phase: 'generating', updated_at: now.toISOString() };
}

/** 正文入库后的运行进度（桌面版 Agent 完成后的 section_words）：各目标小节的字数，阶段仍为写作（后续阶段随 8.10e 起）。 */
export function contentRuntimeAfterWriting(previous: Record<string, unknown> | null, sections: readonly ContentSectionSummary[], now: Date): Record<string, unknown> {
  const source = previous ?? {};
  const words = isPlainRecord(source.section_words) ? source.section_words : {};
  return {
    ...source,
    section_words: { ...words, ...Object.fromEntries(sections.map((section) => [section.section_id, section.words])) },
    phase: 'generating',
    updated_at: now.toISOString(),
  };
}

export interface ContentWritingStageInput {
  readonly context: JobContext<unknown>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  /** 写作阶段开始时读出的状态（编排已保存之后的；输入签名与 signature 相同）。 */
  readonly state: TechnicalPlanState;
  /** 全部 AI 叶子（目录顺序）。 */
  readonly leaves: readonly LeafContext[];
  /** checkpoint 中任务自己的其他状态（签名、编排目标等），写检查点时原样带上。 */
  readonly taskState: Record<string, unknown>;
  /** 配图的转图与入库（测试用替身；省略时为 render-html / render-mermaid 沙箱与图片产物）。 */
  readonly imageServices?: ContentImageServices;
  /** 上次 checkpoint 中写作阶段的状态（首次进入写作阶段时为 null）。 */
  readonly writing: ContentWritingState | null;
  /** 首次进入写作阶段时的本轮目标（目录顺序）。 */
  readonly targetIds: readonly string[];
  /** 本次执行中基础编排在同一会话里刚完成。 */
  readonly plannedInThisRun: boolean;
  readonly wordControl: ContentWordControl;
}

/**
 * 写作阶段与之后各阶段共用的材料（8.10e5a 从 runContentWritingStage 抽出）：服务端按已保存的编排生成（续跑时按同一输入重新生成，与工作区中
 * 的副本相同）。本轮目标中有不在目录中的 AI 叶子时输入已变化。
 */
export async function prepareContentWritingMaterials(input: {
  readonly context: JobContext<unknown>;
  readonly projectId: string;
  readonly state: TechnicalPlanState;
  readonly leaves: readonly LeafContext[];
  readonly targetIds: readonly string[];
  readonly wordControl: ContentWordControl;
  /** 写作状态中记下的全文已有字数（首次进入写作阶段时没有，按当前状态计算）。 */
  readonly existingTotalWords?: number | undefined;
}): Promise<{
  readonly targets: readonly LeafContext[];
  readonly files: readonly ContentWritingFile[];
  readonly materials: ReturnType<typeof contentSectionWritingMaterials>;
  readonly submissionTargets: readonly ContentSubmissionTarget[];
  /** 项目有原方案时材料中的全文已有字数（存进写作状态），没有原方案时为 undefined。 */
  readonly existingTotalWords: number | undefined;
  /** 各目标小节正文中期望的原图（工作区副本路径，8.11b2）：项目没有原方案时为空（不核对）。 */
  readonly expectedOriginalImages: ReadonlyMap<string, readonly string[]>;
  /** 本轮目标的有效底稿用到的原图（按工作区副本路径去重），首次进入写作阶段时复制（8.11b2）。 */
  readonly originalImageCopies: readonly OriginalImageCopy[];
}> {
  const { context, projectId, state, leaves } = input;
  const leafById = new Map(leaves.map((leaf) => [leaf.item.id, leaf]));
  const targets = input.targetIds.map((id) => {
    const leaf = leafById.get(id);
    if (!leaf) throw new JobError('TECHNICAL_PLAN_INPUT_CHANGED', '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始');
    return leaf;
  });
  const sources = await readForJob(() => readContentWritingSources(context.db, context.tenant, projectId, context.objectStore));
  const original = await prepareOriginalMaterials({ context, projectId, state, leaves, targets, existingTotalWords: input.existingTotalWords });
  const files = buildContentWritingFiles({
    outline: state.outlineData!.outline,
    targets,
    plans: state.contentGenerationPlans as unknown as Record<string, StoredContentPlan>,
    sectionStates: state.contentGenerationSections,
    checkTotalWords: targets.length === leaves.length,
    projectOverview: state.outlineData!.project_overview || state.projectOverview || '',
    globalFacts: state.globalFacts,
    globalFactsMode: state.globalFactsMode,
    wordControl: input.wordControl,
    generationOptions: state.contentGenerationOptions,
    requirement: '',
    original: original && { restoredContents: original.restoredContents, existingTotalWords: original.existingTotalWords },
    template: sources.template,
    documentIds: state.referenceKnowledgeDocumentIds,
    knowledgeDocuments: sources.knowledgeDocuments,
  });
  const materials = contentSectionWritingMaterials(files);
  return {
    targets,
    files,
    materials,
    submissionTargets: materials.decisions.targets,
    existingTotalWords: original?.existingTotalWords,
    expectedOriginalImages: original?.expectedImages ?? new Map(),
    originalImageCopies: original?.copies ?? [],
  };
}

/**
 * 写作材料中的原方案底稿（8.11b1，桌面版 prepareGeneration 中的 restoredContents 与 existingTotalWords）：没有原方案时为 null。原方案读不到
 * 时失败（与桌面版开始时的“请先上传原方案，再生成正文”相同）；有效底稿中的原图不是本项目原方案的图片产物时失败（与桌面版“原方案图片
 * 资源缺失”相同）。
 */
export async function prepareOriginalMaterials(input: {
  readonly context: JobContext<unknown>;
  readonly projectId: string;
  readonly state: TechnicalPlanState;
  readonly leaves: readonly LeafContext[];
  readonly targets: readonly LeafContext[];
  readonly existingTotalWords: number | undefined;
}): Promise<{
  restoredContents: Record<string, RestoredSectionContent>;
  existingTotalWords: number;
  expectedImages: Map<string, string[]>;
  copies: OriginalImageCopy[];
} | null> {
  const { context, projectId, state } = input;
  const originalPlan = state.originalPlanFile;
  if (!originalPlan) return null;
  const { originalPlanMarkdown } = await readForJob(() => readGlobalFactsSources(context.db, context.tenant, projectId, context.objectStore, { tenders: false }));
  if (!originalPlanMarkdown.trim()) throw new JobError('TECHNICAL_PLAN_ORIGINAL_PLAN_REQUIRED', '请先上传原方案，再生成正文');
  const sourceHash = originalPlanSourceHash(originalPlanMarkdown);
  const plans = state.contentGenerationPlans as unknown as Record<string, StoredContentPlan>;
  const leafById = new Map(input.leaves.map((leaf) => [leaf.item.id, leaf]));
  const contentOf = (nodeId: string): string => state.contentGenerationSections[nodeId]?.content || leafById.get(nodeId)?.item.content || '';
  const restored = input.targets.flatMap(({ item }) => {
    const material = originalMaterialState({ sourceHash, plan: plans[item.id]?.plan, content: contentOf(item.id) });
    return material.validRestored ? [[item.id, material.content] as const] : [];
  });
  const references = [...new Set(restored.flatMap(([, content]) => originalImageReferences(content)))];
  const artifactIdOf = (reference: string): string => reference.split('/')[3]!.toLowerCase();
  const images = references.length
    ? await readForJob(() => readOriginalImages(context.db, context.tenant, projectId, originalPlan.id, references.map(artifactIdOf)))
    : new Map<string, OriginalImageArtifact>();
  const artifactOf = (reference: string): OriginalImageArtifact => {
    const image = images.get(artifactIdOf(reference));
    if (image === undefined) throw new JobError('TECHNICAL_PLAN_ORIGINAL_IMAGE_MISSING', `原方案图片资源缺失，请重新导入原 Word：${reference}`);
    return image;
  };
  const fileNameOf = (reference: string): string => artifactOf(reference).name;
  const restoredContents = Object.fromEntries(restored.map(([id, content]) => [id, { content, images: restoredImageRefs(content, fileNameOf) }]));
  // 正文中期望的原图：有效底稿的原图（保留次数）；没有有效底稿的目标小节不能出现原图（8.11b2，originalImageCopies.ts）。
  const expectedImages = new Map(input.targets.map(({ item }) => [item.id, restoredContents[item.id] ? expectedOriginalImageAssetRefs(restoredContents[item.id]!.content, fileNameOf) : []]));
  const copies = new Map<string, OriginalImageCopy>();
  for (const { images: refs } of Object.values(restoredContents)) {
    for (const ref of refs) if (!copies.has(ref.asset_ref)) copies.set(ref.asset_ref, { assetRef: ref.asset_ref, artifact: artifactOf(ref.source_ref) });
  }
  const sectionWords = state.contentGenerationRuntime?.section_words;
  return {
    restoredContents,
    expectedImages,
    copies: [...copies.values()],
    existingTotalWords:
      input.existingTotalWords ??
      existingContentWords(input.leaves, typeof sectionWords === 'object' && sectionWords !== null && !Array.isArray(sectionWords) ? (sectionWords as Record<string, unknown>) : {}, contentOf),
  };
}

/** 写作材料放入工作区并登记为受保护文件（整组替换）。 */
export function writeContentWritingInputs(run: AgentRun, files: readonly ContentWritingFile[], signal: AbortSignal): Promise<void> {
  return run.baseline.write(
    run.sandbox,
    CONTENT_WRITING_INPUT_GROUP,
    files.map((file) => ({ path: file.path, data: Buffer.from(file.content, 'utf8') })),
    { replace: true, signal },
  );
}

/** 写作阶段（见文件头）。正文入库之后返回入库时的写作状态（saved）；之后的阶段由任务决定。 */
export async function runContentWritingStage(input: ContentWritingStageInput): Promise<ContentWritingState> {
  const { context, run, projectId, signature, state, leaves } = input;
  const { db, tenant } = context;
  const targetIds = input.writing?.targetIds ?? input.targetIds;
  const { targets, files, materials, submissionTargets, existingTotalWords, expectedOriginalImages, originalImageCopies } = await prepareContentWritingMaterials({
    context,
    projectId,
    state,
    leaves,
    targetIds,
    wordControl: input.wordControl,
    existingTotalWords: input.writing?.existingTotalWords,
  });
  const options = state.contentGenerationOptions;
  const writeInputs = () => writeContentWritingInputs(run, files, context.signal);

  let writing = input.writing;
  if (!writing) {
    // 首次进入写作阶段：编排在同一会话中刚完成（本次执行，或续跑时会话停在编排阶段）即为交接；否则接着上一次正文生成的会话时为局部生成。
    const planningHandoff = input.plannedInThisRun || run.stage === CONTENT_PLANNING_STAGE;
    const localRegeneration = !planningHandoff && run.session !== null;
    await context.log(`正文 Agent 开始写作，本次处理 ${targets.length} 个小节。`);
    if (localRegeneration) await run.removeFiles(CONTENT_TASK_ARTIFACT_FILES);
    await writeInputs();
    await protectOtherSections(run, leaves, new Set(targetIds), context.signal);
    // 从已保存的正文恢复配图的对应关系（见文件头）。
    const restoredAssets = createContentImageAssets();
    const saved = await readForJob(() => listSavedSectionImages(db, tenant, projectId));
    const restored = await restoreContentImageAssets(run, leaves.map(({ item }) => ({ file: contentSectionFile(item.id) })), saved, restoredAssets);
    if (restored > 0) await context.log(`已从保存的正文中恢复 ${restored} 张配图，未改动的配图直接复用，不再重新生成。`);
    // 复制原图（8.11b2，与桌面版相同只在首次进入时；续跑沿用工作区中的副本）。
    if (state.originalPlanFile !== null) await copyOriginalImages(context, run, projectId, originalImageCopies, restoredAssets);
    await saveContentGenerationRuntime(db, tenant, projectId, contentRuntimeForWriting(state.contentGenerationRuntime, new Date()));
    writing = {
      targetIds: [...targetIds],
      planningHandoff,
      localRegeneration,
      generate: { attempts: {}, warmups: 0 },
      protection: { active: false },
      images: restoredAssets.state(),
      imageGeneration: { attempts: {} },
      jobIds: [context.jobId],
      ...(existingTotalWords !== undefined ? { existingTotalWords } : {}),
    };
    await run.checkpoint({ ...input.taskState, writing }, 15);
  } else if (run.unavailableProtectedFiles.some((path) => files.some((file) => file.path === path))) {
    // 续跑时材料在快照中；原件不可用（快照中的副本被改动）时按同一输入重新放入。
    await writeInputs();
  }
  // 失败后重试接续的写作状态（8.10c3c2）：本任务也参与本轮写作（续跑时已在其中）。
  if (!writing.jobIds.includes(context.jobId)) {
    if (writing.jobIds.length >= CONTENT_WRITING_JOBS_MAX) throw new JobError(CONTENT_RETRY_LIMIT_CODE, CONTENT_RETRY_LIMIT_MESSAGE);
    writing = { ...writing, jobIds: [...writing.jobIds, context.jobId] };
  }

  let model;
  try {
    model = await resolveJobModel(db, tenant);
  } catch (error) {
    throw jobModelUnavailableError(error) ?? error;
  }
  const protection = createContentImageProtection(writing.protection, {
    records: await loadImageRecords(run, writing.protection.active, submissionTargets, context.signal),
    persist: (content) => writeImageRecord(run, content, context.signal),
  });
  const imageModel = await resolveDefaultImageModel(db, tenant);
  const assets = createContentImageAssets(writing.images);
  // 原图交给配图工具（8.10d1 登记的 restoredImageRefs，与桌面版 restored_content.images 的 asset_ref 相同）。
  const restoredTargets = materials.decisions.targets as readonly { readonly id: string; readonly restored_content?: { readonly images: readonly { readonly asset_ref: string }[] } }[];
  const restoredRefs = new Map(restoredTargets.map((target) => [target.id, (target.restored_content?.images ?? []).map((image) => image.asset_ref)]));
  const imageTargets = submissionTargets.map((target) => ({ id: target.id, file: target.file, restoredImageRefs: restoredRefs.get(target.id) ?? [] }));
  const imageServices = input.imageServices ?? createContentImageServices({ ...context, projectId }, { htmlImageOptimization: options.htmlImageOptimization });
  const imageBatch = { run, targets: imageTargets, protection, assets, services: imageServices };
  const imageGenerator = createGenerateSectionImagesExecutor({
    ...imageBatch,
    ai: context.ai,
    model,
    imageModel,
    state: writing.imageGeneration,
    log: (message, data) => context.log(message, data),
  });
  const activity = createContentSectionEditActivity();
  const savedIds = new Set<string>();
  const generator = createGenerateSectionsExecutor({
    run,
    ai: context.ai,
    model,
    materials,
    state: writing.generate,
    protection,
    onSectionSaved: async (section) => {
      savedIds.add(section.section_id);
      await context.log(`正文文件已保存：${section.section_id}，${section.words} 字（${savedIds.size}/${targets.length}）。`);
      await context.setProgress(15 + Math.floor((65 * savedIds.size) / Math.max(targets.length, 1)));
    },
  });
  const current = (): ContentWritingState => ({
    ...writing!,
    generate: generator.state(),
    protection: protection.state(),
    images: assets.state(),
    imageGeneration: imageGenerator.state(),
  });

  // 最近一次提交校验（修复提示词用完整的问题清单，入库用它读到的内容）。
  const checked: { last: { issues: readonly ContentSubmissionIssue[]; files: ReadonlyMap<string, ContentSubmissionFile> } | null } = { last: null };
  const prompted = run.wasPrompted(CONTENT_WRITING_STAGE);
  const stage = await run.runStage<{ sections: readonly ContentSectionSummary[] }>({
    stage: CONTENT_WRITING_STAGE,
    stageIndex: CONTENT_WRITING_STAGE_INDEX,
    prompt: prompted
      ? CONTINUE_PROMPT
      : createContentWritingPrompt({
          resuming: false,
          hasKnowledgeBase: state.referenceKnowledgeDocumentIds.length > 0,
          hasOriginalPlan: state.originalPlanFile !== null,
          runSummary: buildContentRunSummary(fileContent(files, CONTENT_WRITING_INPUT_FILES.decisions)),
          planningHandoff: writing.planningHandoff,
          localRegeneration: writing.localRegeneration,
        }),
    tools: CONTENT_WRITING_TOOLS,
    htmlImageOptimization: options.htmlImageOptimization,
    jsonSchemas: { [CONTENT_RESULT_FILE]: CONTENT_RESULT_JSON_SCHEMA, ...contentTaskFileSchemas() },
    outputFile: CONTENT_RESULT_FILE,
    // 与桌面版 max_retries 1 + buildRetryPrompt 相同：写作阶段的执行失败续接原任务一次。
    maxExecutionRetries: 1,
    retryPrompt: () => CONTINUE_PROMPT,
    longTools: {
      [GENERATE_SECTIONS_TOOL]: generator.execute,
      [LIST_SECTION_IMAGES_TOOL]: createListSectionImagesExecutor({ run, targets: imageTargets, protection }),
      [GENERATE_SECTION_IMAGES_TOOL]: imageGenerator.execute,
      [RENDER_HTML_IMAGE_TOOL]: createRenderSectionImagesExecutor({ ...imageBatch, kind: 'html' }),
      [RENDER_MERMAID_IMAGE_TOOL]: createRenderSectionImagesExecutor({ ...imageBatch, kind: 'mermaid' }),
      [APPLY_SECTION_IMAGES_TOOL]: createApplySectionImagesExecutor({ run, targets: imageTargets, protection }),
      [CHECK_WORD_COUNT_TOOL]: createCheckWordCountExecutor({ run, targets: submissionTargets, wordControl: materials.decisions.word_control, protection }),
      [SUBMISSION_FIX_TOOL]: createSubmissionFixExecutor({ run, materials, activity, protection }),
    },
    checkpointAfterPrompt: () => ({ ...input.taskState, writing: current() }),
    validate: async () => {
      const inspected = await inspectWriting(run, submissionTargets, protection, assets, expectedOriginalImages);
      checked.last = inspected;
      return contentSubmissionReport({ sections: inspected.sections, issues: inspected.issues });
    },
    repairPrompt: async ({ mode }) => {
      const repair = contentSubmissionRepair(checked.last?.issues ?? [], { mode, protectionActive: protection.active });
      if (repair.issuesFile) await run.writeFiles([{ path: repair.issuesFile.path, data: Buffer.from(repair.issuesFile.content, 'utf8') }]);
      return repair.prompt;
    },
  });
  const accepted = checked.last;
  if (!stage.value || !accepted) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文结果不可用');
  if (context.signal.aborted) throw new JobInterruptedError();

  // 入库：提交校验读到的同一份内容（不再读回沙箱中的副本），配图引用换成图片产物 id；没有被引用的配图在同一事务中作废（见文件头）。
  const acceptedBodies = submissionTargets.map((target) => ({ nodeId: target.id, html: accepted.files.get(target.file)!.data!.toString('utf8') }));
  assertOriginalImages(acceptedBodies, expectedOriginalImages);
  const bodies = acceptedBodies.map((body) => ({ nodeId: body.nodeId, html: bindContentImageArtifacts(body.html, (path) => assets.artifactId(path)) }));
  const finished = current();
  let written: Awaited<ReturnType<typeof saveContentWritingResult>>;
  try {
    written = await saveContentWritingResult(
      db,
      tenant,
      projectId,
      {
        bodies,
        runtime: contentRuntimeAfterWriting(state.contentGenerationRuntime, stage.value.sections, new Date()),
        images: { artifactIds: [...new Set(Object.values(finished.images.assets))], jobIds: finished.jobIds },
      },
      signature,
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'STORAGE_QUOTA_EXCEEDED') throw new JobStorageQuotaError({ cause: error });
    // 提交校验已按入库规则检查，不应被拒绝；目录在写作期间被改动（节点删除或不再是 AI 小节）时签名已不符。
    if (error instanceof SectionBodyRejectedError || error instanceof AppError) {
      throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文未能保存，请重新生成正文', { cause: error });
    }
    throw error;
  }
  if (!written) throw new JobError('TECHNICAL_PLAN_INPUT_CHANGED', '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始');
  const totalWords = stage.value.sections.reduce((sum, section) => sum + section.words, 0);
  await context.log(`正文写作完成，${bodies.length} 个小节的正文已保存，共 ${totalWords} 字。`);
  if (written.supersededImages > 0) await context.log(`本次生成、未被正文引用的 ${written.supersededImages} 张配图已作废。`);
  const result: ContentWritingState = { ...finished, saved: true };
  await run.checkpoint({ ...input.taskState, writing: result }, 85);
  return result;
}

/**
 * 读取结果清单与各目标小节并检查（提交校验；保护开始后比对图片块；引用的图片须有对应的产物；原图与底稿相同，8.11b2）。
 * expectedOriginalImages 为 prepareContentWritingMaterials 给出的各小节期望的原图。
 */
export async function inspectWriting(
  run: Pick<AgentRun, 'readFiles'>,
  targets: readonly ContentSubmissionTarget[],
  protection: Pick<ContentImageProtection, 'recorded'>,
  assets: Pick<ContentImageAssets, 'artifactId'>,
  expectedOriginalImages: ReadonlyMap<string, readonly string[]>,
): Promise<{ sections: readonly ContentSectionSummary[]; issues: readonly ContentSubmissionIssue[]; files: ReadonlyMap<string, ContentSubmissionFile> }> {
  const manifest = (await run.readFiles([CONTENT_RESULT_FILE], { maxFileBytes: CONTENT_RESULT_READ_MAX_BYTES, maxTotalBytes: CONTENT_RESULT_READ_MAX_BYTES })).get(CONTENT_RESULT_FILE);
  const { files, existingImages } = await readContentSectionFiles(run, targets);
  const all = new Map<string, ContentSubmissionFile>(files);
  if (manifest) all.set(CONTENT_RESULT_FILE, manifest);
  const inspection = inspectContentSubmission({ targets, files: all, existingImages, recordedImages: (file) => protection.recorded(file) });
  return {
    sections: inspection.sections,
    issues: [
      ...inspection.issues,
      ...contentImageArtifactIssues(targets, all, existingImages, (path) => assets.artifactId(path)),
      ...originalImageIssues(targets, all, expectedOriginalImages),
    ],
    files: all,
  };
}

/** 图片保护记录写进工作区并登记为受保护文件（整组替换）。 */
export async function writeImageRecord(run: AgentRun, content: Buffer, signal: AbortSignal): Promise<void> {
  await run.baseline.write(run.sandbox, CONTENT_IMAGE_RECORD_GROUP, [{ path: CONTENT_IMAGE_RECORD_FILE, data: content }], { replace: true, signal });
}

/**
 * 续跑时的图片保护记录：未进入保护时为 null（记录的登记与保护状态随同一个检查点保存，未进入时没有登记）；已进入时取登记的原件，原件
 * 不可用（续跑前被 Agent 改动）时按各目标小节当前的文件补建并重新登记（不存在或过大的小节略去；补建的记录超过上限时只保存在内存中）。
 */
export async function loadImageRecords(
  run: AgentRun,
  active: boolean,
  targets: readonly ContentSubmissionTarget[],
  signal: AbortSignal,
): Promise<ContentImageRecords | null> {
  if (!active) return null;
  const original = run.baseline.original(CONTENT_IMAGE_RECORD_FILE);
  if (original) {
    try {
      return parseContentImageRecords(original);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError) throw invalidCheckpoint();
      throw error;
    }
  }
  const { files } = await readContentSectionFiles(run, targets);
  const sections = new Map(
    targets.flatMap((target) => {
      const data = files.get(target.file)?.data;
      return data ? [[target.file, data.toString('utf8')] as const] : [];
    }),
  );
  const records = captureContentImageRecords(sections);
  const content = serializeContentImageRecords(records);
  if (content) await writeImageRecord(run, content, signal);
  else run.baseline.release(CONTENT_IMAGE_RECORD_GROUP, [CONTENT_IMAGE_RECORD_FILE]);
  return records;
}

/**
 * 工作区中已有正文（非空白，与 generate-sections 跳过的规则相同；超过读取上限的按非空计）的目标小节数（8.10c3c2，失败后重试的日志，
 * 桌面版按上次扫描到的非空 HTML 统计）。
 */
export async function countWrittenSections(run: Pick<AgentRun, 'readFiles'>, targetIds: readonly string[]): Promise<number> {
  const targets = targetIds.map((id) => ({ id, title: '', file: contentSectionFile(id) }));
  const { files } = targets.length ? await readContentSectionFiles(run, targets) : { files: new Map<string, { size: number; data: Buffer | null }>() };
  return targets.filter((target) => {
    const file = files.get(target.file);
    return file !== undefined && (file.data === null ? file.size > 0 : file.data.toString('utf8').trim() !== '');
  }).length;
}

/**
 * 工作区中已有的、本轮目标之外的 AI 小节正文登记为受保护文件（桌面版 listSectionFiles + baseline.setGroup，再解除本轮目标）。Web 版
 * 读不了目录，按目录中的 AI 叶子逐个读取：超过读取上限的不登记。
 */
export async function protectOtherSections(run: AgentRun, leaves: readonly LeafContext[], targetIds: ReadonlySet<string>, signal: AbortSignal): Promise<void> {
  const others = leaves.filter(({ item }) => !targetIds.has(item.id)).map(({ item }) => ({ id: item.id, number: item.number, title: item.title, file: contentSectionFile(item.id) }));
  const { files } = others.length ? await readContentSectionFiles(run, others) : { files: new Map<string, { size: number; data: Buffer | null }>() };
  const existing = others.flatMap((section) => {
    const data = files.get(section.file)?.data;
    return data ? [{ path: section.file, data }] : [];
  });
  await run.baseline.write(run.sandbox, CONTENT_SECTIONS_GROUP, existing, { replace: true, signal });
  run.baseline.release(CONTENT_SECTIONS_GROUP, leaves.filter(({ item }) => targetIds.has(item.id)).map(({ item }) => contentSectionFile(item.id)));
}

function fileContent(files: readonly ContentWritingFile[], path: string): string {
  const file = files.find((item) => item.path === path);
  if (!file) throw new TypeError(`写作材料缺少 ${path}`);
  return file.content;
}

/** 任务开始后读取材料失败（项目被删除等）时按任务失败处理（与 jobs.ts 的 readForJob 相同）。 */
export async function readForJob<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('TECHNICAL_PLAN_FAILED', '读取技术方案材料失败', { cause: error });
  }
}
