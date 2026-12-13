// 正文生成的字数校正阶段（路线图第 8 步 8.10e5a；docs/SERVER_DESIGN.md 第 7.63 节），取代桌面版 contentGenerationAgent.cjs 的
// runContentGenerationAgent 中字数校正的部分（写作阶段 continueTask 的进入判断、word-adjusting 阶段的提示词、工具限制与 continueTask）：
// - 进入（写作阶段的正文入库之后，在同一会话中）：按生成配置的“字数修复”（wordCountRepair）决定是否按 planWordAdjustment 分配；
//   写一条 wordAdjustEntryLog（与桌面版写作阶段结束时的消息相同）；有可调整的小节时进入图片保护（已进入时不变）、建立
//   adjust-word-count 的状态，否则本阶段跳过；
// - 阶段：提示词 buildWordAdjustPrompt（续跑时要求已发出则只发“继续之前的任务”），只开 adjust-word-count 与 request-termination
//   （桌面版 WORD_ADJUST_TOOLS 中的 report-failure，顶层任务即 request-termination），adjust-word-count 在 longTools 中由执行者执行，
//   状态随每条提示词之后的检查点保存（8.10e2 登记）；提交校验与写作阶段相同（inspectWriting：结果清单、各节、图片保护的图片块、配图产物）；
//   提交通过而字数校正还没有完成（Agent 没有调用工具就结束）时重发阶段提示词（与桌面版 continueTask 相同）；
// - 完成：写 wordAdjustCompletedLog（桌面版 onWordAdjustProgress），各目标小节以提交校验读到的内容整体重新入库（saveContentWritingResult，
//   带输入签名；配图引用换成图片产物 id，作废范围与写作阶段相同），运行进度写入各节字数；
// - 状态（checkpoint 中任务状态的 wordAdjust）：tool 为 adjust-word-count 的状态（null 表示没有进入字数校正），saved 表示本阶段已结束
//   （跳过，或校正后的正文已入库）。之后的阶段（一致性审计 8.10f、去表格 8.10e5b 等）由任务决定。
//
// 日志只写阶段、节数与字数，不写正文与模型输出。
import type { AgentPromptTool } from '../agent/entry.ts';
import type { AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import { AgentToolRequestRejection } from '../agent/toolRequests.ts';
import { AppError } from '../errors.ts';
import { resolveJobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError, type JobContext } from '../jobs/definitions.ts';
import { bindContentImageArtifacts } from './contentImageArtifacts.ts';
import { assertOriginalImages } from './originalImageCopies.ts';
import { createContentImageProtection } from './contentImageProtection.ts';
import type { ContentWordControl, LeafContext } from './contentPlanning.ts';
import { createContentImageAssets, type ContentImageAssets } from './contentSectionImageRender.ts';
import {
  contentSubmissionRepair,
  contentSubmissionReport,
  type ContentSectionSummary,
  type ContentSubmissionFile,
  type ContentSubmissionIssue,
  type ContentSubmissionTarget,
} from './contentSubmission.ts';
import {
  ADJUST_WORD_COUNT_TOOL,
  buildWordAdjustPrompt,
  createWordAdjustState,
  planWordAdjustment,
  sectionWordCount,
  wordAdjustCompletedLog,
  wordAdjustEntryLog,
} from './contentWordAdjust.ts';
import { createAdjustWordCountExecutor, parseAdjustWordCountState, readSectionHtml, type AdjustWordCountState } from './contentWordAdjustTool.ts';
import { CONTENT_RESULT_FILE } from './contentWriting.ts';
import {
  CONTINUE_PROMPT,
  contentRuntimeAfterWriting,
  inspectWriting,
  loadImageRecords,
  prepareContentWritingMaterials,
  writeContentWritingInputs,
  writeImageRecord,
  type ContentWritingState,
} from './contentWritingStage.ts';
import { SectionBodyRejectedError } from './sectionBodies.ts';
import { saveContentWritingResult, type TechnicalPlanState } from './store.ts';

/** 与桌面版的阶段名相同。 */
export const CONTENT_WORD_ADJUST_STAGE = 'word-adjusting';
/** 字数校正阶段的序号（基础编排为 0，写作为 1）。 */
export const CONTENT_WORD_ADJUST_STAGE_INDEX = 2;
/** 与桌面版 WORD_ADJUST_TOOLS 相同（顶层任务的 report-failure 即 request-termination）。 */
export const CONTENT_WORD_ADJUST_TOOLS: readonly AgentPromptTool[] = [ADJUST_WORD_COUNT_TOOL, 'request-termination'];

/** checkpoint 中字数校正阶段的状态（见文件头）。 */
export interface ContentWordAdjustStageState {
  /** adjust-word-count 的状态（adjust 不为 null）；null 表示没有进入字数校正。 */
  readonly tool: AdjustWordCountState | null;
  /** 本阶段已结束（跳过，或校正后的正文已入库）。 */
  readonly saved?: true;
}

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中字数校正阶段的状态（没有时为 null；形状不对时任务失败）。 */
export function parseContentWordAdjustStageState(raw: unknown): ContentWordAdjustStageState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw) || Object.keys(raw).some((key) => key !== 'tool' && key !== 'saved')) throw invalidCheckpoint();
  const { tool, saved } = raw;
  if (saved !== undefined && saved !== true) throw invalidCheckpoint();
  // 没有进入字数校正时本阶段随即结束（跳过）。
  if (tool === null) {
    if (saved !== true) throw invalidCheckpoint();
    return { tool: null, saved: true };
  }
  let parsed: AdjustWordCountState;
  try {
    parsed = parseAdjustWordCountState(tool);
  } catch (error) {
    if (error instanceof TypeError) throw invalidCheckpoint();
    throw error;
  }
  if (parsed.adjust === null) throw invalidCheckpoint();
  return { tool: parsed, ...(saved === true ? { saved: true as const } : {}) };
}

export interface ContentWordAdjustStageInput {
  readonly context: JobContext<unknown>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  /** 写作阶段所用的状态（编排已保存之后的；输入签名与 signature 相同）。 */
  readonly state: TechnicalPlanState;
  /** 全部 AI 叶子（目录顺序）。 */
  readonly leaves: readonly LeafContext[];
  /** checkpoint 中任务自己的其他状态（签名、编排目标、本轮目标与入库后的写作状态），写检查点时原样带上。 */
  readonly taskState: Record<string, unknown>;
  /** 入库后的写作状态（saved）。 */
  readonly writing: ContentWritingState;
  /** 上次 checkpoint 中字数校正阶段的状态（首次进入时为 null）。 */
  readonly wordAdjust: ContentWordAdjustStageState | null;
  readonly wordControl: ContentWordControl;
}

/** 字数校正阶段的结果：本阶段的状态与之后的写作状态（进入字数校正时图片保护随之进入）。 */
export interface ContentWordAdjustStageResult {
  readonly writing: ContentWritingState;
  readonly wordAdjust: ContentWordAdjustStageState;
}

/** 字数校正阶段（见文件头）。本阶段结束（跳过或校正后的正文已入库）后返回它的状态。 */
export async function runContentWordAdjustStage(input: ContentWordAdjustStageInput): Promise<ContentWordAdjustStageResult> {
  const { context, run, projectId, signature, state, leaves } = input;
  if (input.wordAdjust?.saved) return { writing: input.writing, wordAdjust: input.wordAdjust };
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
  let tool = input.wordAdjust?.tool ?? null;
  if (!tool) {
    // 首次进入（与桌面版写作阶段 continueTask 的结尾相同）：按“字数修复”决定是否分配，写进入日志。
    const control = materials.decisions.word_control;
    const sections = await readSectionHtml(run, submissionTargets.map((target) => target.file));
    const enabled = state.contentGenerationOptions.wordCountRepair;
    const targets = materials.decisions.targets;
    const plan = enabled ? planWordAdjustment(targets, sections, control) : null;
    const totalWords = sectionWordCount(targets, sections, control).total_words;
    await context.log(wordAdjustEntryLog({ targets, totalWords, enabled, plan }));
    if (!plan?.jobs.length) {
      const skipped: ContentWordAdjustStageState = { tool: null, saved: true };
      await run.checkpoint({ ...input.taskState, writing, wordAdjust: skipped }, 86);
      return { writing, wordAdjust: skipped };
    }
    // 先记录图片保护（已进入时不变），字数校正以此比对图片块（与桌面版 imageProtection.enter(WORD_ADJUST_TOOLS) 相同）。
    // 记录过大（含图片的表格与图片块合计超过上限）时 enter 给出的是交给 Agent 的说明；这里不在工具调用中，按任务失败结束。
    try {
      await protection.enter(new Map(submissionTargets.flatMap((target) => {
        const html = sections.get(target.file);
        return typeof html === 'string' ? [[target.file, html] as const] : [];
      })));
    } catch (error) {
      if (error instanceof AgentToolRequestRejection) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', error.message, { cause: error });
      throw error;
    }
    writing = { ...writing, protection: protection.state() };
    tool = { adjust: createWordAdjustState(plan), attempts: {}, warmups: 0 };
    await run.checkpoint({ ...input.taskState, writing, wordAdjust: { tool } }, 86);
  }

  let model;
  try {
    model = await resolveJobModel(db, tenant);
  } catch (error) {
    throw jobModelUnavailableError(error) ?? error;
  }
  const executor = createAdjustWordCountExecutor({ run, ai: context.ai, model, materials, state: tool });
  const assets = createContentImageAssets(writing.images);
  const current = (): Record<string, unknown> => ({ ...input.taskState, writing: { ...writing, protection: protection.state() }, wordAdjust: { tool: executor.state() } });
  const checked: { last: { issues: readonly ContentSubmissionIssue[]; files: ReadonlyMap<string, ContentSubmissionFile> } | null } = { last: null };

  let prompt = run.wasPrompted(CONTENT_WORD_ADJUST_STAGE) ? CONTINUE_PROMPT : buildWordAdjustPrompt(executor.state().adjust!);
  let sections: readonly ContentSectionSummary[];
  for (;;) {
    const stage = await run.runStage<{ sections: readonly ContentSectionSummary[] }>({
      stage: CONTENT_WORD_ADJUST_STAGE,
      stageIndex: CONTENT_WORD_ADJUST_STAGE_INDEX,
      prompt,
      tools: CONTENT_WORD_ADJUST_TOOLS,
      // 本阶段的工具没有 json-validation（与桌面版相同），不预置 Schema：执行者只在开放 json-validation 时接受 jsonSchemas（entry.ts）。
      outputFile: CONTENT_RESULT_FILE,
      // 与写作阶段相同（桌面版同一次 runTask 的 max_retries 1 + buildRetryPrompt）。
      maxExecutionRetries: 1,
      retryPrompt: () => CONTINUE_PROMPT,
      longTools: { [ADJUST_WORD_COUNT_TOOL]: executor.execute },
      checkpointAfterPrompt: current,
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
    if (!stage.value || !checked.last) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文结果不可用');
    if (context.signal.aborted) throw new JobInterruptedError();
    // 没有调用工具就结束时重发阶段提示词（与桌面版 continueTask 相同）；工具已完成即本阶段结论。
    if (executor.state().adjust!.status === 'completed') {
      sections = stage.value.sections;
      break;
    }
    prompt = buildWordAdjustPrompt(executor.state().adjust!);
  }
  const finished = executor.state();
  await context.log(wordAdjustCompletedLog(finished.adjust!));

  // 入库：提交校验读到的同一份内容整体替换（与写作阶段相同）。
  await resaveContentWriting({ context, projectId, signature, state, writing, targets: submissionTargets, expectedOriginalImages, files: checked.last.files, sections, assets, label: '字数校正' });
  const result: ContentWordAdjustStageState = { tool: finished, saved: true };
  const after: ContentWritingState = { ...writing, protection: protection.state() };
  await run.checkpoint({ ...input.taskState, writing: after, wordAdjust: result }, 88);
  return { writing: after, wordAdjust: result };
}

/**
 * 阶段结束后的整体重新入库（字数校正 8.10e5a、去表格 8.10e5b 共用）：各目标小节以提交校验读到的同一份内容替换（saveContentWritingResult，
 * 带输入签名；配图引用换成图片产物 id，作废范围与写作阶段相同），运行进度写入各节字数；之后写一条“<label>后的正文已保存”日志。
 */
export async function resaveContentWriting(input: {
  readonly context: JobContext<unknown>;
  readonly projectId: string;
  readonly signature: string;
  readonly state: TechnicalPlanState;
  readonly writing: ContentWritingState;
  readonly targets: readonly ContentSubmissionTarget[];
  /** 提交校验读到的文件（通过时各目标小节都在其中且已读出）。 */
  readonly files: ReadonlyMap<string, ContentSubmissionFile>;
  readonly sections: readonly ContentSectionSummary[];
  readonly assets: Pick<ContentImageAssets, 'artifactId'>;
  /** 各目标小节期望的原图（prepareContentWritingMaterials），入库前再核对一次（8.11b2）。 */
  readonly expectedOriginalImages: ReadonlyMap<string, readonly string[]>;
  readonly label: string;
}): Promise<void> {
  const { context, projectId, signature, state, writing, targets, files, sections, assets } = input;
  const { db, tenant } = context;
  const accepted = targets.map((target) => ({ nodeId: target.id, html: files.get(target.file)!.data!.toString('utf8') }));
  assertOriginalImages(accepted, input.expectedOriginalImages);
  const bodies = accepted.map((body) => ({ nodeId: body.nodeId, html: bindContentImageArtifacts(body.html, (path) => assets.artifactId(path)) }));
  let written: Awaited<ReturnType<typeof saveContentWritingResult>>;
  try {
    written = await saveContentWritingResult(
      db,
      tenant,
      projectId,
      {
        bodies,
        runtime: contentRuntimeAfterWriting(state.contentGenerationRuntime, sections, new Date()),
        images: { artifactIds: [...new Set(Object.values(writing.images.assets))], jobIds: writing.jobIds },
      },
      signature,
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'STORAGE_QUOTA_EXCEEDED') throw new JobStorageQuotaError({ cause: error });
    if (error instanceof SectionBodyRejectedError || error instanceof AppError) {
      throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文未能保存，请重新生成正文', { cause: error });
    }
    throw error;
  }
  if (!written) throw new JobError('TECHNICAL_PLAN_INPUT_CHANGED', '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始');
  const totalWords = sections.reduce((sum, section) => sum + section.words, 0);
  await context.log(`${input.label}后的正文已保存，${bodies.length} 个小节，共 ${totalWords} 字。`);
}
