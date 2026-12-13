// 正文生成的去表格阶段（路线图第 8 步 8.10e5b；docs/SERVER_DESIGN.md 第 7.64 节），取代桌面版 contentGenerationAgent.cjs 的
// runContentGenerationAgent 中去表格的部分（finishConsistency 的进入判断、table-cleaning 阶段的提示词、工具限制、提交校验与 continueTask）：
// - 进入（一致性审计结束之后，在同一会话中，与桌面版 finishConsistency 相同；#149 用户决定一致性审计 8.10f 接入之前先接在字数校正之后，
//   8.10f4 起插回审计之后）：生成配置的表格需求不是“不要”时本阶段跳过；否则进入图片保护（已进入时
//   不变，与桌面版 imageProtection.enter(TABLE_CLEANUP_TOOLS) 相同）、建立 remove-section-tables 的状态（createTableCleanupState）；
// - 阶段：提示词 buildTableCleanupPrompt（续跑时要求已发出则只发“继续之前的任务”），只开 remove-section-tables 与 request-termination
//   （桌面版 TABLE_CLEANUP_TOOLS 中的 report-failure，顶层任务即 request-termination），remove-section-tables 在 longTools 中由执行者执行，
//   状态随每条提示词之后的检查点保存（8.10e4 登记）；提交校验在写作阶段的基础上，工具已提交（submission）后加入残留数据表格
//   （collectTableSubmissionIssues，quality；复查后保留表格的小节 remaining_section_ids 豁免），与桌面版 validateContentStageSubmission 相同；
//   提交通过而工具还没有提交（Agent 没有调用工具就结束）时重发阶段提示词（与桌面版 continueTask 相同）；
// - 完成：completeTableCleanup，写 tableCleanupCompletedLog（桌面版 onTableCleanupProgress），以提交校验读到的内容整体重新入库
//   （resaveContentWriting，与字数校正相同）；
// - 状态（checkpoint 中任务状态的 tableCleanup）：tool 为 remove-section-tables 的状态（null 表示没有进入去表格），saved 表示本阶段已结束
//   （跳过，或去表格后的正文已入库）。之后的阶段（格式检测 8.10h 等）由任务决定。
//
// 提交问题修复（fix-submission-issues）不在本阶段的工具中（与桌面版 TABLE_CLEANUP_TOOLS 相同），桌面版按去表格状态设置的 preserveDataTables
// 与修复后复查的残留表格只在去表格之后仍开放该工具的阶段起作用；桌面版之后的格式检测同样不开放它，所以不接入（见路线图 8.10e5b 的说明）。
//
// 日志只写阶段、节数与字数，不写正文与模型输出。
import type { AgentPromptTool } from '../agent/entry.ts';
import type { AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import { AgentToolRequestRejection } from '../agent/toolRequests.ts';
import { resolveJobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, type JobContext } from '../jobs/definitions.ts';
import { createContentImageProtection } from './contentImageProtection.ts';
import { normalizeTableRequirement, type ContentWordControl, type LeafContext } from './contentPlanning.ts';
import { createContentImageAssets } from './contentSectionImageRender.ts';
import { contentSubmissionRepair, contentSubmissionReport, type ContentSectionSummary, type ContentSubmissionFile, type ContentSubmissionIssue } from './contentSubmission.ts';
import {
  buildTableCleanupPrompt,
  collectTableSubmissionIssues,
  completeTableCleanup,
  contentSectionFacts,
  createTableCleanupState,
  REMOVE_SECTION_TABLES_TOOL,
  tableCleanupCompletedLog,
  type TableCleanupState,
} from './contentTableCleanup.ts';
import { createRemoveSectionTablesExecutor, parseRemoveSectionTablesState, type RemoveSectionTablesState } from './contentTableCleanupTool.ts';
import { resaveContentWriting } from './contentWordAdjustStage.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';
import { CONTENT_RESULT_FILE } from './contentWriting.ts';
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
export const CONTENT_TABLE_CLEANUP_STAGE = 'table-cleaning';
/** 去表格阶段的序号（基础编排 0、写作 1、字数校正 2、一致性审计 3，与桌面版的顺序相同）。序号只随会话保存，不参与阶段判断。 */
export const CONTENT_TABLE_CLEANUP_STAGE_INDEX = 4;
/** 与桌面版 TABLE_CLEANUP_TOOLS 相同（顶层任务的 report-failure 即 request-termination）。 */
export const CONTENT_TABLE_CLEANUP_TOOLS: readonly AgentPromptTool[] = [REMOVE_SECTION_TABLES_TOOL, 'request-termination'];

/** checkpoint 中去表格阶段的状态（见文件头）。 */
export interface ContentTableCleanupStageState {
  /** remove-section-tables 的状态（cleanup 不为 null）；null 表示没有进入去表格。 */
  readonly tool: RemoveSectionTablesState | null;
  /** 本阶段已结束（跳过，或去表格后的正文已入库）。 */
  readonly saved?: true;
}

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中去表格阶段的状态（没有时为 null；形状不对时任务失败）。 */
export function parseContentTableCleanupStageState(raw: unknown): ContentTableCleanupStageState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw) || Object.keys(raw).some((key) => key !== 'tool' && key !== 'saved')) throw invalidCheckpoint();
  const { tool, saved } = raw;
  if (saved !== undefined && saved !== true) throw invalidCheckpoint();
  // 没有进入去表格时本阶段随即结束（跳过）。
  if (tool === null) {
    if (saved !== true) throw invalidCheckpoint();
    return { tool: null, saved: true };
  }
  let parsed: RemoveSectionTablesState;
  try {
    parsed = parseRemoveSectionTablesState(tool);
  } catch (error) {
    if (error instanceof TypeError) throw invalidCheckpoint();
    throw error;
  }
  if (parsed.cleanup === null) throw invalidCheckpoint();
  // 入库之后才记为已结束，此时去表格已完成。
  if (saved === true && parsed.cleanup.status !== 'completed') throw invalidCheckpoint();
  return { tool: parsed, ...(saved === true ? { saved: true as const } : {}) };
}

export interface ContentTableCleanupStageInput {
  readonly context: JobContext<unknown>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  /** 写作阶段所用的状态（编排已保存之后的；输入签名与 signature 相同）。 */
  readonly state: TechnicalPlanState;
  /** 全部 AI 叶子（目录顺序）。 */
  readonly leaves: readonly LeafContext[];
  /** checkpoint 中任务自己的其他状态（签名、编排目标、本轮目标、写作、字数校正与一致性审计的状态），写检查点时原样带上。 */
  readonly taskState: Record<string, unknown>;
  /** 一致性审计之后的写作状态（saved；图片保护已在字数校正或审计时进入）。 */
  readonly writing: ContentWritingState;
  /** 上次 checkpoint 中去表格阶段的状态（首次进入时为 null）。 */
  readonly tableCleanup: ContentTableCleanupStageState | null;
  readonly wordControl: ContentWordControl;
}

/** 去表格阶段的结果：本阶段的状态与之后的写作状态（进入去表格时图片保护随之进入）。 */
export interface ContentTableCleanupStageResult {
  readonly writing: ContentWritingState;
  readonly tableCleanup: ContentTableCleanupStageState;
}

/** 去表格阶段（见文件头）。本阶段结束（跳过或去表格后的正文已入库）后返回它的状态。 */
export async function runContentTableCleanupStage(input: ContentTableCleanupStageInput): Promise<ContentTableCleanupStageResult> {
  const { context, run, projectId, signature, state, leaves } = input;
  if (input.tableCleanup?.saved) return { writing: input.writing, tableCleanup: input.tableCleanup };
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

  let writing = input.writing;
  const protection = createContentImageProtection(writing.protection, {
    records: await loadImageRecords(run, writing.protection.active, submissionTargets, context.signal),
    persist: (content) => writeImageRecord(run, content, context.signal),
  });
  let tool = input.tableCleanup?.tool ?? null;
  if (!tool) {
    // 首次进入（与桌面版 finishConsistency 相同）：表格需求不是“不要”时跳过（桌面版读材料中的 table_requirement，即同一份生成配置）。
    if (normalizeTableRequirement(state.contentGenerationOptions.tableRequirement) !== 'none') {
      const skipped: ContentTableCleanupStageState = { tool: null, saved: true };
      await run.checkpoint({ ...input.taskState, writing, tableCleanup: skipped }, 90);
      return { writing, tableCleanup: skipped };
    }
    // 先记录图片保护（已进入时不变），去表格期间的提交校验以此比对图片块。记录过大（含图片的表格与图片块合计超过上限）或小节文件过大时
    // 给出的是交给 Agent 的说明；这里不在工具调用中，按任务失败结束（与字数校正相同）。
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
    tool = { cleanup: createTableCleanupState(), attempts: {} };
    await run.checkpoint({ ...input.taskState, writing, tableCleanup: { tool } }, 90);
  }

  let model;
  try {
    model = await resolveJobModel(db, tenant);
  } catch (error) {
    throw jobModelUnavailableError(error) ?? error;
  }
  const executor = createRemoveSectionTablesExecutor({ run, ai: context.ai, model, materials, state: tool });
  const cleanupOf = (): TableCleanupState => executor.state().cleanup!;
  const assets = createContentImageAssets(writing.images);
  const current = (): Record<string, unknown> => ({ ...input.taskState, writing: { ...writing, protection: protection.state() }, tableCleanup: { tool: executor.state() } });
  const checked: { last: { issues: readonly ContentSubmissionIssue[]; files: ReadonlyMap<string, ContentSubmissionFile> } | null } = { last: null };

  let prompt = run.wasPrompted(CONTENT_TABLE_CLEANUP_STAGE) ? CONTINUE_PROMPT : buildTableCleanupPrompt(cleanupOf());
  let sections: readonly ContentSectionSummary[];
  for (;;) {
    const stage = await run.runStage<{ sections: readonly ContentSectionSummary[] }>({
      stage: CONTENT_TABLE_CLEANUP_STAGE,
      stageIndex: CONTENT_TABLE_CLEANUP_STAGE_INDEX,
      prompt,
      tools: CONTENT_TABLE_CLEANUP_TOOLS,
      // 本阶段的工具没有 json-validation（与桌面版相同），不预置 Schema：执行者只在开放 json-validation 时接受 jsonSchemas（entry.ts）。
      outputFile: CONTENT_RESULT_FILE,
      // 与写作阶段相同（桌面版同一次 runTask 的 max_retries 1 + buildRetryPrompt）。
      maxExecutionRetries: 1,
      retryPrompt: () => CONTINUE_PROMPT,
      longTools: { [REMOVE_SECTION_TABLES_TOOL]: executor.execute },
      checkpointAfterPrompt: current,
      validate: async () => {
        const inspected = await inspectWriting(run, submissionTargets, protection, assets, expectedOriginalImages);
        const cleanup = cleanupOf();
        // 与桌面版相同：工具已提交（或已完成）后才检查残留数据表格；复查后保留表格的小节豁免。
        const tables = cleanup.submission || cleanup.status === 'completed'
          ? collectTableSubmissionIssues(
              submissionTargets.map((target, index) => {
                const data = inspected.files.get(target.file)?.data;
                return { section: inspected.sections[index]!, facts: contentSectionFacts(data ? data.toString('utf8') : null) };
              }),
              cleanup.remaining_section_ids,
            )
          : [];
        const issues = [...inspected.issues, ...tables];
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
    // 没有调用工具就结束时重发阶段提示词（与桌面版 continueTask 相同）；工具已提交的结果即本阶段结论，遗留项由工具记录。
    const cleanup = cleanupOf();
    if (cleanup.submission || cleanup.status === 'completed') {
      sections = stage.value.sections;
      break;
    }
    prompt = buildTableCleanupPrompt(cleanup);
  }
  const finished: RemoveSectionTablesState = { ...executor.state(), cleanup: completeTableCleanup(cleanupOf()) };
  await context.log(tableCleanupCompletedLog(finished.cleanup!));

  // 入库：提交校验读到的同一份内容整体替换（与字数校正相同）。
  await resaveContentWriting({ context, projectId, signature, state, writing, targets: submissionTargets, expectedOriginalImages, files: checked.last.files, sections, assets, label: '去表格' });
  const result: ContentTableCleanupStageState = { tool: finished, saved: true };
  const after: ContentWritingState = { ...writing, protection: protection.state() };
  await run.checkpoint({ ...input.taskState, writing: after, tableCleanup: result }, 92);
  return { writing: after, tableCleanup: result };
}
