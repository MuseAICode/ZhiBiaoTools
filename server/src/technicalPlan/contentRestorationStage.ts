// 正文生成的原方案还原阶段（路线图第 8 步 8.11c；docs/SERVER_DESIGN.md 第 7.78 节），取代桌面版 contentGenerationTask.cjs 的
// restoreOriginalMaterialsIfNeeded 与 prepareGeneration 中调用它的部分。项目上传了原方案时，正文生成在编排保存之后、写作之前执行：
// - 何时执行（与桌面版相同）：项目有原方案、运行进度的 completed_stages 中还没有 restoring，且本轮目标中有不属于直接生成范围
//   （direct_generation_item_ids）的小节；候选小节即这些目标；
// - 会话：在第二个持久会话 restore 中执行（8.11c0 的命名会话，与桌面版独立的 ORIGINAL_RESTORATION_AGENT_TASK_KEY 会话相同），与正文的
//   主会话同一沙箱、同一令牌，轮数与费用计入同一任务；阶段 restoring 只开放与基础编排相同的工具（原生工具、json-validation、ask-user、
//   request-termination），写作阶段的业务工具（generate-sections 等）在本阶段被 agent_tool_scopes 拒绝；两个会话的会话文件互相保护
//   （execution.ts，8.11c）；
// - 输入（与桌面版 buildOriginalRestorationFiles 相同）：导航索引、行号视图分片、完整行号视图、无行号原文、目标小节、项目背景与已被
//   其他小节覆盖的范围，整组登记为受保护文件（original-restoration-inputs），本阶段结束后解除登记；结果文件 original-restore-result.json
//   新一轮清空后交给 Agent 写入（续跑保留草稿）；
// - 提示词：首次为还原要求；续跑或重试接着原会话时，要求已发出则只发“继续之前的任务”，否则为续接版的还原要求（resume）；
// - 提交校验：解析 JSON（与桌面版 parseAgentJsonContent 相同）、Schema 与业务校验（validateOriginalRestoration）；不通过时问题逐条交回
//   （阻塞），最低目标与桌面版相同；
// - 保存：程序按 Agent 给出的原文范围与标题调整从原文逐字重建底稿（Agent 不能写入正文），**再按不可信内容清洗**
//   （originalDraftSanitize.ts：隐藏内容、链接地址、非本项目原方案的图片删除，可见文字保留；桌面版原样保存），清洗后为空的按未还原
//   处理；各候选小节的底稿与编排中的 original_material 带输入签名整体写入，同时更新运行进度（还原率、completed_stages 加上 restoring），
//   签名不符时失败；
// - 检查点：每条提示词之后保存（任务状态与编排保存时相同），保存后再保存一次（restored: true）；续跑时据此不再还原；
// - 日志与桌面版相同：开始时“开始原方案还原：……”，结束时“原方案还原完成：……”（不写原方案内容）。运行进度的阶段在开始时置为
//   restoring（页面据此显示还原中）。
//
// 与桌面版的差异：底稿的清洗（见上）；桌面版的 restoration_total / restoration_completed 是页面统计（contentStats），不在运行进度中，
// 不移植；原图复制为本项目的图片产物在写作阶段进行（8.11b2，originalImageCopies.ts），不在本阶段。
import type { AgentPromptTool } from '../agent/entry.ts';
import type { AgentRun } from '../agent/execution.ts';
import { JobError, JobInterruptedError, type JobContext } from '../jobs/definitions.ts';
import { formatBidAnalysisFactsForPrompt, formatBidKeyInfoForPrompt, singleLine, type LeafContext, type StoredContentPlan } from './contentPlanning.ts';
import { CONTINUE_PROMPT, readForJob } from './contentWritingStage.ts';
import { sanitizeOriginalDraft } from './originalDraftSanitize.ts';
import { originalMaterialState, originalPlanSourceHash, originalRestorationStats, restoredSectionMaterial, type OriginalMaterialState } from './originalMaterial.ts';
import {
  assertOriginalRestorationSchema,
  buildOriginalRestorationFiles,
  buildOriginalRestorationPrompt,
  createOriginalSource,
  formatRestoreTargetsForPrompt,
  OriginalRestorationError,
  ORIGINAL_RESTORATION_JSON_SCHEMA,
  ORIGINAL_RESTORATION_OUTPUT_FILE,
  originalImageReferences,
  validateOriginalRestoration,
  type OriginalCoveredRange,
  type OriginalLineRange,
  type RestoreTarget,
  type RestoreTargetChapter,
  type ValidatedOriginalRestoration,
} from './originalPlanRestoration.ts';
import type { TechnicalPlanOutlineItem } from './outline.ts';
import { readGlobalFactsSources, readOriginalImages, saveContentGenerationRuntime, saveOriginalRestorationResult, type TechnicalPlanState } from './store.ts';

/** 还原阶段的命名会话（8.11c0）与阶段名（桌面版 initial_stage）。 */
export const ORIGINAL_RESTORATION_SESSION = 'restore';
export const ORIGINAL_RESTORATION_STAGE = 'restoring';
/** 与基础编排相同（桌面版的还原 Agent 不启用写作阶段的业务工具）。 */
export const ORIGINAL_RESTORATION_TOOLS: readonly AgentPromptTool[] = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'json-validation', 'ask-user', 'request-termination'];
const ORIGINAL_RESTORATION_INPUT_GROUP = 'original-restoration-inputs';
const ORIGINAL_RESTORATION_OUTPUT_GROUP = 'original-restoration-output';
const ORIGINAL_RESTORATION_MINIMUM_GOAL = '还原结果是有效 JSON，原文各行都有明确去向，目标小节 ID 有效，原表格和图片完整且归属正确。';
const INPUT_CHANGED_MESSAGE = '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始';

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const stringArray = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/**
 * 本轮要还原的候选小节（与桌面版 prepareGeneration 的条件相同，见文件头）：不需要还原时为空。leaves 为全文的 AI 小节，targetIds 为本轮
 * 目标；state 为编排保存之后的状态。
 */
export function originalRestorationTargets(state: TechnicalPlanState, leaves: readonly LeafContext[], targetIds: readonly string[]): LeafContext[] {
  if (!state.originalPlanFile) return [];
  const runtime = state.contentGenerationRuntime;
  if (stringArray(runtime?.completed_stages).includes(ORIGINAL_RESTORATION_STAGE)) return [];
  const direct = new Set(stringArray(runtime?.direct_generation_item_ids));
  const ids = new Set(targetIds);
  return leaves.filter(({ item }) => ids.has(item.id) && !direct.has(item.id));
}

/** 目录中各叶子的上级章节与同级章节（与桌面版 collectLeafContexts 相同）。 */
function restoreTargetContexts(outline: readonly TechnicalPlanOutlineItem[]): Map<string, Omit<RestoreTarget, 'item'>> {
  const chapter = (item: TechnicalPlanOutlineItem): RestoreTargetChapter => ({ id: item.id, number: item.number, title: item.title });
  const result = new Map<string, Omit<RestoreTarget, 'item'>>();
  const walk = (items: readonly TechnicalPlanOutlineItem[], parents: readonly RestoreTargetChapter[]) => {
    for (const item of items) {
      if (item.children?.length) walk(item.children, [...parents, chapter(item)]);
      else result.set(item.id, { parentChapters: parents, siblingChapters: items.map(chapter) });
    }
  };
  walk(outline, []);
  return result;
}

/** 与桌面版 formatGlobalFactTitlesForPrompt 相同。 */
function formatGlobalFactTitlesForPrompt(facts: readonly { title?: unknown }[]): string {
  return JSON.stringify([...new Set(facts.map((group) => singleLine(group?.title)).filter(Boolean))], null, 2);
}

function extractFencedJsonBlocks(content: string): string[] {
  return [...content.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1]!);
}

function extractBalancedJsonCandidate(source: string): string {
  const start = source.search(/[[{]/);
  if (start < 0) return '';
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') stack.push('}');
    else if (char === '[') stack.push(']');
    else if (char === '}' || char === ']') {
      if (stack[stack.length - 1] !== char) return '';
      stack.pop();
      if (!stack.length) return source.slice(start, index + 1);
    }
  }
  return '';
}

/** Agent 写出的 JSON（与桌面版 parseAgentJsonContent 相同：整段、代码块、第一段平衡的 JSON 依次尝试）。 */
export function parseAgentJsonContent(content: string): unknown {
  const normalized = String(content || '').replace(/^﻿/, '').trim();
  const candidates = [...new Set([normalized, ...extractFencedJsonBlocks(normalized), extractBalancedJsonCandidate(normalized)].map((item) => item.trim()).filter(Boolean))];
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw new OriginalRestorationError(`Agent 未返回可解析的 JSON：${(lastError as Error | null)?.message || '内容为空'}`);
}

export interface ContentRestorationStageInput {
  readonly context: JobContext<unknown>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  /** 编排保存之后的状态。 */
  readonly state: TechnicalPlanState;
  /** 全文的 AI 小节。 */
  readonly leaves: readonly LeafContext[];
  /** 本轮候选小节（originalRestorationTargets，不为空）。 */
  readonly targets: readonly LeafContext[];
  /** 检查点中任务的状态（编排保存时的状态；结束后加上 restored: true）。 */
  readonly taskState: Record<string, unknown>;
}

/** 原方案还原（见文件头）。调用方此后须重新读取状态（底稿与编排已更新）。 */
export async function runContentRestorationStage(input: ContentRestorationStageInput): Promise<void> {
  const { context, run, projectId, signature, state, leaves, targets, taskState } = input;
  const { db, tenant } = context;
  const originalPlan = state.originalPlanFile;
  if (!originalPlan || !targets.length) throw new TypeError('原方案还原没有候选小节');
  const { originalPlanMarkdown } = await readForJob(() => readGlobalFactsSources(db, tenant, projectId, context.objectStore, { tenders: false }));
  if (!originalPlanMarkdown.trim()) throw new JobError('TECHNICAL_PLAN_ORIGINAL_PLAN_REQUIRED', '请先上传原方案，再生成正文');
  const source = createOriginalSource(originalPlanMarkdown);
  const sourceHash = originalPlanSourceHash(originalPlanMarkdown);
  const plans = state.contentGenerationPlans as unknown as Record<string, StoredContentPlan | undefined>;
  const contentOf = (nodeId: string, item: TechnicalPlanOutlineItem): string => state.contentGenerationSections[nodeId]?.content || item.content || '';
  const materialOf = ({ item }: LeafContext): OriginalMaterialState => originalMaterialState({ sourceHash, plan: plans[item.id]?.plan, content: contentOf(item.id, item) });
  const allowedNodeIds = new Set(targets.map(({ item }) => item.id));
  // 其他小节已有的有效底稿：只用于核对全文覆盖情况（与桌面版相同）。
  const coveredRanges: OriginalCoveredRange[] = leaves
    .filter(({ item }) => !allowedNodeIds.has(item.id))
    .flatMap((leaf) => {
      const material = materialOf(leaf);
      return material.validRestored ? (material.originalMaterial.source_ranges as OriginalLineRange[]).map((range) => ({ ...range, node_id: leaf.item.id })) : [];
    });
  const contexts = restoreTargetContexts(state.outlineData!.outline);
  const restoreTargets: RestoreTarget[] = targets.map(({ item }) => ({
    item: { id: item.id, number: item.number, title: item.title, description: item.description },
    parentChapters: contexts.get(item.id)?.parentChapters ?? [],
    siblingChapters: contexts.get(item.id)?.siblingChapters ?? [],
  }));
  const projectOverview = state.outlineData!.project_overview || state.projectOverview || '';
  const files = await buildOriginalRestorationFiles({
    source,
    targetsText: formatRestoreTargetsForPrompt(restoreTargets),
    contextText: `${formatBidKeyInfoForPrompt(projectOverview, formatBidAnalysisFactsForPrompt(state.bidAnalysisTasks))}\n\n全局事实变量标题：\n${formatGlobalFactTitlesForPrompt(state.globalFacts) || '未提供'}`,
    coveredRanges,
  });
  const numberedPartPaths = files.filter((file) => file.path.startsWith('original-plan-numbered-part-')).map((file) => file.path);
  const writeInputs = () =>
    run.baseline.write(
      run.sandbox,
      ORIGINAL_RESTORATION_INPUT_GROUP,
      files.map((file) => ({ path: file.path, data: Buffer.from(file.content, 'utf8') })),
      { replace: true, signal: context.signal },
    );
  const prompted = run.wasPrompted(ORIGINAL_RESTORATION_STAGE, ORIGINAL_RESTORATION_SESSION);
  // 接着原还原会话（续跑或失败后重试）：与桌面版 resumeSession 相同。
  const resumeSession = run.sessionState(ORIGINAL_RESTORATION_SESSION).session !== null;
  // 首次进入（或失败后重试）时记开始日志；暂停后续跑、要求已发出时不再记。
  if (!prompted || !run.resumed) {
    await context.log(`开始原方案还原：完整原方案交由 Agent 分析，${targets.length} 个候选小节。`);
    await saveContentGenerationRuntime(db, tenant, projectId, { ...(state.contentGenerationRuntime ?? {}), phase: ORIGINAL_RESTORATION_STAGE, updated_at: new Date().toISOString() });
  }
  await writeInputs();
  if (!prompted) {
    // 新一轮清空结果文件，交给 Agent 写入（不登记为受保护文件；要求已发出后的续跑保留草稿）。
    await run.baseline.write(run.sandbox, ORIGINAL_RESTORATION_OUTPUT_GROUP, [{ path: ORIGINAL_RESTORATION_OUTPUT_FILE, data: Buffer.alloc(0) }], {
      replace: true,
      signal: context.signal,
    });
    run.baseline.release(ORIGINAL_RESTORATION_OUTPUT_GROUP, [ORIGINAL_RESTORATION_OUTPUT_FILE]);
  }
  const stage = await run.runStage<ValidatedOriginalRestoration>({
    session: ORIGINAL_RESTORATION_SESSION,
    stage: ORIGINAL_RESTORATION_STAGE,
    stageIndex: 0,
    prompt: prompted ? CONTINUE_PROMPT : buildOriginalRestorationPrompt({ resume: resumeSession, numberedPartPaths }),
    tools: ORIGINAL_RESTORATION_TOOLS,
    jsonSchemas: { [ORIGINAL_RESTORATION_OUTPUT_FILE]: ORIGINAL_RESTORATION_JSON_SCHEMA },
    outputFile: ORIGINAL_RESTORATION_OUTPUT_FILE,
    // 与桌面版 max_retries 1 相同（重试提示词用默认说明）。
    maxExecutionRetries: 1,
    checkpointAfterPrompt: () => taskState,
    validate: async () => {
      const file = (await run.readFiles([ORIGINAL_RESTORATION_OUTPUT_FILE])).get(ORIGINAL_RESTORATION_OUTPUT_FILE);
      if (file && file.data === null) {
        return { value: null, issues: [{ severity: 'blocking' as const, message: `${ORIGINAL_RESTORATION_OUTPUT_FILE}过大，无法读取` }], minimumGoal: ORIGINAL_RESTORATION_MINIMUM_GOAL };
      }
      try {
        const value = validateOriginalRestoration(assertOriginalRestorationSchema(parseAgentJsonContent(file?.data?.toString('utf8') ?? '')), {
          source,
          allowedNodeIds,
          coveredRanges,
        });
        return { value, issues: [] };
      } catch (error) {
        if (!(error instanceof OriginalRestorationError)) throw error;
        return {
          value: null,
          issues: error.issues.map((message) => ({ severity: 'blocking' as const, message: `${ORIGINAL_RESTORATION_OUTPUT_FILE}：${message}` })),
          minimumGoal: ORIGINAL_RESTORATION_MINIMUM_GOAL,
        };
      }
    },
  });
  if (!stage.value) throw new JobError('TECHNICAL_PLAN_ORIGINAL_RESTORATION_INVALID', '原方案还原结果不可用');
  if (context.signal.aborted) throw new JobInterruptedError();

  // 底稿中保留的原图只限本项目这份原方案的图片产物（其他地址按不可信内容删除，见 originalDraftSanitize.ts）。
  const artifactIdOf = (reference: string): string => reference.split('/')[3]!.toLowerCase();
  const ownImages = source.images.length
    ? await readForJob(() => readOriginalImages(db, tenant, projectId, originalPlan.id, source.images.map(artifactIdOf)))
    : new Map();
  const isOriginalImage = (url: string): boolean => {
    const [reference] = originalImageReferences(`![](${url})`);
    return reference === url && ownImages.has(artifactIdOf(url));
  };
  const assignments = new Map(stage.value.assignments.map((assignment) => [assignment.node_id, assignment]));
  const restoredAt = new Date().toISOString();
  const sections = targets.map(({ item }) => {
    const assignment = assignments.get(item.id);
    const content = assignment ? sanitizeOriginalDraft(assignment.content, { isOriginalImage }) : '';
    const restored = restoredSectionMaterial({ assignment: assignment && content ? { ...assignment, content } : undefined, sourceHash, restoredAt });
    const stored = plans[item.id];
    if (!stored || !isPlainRecord(stored.plan)) throw new JobError('TECHNICAL_PLAN_INPUT_CHANGED', INPUT_CHANGED_MESSAGE);
    return { item, content: restored.content, plan: { ...stored, plan: { ...stored.plan, original_material: restored.originalMaterial } } };
  });
  const savedById = new Map(sections.map((section) => [section.item.id, section]));
  const stats = originalRestorationStats(
    source,
    leaves.map((leaf) => {
      const section = savedById.get(leaf.item.id);
      return section ? originalMaterialState({ sourceHash, plan: section.plan.plan, content: section.content }) : materialOf(leaf);
    }),
    sourceHash,
  );
  const runtime = state.contentGenerationRuntime ?? {};
  const completedStages = stringArray(runtime.completed_stages);
  const written = await saveOriginalRestorationResult(
    db,
    tenant,
    projectId,
    {
      sections: sections.map(({ item, content, plan }) => ({ nodeId: item.id, content, plan })),
      runtime: {
        ...runtime,
        phase: ORIGINAL_RESTORATION_STAGE,
        completed_stages: [...completedStages.filter((stageName) => stageName !== ORIGINAL_RESTORATION_STAGE), ORIGINAL_RESTORATION_STAGE],
        original_restoration: stats,
        updated_at: restoredAt,
      },
    },
    signature,
  );
  if (!written) throw new JobError('TECHNICAL_PLAN_INPUT_CHANGED', INPUT_CHANGED_MESSAGE);
  await context.log(
    `原方案还原完成：已还原 ${stage.value.assignments.length} 个小节，未还原范围 ${stage.value.unassigned.length} 处，还原率 ${stats.rate?.toFixed(1) ?? '—'}%。`,
  );
  // 输入不再需要保护（写作阶段另有材料）；原方案较大时避免占用受保护文件的上限。
  run.baseline.release(ORIGINAL_RESTORATION_INPUT_GROUP, run.baseline.paths(ORIGINAL_RESTORATION_INPUT_GROUP));
  await run.checkpoint({ ...taskState, restored: true }, 15);
}
