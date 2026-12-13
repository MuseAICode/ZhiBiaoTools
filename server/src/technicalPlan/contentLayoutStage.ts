// 正文生成的格式自检阶段（路线图第 8 步 8.10h4；docs/SERVER_DESIGN.md 第 7.74 节），取代桌面版 contentGenerationAgent.cjs 的
// runContentGenerationAgent 中格式自检的部分（finishLayout、layout-checking 阶段的提示词、工具限制、提交校验与 continueTask，以及暂停后
// “先继续程序工作”的恢复）与 contentGenerationTask.cjs 的 checkLayout（layoutSnapshot ||= prepare() 与 runContentLayoutCheck）：
// - 进入（去表格结束之后，在同一会话中，与桌面版 finishConsistency / continueTask 调用 finishLayout 相同）：生成配置打开了格式自检时
//   才进入（桌面版不传 checkLayout 时直接完成），由任务判断；进入时图片保护（已进入时不变）、建立格式自检的状态
//   （createLayoutCheckState，桌面版 runContentLayoutCheck 首次保存的状态）并随检查点保存；
// - 检测（程序步骤，不请求模型）：状态为 checking 时导出自检 Word、测量并找出留白（8.10h2 的 inspectContentLayout），按本轮结果的小节
//   归到各节（layoutCheckInspected）；没有留白时直接完成，有留白时进入补写。状态为 rechecking 时复查后完成（layoutCheckRechecked）。
//   暂停或失联后续跑时，checking / rechecking 先继续程序工作（与桌面版相同，不为此再请求一次模型）；
//   - 自检的输入：AI 叶子的工作区当前正文（run.readFiles；过大的文件按自检失败处理）与配图的产物 id（ContentImageAssets）；目录快照与
//     模板在本次执行中第一次检测时读取、之后的复查沿用（桌面版 layoutSnapshot ||= prepare()，同样只在一次执行内复用）；
// - 补写：提示词 buildLayoutPrompt（续跑时要求已发出则只发“继续之前的任务”），只开 supplement-layout-sections 与 request-termination
//   （桌面版 LAYOUT_TOOLS 中的 report-failure，顶层任务即 request-termination），supplement-layout-sections 在 longTools 中由执行者执行
//   （8.10h3），状态随每条提示词之后的检查点保存；提交校验在写作阶段的基础上，去表格已完成时加入残留数据表格（与桌面版
//   validateContentStageSubmission 中 stage !== 'table-cleaning' && tableCleanupState.status === 'completed' 的分支相同）；提交通过而工具
//   还没有提交（Agent 没有调用工具就结束）时重发阶段提示词，提交后 layoutCheckSubmitted（待复查，随检查点保存）再复查（与桌面版
//   continueTask 相同）；
// - 完成：写 layoutCheckCompletedLog（桌面版 onLayoutProgress 在 completed 时写的日志）；有补写任务时（正文可能已改动）以重新读出的
//   内容整体重新入库（resaveContentWriting，与字数校正、去表格相同），没有留白时正文未变、不入库；
// - 状态（checkpoint 中任务状态的 layout）：tool 为 supplement-layout-sections 的状态（含格式自检的状态与补写、预热的计数），saved 表示
//   本阶段已结束（格式自检完成且需要时已入库）。之后进入小节 Word 转换（由任务决定）。
//
// 日志只写阶段、节数、处数与字数，不写正文与模型输出（补写失败的原因为固定文字）。
import type { AgentPromptTool } from '../agent/entry.ts';
import type { AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import { AgentToolRequestRejection } from '../agent/toolRequests.ts';
import { LAYOUT_SECTION_INVALID_CODE, type DocumentSnapshot } from '../export/documentHtml.ts';
import { resolveJobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, type JobContext } from '../jobs/definitions.ts';
import type { ExportFormat } from '../templates/exportFormat.ts';
import { createContentImageProtection } from './contentImageProtection.ts';
import {
  buildLayoutPrompt,
  createLayoutCheckState,
  layoutCheckCompletedLog,
  layoutCheckSubmitted,
  SUPPLEMENT_LAYOUT_SECTIONS_TOOL,
  type LayoutCheckState,
  type LayoutResultSection,
} from './contentLayoutCheck.ts';
import { inspectContentLayout, layoutImageArtifactResolver, runContentLayoutCheck } from './contentLayoutInspection.ts';
import {
  createSupplementLayoutSectionsExecutor,
  parseSupplementLayoutSectionsState,
  type SupplementLayoutSectionsState,
} from './contentLayoutSupplementTool.ts';
import { collectAiLeaves, type ContentWordControl, type LeafContext } from './contentPlanning.ts';
import { createContentImageAssets, type ContentImageAssets } from './contentSectionImageRender.ts';
import { contentSubmissionRepair, contentSubmissionReport, type ContentSectionSummary, type ContentSubmissionIssue, type ContentSubmissionTarget } from './contentSubmission.ts';
import { collectTableSubmissionIssues, contentSectionFacts } from './contentTableCleanup.ts';
import type { ContentTableCleanupStageState } from './contentTableCleanupStage.ts';
import { resaveContentWriting } from './contentWordAdjustStage.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';
import { CONTENT_RESULT_FILE, CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE, contentSectionFile } from './contentWriting.ts';
import {
  CONTINUE_PROMPT,
  inspectWriting,
  loadImageRecords,
  prepareContentWritingMaterials,
  writeContentWritingInputs,
  writeImageRecord,
  type ContentWritingState,
} from './contentWritingStage.ts';
import { contentGenerationInputSignature, loadTechnicalPlan, readContentExportFormat, type TechnicalPlanState } from './store.ts';

/** 与桌面版的阶段名相同。 */
export const CONTENT_LAYOUT_STAGE = 'layout-checking';
/** 格式自检阶段的序号（基础编排 0、写作 1、字数校正 2、一致性审计 3、去表格 4，与桌面版的顺序相同）。序号只随会话保存，不参与阶段判断。 */
export const CONTENT_LAYOUT_STAGE_INDEX = 5;
/** 与桌面版 LAYOUT_TOOLS 相同（顶层任务的 report-failure 即 request-termination）。 */
export const CONTENT_LAYOUT_TOOLS: readonly AgentPromptTool[] = [SUPPLEMENT_LAYOUT_SECTIONS_TOOL, 'request-termination'];
/** 进入与完成时检查点的进度（去表格结束时为 92，小节 Word 转换从 93 开始）。 */
const LAYOUT_PROGRESS = 92;
const INPUT_CHANGED_MESSAGE = '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始';

/** checkpoint 中格式自检阶段的状态（见文件头）。 */
export interface ContentLayoutStageState {
  /** supplement-layout-sections 的状态（layout 不为 null）。 */
  readonly tool: SupplementLayoutSectionsState;
  /** 本阶段已结束（格式自检完成，需要时补写后的正文已入库）。 */
  readonly saved?: true;
}

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中格式自检阶段的状态（没有时为 null；形状不对时任务失败）。 */
export function parseContentLayoutStageState(raw: unknown): ContentLayoutStageState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw) || Object.keys(raw).some((key) => key !== 'tool' && key !== 'saved')) throw invalidCheckpoint();
  const { tool, saved } = raw;
  if (saved !== undefined && saved !== true) throw invalidCheckpoint();
  let parsed: SupplementLayoutSectionsState;
  try {
    parsed = parseSupplementLayoutSectionsState(tool);
  } catch (error) {
    if (error instanceof TypeError) throw invalidCheckpoint();
    throw error;
  }
  if (tool === null || tool === undefined || parsed.layout === null) throw invalidCheckpoint();
  // 完成之后才记为已结束。
  if (saved === true && parsed.layout.status !== 'completed') throw invalidCheckpoint();
  return { tool: parsed, ...(saved === true ? { saved: true as const } : {}) };
}

/** 读取材料失败（项目被删除等）时按任务失败处理（与 contentGenerationJob.ts 的 readForJob 相同）。 */
async function readForJob<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('TECHNICAL_PLAN_FAILED', '读取技术方案材料失败', { cause: error });
  }
}

export interface ContentLayoutStageInput {
  readonly context: JobContext<unknown>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  /** 写作阶段所用的状态（编排已保存之后的；输入签名与 signature 相同）。 */
  readonly state: TechnicalPlanState;
  /** 全部 AI 叶子（目录顺序）。 */
  readonly leaves: readonly LeafContext[];
  /** checkpoint 中任务自己的其他状态（签名、编排目标、本轮目标、之前各阶段的状态），写检查点时原样带上。 */
  readonly taskState: Record<string, unknown>;
  /** 去表格之后的写作状态（saved；图片保护已在之前的阶段进入）。 */
  readonly writing: ContentWritingState;
  /** 去表格阶段的状态（已结束）：去表格已完成时提交校验加入残留数据表格。 */
  readonly tableCleanup: ContentTableCleanupStageState;
  /** 上次 checkpoint 中格式自检阶段的状态（首次进入时为 null）。 */
  readonly layout: ContentLayoutStageState | null;
  readonly wordControl: ContentWordControl;
}

/** 格式自检阶段的结果：本阶段的状态与之后的写作状态。 */
export interface ContentLayoutStageResult {
  readonly writing: ContentWritingState;
  readonly layout: ContentLayoutStageState;
}

/** 本轮结果中的小节（桌面版 result.sections：小节 id、文件与字数），由提交校验同样的读取给出。 */
function resultSections(sections: readonly ContentSectionSummary[]): LayoutResultSection[] {
  return sections.map(({ section_id, file, words }) => ({ section_id, file, words }));
}

/** 格式自检阶段（见文件头）。本阶段结束（格式自检完成，需要时已入库）后返回它的状态。 */
export async function runContentLayoutStage(input: ContentLayoutStageInput): Promise<ContentLayoutStageResult> {
  const { context, run, projectId, signature, state, leaves } = input;
  if (input.layout?.saved) return { writing: input.writing, layout: input.layout };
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
  const assets = createContentImageAssets(writing.images);
  let tool = input.layout?.tool ?? null;
  if (!tool) {
    // 首次进入：图片保护（已进入时不变，与桌面版 initializeContent 在格式补写时 active 相同）。小节文件过大时按任务失败结束（与去表格相同）。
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
    tool = { layout: createLayoutCheckState(), attempts: {}, warmups: 0 };
    await run.checkpoint({ ...input.taskState, writing, layout: { tool } }, LAYOUT_PROGRESS);
  }
  const taskWith = (layoutState: ContentLayoutStageState): Record<string, unknown> => ({
    ...input.taskState,
    writing: { ...writing, protection: protection.state() },
    layout: layoutState,
  });

  const inspect = createLayoutInspector({ context, run, projectId, signature, submissionTargets, assets });
  /** 程序步骤：checking 时检测，rechecking 时复查（runContentLayoutCheck），之后的状态随检查点保存。 */
  const check = async (current: SupplementLayoutSectionsState): Promise<SupplementLayoutSectionsState> => {
    const before = current.layout!;
    if (before.status !== 'checking' && before.status !== 'rechecking') return current;
    // 本轮结果的小节（检测时按它把留白归到各节；复查不用）。
    const sections = before.status === 'checking' ? resultSections((await inspectWriting(run, submissionTargets, protection, assets, expectedOriginalImages)).sections) : [];
    const layout = await runContentLayoutCheck({ state: before, sections, inspect });
    if (context.signal.aborted) throw new JobInterruptedError();
    const next = { ...current, layout };
    await run.checkpoint(taskWith({ tool: next }), LAYOUT_PROGRESS);
    return next;
  };

  tool = await check(tool);
  if (tool.layout!.status === 'supplementing') tool = await supplement({ ...input, writing }, tool, { submissionTargets, expectedOriginalImages, materials, protection, assets, taskWith, check });

  const layout: LayoutCheckState = tool.layout!;
  await context.log(layoutCheckCompletedLog(layout));
  // 有补写任务时正文可能已改动：重新读出、整体重新入库（与字数校正、去表格相同）；没有留白时正文未变。
  if (layout.jobs.length) {
    const final = await inspectWriting(run, submissionTargets, protection, assets, expectedOriginalImages);
    if (final.issues.some((issue) => issue.severity === 'blocking')) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文结果不可用');
    await resaveContentWriting({ context, projectId, signature, state, writing, targets: submissionTargets, expectedOriginalImages, files: final.files, sections: final.sections, assets, label: '格式自检' });
  }
  const result: ContentLayoutStageState = { tool, saved: true };
  const after: ContentWritingState = { ...writing, protection: protection.state() };
  await run.checkpoint({ ...input.taskState, writing: after, layout: result }, LAYOUT_PROGRESS);
  return { writing: after, layout: result };
}

/**
 * 补写（状态为 supplementing）：阶段提示词与 supplement-layout-sections，直到工具提交（Agent 没有调用工具就结束时重发阶段提示词），
 * 提交后待复查（随检查点保存）再复查。返回完成后的状态。
 */
async function supplement(
  input: ContentLayoutStageInput,
  tool: SupplementLayoutSectionsState,
  helpers: {
    readonly submissionTargets: readonly ContentSubmissionTarget[];
    readonly expectedOriginalImages: ReadonlyMap<string, readonly string[]>;
    readonly materials: Awaited<ReturnType<typeof prepareContentWritingMaterials>>['materials'];
    readonly protection: ReturnType<typeof createContentImageProtection>;
    readonly assets: ContentImageAssets;
    taskWith(layout: ContentLayoutStageState): Record<string, unknown>;
    check(current: SupplementLayoutSectionsState): Promise<SupplementLayoutSectionsState>;
  },
): Promise<SupplementLayoutSectionsState> {
  const { context, run } = input;
  const { submissionTargets, expectedOriginalImages, protection, assets } = helpers;
  let model;
  try {
    model = await resolveJobModel(context.db, context.tenant);
  } catch (error) {
    throw jobModelUnavailableError(error) ?? error;
  }
  const executor = createSupplementLayoutSectionsExecutor({ run, ai: context.ai, model, materials: helpers.materials, state: tool });
  const layoutOf = (): LayoutCheckState => executor.state().layout!;
  // 去表格已完成时检查残留数据表格（复查后保留表格的小节豁免），与桌面版相同。
  const cleanup = input.tableCleanup.tool?.cleanup ?? null;
  const tablesDone = cleanup?.status === 'completed';
  const checked: { last: readonly ContentSubmissionIssue[] } = { last: [] };

  let prompt = run.wasPrompted(CONTENT_LAYOUT_STAGE) ? CONTINUE_PROMPT : buildLayoutPrompt(layoutOf());
  for (;;) {
    const stage = await run.runStage<{ sections: readonly ContentSectionSummary[] }>({
      stage: CONTENT_LAYOUT_STAGE,
      stageIndex: CONTENT_LAYOUT_STAGE_INDEX,
      prompt,
      tools: CONTENT_LAYOUT_TOOLS,
      // 本阶段的工具没有 json-validation（与桌面版相同），不预置 Schema。
      outputFile: CONTENT_RESULT_FILE,
      // 与写作阶段相同（桌面版同一次 runTask 的 max_retries 1 + buildRetryPrompt）。
      maxExecutionRetries: 1,
      retryPrompt: () => CONTINUE_PROMPT,
      longTools: { [SUPPLEMENT_LAYOUT_SECTIONS_TOOL]: executor.execute },
      checkpointAfterPrompt: () => helpers.taskWith({ tool: executor.state() }),
      validate: async () => {
        const inspected = await inspectWriting(run, submissionTargets, protection, assets, expectedOriginalImages);
        const tables = tablesDone
          ? collectTableSubmissionIssues(
              submissionTargets.map((target, index) => {
                const data = inspected.files.get(target.file)?.data;
                return { section: inspected.sections[index]!, facts: contentSectionFacts(data ? data.toString('utf8') : null) };
              }),
              cleanup!.remaining_section_ids,
            )
          : [];
        const issues = [...inspected.issues, ...tables];
        checked.last = issues;
        return contentSubmissionReport({ sections: inspected.sections, issues });
      },
      repairPrompt: async ({ mode }) => {
        const repair = contentSubmissionRepair(checked.last, { mode, protectionActive: protection.active });
        if (repair.issuesFile) await run.writeFiles([{ path: repair.issuesFile.path, data: Buffer.from(repair.issuesFile.content, 'utf8') }]);
        return repair.prompt;
      },
    });
    if (!stage.value) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文结果不可用');
    if (context.signal.aborted) throw new JobInterruptedError();
    // 没有调用工具就结束时重发阶段提示词（与桌面版 continueTask 相同）；工具已提交的结果即本阶段结论，未补写的位置由工具记录。
    if (layoutOf().submission) break;
    prompt = buildLayoutPrompt(layoutOf());
  }
  // 提交后待复查（与桌面版 layout.save({ ...layoutState, submission: null, status: 'rechecking' }) 相同），随检查点保存后复查。
  const submitted: SupplementLayoutSectionsState = { ...executor.state(), layout: layoutCheckSubmitted(layoutOf()) };
  await run.checkpoint(helpers.taskWith({ tool: submitted }), LAYOUT_PROGRESS);
  return helpers.check(submitted);
}

/**
 * 自检的导出与测量（inspectContentLayout）：AI 叶子的工作区当前正文与配图的产物 id；目录快照与模板在本次执行中第一次调用时读取
 * （先核对输入签名），之后沿用（见文件头）。
 */
function createLayoutInspector(input: {
  readonly context: JobContext<unknown>;
  readonly run: Pick<AgentRun, 'readFiles'>;
  readonly projectId: string;
  readonly signature: string;
  readonly submissionTargets: readonly ContentSubmissionTarget[];
  readonly assets: Pick<ContentImageAssets, 'artifactId'>;
}): () => Promise<Awaited<ReturnType<typeof inspectContentLayout>>> {
  const { context, run, projectId, signature } = input;
  const { db, tenant } = context;
  let prepared: { snapshot: DocumentSnapshot; exportFormat: ExportFormat } | null = null;
  return async () => {
    if (!prepared) {
      // 先取签名再读状态（与开始时相同）：读取期间输入变化时签名不符。
      if ((await readForJob(() => contentGenerationInputSignature(db, tenant, projectId))) !== signature) {
        throw new JobError('TECHNICAL_PLAN_INPUT_CHANGED', INPUT_CHANGED_MESSAGE);
      }
      const current = await readForJob(() => loadTechnicalPlan(db, tenant, projectId));
      const exportFormat = await readForJob(() => readContentExportFormat(db, tenant, projectId));
      if (!exportFormat) throw new JobError(CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE);
      prepared = {
        snapshot: { projectName: current.outlineData?.project_name || null, exportTemplateScope: current.exportTemplateScope, outline: current.outlineData?.outline ?? [] },
        exportFormat,
      };
    }
    // 整本组装读取全部 AI 叶子的正文（与桌面版 build 读工作区相同）；过大的文件按自检失败处理。
    const ids = collectAiLeaves(prepared.snapshot.outline).map(({ item }) => item.id);
    let html: Map<string, string | null>;
    try {
      html = await readSectionHtml(run, ids.map(contentSectionFile));
    } catch (error) {
      if (error instanceof AgentToolRequestRejection) throw new JobError(LAYOUT_SECTION_INVALID_CODE, `格式自检失败：${error.message}`, { cause: error });
      throw error;
    }
    const sections = new Map(ids.map((id) => [id, html.get(contentSectionFile(id)) ?? null]));
    return inspectContentLayout(context, {
      projectId,
      snapshot: prepared.snapshot,
      exportFormat: prepared.exportFormat,
      layoutCheck: { sections, imageArtifactId: layoutImageArtifactResolver(input.assets) },
      targetIds: new Set(input.submissionTargets.map((target) => target.id)),
    });
  };
}
