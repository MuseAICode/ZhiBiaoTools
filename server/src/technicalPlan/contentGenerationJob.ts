// 技术方案正文生成任务（路线图第 8 步 8.10b1 起；docs/SERVER_DESIGN.md 第 7.40、7.50、7.63、7.64、7.68、7.74、7.78 节），取代桌面版 taskService.cjs 的
// content-generation 与 contentGenerationTask.cjs 的 runContentGenerationTask。现有基础编排（材料、提示词与校验见 contentPlanning.ts）、正文写作
// （8.10c3c1，contentWritingStage.ts）、字数校正（8.10e5a，contentWordAdjustStage.ts）、一致性审计（8.10f4，contentConsistencyStage.ts）、去表格
// （8.10e5b，contentTableCleanupStage.ts）、格式自检（8.10h4，contentLayoutStage.ts）与小节 Word 转换（8.10g3，contentWordConversionStage.ts）
// 七个阶段：
// - 开始时的检查与桌面版相同（目录生效字数快照、目录、全局事实、AI 小节；原方案须已解析完成，与 8.7c1 相同）；
// - 本次目标：全文重新生成时全部 AI 小节，否则为没有成功生成或没有字数记录的小节（目录变更后有新增的待生成小节时只取它们）；
//   可复用的已保存编排（版本相同、表格需求相同）直接沿用，其余交给 Agent 在 agent 沙箱中编排；
// - 编排提交后，程序按桌面版的规则分配字数、选出表格与配图小节，带输入签名经 saveContentPlanningResult 整体写入编排与运行进度；
// - 编排保存后在同一会话中进入正文写作（编排交接），正文提交校验通过后逐节入库；接着在同一会话中进入字数校正（按“字数修复”，不需要时
//   跳过），校正后的正文整体重新入库；再进入一致性审计（必做，与上下文压缩并行提取台账），审计后的正文整体重新入库；再进入去表格（表格
//   需求为“不要”时，否则跳过），去表格后的正文整体重新入库；再进入格式自检（生成配置打开时，否则跳过：导出自检 Word 检测留白，有留白时
//   交给正文会话补写、复查，补写后的正文整体重新入库）——顺序与桌面版相同；之后关闭沙箱，读入库正文逐节转换 Word（只检查能否
//   转换、不保存 docx），全部转换后任务成功。项目有原方案时，编排保存之后、写作之前先在命名会话 restore 中还原原方案（8.11c，
//   contentRestorationStage.ts，第 7.78 节；检查点记下 restored，还原中失败后的重试开始日志按基础编排中失败的写法）；
// - 没有待生成的小节时（首次执行）记一行日志后任务成功（与桌面版相同）；
// - 会话：开始时运行进度显示正文阶段已开始（generation_started）、且上一次正文生成的会话可以续用时接着它（桌面版局部新增沿用原会话）；
//   全文重新生成时先丢弃正文的会话（桌面版 deletePersistentTask）。正文阶段被清空的各入口都把运行进度置空，相当于桌面版删除正文会话；
// - 可续跑：每条提示词之后保存检查点（工作区快照与 checkpoint：签名、本次编排目标、本轮目标，写作阶段另有 writing），暂停或 worker
//   失联后续接会话，只发“继续之前的任务”；续跑时输入已变化即失败。编排已保存后续跑直接进入写作阶段，正文已保存后续跑进入字数校正，
//   字数校正结束后续跑进入一致性审计，审计结束后续跑进入去表格，去表格结束后续跑进入格式自检（打开时；检测与复查先继续程序工作），
//   格式自检结束（或没有打开）后续跑不再打开沙箱、继续转换 Word（跳过已转换的小节）；
//   转换期间的检查点由任务经 context.saveCheckpoint 保存，Agent 的现场原样带上（之后的正文生成与重试据此续用会话）；
// - 失败后重试（8.10b2，桌面版 retryFailedSections）：新任务接着失败任务的正文会话（retainStages：阶段、已发出的阶段与受保护文件的
//   登记保留），按失败时的阶段续接；regenerate 沿用失败任务的，不再丢弃会话。能否重试见 store.ts 的 contentGenerationRetrySourceIn，
//   执行时再核对一次。两种情形：
//   - 基础编排中失败（与桌面版 continuingPlanning 相同）：沿用失败任务的编排目标，重新放入材料、保留 正文编排结果.json 的草稿，只发
//     “继续之前的任务”；
//   - 正文写作中失败（8.10c3c2，与桌面版 continuingBody 相同）：编排不再重做，沿用失败任务的本轮目标与写作状态（交接方式、
//     generate-sections 的计数、图片保护），保留已写出的正文（generate-sections 跳过非空白的小节）、不清空任务文件，写作要求已发出时
//     只发“继续之前的任务”；日志“已有正文 N 节保留……”按工作区中非空白的目标小节计数；
//   - 字数校正中失败（8.10e5a，桌面版同样走 continuingBody：运行进度的阶段仍为 generating）：正文已入库、字数校正还没有结束，日志与写作中
//     失败相同，不再写作，沿用字数校正的状态续接；
//   - 一致性审计中失败（8.10f4，桌面版 continuingConsistency）、去表格中失败（8.10e5b，桌面版 continuingTableCleanup）与格式自检中失败
//     （8.10h4，桌面版 continuingLayout），都属 continuingStageRun：已进入该阶段、还没有结束，开始日志只有“继续正文任务”一行（不数已有
//     正文），沿用该阶段的状态续接（审计中先补齐台账，格式自检的检测与复查先继续程序工作）；字数校正已结束、还没有进入审计时与写作中
//     失败相同；
//   - Word 转换中失败（8.10g3，桌面版 continuingConversion）：不打开沙箱，接着转换（跳过已转换的小节）；开始日志与基础编排中失败相同
//     （“开始重试 N 个失败或未完成正文小节”，N 为还没有成功的小节，与桌面版相同）；
// - 日志只写阶段与条数，不写编排内容（AI 生成的写作重点等）。
import type { AgentPromptTool } from '../agent/entry.ts';
import { AGENT_TASK_LIMITS } from '../agent/budget.ts';
import { findContinuableAgentSession } from '../agent/continuation.ts';
import { withAgentRun, type AgentRun, type AgentRunState } from '../agent/execution.ts';
import { discardAgentWorkspaceSnapshots } from '../agent/workspaceJob.ts';
import { JobError, JobInterruptedError, type JobContext, type JobTypeDefinition } from '../jobs/definitions.ts';
import {
  collectAiLeaves,
  completeContentPlanning,
  contentKnowledgeItems,
  contentRuntimeAfterPlanning,
  CONTENT_PLANNING_JSON_SCHEMA,
  CONTENT_PLANNING_OUTPUT_FILE,
  CONTENT_PLANNING_STAGE,
  buildContentPlanningFiles,
  createContentPlanningPrompt,
  createContentPlanningRepairPrompt,
  formatBidAnalysisFactsForPrompt,
  formatGlobalFactsForPrompt,
  getContentWordTarget,
  isIncrementalPlanning,
  normalizeContentWordControl,
  normalizeTableRequirement,
  pruneContentGenerationPlans,
  reusableContentPlan,
  selectContentGenerationTargets,
  tablesForRun,
  TABLE_REQUIREMENT_LABELS,
  validateContentPlanningOutput,
  type ContentPlan,
  type LeafContext,
} from './contentPlanning.ts';
import { CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE } from './contentWriting.ts';
import { originalRestorationTargets, runContentRestorationStage } from './contentRestorationStage.ts';
import { CONTINUE_PROMPT, countWrittenSections, parseContentWritingState, runContentWritingStage, type ContentWritingState } from './contentWritingStage.ts';
import { parseContentWordAdjustStageState, runContentWordAdjustStage, type ContentWordAdjustStageState } from './contentWordAdjustStage.ts';
import { parseContentConsistencyStageState, runContentConsistencyStage, type ContentConsistencyStageState } from './contentConsistencyStage.ts';
import { parseContentTableCleanupStageState, runContentTableCleanupStage, type ContentTableCleanupStageState } from './contentTableCleanupStage.ts';
import { parseContentLayoutStageState, runContentLayoutStage, type ContentLayoutStageState } from './contentLayoutStage.ts';
import { parseContentWordConversionState, runContentWordConversionStage, type ContentWordConversionState } from './contentWordConversionStage.ts';
import { findJob } from '../jobs/store.ts';
import { resolveJobConcurrencyLimit } from '../jobs/chat.ts';
import {
  CONTENT_GENERATION_JOB_TYPE,
  CONTENT_GENERATION_TASK_KIND,
  contentGenerationInputSignature,
  contentGenerationRetrySource,
  contentGenerationSessionTarget,
  loadTechnicalPlan,
  readGlobalFactsKnowledgeItems,
  saveContentPlanningResult,
  type TechnicalPlanState,
} from './store.ts';

export interface ContentGenerationParams {
  /** 全文重新生成（桌面版 regenerate，不带 targetItemId）：全部 AI 小节重新编排，不复用已保存的编排与正文会话。 */
  regenerate: boolean;
  /** 失败后重试（8.10b2，桌面版 retryFailedSections）：要重试的失败任务；regenerate 与它相同。 */
  retryOf?: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseContentGenerationParams(raw: unknown): ContentGenerationParams {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new TypeError('正文生成任务参数不合法');
  const { regenerate, retryOf, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof regenerate !== 'boolean') throw new TypeError('正文生成任务参数不合法');
  if (retryOf !== undefined && (typeof retryOf !== 'string' || !UUID_PATTERN.test(retryOf))) throw new TypeError('正文生成任务参数不合法');
  return { regenerate, ...(retryOf !== undefined ? { retryOf } : {}) };
}

export interface ContentGenerationProblem {
  readonly code: string;
  readonly message: string;
}

/**
 * 正文生成的前置条件（文案与桌面版 startContentGeneration、runContentGenerationTask 开始时的检查相同，按同样的顺序）：目录生效的字数
 * 快照、目录、全局事实、原方案（未解析完成 / 失败的两条与 8.7c1 相同，是 Web 版新增的）、AI 小节、正文模板（8.10c1；桌面版在页面上开始前
 * 与任务准备写作材料时检查，文案相同）。
 */
export function contentGenerationProblem(state: TechnicalPlanState): ContentGenerationProblem | null {
  if (!state.outlineWordControlSnapshot) return { code: 'TECHNICAL_PLAN_WORD_CONTROL_REQUIRED', message: '当前目录没有字数控制生效快照，请重新生成目录' };
  if (!state.outlineData?.outline.length) return { code: 'TECHNICAL_PLAN_OUTLINE_REQUIRED', message: '请先生成目录，再生成正文' };
  if (!formatGlobalFactsForPrompt(state.globalFacts)) return { code: 'TECHNICAL_PLAN_GLOBAL_FACTS_REQUIRED', message: '请先完成全局事实设定，再生成正文' };
  const plan = state.originalPlanFile;
  if (plan?.status === 'error') return { code: 'TECHNICAL_PLAN_ORIGINAL_PLAN_FAILED', message: '原方案解析失败，请移除后重新上传' };
  if (plan && (plan.status !== 'success' || !plan.markdownArtifactId)) return { code: 'TECHNICAL_PLAN_ORIGINAL_PLAN_NOT_READY', message: '原方案尚未解析完成，请稍后再试' };
  if (!collectAiLeaves(state.outlineData.outline).length) return { code: 'TECHNICAL_PLAN_CONTENT_SECTIONS_REQUIRED', message: '当前目录没有标记为“AI生成”的正文小节' };
  // 8.10c1：写作阶段要用生成配置中选用的模板（桌面版页面开始前检查、任务在准备写作材料时检查）。模板被删除时外键置空，所以有 id 即存在。
  if (!state.exportTemplateId) return { code: CONTENT_TEMPLATE_REQUIRED_CODE, message: CONTENT_TEMPLATE_REQUIRED_MESSAGE };
  return null;
}

/** 与桌面版相同：原生工具、json-validation、ask-user 与需用户确认的失败报告（顶层任务的 report-failure 即 request-termination）。 */
const CONTENT_PLANNING_TOOLS: readonly AgentPromptTool[] = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'json-validation', 'ask-user', 'request-termination'];
// generate-sections（8.10c2b2）、check-word-count（8.10c3b1）与 fix-submission-issues（8.10c3b3）只在写作阶段的提示词中启用
// （8.10c3c1，contentWritingStage.ts），基础编排阶段的工具调用被阶段限制拦住；list-section-images、apply-section-images（8.10d2）与
// generate-section-images（8.10d3b）、render-html-image、render-mermaid-image（8.10d3a）随 8.10d5 加入写作阶段的提示词，之前任何阶段都不启用；
// adjust-word-count（8.10e2）只在字数校正阶段的提示词中启用（8.10e5a）；remove-section-tables（8.10e4）只在去表格阶段的提示词中启用（8.10e5b）；
// recheck-sections（8.10f2）与 search-sections、repair-sections、complete-consistency-round（8.10f3）只在一致性审计阶段的提示词中
// 启用（8.10f4，contentConsistencyStage.ts；fix-submission-issues 在该阶段同样启用）；supplement-layout-sections（8.10h3）只在格式自检的
// 补写提示词中启用（8.10h4，contentLayoutStage.ts）。
const CONTENT_GENERATION_BUSINESS_TOOLS = [
  'ask-user',
  'request-termination',
  'generate-sections',
  'check-word-count',
  'fix-submission-issues',
  'list-section-images',
  'apply-section-images',
  'generate-section-images',
  'render-html-image',
  'render-mermaid-image',
  'adjust-word-count',
  'remove-section-tables',
  'recheck-sections',
  'search-sections',
  'repair-sections',
  'complete-consistency-round',
  'supplement-layout-sections',
] as const;
/** 基础编排放入的材料的受保护文件分组。 */
const CONTENT_PLANNING_INPUT_GROUP = 'content-planning-inputs';
/** 预置的结果文件（交给 Agent 写入，写入后解除登记）。 */
const CONTENT_PLANNING_OUTPUT_GROUP = 'content-planning-output';
const CONTENT_INPUT_CHANGED_MESSAGE = '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始';
export const CONTENT_RETRY_UNAVAILABLE_CODE = 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE';
export const CONTENT_RETRY_UNAVAILABLE_MESSAGE = '没有可以重试的正文生成任务（原正文会话不存在或输入已变化），请重新生成正文';
const CONTENT_CHECKPOINT_INVALID_MESSAGE = '正文生成的检查点不可用，请重新开始';

function contentInputChanged(): JobError {
  return new JobError('TECHNICAL_PLAN_INPUT_CHANGED', CONTENT_INPUT_CHANGED_MESSAGE);
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 任务开始后读取材料失败（项目被删除等）时按任务失败处理（与 jobs.ts 的 readForJob 相同）。 */
async function readForJob<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('TECHNICAL_PLAN_FAILED', '读取技术方案材料失败', { cause: error });
  }
}

/**
 * checkpoint 中任务自己的状态：签名、本次交给 Agent 编排的目标（首次执行时确定，续跑沿用），编排是否已保存，本轮目标（编排保存时
 * 记下，写作阶段沿用），写作阶段的状态（contentWritingStage.ts）。
 */
interface ContentTaskState {
  readonly signature: string;
  readonly planningTargetIds?: readonly string[];
  readonly planned?: boolean;
  readonly targetIds?: readonly string[];
  /** 原方案还原已结束（8.11c，contentRestorationStage.ts；不需要还原时没有）。 */
  readonly restored?: boolean;
  readonly writing?: ContentWritingState;
  /** 字数校正阶段的状态（8.10e5a，contentWordAdjustStage.ts）。 */
  readonly wordAdjust?: ContentWordAdjustStageState;
  /** 一致性审计阶段的状态（8.10f4，contentConsistencyStage.ts）。 */
  readonly consistency?: ContentConsistencyStageState;
  /** 去表格阶段的状态（8.10e5b，contentTableCleanupStage.ts）。 */
  readonly tableCleanup?: ContentTableCleanupStageState;
  /** 格式自检阶段的状态（8.10h4，contentLayoutStage.ts；生成配置没有打开格式自检时没有）。 */
  readonly layout?: ContentLayoutStageState;
  /** 小节 Word 转换的状态（8.10g3，contentWordConversionStage.ts）。 */
  readonly wordConversion?: ContentWordConversionState;
}

function readContentTaskState(raw: unknown): ContentTaskState | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.signature !== 'string' || raw.signature === '') throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string');
  const { planningTargetIds: ids, targetIds } = raw;
  if ((ids !== undefined && !isIds(ids)) || (targetIds !== undefined && !isIds(targetIds))) {
    throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  }
  const writing = parseContentWritingState(raw.writing);
  const wordAdjust = parseContentWordAdjustStageState(raw.wordAdjust);
  const consistency = parseContentConsistencyStageState(raw.consistency);
  const tableCleanup = parseContentTableCleanupStageState(raw.tableCleanup);
  const layout = parseContentLayoutStageState(raw.layout);
  const wordConversion = parseContentWordConversionState(raw.wordConversion);
  // 字数校正在正文入库之后，一致性审计在字数校正结束之后，去表格在审计结束之后，格式自检在去表格结束之后，Word 转换在去表格（与打开时的
  // 格式自检）结束之后（与桌面版的阶段顺序相同；是否打开了格式自检由 convertWord 核对）。
  if (raw.restored === true && (raw.planned !== true || !targetIds?.length)) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  if (wordAdjust && !writing?.saved) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  if (consistency && !wordAdjust?.saved) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  if (tableCleanup && !consistency?.saved) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  if (layout && !tableCleanup?.saved) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  if (wordConversion && (!tableCleanup?.saved || (layout && !layout.saved) || !targetIds?.length)) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
  return {
    signature: raw.signature,
    ...(ids !== undefined ? { planningTargetIds: ids } : {}),
    ...(raw.planned === true ? { planned: true } : {}),
    ...(targetIds !== undefined ? { targetIds } : {}),
    ...(raw.restored === true ? { restored: true } : {}),
    ...(writing ? { writing } : {}),
    ...(wordAdjust ? { wordAdjust } : {}),
    ...(consistency ? { consistency } : {}),
    ...(tableCleanup ? { tableCleanup } : {}),
    ...(layout ? { layout } : {}),
    ...(wordConversion ? { wordConversion } : {}),
  };
}

/**
 * 失败后重试时开始日志的第二行：基础编排中失败为重试的小节数（桌面版 retryFailedSections && !continuingStageRun），正文写作中失败为
 * 已有正文与本次补齐的节数（8.10c3c2，桌面版 retryFailedSections && continuingGeneration）；一致性审计、去表格或格式自检中失败没有
 * 第二行（8.10f4 / 8.10e5b / 8.10h4，桌面版 continuingStageRun）。
 */
type StartRetry =
  | { readonly stage: 'planning'; readonly sections: number }
  | { readonly stage: 'writing'; readonly written: number; readonly total: number }
  | { readonly stage: 'stage-run' };

/** 开始时的日志（与桌面版 runContentGenerationTask 的 logs 相同；文本模型并发上限取组织设置，8.10c3c1）。不是重试时 retry 为 null。 */
async function logStart(
  context: JobContext<ContentGenerationParams>,
  state: TechnicalPlanState,
  leaves: readonly LeafContext[],
  tables: { maxTables: number | null; maxTablesForRun: number | null },
  retry: StartRetry | null,
): Promise<void> {
  const tableRequirement = normalizeTableRequirement(state.contentGenerationOptions.tableRequirement);
  const wordControl = normalizeContentWordControl(state.outlineWordControlSnapshot);
  if (retry?.stage === 'writing') {
    await context.log(`继续正文任务，共 ${leaves.length} 个小节。`);
    await context.log(`已有正文 ${retry.written} 节保留，不重新生成；本次补齐 ${retry.total - retry.written} 节。`);
  } else if (retry?.stage === 'stage-run') {
    await context.log(`继续正文任务，共 ${leaves.length} 个小节。`);
  } else {
    await context.log(`准备生成正文，共 ${leaves.length} 个小节。`);
    if (retry) await context.log(`开始重试 ${retry.sections} 个失败或未完成正文小节。`);
  }
  await context.log(`文本模型并发上限：${await resolveJobConcurrencyLimit(context.db, context.tenant)}。`);
  await context.log(
    tableRequirement === 'heavy'
      ? '表格需求：大量，保持现有表格编排逻辑。'
      : tableRequirement === 'none'
        ? '表格需求：不要，本次正文编排不会安排表格。'
        : `表格需求：${TABLE_REQUIREMENT_LABELS[tableRequirement]}，全文最多 ${tables.maxTables} 个表格，本轮最多新增 ${tables.maxTablesForRun} 个。`,
  );
  if (wordControl.minimumWords > 0 || wordControl.maximumWords > 0 || wordControl.sectionWords > 0) {
    await context.log(
      `目录生效字数配置：最少 ${wordControl.minimumWords || '不限制'} 字，最多 ${wordControl.maximumWords || '不限制'} 字，每小节建议 ${wordControl.sectionWords || '不控制'} 字。`,
    );
  }
  await context.log('全文一致性审计为必做阶段，正文扩写完成后将使用 Agent 检查并修复事实冲突。');
  if (state.originalPlanFile) await context.log('检测到已上传原方案：已读取完整原方案，交由 Agent 按语义还原。');
}

/** 编排保存之后重新读取状态（先取签名再读状态，与开始时相同）；输入已变化时失败。 */
async function loadWritingState(context: JobContext<ContentGenerationParams>, projectId: string, signature: string): Promise<TechnicalPlanState> {
  const current = await readForJob(() => contentGenerationInputSignature(context.db, context.tenant, projectId));
  if (current !== signature) throw contentInputChanged();
  return readForJob(() => loadTechnicalPlan(context.db, context.tenant, projectId));
}

/**
 * 正文生成（见文件头）。参数只有 regenerate；表格需求、配图数量等取已保存的生成配置（PATCH .../generation-config 先保存，桌面版随开始
 * 任务的参数传入）。
 */
export function createContentGenerationJob(): JobTypeDefinition<ContentGenerationParams> {
  return {
    type: CONTENT_GENERATION_JOB_TYPE,
    queue: 'agent',
    resumable: true,
    billable: true,
    agentLimits: AGENT_TASK_LIMITS.contentGeneration,
    agentTools: CONTENT_GENERATION_BUSINESS_TOOLS,
    agentWorkspace: { taskKind: CONTENT_GENERATION_TASK_KIND, keepAfterSuccess: true },
    // 正文生成用墙钟 2 小时的 agent-content 沙箱（#70 决定事项第 3 项）。
    agentSandboxTemplate: 'agent-content',
    parseParams: parseContentGenerationParams,
    async run(context) {
      const { db, tenant, params } = context;
      const projectId = context.projectId;
      if (!projectId) throw new JobError('TECHNICAL_PLAN_FAILED', '正文生成失败');
      // 先取签名再读状态与材料：读取期间输入变化时签名已过期，写入被拒绝。
      const current = await contentGenerationInputSignature(db, tenant, projectId);
      const state = await loadTechnicalPlan(db, tenant, projectId);
      const own = readContentTaskState(context.checkpoint?.task);
      // 失败后重试的首次执行：接着失败任务的会话与它的状态（编排目标；写作中失败时另有本轮目标与写作状态）；之后的续跑用本任务自己的 checkpoint。
      let retryFrom: AgentRunState | undefined;
      let retryTask: Record<string, unknown> | null = null;
      let inherited: ContentTaskState | null = null;
      if (params.retryOf !== undefined && !own && !context.agent?.resuming) {
        // 入队后到执行之前情况可能已变化（快照被替换、输入变化）：再核对一次。
        const source = await readForJob(() => contentGenerationRetrySource(db, tenant, projectId, context.jobId));
        if (!source || source.jobId !== params.retryOf || source.regenerate !== params.regenerate) {
          throw new JobError(CONTENT_RETRY_UNAVAILABLE_CODE, CONTENT_RETRY_UNAVAILABLE_MESSAGE);
        }
        inherited = readContentTaskState(source.task);
        // 可以续接：基础编排中失败（有编排目标），正文写作中失败（编排已保存、有本轮目标、正文还没有入库），字数校正中失败（正文已入库、
        // 字数校正还没有结束，8.10e5a），一致性审计中失败（字数校正已结束、审计还没有结束，8.10f4），去表格中失败（审计已结束、去表格
        // 还没有结束，8.10e5b），格式自检中失败（去表格已结束、格式自检已进入还没有结束，8.10h4），或 Word 转换中失败（去表格与打开时的
        // 格式自检已结束、转换已开始还没有结束，8.10g3）。
        const convertingRetry = inherited?.wordConversion !== undefined && !inherited.wordConversion.saved;
        const layoutRetry = inherited?.layout !== undefined && !inherited.layout.saved;
        if (!inherited?.planningTargetIds || (inherited.planned && (!inherited.targetIds?.length || (inherited.tableCleanup?.saved && !convertingRetry && !layoutRetry)))) {
          throw new JobError(CONTENT_RETRY_UNAVAILABLE_CODE, CONTENT_RETRY_UNAVAILABLE_MESSAGE);
        }
        retryFrom = source.state;
        retryTask = source.task;
      }
      const saved = own ?? inherited;
      if (saved && saved.signature !== current) throw contentInputChanged();
      const signature = saved?.signature ?? current;
      const problem = contentGenerationProblem(state);
      if (problem) throw new JobError(problem.code, problem.message);
      const retrying = params.retryOf !== undefined;
      // 原方案还原中失败后的重试（8.11c）：编排已保存、还原还没有结束（写作还没有开始，运行进度中还原未完成）。与桌面版相同，开始日志按
      // 基础编排中失败的写法（还原在写作准备中，桌面版 continuingBody 为否），不再记编排的日志。
      const retryingRestoration =
        inherited?.planned === true && !inherited.restored && !inherited.writing && originalRestorationTargets(state, collectAiLeaves(state.outlineData?.outline ?? []), inherited.targetIds ?? []).length > 0;
      // 正文写作、字数校正、一致性审计或去表格中失败后的重试（首次执行）：开始日志在打开沙箱、数过已有正文之后写。
      const retryingWriting = inherited?.planned === true && !retryingRestoration;
      // 一致性审计、去表格或格式自检中失败（已进入审计；之后的阶段在审计结束之后）：与桌面版 continuingStageRun 相同，只继续当前阶段，
      // 日志不数已有正文。
      const retryingStageRun = inherited?.consistency !== undefined;

      const outline = state.outlineData!.outline;
      const leaves = collectAiLeaves(outline);
      const runtime = params.regenerate ? null : state.contentGenerationRuntime;
      const tableRequirement = normalizeTableRequirement(state.contentGenerationOptions.tableRequirement);
      // 格式自检（8.10h4）：生成配置打开时在去表格之后执行（生成配置计入输入签名，任务进行中不变）。
      const layoutCheck = state.contentGenerationOptions.layoutCheck === true;
      // 打开格式自检时，Word 转换在格式自检结束之后。
      if (layoutCheck && saved?.wordConversion && !saved.layout?.saved) throw new JobError('TECHNICAL_PLAN_FAILED', CONTENT_CHECKPOINT_INVALID_MESSAGE);
      const wordControl = normalizeContentWordControl(state.outlineWordControlSnapshot);
      // 全文重新生成不复用已保存的编排（桌面版开始时清空）。
      const storedPlans = params.regenerate ? {} : pruneContentGenerationPlans(state.contentGenerationPlans, leaves);
      const targets = selectContentGenerationTargets({ leaves, sections: state.contentGenerationSections, runtime, regenerate: params.regenerate });
      const tables = tablesForRun(tableRequirement, leaves, storedPlans, targets);
      const knowledgeItems = state.referenceKnowledgeDocumentIds.length
        ? contentKnowledgeItems(await readForJob(() => readGlobalFactsKnowledgeItems(db, tenant, projectId)))
        : [];
      const allowedKnowledgeItemIds = new Set(knowledgeItems.map((item) => item.id));
      // 可以复用已保存编排的目标不再交给 Agent（与桌面版 preparePlanning 相同）。
      const planningTargets = targets.filter((target) => reusableContentPlan(storedPlans[target.item.id], tableRequirement, allowedKnowledgeItemIds) === null);
      // 续跑沿用首次执行确定的编排目标（签名相同，目录未变）。
      const leafById = new Map(leaves.map((leaf) => [leaf.item.id, leaf]));
      const planning = saved?.planningTargetIds
        ? saved.planningTargetIds.map((id) => {
            const leaf = leafById.get(id);
            if (!leaf) throw contentInputChanged();
            return leaf;
          })
        : planningTargets;
      const planningIds = planning.map(({ item }) => item.id);

      /**
       * 小节 Word 转换（8.10g3）：base 为最近一次的 checkpoint（Agent 的现场与任务状态），转换期间的检查点原样带上它、只更新任务状态中的
       * wordConversion。生成配置打开了格式自检时，格式自检须已结束（8.10h4）。
       */
      const convertWord = async (base: Record<string, unknown>, task: ContentTaskState | null): Promise<void> => {
        const rawTask = base.task;
        if (!isPlainRecord(rawTask) || !task?.tableCleanup?.saved || (layoutCheck && !task.layout?.saved) || !task.targetIds?.length) throw new JobError('TECHNICAL_PLAN_FAILED', CONTENT_CHECKPOINT_INVALID_MESSAGE);
        await runContentWordConversionStage({
          context: context as JobContext<unknown>,
          projectId,
          signature,
          leaves,
          targetIds: task.targetIds,
          conversion: task.wordConversion ?? null,
          checkpoint: (wordConversion, progress) => context.saveCheckpoint({ ...base, task: { ...rawTask, wordConversion } }, progress),
        });
      };
      // 去表格与打开时的格式自检已结束（转换中暂停或失联后续跑，或转换中失败后的重试）：不再打开沙箱，接着转换（跳过已转换的小节）。
      if (saved?.tableCleanup?.saved && (!layoutCheck || saved.layout?.saved)) {
        if (own) {
          await convertWord(context.checkpoint!, own);
        } else {
          // 与桌面版 retryFailedSections 且 continuingConversion 相同：开始日志按基础编排中失败的写法（还没有成功的小节数）。
          await logStart(context, state, leaves, tables, { stage: 'planning', sections: targets.length });
          await convertWord({ agent: retryFrom, task: retryTask }, inherited);
        }
        return;
      }

      if (!context.checkpoint && !retryingWriting) {
        await logStart(context, state, leaves, tables, retrying ? { stage: 'planning', sections: targets.length } : null);
        await context.log(
          !state.referenceKnowledgeDocumentIds.length
            ? '本次正文编排未选择参考知识库。'
            : knowledgeItems.length
              ? `正文编排已读取 ${knowledgeItems.length} 条知识库轻量条目。`
              : '未读取到可用知识库轻量条目，正文编排不使用知识库。',
        );
        await context.setProgress(2);
      }
      // 首次执行没有待生成的小节时直接结束（与桌面版相同）。续跑与重试沿用记下的本轮目标（转换后小节的状态为成功，不再是待生成）。
      if (!targets.length && !saved) {
        await context.log('本次没有待生成的 AI 小节。');
        return;
      }
      if (!context.checkpoint && !retryingWriting && !retryingRestoration) {
        await context.log(
          planningTargets.length === targets.length
            ? `开始整体编排决策，共 ${targets.length} 个小节。`
            : `继续整体编排决策，共 ${targets.length} 个小节，复用 ${targets.length - planningTargets.length} 个历史编排。`,
        );
      }

      // 编排提交后程序整理并带签名写入（与桌面版 preparePlanning 的 complete 相同），再随检查点记下编排已保存。
      const finish = async (generated: ReadonlyMap<string, ContentPlan>, checkpoint: (task: Record<string, unknown>) => Promise<void>) => {
        const completed = completeContentPlanning({
          leaves,
          storedPlans,
          planningTargets: planning,
          generatedPlans: generated,
          tableRequirement,
          maxTablesForRun: tables.maxTablesForRun,
          imageQuantity: state.contentGenerationOptions.imageQuantity,
        });
        await context.log(
          `整体编排完成：表格候选 ${completed.tableCandidates} 个，${completed.selectedTables === null ? '保持现有编排' : `入选 ${completed.selectedTables} 个`}。`,
        );
        const written = await saveContentPlanningResult(
          db,
          tenant,
          projectId,
          { plans: completed.plans, runtime: contentRuntimeAfterPlanning(state.contentGenerationRuntime, params.regenerate, new Date()) },
          signature,
        );
        if (!written) throw contentInputChanged();
        await context.log(`本次 ${planning.length} 个小节的编排及配图标记已保存。`);
        if (planning.length) {
          await context.log(`本次编排目标字数：${completed.targetWords || '未设置'}；全文基准：${getContentWordTarget(wordControl) || '未设置'} 字。`);
        }
        await checkpoint({ signature, planningTargetIds: planningIds, planned: true, targetIds: writingTargetIds });
      };
      // 本轮目标（写作阶段沿用）：编排保存时记下，续跑沿用。
      const writingTargetIds = saved?.targetIds ?? targets.map(({ item }) => item.id);

      // 首次执行：接着上一次正文生成的会话（正文阶段已开始时）；全文重新生成时先丢弃正文的会话；失败后重试接着失败任务的会话。
      // 续跑：本任务自己的现场。
      let continueFrom: AgentRunState | undefined = retryFrom;
      if (context.agent && !context.agent.resuming && !retrying) {
        if (params.regenerate) {
          await discardAgentWorkspaceSnapshots(db, tenant, context.objectStore, projectId, [CONTENT_GENERATION_TASK_KIND]);
        } else if (state.contentGenerationRuntime?.generation_started === true) {
          continueFrom = (await findContinuableAgentSession(db, tenant, contentGenerationSessionTarget(projectId)))?.state;
        }
      }

      /** 基础编排阶段（编排目标都可以复用时不交给 Agent）；返回是否在本次执行的会话中编排。 */
      const runPlanning = async (run: AgentRun): Promise<boolean> => {
        if (!planning.length) {
          await finish(new Map(), (task) => run.checkpoint(task, 15));
          return false;
        }
        const isIncremental = isIncrementalPlanning(planningIds, runtime);
        const validation = { outline, allowedKnowledgeItemIds, targetItemIds: planningIds, wordControl, totalSections: leaves.length, isIncremental };
        const files = buildContentPlanningFiles({
          outline,
          storedPlans,
          knowledgeItems,
          projectOverview: state.outlineData!.project_overview || state.projectOverview || '',
          bidAnalysisFactsText: formatBidAnalysisFactsForPrompt(state.bidAnalysisTasks),
          targetItemIds: planningIds,
        });
        const writeInputs = () =>
          run.baseline.write(
            run.sandbox,
            CONTENT_PLANNING_INPUT_GROUP,
            files.map((file) => ({ path: file.path, data: Buffer.from(file.content, 'utf8') })),
            { replace: true, signal: context.signal },
          );
        // 失败后重试（与桌面版 continuingPlanning 相同）：重新放入材料，保留结果文件的草稿供 Agent 修复。
        if (run.continued && retryFrom) {
          await context.log(`正文 Agent 开始基础编排，本次处理 ${planning.length} 个目录节点。`);
          await writeInputs();
        } else if (!run.resumed) {
          await context.log(`正文 Agent 开始基础编排，本次处理 ${planning.length} 个目录节点。`);
          await writeInputs();
          // 与桌面版 prepare_output_files 相同：新一轮清空结果文件，交给 Agent 写入（不登记为受保护文件；续跑时保留草稿）。
          await run.baseline.write(run.sandbox, CONTENT_PLANNING_OUTPUT_GROUP, [{ path: CONTENT_PLANNING_OUTPUT_FILE, data: Buffer.alloc(0) }], {
            replace: true,
            signal: context.signal,
          });
          run.baseline.release(CONTENT_PLANNING_OUTPUT_GROUP, [CONTENT_PLANNING_OUTPUT_FILE]);
        } else if (run.unavailableProtectedFiles.length > 0) {
          // 续跑时材料在快照中；原件不可用（快照中的副本被改动）时按同一输入重新放入。
          await writeInputs();
        }
        await context.setProgress(5);
        const stage = await run.runStage<Map<string, ContentPlan>>({
          stage: CONTENT_PLANNING_STAGE,
          stageIndex: 0,
          prompt: run.wasPrompted(CONTENT_PLANNING_STAGE)
            ? CONTINUE_PROMPT
            : createContentPlanningPrompt({ targetItemIds: planningIds, tableRequirement, maxTables: tables.maxTables, totalSections: leaves.length, wordControl, isIncremental }),
          tools: CONTENT_PLANNING_TOOLS,
          jsonSchemas: { [CONTENT_PLANNING_OUTPUT_FILE]: CONTENT_PLANNING_JSON_SCHEMA },
          outputFile: CONTENT_PLANNING_OUTPUT_FILE,
          // 与桌面版 max_retries 1 + buildRetryPrompt 相同：基础编排的执行失败不重试。
          maxExecutionRetries: 1,
          retryPrompt: () => null,
          repairPrompt: () => createContentPlanningRepairPrompt(),
          checkpointAfterPrompt: () => ({ signature, planningTargetIds: planningIds }),
          validate: async () => {
            const file = (await run.readFiles([CONTENT_PLANNING_OUTPUT_FILE])).get(CONTENT_PLANNING_OUTPUT_FILE);
            if (file && file.data === null) return { value: null, issues: [{ severity: 'blocking' as const, message: `${CONTENT_PLANNING_OUTPUT_FILE}过大，无法读取` }] };
            return validateContentPlanningOutput(file ? file.data!.toString('utf8') : null, validation);
          },
        });
        if (!stage.value) throw new JobError('TECHNICAL_PLAN_CONTENT_PLAN_INVALID', '正文编排结果不可用');
        if (context.signal.aborted) throw new JobInterruptedError();
        await finish(stage.value, (task) => run.checkpoint(task, 15));
        return true;
      };

      await withAgentRun(
        context.agent,
        async (run) => {
          if (retryingStageRun) {
            await logStart(context, state, leaves, tables, { stage: 'stage-run' });
          } else if (retryingWriting) {
            // 与桌面版相同：已有正文按工作区中非空白的目标小节计数（generate-sections 跳过它们）。
            const written = await countWrittenSections(run, writingTargetIds);
            await logStart(context, state, leaves, tables, { stage: 'writing', written, total: writingTargetIds.length });
          }
          const plannedInThisRun = saved?.planned ? false : await runPlanning(run);
          // 原方案还原（8.11c）与写作阶段用编排保存之后的状态（输入在此期间变化时以签名不符失败）。
          const plannedState = plannedInThisRun || !saved?.planned ? await loadWritingState(context, projectId, signature) : state;
          const plannedTask = { signature, planningTargetIds: planningIds, planned: true, targetIds: writingTargetIds };
          // 原方案还原：编排保存之后、写作之前（与桌面版 prepareGeneration 相同）；已结束或写作已开始时不再还原。
          const restoreTargets = saved?.restored || saved?.writing ? [] : originalRestorationTargets(plannedState, leaves, writingTargetIds);
          if (restoreTargets.length) {
            await runContentRestorationStage({
              context: context as JobContext<unknown>,
              run,
              projectId,
              signature,
              state: plannedState,
              leaves,
              targets: restoreTargets,
              taskState: plannedTask,
            });
          }
          const restored = Boolean(saved?.restored) || restoreTargets.length > 0;
          // 写作阶段读还原后的底稿与编排。
          const writingState = restoreTargets.length ? await loadWritingState(context, projectId, signature) : plannedState;
          const taskState = { ...plannedTask, ...(restored ? { restored: true } : {}) };
          // 正文已入库后续跑（字数校正、一致性审计、去表格或格式自检中暂停或失败）：不再写作。
          const written = saved?.writing?.saved
            ? saved.writing
            : await runContentWritingStage({
                context: context as JobContext<unknown>,
                run,
                projectId,
                signature,
                state: writingState,
                leaves,
                taskState,
                writing: saved?.writing ?? null,
                targetIds: writingTargetIds,
                plannedInThisRun,
                wordControl,
              });
          const adjusted = await runContentWordAdjustStage({
            context: context as JobContext<unknown>,
            run,
            projectId,
            signature,
            state: writingState,
            leaves,
            taskState: { ...taskState, writing: written },
            writing: written,
            wordAdjust: saved?.wordAdjust ?? null,
            wordControl,
          });
          // 一致性审计（8.10f4）：字数校正结束之后，必做。
          const audited = await runContentConsistencyStage({
            context: context as JobContext<unknown>,
            run,
            projectId,
            signature,
            state: writingState,
            leaves,
            taskState: { ...taskState, writing: adjusted.writing, wordAdjust: adjusted.wordAdjust },
            writing: adjusted.writing,
            consistency: saved?.consistency ?? null,
            wordControl,
          });
          // 去表格（8.10e5b）：审计结束之后（与桌面版 finishConsistency 相同）。
          const cleaned = await runContentTableCleanupStage({
            context: context as JobContext<unknown>,
            run,
            projectId,
            signature,
            state: writingState,
            leaves,
            taskState: { ...taskState, writing: audited.writing, wordAdjust: adjusted.wordAdjust, consistency: audited.consistency },
            writing: audited.writing,
            tableCleanup: saved?.tableCleanup ?? null,
            wordControl,
          });
          // 格式自检（8.10h4）：去表格结束之后，生成配置打开时（与桌面版 finishLayout 相同：没有检测入口时直接完成）。
          if (layoutCheck) {
            await runContentLayoutStage({
              context: context as JobContext<unknown>,
              run,
              projectId,
              signature,
              state: writingState,
              leaves,
              taskState: { ...taskState, writing: cleaned.writing, wordAdjust: adjusted.wordAdjust, consistency: audited.consistency, tableCleanup: cleaned.tableCleanup },
              writing: cleaned.writing,
              tableCleanup: cleaned.tableCleanup,
              layout: saved?.layout ?? null,
              wordControl,
            });
          }
        },
        continueFrom ? { continueFrom, ...(retryFrom ? { retainStages: true } : {}) } : undefined,
      );
      // 小节 Word 转换（8.10g3）：沙箱已关闭；检查点带上去表格（或格式自检）结束时保存的 Agent 现场与任务状态（从任务记录读出）。
      const latest = (await readForJob(() => findJob(db, tenant, context.jobId)))?.checkpoint ?? null;
      if (!latest) throw new JobError('TECHNICAL_PLAN_FAILED', CONTENT_CHECKPOINT_INVALID_MESSAGE);
      await convertWord(latest, readContentTaskState(latest.task));
    },
  };
}
