// 正文生成的一致性审计阶段（路线图第 8 步 8.10f4；docs/SERVER_DESIGN.md 第 7.68 节），取代桌面版 contentGenerationAgent.cjs 的
// runContentGenerationAgent 中一致性审计的部分（startAudit、extractLedger、auditing 阶段的提示词、工具限制、提交校验与 continueTask 的审计
// 分支）与 contentGenerationTask.cjs 中审计完成时的任务日志（onConsistencyProgress）：
// - 进入（字数校正结束之后，在同一会话中；与桌面版相同，一致性审计是必做阶段，不跳过）：进入图片保护（已进入时不变，与桌面版
//   imageProtection.enter(CONSISTENCY_TOOLS) 相同）、建立审计状态（createConsistencyState，status 为 extracting）并保存检查点；
// - 台账提取与上下文压缩并行（桌面版 compact_before_prompt + await_before_prompt）：审计状态为 extracting（首次进入，或进入后台账提取完成之前
//   暂停 / 失败）且本阶段的要求还没有发出时，先启动台账提取（createConsistencyLedgerChecker 的 extract，checkChanges 为 true），同时做一次
//   可选的交接压缩（桌面版 compactionInstructions('一致性审计')）；压缩失败时等台账提取结束后再补做一次，仍失败按原上下文继续（登记留在
//   检查点中，续跑时执行者在要求发出前补做）。比对修复中续跑（status 为 running）时与桌面版相同，先补齐缺失小节的核对（checkChanges 为
//   false，不压缩）。台账提取的进度经 recordExtractionProgress 记入状态；有核对失败的小节时写 consistencyLedgerFailureLog；之后
//   startConsistencyRepair 并保存检查点（计数随之保存，续跑时据此重算步骤键）。审计范围中的小节文件不存在或过大
//   （ConsistencySectionUnreadableError）时按任务失败结束；
// - 阶段：阶段名 auditing（序号 3），提示词 buildConsistencyPrompt（incremental 为审计范围中有参考小节；要求已发出时只发“继续之前的任务”），
//   工具为桌面版 CONSISTENCY_TOOLS（report-failure 即 request-termination）；四个审计工具与 fix-submission-issues 在 longTools 中由执行者执行，
//   repair-sections 与 fix-submission-issues 共用同一个编辑状态（createContentSectionEditActivity）；审计状态由各工具经 get / save 读写，随每条
//   提示词之后的检查点保存（与其他长时工具的状态相同：暂停或失败时工作区与会话回到上一个检查点，状态随之回退，三者保持一致）；
// - 提交校验：写作阶段的检查之外，加入 collectConsistencySubmissionIssues（结论已提交时，派发后仍未修复成功、尚无核对结果且未自行核对的
//   小节为 quality 问题；审计范围按当前工作区确认，台账取受保护文件的登记原件），与桌面版 validateContentStageSubmission 相同；
// - 提交通过而结论还没有提交时只发“继续之前的任务”（桌面版 next('auditing', CONTINUE_PROMPT)）；结论已提交时 completeConsistencyAudit
//   （remaining_issues 另加按次数放行的问题，桌面版 accepted_issues），写 consistencyCompletedLog，以提交校验读到的内容整体重新入库
//   （resaveContentWriting，同字数校正与去表格）；
// - 状态（checkpoint 中任务状态的 consistency）：audit 为审计状态，ledger 为台账提取与重新核对的计数，saved 表示本阶段已结束（审计后的
//   正文已入库）。之后按表格需求进入去表格（contentTableCleanupStage.ts，与桌面版 finishConsistency 相同）。
//
// 与桌面版的差异：
// 1. 结论提交后再调用 repair-sections：桌面版在审计状态不是 running 时（结论接受之后的“一致性审计已经结束”提示词）以“一致性审计结论已经
//    提交……”拒绝；Web 版结论接受后同一执行中随即入库、进入后续阶段，不会以 completed 状态发出提示词，repair-sections 在状态不是 running
//    时按 CONSISTENCY_NOT_RUNNING_MESSAGE 交回 Agent（8.10f3）。
// 2. 入库与进度：同字数校正（8.10e5a 差异第 1、3 项）——审计结束后整体重新入库一次；桌面版的 onConsistencyProgress 分步进度与运行进度的
//    phase: 'auditing' 不移植（Web 版按检查点判断能否重试），任务进度在进入与台账提取后为 89、完成时为 90。
// 3. 台账提取中暂停后续跑：桌面版登记了待补压缩，续跑时先补做压缩、再补齐台账；Web 版的压缩与台账提取都在进入的检查点之后，续跑时
//    status 仍为 extracting，重新并行执行两者（压缩在暂停前已完成时会再压缩一次，结果相同）。
//
// 日志只写阶段、节数与遗留问题的说明（Agent 提交的结论原文，与桌面版相同），不写正文与模型输出。
import type { AgentPromptTool } from '../agent/entry.ts';
import type { AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import { AgentToolRequestRejection } from '../agent/toolRequests.ts';
import { resolveJobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, type JobContext } from '../jobs/definitions.ts';
import {
  buildConsistencyPrompt,
  collectConsistencySubmissionIssues,
  COMPLETE_CONSISTENCY_ROUND_TOOL,
  completeConsistencyAudit,
  CONSISTENCY_LEDGER_JSON,
  CONSISTENCY_TOOLS,
  consistencyCompletedLog,
  consistencyLedgerFailureLog,
  createConsistencyState,
  parseConsistencyLedger,
  parseConsistencyState,
  RECHECK_SECTIONS_TOOL,
  recordExtractionProgress,
  REPAIR_SECTIONS_TOOL,
  SEARCH_SECTIONS_TOOL,
  startConsistencyRepair,
  type ConsistencyLedger,
  type ConsistencyOutlineItem,
  type ConsistencyState,
} from './contentConsistency.ts';
import {
  ConsistencySectionUnreadableError,
  createConsistencyLedgerChecker,
  createRecheckSectionsExecutor,
  parseConsistencyLedgerCounters,
  type ConsistencyExtractionOutcome,
  type ConsistencyLedgerChecker,
  type ConsistencyLedgerCounters,
  type ConsistencyLedgerMaterials,
} from './contentConsistencyLedger.ts';
import {
  createCompleteConsistencyRoundExecutor,
  createRepairSectionsExecutor,
  createSearchSectionsExecutor,
  readConsistencyScope,
  type ConsistencyStateAccess,
} from './contentConsistencyTools.ts';
import { createContentImageProtection } from './contentImageProtection.ts';
import type { ContentWordControl, LeafContext } from './contentPlanning.ts';
import { createContentSectionEditActivity } from './contentSectionEditing.ts';
import { createContentImageAssets } from './contentSectionImageRender.ts';
import type { ContentWritingTarget } from './contentSectionWriting.ts';
import { contentSubmissionRepair, contentSubmissionReport, type ContentSectionSummary, type ContentSubmissionFile, type ContentSubmissionIssue } from './contentSubmission.ts';
import { createSubmissionFixExecutor, SUBMISSION_FIX_TOOL } from './contentSubmissionFix.ts';
import { resaveContentWriting } from './contentWordAdjustStage.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';
import { CONTENT_RESULT_FILE, CONTENT_WRITING_INPUT_FILES, type ContentWritingFile } from './contentWriting.ts';
import {
  CONTINUE_PROMPT,
  inspectWriting,
  loadImageRecords,
  prepareContentWritingMaterials,
  writeContentWritingInputs,
  writeImageRecord,
  type ContentWritingState,
} from './contentWritingStage.ts';
import type { TechnicalPlanState } from './store.ts';

/** 与桌面版的阶段名相同。 */
export const CONTENT_CONSISTENCY_STAGE = 'auditing';
/** 一致性审计阶段的序号（基础编排 0、写作 1、字数校正 2、去表格 4，与桌面版的最终顺序相同）。序号只随会话保存，不参与阶段判断。 */
export const CONTENT_CONSISTENCY_STAGE_INDEX = 3;
/** 与桌面版 CONSISTENCY_TOOLS 相同（顶层任务的 report-failure 即 request-termination）。 */
export const CONTENT_CONSISTENCY_TOOLS: readonly AgentPromptTool[] = Object.freeze(
  CONSISTENCY_TOOLS.map((tool) => (tool === 'report-failure' ? 'request-termination' : tool)) as AgentPromptTool[],
);
/** 进入审计前的交接压缩指令（与桌面版 compactionInstructions('一致性审计') 逐字相同）。 */
export const CONSISTENCY_COMPACTION_INSTRUCTIONS =
  '请用简体中文总结，供下一阶段「一致性审计」继续使用。保留：本轮目标小节范围及正文、图片文件的位置约定；各阶段已完成情况和程序反馈的结论；已确定的统一事实口径；尚未解决的问题、失败或待重试的小节及原因。正文、图片和台账以工作区文件为准，不在摘要中摘录正文、HTML 或台账原文，也不复述已结束阶段的操作细节。';
/** 进入与台账提取之后的任务进度、完成时的任务进度（字数校正结束为 88，去表格进入为 90）。 */
const PROGRESS_AUDITING = 89;
const PROGRESS_AUDITED = 90;

/** checkpoint 中一致性审计阶段的状态（见文件头）。 */
export interface ContentConsistencyStageState {
  readonly audit: ConsistencyState;
  readonly ledger: ConsistencyLedgerCounters;
  /** 本阶段已结束（审计后的正文已入库）。 */
  readonly saved?: true;
}

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中一致性审计阶段的状态（没有时为 null；形状不对时任务失败）。 */
export function parseContentConsistencyStageState(raw: unknown): ContentConsistencyStageState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw) || Object.keys(raw).some((key) => key !== 'audit' && key !== 'ledger' && key !== 'saved')) throw invalidCheckpoint();
  const { saved } = raw;
  if (saved !== undefined && saved !== true) throw invalidCheckpoint();
  let audit: ConsistencyState | null;
  let ledger: ConsistencyLedgerCounters;
  try {
    audit = parseConsistencyState(raw.audit);
    ledger = parseConsistencyLedgerCounters(raw.ledger);
  } catch (error) {
    if (error instanceof TypeError) throw invalidCheckpoint();
    throw error;
  }
  if (!audit) throw invalidCheckpoint();
  // 审计结束（completed）与入库在同一次执行中先后完成，只有入库之后的检查点记下 completed。
  if ((audit.status === 'completed') !== (saved === true)) throw invalidCheckpoint();
  return { audit, ledger, ...(saved === true ? { saved: true as const } : {}) };
}

/**
 * 审计范围的输入（与写作材料相同的服务端生成的内容，不读工作区中可能被改动的副本）：本轮目标、正文编排决策.json 的 completed_sections、
 * 正文完整目录.json 的目录与全局事实设定。
 */
export function contentConsistencyMaterials(files: readonly ContentWritingFile[], targets: readonly ContentWritingTarget[], facts: string): ConsistencyLedgerMaterials {
  const read = (path: string): unknown => {
    const file = files.find((item) => item.path === path);
    if (!file) throw new TypeError(`写作材料缺少 ${path}`);
    return JSON.parse(file.content) as unknown;
  };
  const decisions = read(CONTENT_WRITING_INPUT_FILES.decisions) as { completed_sections: readonly ContentWritingTarget[] };
  const outline = read(CONTENT_WRITING_INPUT_FILES.outline) as { outline: readonly ConsistencyOutlineItem[] };
  return { targets, completedSections: decisions.completed_sections, outline: outline.outline, facts };
}

export interface ContentConsistencyStageInput {
  readonly context: JobContext<unknown>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  /** 写作阶段所用的状态（编排已保存之后的；输入签名与 signature 相同）。 */
  readonly state: TechnicalPlanState;
  /** 全部 AI 叶子（目录顺序）。 */
  readonly leaves: readonly LeafContext[];
  /** checkpoint 中任务自己的其他状态（签名、编排目标、本轮目标、写作与字数校正的状态），写检查点时原样带上。 */
  readonly taskState: Record<string, unknown>;
  /** 字数校正之后的写作状态（saved；图片保护可能已在字数校正时进入）。 */
  readonly writing: ContentWritingState;
  /** 上次 checkpoint 中一致性审计阶段的状态（首次进入时为 null）。 */
  readonly consistency: ContentConsistencyStageState | null;
  readonly wordControl: ContentWordControl;
}

/** 一致性审计阶段的结果：本阶段的状态与之后的写作状态（进入审计时图片保护随之进入）。 */
export interface ContentConsistencyStageResult {
  readonly writing: ContentWritingState;
  readonly consistency: ContentConsistencyStageState;
}

/** 一致性审计阶段（见文件头）。本阶段结束（审计后的正文已入库）后返回它的状态。 */
export async function runContentConsistencyStage(input: ContentConsistencyStageInput): Promise<ContentConsistencyStageResult> {
  const { context, run, projectId, signature, state, leaves } = input;
  if (input.consistency?.saved) return { writing: input.writing, consistency: input.consistency };
  const { db, tenant } = context;
  const { files, materials, submissionTargets, expectedOriginalImages } = await prepareContentWritingMaterials({
    context,
    projectId,
    state,
    leaves,
    targetIds: input.writing.targetIds,
    existingTotalWords: input.writing.existingTotalWords,
    wordControl: input.wordControl,
  });
  // 续跑时材料在快照中；原件不可用（快照中的副本被改动）时按同一输入重新放入。
  if (run.unavailableProtectedFiles.some((path) => files.some((file) => file.path === path))) await writeContentWritingInputs(run, files, context.signal);
  const consistencyMaterials = contentConsistencyMaterials(files, materials.decisions.targets, materials.facts);

  let writing = input.writing;
  const protection = createContentImageProtection(writing.protection, {
    records: await loadImageRecords(run, writing.protection.active, submissionTargets, context.signal),
    persist: (content) => writeImageRecord(run, content, context.signal),
  });
  let audit = input.consistency?.audit ?? null;
  let model;
  try {
    model = await resolveJobModel(db, tenant);
  } catch (error) {
    throw jobModelUnavailableError(error) ?? error;
  }
  const checker = createConsistencyLedgerChecker({ run, ai: context.ai, model, materials: consistencyMaterials, counters: input.consistency?.ledger ?? { checks: {}, warmups: 0 } });
  const current = (): Record<string, unknown> => ({
    ...input.taskState,
    writing: { ...writing, protection: protection.state() },
    consistency: { audit: audit!, ledger: checker.counters() } satisfies ContentConsistencyStageState,
  });

  if (!audit) {
    // 首次进入（与桌面版 startAudit 相同）：先记录图片保护（已进入时不变），审计期间的提交校验以此比对图片块。记录过大（含图片的表格与
    // 图片块合计超过上限）或小节文件过大时给出的是交给 Agent 的说明；这里不在工具调用中，按任务失败结束（与字数校正、去表格相同）。
    try {
      const sections = await readSectionHtml(run, submissionTargets.map((target) => target.file));
      await protection.enter(new Map(submissionTargets.flatMap((target) => {
        const html = sections.get(target.file);
        return typeof html === 'string' ? [[target.file, html] as const] : [];
      })));
    } catch (error) {
      if (error instanceof AgentToolRequestRejection) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', error.message, { cause: error });
      throw error;
    }
    writing = { ...writing, protection: protection.state() };
    audit = createConsistencyState();
    await run.checkpoint(current(), PROGRESS_AUDITING);
  }

  // 台账提取（核对阶段与比对修复中续跑都先补齐台账，与桌面版相同）；进入后要求还没有发出时与交接压缩并行。
  const outcome = audit.status === 'extracting' && !run.wasPrompted(CONTENT_CONSISTENCY_STAGE)
    ? await extractWithCompaction(run, checker, () => audit!, (next) => { audit = next; }, context.signal)
    : await extract(checker, audit, (next) => { audit = next; }, context.signal);
  if (outcome.failed > 0) await context.log(consistencyLedgerFailureLog(outcome.failed));
  if (audit.status !== 'running' || !outcome.unchanged) {
    audit = startConsistencyRepair(audit);
    await run.checkpoint(current(), PROGRESS_AUDITING);
  }

  const assets = createContentImageAssets(writing.images);
  const activity = createContentSectionEditActivity();
  const access: ConsistencyStateAccess = {
    get: () => audit,
    save: (next) => {
      audit = next;
    },
  };
  const checked: { last: { issues: readonly ContentSubmissionIssue[]; files: ReadonlyMap<string, ContentSubmissionFile> } | null } = { last: null };
  let prompt = run.wasPrompted(CONTENT_CONSISTENCY_STAGE)
    ? CONTINUE_PROMPT
    : buildConsistencyPrompt(audit, { hasKnowledgeBase: state.referenceKnowledgeDocumentIds.length > 0, incremental: outcome.scope.references.length > 0 });
  let accepted: { sections: readonly ContentSectionSummary[]; messages: readonly string[] };
  for (;;) {
    const stage = await run.runStage<{ sections: readonly ContentSectionSummary[] }>({
      stage: CONTENT_CONSISTENCY_STAGE,
      stageIndex: CONTENT_CONSISTENCY_STAGE_INDEX,
      prompt,
      tools: CONTENT_CONSISTENCY_TOOLS,
      // 本阶段的工具没有 json-validation（与桌面版相同），不预置 Schema：执行者只在开放 json-validation 时接受 jsonSchemas（entry.ts）。
      outputFile: CONTENT_RESULT_FILE,
      // 与写作阶段相同（桌面版同一次 runTask 的 max_retries 1 + buildRetryPrompt）。
      maxExecutionRetries: 1,
      retryPrompt: () => CONTINUE_PROMPT,
      longTools: {
        [SEARCH_SECTIONS_TOOL]: createSearchSectionsExecutor({ run, materials: consistencyMaterials }),
        [RECHECK_SECTIONS_TOOL]: createRecheckSectionsExecutor({ checker, consistency: () => audit }),
        [REPAIR_SECTIONS_TOOL]: createRepairSectionsExecutor({
          run,
          materials: { ...consistencyMaterials, rules: materials.rules, factsRequirements: materials.decisions.global_facts_requirements },
          activity,
          consistency: access,
        }),
        [COMPLETE_CONSISTENCY_ROUND_TOOL]: createCompleteConsistencyRoundExecutor({ activity, consistency: access }),
        [SUBMISSION_FIX_TOOL]: createSubmissionFixExecutor({ run, materials, activity, protection }),
      },
      checkpointAfterPrompt: current,
      validate: async () => {
        const inspected = await inspectWriting(run, submissionTargets, protection, assets, expectedOriginalImages);
        // 与桌面版相同：结论已提交时检查修复与核对是否都已完成（审计范围按当前工作区确认，台账取登记的原件）。
        const scope = audit!.submission ? await readConsistencyScope(run, consistencyMaterials) : null;
        const issues = [...inspected.issues, ...(scope ? collectConsistencySubmissionIssues(audit!, scope.sections, storedLedger(run)) : [])];
        checked.last = { issues, files: inspected.files };
        return contentSubmissionReport({ sections: inspected.sections, issues });
      },
      repairPrompt: async ({ mode }) => {
        const repair = contentSubmissionRepair(checked.last?.issues ?? [], { mode, protectionActive: protection.active });
        if (repair.issuesFile) await run.writeFiles([{ path: repair.issuesFile.path, data: Buffer.from(repair.issuesFile.content, 'utf8') }]);
        return repair.prompt;
      },
    });
    if (!stage.value || !checked.last) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文结果不可用');
    if (context.signal.aborted) throw new JobInterruptedError();
    // 结论还没有提交时只发“继续之前的任务”（与桌面版 continueTask 相同）；已提交的结论经提交校验接受即审计结论。
    if (audit.submission) {
      accepted = { sections: stage.value.sections, messages: stage.acceptedIssues.map((issue) => issue.message) };
      break;
    }
    prompt = CONTINUE_PROMPT;
  }
  audit = completeConsistencyAudit(audit, accepted.messages);
  await context.log(consistencyCompletedLog(audit));

  // 入库：提交校验读到的同一份内容整体替换（与字数校正、去表格相同）。
  await resaveContentWriting({ context, projectId, signature, state, writing, targets: submissionTargets, expectedOriginalImages, files: checked.last.files, sections: accepted.sections, assets, label: '一致性审计' });
  const result: ContentConsistencyStageState = { audit, ledger: checker.counters(), saved: true };
  const after: ContentWritingState = { ...writing, protection: protection.state() };
  await run.checkpoint({ ...input.taskState, writing: after, consistency: result }, PROGRESS_AUDITED);
  return { writing: after, consistency: result };
}

/** 已保存的台账（受保护文件的登记原件；没有登记时为 null）。 */
function storedLedger(run: Pick<AgentRun, 'baseline'>): ConsistencyLedger | null {
  const original = run.baseline.original(CONSISTENCY_LEDGER_JSON);
  return original === null ? null : parseConsistencyLedger(JSON.parse(original.toString('utf8')) as unknown);
}

/** 台账提取（checkChanges 为审计状态不是 running）；进度记入状态，审计范围中的小节不可读时按任务失败结束。 */
async function extract(
  checker: ConsistencyLedgerChecker,
  audit: ConsistencyState,
  update: (next: ConsistencyState) => void,
  signal: AbortSignal,
): Promise<ConsistencyExtractionOutcome> {
  let latest = audit;
  try {
    return await checker.extract({
      checkChanges: audit.status !== 'running',
      signal,
      onProgress: (completed, total) => {
        latest = recordExtractionProgress(latest, completed, total);
        update(latest);
      },
    });
  } catch (error) {
    if (error instanceof ConsistencySectionUnreadableError) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', error.message, { cause: error });
    throw error;
  }
}

/**
 * 台账提取与交接压缩并行（桌面版 compact_before_prompt + await_before_prompt）：可选压缩失败时等台账提取结束后再补做一次；压缩本身失败
 * （时限、中断、沙箱失败等）时中止台账提取、等它结束后抛出压缩的错误；台账提取失败时等压缩结束后抛出台账提取的错误。
 */
async function extractWithCompaction(
  run: AgentRun,
  checker: ConsistencyLedgerChecker,
  audit: () => ConsistencyState,
  update: (next: ConsistencyState) => void,
  signal: AbortSignal,
): Promise<ConsistencyExtractionOutcome> {
  const stop = new AbortController();
  const extraction = extract(checker, audit(), update, AbortSignal.any([signal, stop.signal]));
  extraction.catch(() => {});
  const compaction = { stage: CONTENT_CONSISTENCY_STAGE, instructions: CONSISTENCY_COMPACTION_INSTRUCTIONS, optional: true };
  try {
    await run.compact(compaction);
  } catch (error) {
    stop.abort();
    await extraction.catch(() => {});
    throw error;
  }
  const outcome = await extraction;
  // 与台账提取并行的压缩可能被它的批量请求挤占而失败，台账提取结束后在发出阶段要求前补做一次（与桌面版相同）；仍失败按原上下文继续。
  if (run.compactionPending?.stage === CONTENT_CONSISTENCY_STAGE) await run.compact(compaction);
  return outcome;
}
