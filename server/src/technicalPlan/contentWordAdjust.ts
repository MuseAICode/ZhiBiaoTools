// 字数校正的纯逻辑（路线图第 8 步 8.10e1；docs/SERVER_DESIGN.md 第 7.59 节），取代桌面版 contentGenerationWordTools.cjs 中
// adjust-word-count 不读写文件、不调用模型的部分，与桌面版逐项相同（测试按桌面版 cheerio 1.2.0 预先生成的对照数据逐条核对）：
// - 图片块与表格的占位（protectBlocks / restoreBlocks）：含图片或表格的顶层元素整块换成 `<!-- app:keep-N -->`，改写后按原顺序换回；
// - 调整量的分配（planWordAdjustment）：先把偏离本节目标最多的小节拉回目标，不够时从可改文字多的小节补足，单节不超过可改文字的
//   40%（缩写）/ 60%（扩写），低于 100 字的调整不值得整节改写；落点从最近的边界向区间内收 2%；
// - 持久状态（createWordAdjustState 与各次转换）：本轮的结果、跨轮汇总的改写小节与失败原因、每轮的字数变化；本轮结束复查总字数，
//   仍未达标、本轮向目标推进且未到 2 轮时按最新字数再分配一轮；
// - 阶段提示词、改写的 system / 公共材料 / 本节内容（文字与桌面版逐字相同），改写结果的检查（占位、受限 HTML 与结构、图片结构、
//   字数与目标的偏差，超出时追问一次）与同一对话至多两次请求（requestWithFollowUp）；
// - 交给 Agent 的结果与任务日志。
//
// **材料取服务端的输入**（与 generate-sections 相同，8.10c1 登记）：本节编排（写作重点、章节路径、目标字数）、项目概述、全局事实、
// 事实处理要求与用户额外要求取 buildContentWritingFiles 生成的材料，不读工作区中可能被 Agent 改动的副本；小节 HTML 由调用方经
// run.readFiles 读出后传入。
//
// 本模块不调用模型、不读写数据库与工作区；工具的执行（模型调用、并发、计费、步骤键、写回工作区、长时调用）随 8.10e2，阶段接入任务随
// 8.10e5。进度报告（桌面版 onActivity）不移植，页面的分步进度随第 9 步。
import { serialize, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';
import type { ChatMessage } from '../ai/gateway.ts';
import { imageStructure, parseSection } from './contentImageProtection.ts';
import { checkSectionHtml, extractAiSource, sharedPrefixMessages, type ContentWritingTarget } from './contentSectionWriting.ts';
import { contentWordCount, type ContentWordCount, type ContentWordCountControl } from './contentWordCount.ts';
import { assertHtmlStructure, descendants, isElement } from './htmlStructure.ts';
import { countHtmlWords } from './readableWords.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type CommentNode = DefaultTreeAdapterTypes.CommentNode;

/** 与桌面版 WORD_ADJUST_TOOL 相同。 */
export const ADJUST_WORD_COUNT_TOOL = 'adjust-word-count';
/** 字数校正阶段主 Agent 只调用校正工具（与桌面版 WORD_ADJUST_TOOLS 相同）。 */
export const WORD_ADJUST_TOOLS: readonly string[] = Object.freeze([ADJUST_WORD_COUNT_TOOL, 'report-failure']);
export const ADJUST_WORD_COUNT_TOOL_LABEL = '字数校正';
export const ADJUST_WORD_COUNT_TOOL_DESCRIPTION =
  '仅在字数校正阶段调用：程序按已分配的调整量逐节改写、校验并复查总字数，返回校正前后字数、改写节数和失败小节。本阶段只调用本工具，并在本次调用上设置 task_complete=true。';

// 以下常量与桌面版相同。
/** 落点从最近的边界向区间内收的比例，抵消改写结果整体偏少或偏多。 */
export const WORD_ADJUST_MARGIN = 0.02;
/** 单节调整量占本节可改文字的上限，避免为凑总数大幅删改或注水。 */
export const WORD_ADJUST_SECTION_LIMIT: Readonly<Record<WordAdjustDirection, number>> = Object.freeze({ shrink: 0.4, expand: 0.6 });
/** 低于该字数的调整不值得整节改写。 */
export const WORD_ADJUST_MIN_WORDS = 100;
export const WORD_ADJUST_MAX_ROUNDS = 2;
/** 单节结果与目标的允许偏差：调整量的比例与最小字数取大者，超出时追问一次。 */
export const WORD_ADJUST_TOLERANCE = 0.25;
export const WORD_ADJUST_MIN_TOLERANCE = 80;
const KEEP_PATTERN = /<!--\s*app:keep-(\d+)\s*-->/g;
const KEEP_TAGS = new Set(['figure', 'img', 'table']);

export type WordAdjustDirection = 'shrink' | 'expand';

/** 改写结果不可用（占位、结构、图片与原文不一致）：说明交回模型修正（同一对话追问一次）。 */
export class WordAdjustOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WordAdjustOutputError';
  }
}

// ---- 图片块与表格的占位 ----

/** 图片块和表格不交给模型：含图片或表格的顶层元素整块换成占位注释，改写后原样换回（与桌面版 protectBlocks 逐字相同）。 */
export function protectBlocks(html: string): { text: string; blocks: string[] } {
  const root = parseSection(html);
  const blocks: string[] = [];
  root.childNodes = root.childNodes.map((node): ChildNode => {
    if (!isElement(node) || !(KEEP_TAGS.has(node.tagName) || descendants(node).some((child) => KEEP_TAGS.has(child.tagName)))) return node;
    blocks.push(serializeOuter(node));
    const comment: CommentNode = { nodeName: '#comment', data: ` app:keep-${blocks.length} `, parentNode: root };
    return comment;
  });
  return { text: serialize(root), blocks };
}

/** 每个占位须按原顺序恰好出现一次，否则抛出可交给模型修正的说明（与桌面版 restoreBlocks 相同）。 */
export function restoreBlocks(text: string, blocks: readonly string[]): string {
  const found = [...text.matchAll(KEEP_PATTERN)].map((match) => Number(match[1]));
  if (found.length !== blocks.length || found.some((value, index) => value !== index + 1)) {
    const names = (values: readonly number[]) => values.map((value) => `keep-${value}`).join('、') || '无';
    throw new WordAdjustOutputError(`占位注释须按原顺序各保留一次：应为 ${names(blocks.map((_block, index) => index + 1))}，实际为 ${names(found)}`);
  }
  return text.replace(KEEP_PATTERN, (_match, index: string) => blocks[Number(index) - 1]!);
}

// ---- 调整量的分配 ----

export interface WordAdjustJob {
  readonly section_id: string;
  readonly from_words: number;
  readonly target_words: number;
}

export interface WordAdjustPlan {
  readonly direction: WordAdjustDirection;
  readonly goal: number;
  readonly total_words: number;
  readonly minimum_words: number;
  readonly maximum_words: number;
  readonly need: number;
  readonly shortfall: number;
  readonly jobs: WordAdjustJob[];
}

/** 本节编排的目标字数（服务端材料中的 content_plan.target_words，没有时为 0）。 */
function sectionTargetWords(section: ContentWritingTarget): number {
  const plan = section.content_plan as { target_words?: unknown } | undefined;
  return typeof plan?.target_words === 'number' && Number.isFinite(plan.target_words) ? plan.target_words : 0;
}

/** 各目标小节的实际字数（与桌面版 checkWordCount 读取文件相同：不存在的小节为 null，按缺失处理）。 */
export function sectionWordCount(
  targets: readonly ContentWritingTarget[],
  sections: ReadonlyMap<string, string | null>,
  control: ContentWordCountControl,
): ContentWordCount {
  const words = new Map(targets.map((section) => {
    const html = sections.get(section.file);
    return [section.id, typeof html === 'string' ? countHtmlWords(html) : 0] as const;
  }));
  return contentWordCount(targets, words, control);
}

/**
 * 程序按偏差分配改写（与桌面版 planWordAdjustment 相同）：优先把偏离本节目标最多的小节拉回目标，不够时从可改文字多的小节补足，
 * 尽量少改小节。不需要调整时返回 null；返回的 jobs 可能为空，表示没有可调整的小节。sections 为小节文件 → 当前 HTML（不存在为 null）。
 */
export function planWordAdjustment(
  targets: readonly ContentWritingTarget[],
  sections: ReadonlyMap<string, string | null>,
  control: ContentWordCountControl,
): WordAdjustPlan | null {
  const words = sectionWordCount(targets, sections, control);
  if (!words.check_total_words || !words.complete || words.in_range) return null;
  const direction = words.direction as WordAdjustDirection;
  const { total_words: total, minimum_words: minimum, maximum_words: maximum } = words;
  const bound = direction === 'shrink' ? maximum : minimum;
  let margin = Math.round(bound * WORD_ADJUST_MARGIN);
  if (minimum > 0 && maximum > 0) margin = Math.min(margin, Math.floor((maximum - minimum) / 2));
  const goal = direction === 'shrink' ? bound - margin : bound + margin;
  const sign = direction === 'shrink' ? 1 : -1;
  const targetWords = new Map(targets.map((section) => [section.id, sectionTargetWords(section)]));
  const planned = words.sections.map((section) => {
    const adjustable = countHtmlWords(protectBlocks(sections.get(section.file)!).text);
    const target = targetWords.get(section.section_id)!;
    return {
      ...section,
      amount: 0,
      limit: Math.floor(adjustable * WORD_ADJUST_SECTION_LIMIT[direction]),
      deviation: target > 0 ? (section.words - target) * sign : 0,
    };
  });
  let remaining = Math.abs(total - goal);
  // 余量很小时按最小调整量分配，略超出由落点余量吸收。
  const allocate = (section: (typeof planned)[number], available: number) => {
    const amount = Math.min(available, Math.max(remaining, WORD_ADJUST_MIN_WORDS));
    if (amount < WORD_ADJUST_MIN_WORDS) return;
    section.amount += amount;
    remaining -= amount;
  };
  for (const section of planned.filter((item) => item.deviation > 0).sort((left, right) => right.deviation - left.deviation)) {
    if (remaining <= 0) break;
    allocate(section, Math.min(section.deviation, section.limit));
  }
  for (const section of [...planned].sort((left, right) => right.limit - left.limit)) {
    if (remaining <= 0) break;
    allocate(section, section.limit - section.amount);
  }
  return {
    direction,
    goal,
    total_words: total,
    minimum_words: minimum,
    maximum_words: maximum,
    need: Math.abs(total - goal),
    shortfall: Math.max(0, remaining),
    jobs: planned
      .filter((section) => section.amount > 0)
      .map((section) => ({ section_id: section.section_id, from_words: section.words, target_words: section.words - sign * section.amount })),
  };
}

// ---- 持久状态 ----

export type WordAdjustSectionResult =
  | { readonly status: 'success'; readonly words: number }
  | { readonly status: 'error'; readonly error: string; readonly retry: boolean };

export interface WordAdjustFailure {
  readonly number: string;
  readonly title: string;
  readonly reason: string;
}

export interface WordAdjustRound {
  readonly round: number;
  readonly before_words: number;
  readonly after_words: number;
  readonly success: number;
  readonly failed: number;
}

/**
 * 字数校正的持久状态（与桌面版相同，随任务的 checkpoint 保存）：results 只记录当前轮；rewritten_section_ids 与 failures 跨轮汇总，
 * 供结果和任务日志使用；完成后有 final_words 与 in_range。
 */
export interface WordAdjustState {
  readonly status: 'running' | 'completed';
  readonly round: number;
  readonly direction: WordAdjustDirection;
  readonly goal: number;
  readonly minimum_words: number;
  readonly maximum_words: number;
  readonly initial_words: number;
  readonly round_start_words: number;
  readonly planned_count: number;
  readonly jobs: readonly WordAdjustJob[];
  readonly results: Readonly<Record<string, WordAdjustSectionResult>>;
  readonly rewritten_section_ids: readonly string[];
  readonly failures: Readonly<Record<string, WordAdjustFailure>>;
  readonly history: readonly WordAdjustRound[];
  readonly final_words?: number;
  readonly in_range?: boolean;
}

export function createWordAdjustState(plan: WordAdjustPlan): WordAdjustState {
  return {
    status: 'running',
    round: 1,
    direction: plan.direction,
    goal: plan.goal,
    minimum_words: plan.minimum_words,
    maximum_words: plan.maximum_words,
    initial_words: plan.total_words,
    round_start_words: plan.total_words,
    planned_count: plan.jobs.length,
    jobs: plan.jobs,
    results: {},
    rewritten_section_ids: [],
    failures: {},
    history: [],
  };
}

// checkpoint 是本任务自己写的，但按不可信数据校验形状（与其他阶段状态的解析相同），不合格时为程序错误。
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isWords = (value: unknown): value is number => Number.isSafeInteger(value);
const isText = (value: unknown): value is string => typeof value === 'string';

function checkJob(value: unknown): value is WordAdjustJob {
  return isRecord(value) && isText(value.section_id) && isCount(value.from_words) && isWords(value.target_words);
}
function checkResult(value: unknown): value is WordAdjustSectionResult {
  if (!isRecord(value)) return false;
  if (value.status === 'success') return isCount(value.words);
  return value.status === 'error' && isText(value.error) && typeof value.retry === 'boolean';
}
function checkFailure(value: unknown): value is WordAdjustFailure {
  return isRecord(value) && isText(value.number) && isText(value.title) && isText(value.reason);
}
function checkRound(value: unknown): value is WordAdjustRound {
  return isRecord(value) && isCount(value.round) && isCount(value.before_words) && isCount(value.after_words) && isCount(value.success) && isCount(value.failed);
}

/** checkpoint 中的字数校正状态（null 表示没有进入字数校正）。 */
export function parseWordAdjustState(raw: unknown): WordAdjustState | null {
  if (raw === undefined || raw === null) return null;
  const valid =
    isRecord(raw) &&
    (raw.status === 'running' || raw.status === 'completed') &&
    isCount(raw.round) &&
    raw.round >= 1 &&
    (raw.direction === 'shrink' || raw.direction === 'expand') &&
    isWords(raw.goal) &&
    isCount(raw.minimum_words) &&
    isCount(raw.maximum_words) &&
    isCount(raw.initial_words) &&
    isCount(raw.round_start_words) &&
    isCount(raw.planned_count) &&
    Array.isArray(raw.jobs) &&
    raw.jobs.every(checkJob) &&
    isRecord(raw.results) &&
    Object.values(raw.results).every(checkResult) &&
    Array.isArray(raw.rewritten_section_ids) &&
    raw.rewritten_section_ids.every(isText) &&
    isRecord(raw.failures) &&
    Object.values(raw.failures).every(checkFailure) &&
    Array.isArray(raw.history) &&
    raw.history.every(checkRound) &&
    (raw.final_words === undefined || isCount(raw.final_words)) &&
    (raw.in_range === undefined || typeof raw.in_range === 'boolean') &&
    (raw.status === 'running' || (raw.final_words !== undefined && raw.in_range !== undefined));
  if (!valid) throw new TypeError('字数校正状态不合法');
  return raw as unknown as WordAdjustState;
}

/** 当前总字数 = 本轮开始字数 + 本轮已改写小节的字数变化（与桌面版进度标签相同）。 */
export function wordAdjustCurrentWords(state: WordAdjustState): number {
  return state.jobs.reduce((sum, job) => {
    const result = state.results[job.section_id];
    return result?.status === 'success' ? sum + result.words - job.from_words : sum;
  }, state.round_start_words);
}

/** 一节改写成功（写回工作区之后）：记入本轮结果与跨轮的改写小节，清除该节之前的失败原因。 */
export function recordWordAdjustSuccess(state: WordAdjustState, sectionId: string, words: number): WordAdjustState {
  const { [sectionId]: _removed, ...failures } = state.failures;
  return {
    ...state,
    results: { ...state.results, [sectionId]: { status: 'success', words } },
    rewritten_section_ids: [...new Set([...state.rewritten_section_ids, sectionId])],
    failures,
  };
}

/**
 * 一节改写失败：已保留原文。服务端请求失败（retry，桌面版 isAiRequestError）的小节在继续时重试，结果不可用的不再重试；原因记入
 * 失败汇总（任务日志与工具结果）。
 */
export function recordWordAdjustFailure(
  state: WordAdjustState,
  section: Pick<ContentWritingTarget, 'id' | 'number' | 'title'>,
  error: { readonly message: string; readonly retry: boolean },
): WordAdjustState {
  const reason = `${error.message}${error.retry ? '' : '，已保留原文'}`;
  return {
    ...state,
    results: { ...state.results, [section.id]: { status: 'error', error: reason, retry: error.retry } },
    failures: { ...state.failures, [section.id]: { number: section.number, title: section.title, reason } },
  };
}

/** 写回后、记录前中断的小节字数已变化，按已完成处理，避免重复改写（words 为各节当前字数，按小节 id）。 */
export function reconcileWordAdjustState(state: WordAdjustState, words: ReadonlyMap<string, number>): WordAdjustState {
  let next = state;
  for (const job of state.jobs) {
    if (next.results[job.section_id]?.status === 'success') continue;
    const current = words.get(job.section_id) ?? 0;
    if (current !== job.from_words) next = recordWordAdjustSuccess(next, job.section_id, current);
  }
  return next;
}

/** 本轮仍要改写的小节：未成功、且不是结果不可用（服务端请求失败的重试）。 */
export function pendingWordAdjustJobs(state: WordAdjustState): WordAdjustJob[] {
  return state.jobs.filter((job) => {
    const result = state.results[job.section_id];
    return result?.status !== 'success' && !(result?.status === 'error' && !result.retry);
  });
}

/**
 * 本轮结束复查总字数（words 为最新的统计）：仍未达标、本轮向目标推进且未到轮数上限时按最新字数再分配一轮（planNext 按最新的小节
 * 重新分配，即 planWordAdjustment），否则完成。
 */
export function finishWordAdjustRound(state: WordAdjustState, words: ContentWordCount, planNext: () => WordAdjustPlan | null): WordAdjustState {
  const sign = state.direction === 'shrink' ? 1 : -1;
  const results = Object.values(state.results);
  const history = [
    ...state.history,
    {
      round: state.round,
      before_words: state.round_start_words,
      after_words: words.total_words,
      success: results.filter((item) => item.status === 'success').length,
      failed: results.filter((item) => item.status === 'error').length,
    },
  ];
  const progressed = (state.round_start_words - words.total_words) * sign > 0;
  const next = !words.in_range && progressed && state.round < WORD_ADJUST_MAX_ROUNDS ? planNext() : null;
  if (next?.jobs.length) {
    return {
      ...state,
      round: state.round + 1,
      direction: next.direction,
      goal: next.goal,
      round_start_words: words.total_words,
      planned_count: state.planned_count + next.jobs.length,
      jobs: next.jobs,
      results: {},
      history,
    };
  }
  return { ...state, status: 'completed', final_words: words.total_words, in_range: words.in_range, history };
}

// ---- 提示词与请求 ----

const wordRange = (state: Pick<WordAdjustState, 'minimum_words' | 'maximum_words'>) => `${state.minimum_words || '不限'}～${state.maximum_words || '不限'}`;

/** 阶段提示词只交代调用工具；分配、改写和复查都由工具完成（与桌面版 buildWordAdjustPrompt 逐字相同）。 */
export function buildWordAdjustPrompt(state: WordAdjustState): string {
  if (state.status === 'completed') return `字数校正已经完成。调用 ${ADJUST_WORD_COUNT_TOOL} 读取校正结果，并在该调用上设置 task_complete=true；不要读取或修改正文，也不要调用其他工具。`;
  return `现在执行字数校正。正文总字数 ${state.initial_words} 字，要求 ${wordRange(state)} 字；程序已按各节偏离目标字数的情况，为 ${state.jobs.length} 个小节分配调整量。调用 ${ADJUST_WORD_COUNT_TOOL}，并在该调用上设置 task_complete=true。分配、改写、校验和复查都由工具完成，不要读取或修改正文，也不要调用其他工具；工具返回后本阶段结束，程序随后进入一致性审计。工具报错时按错误说明重新调用。`;
}

/** 同一轮各小节方向相同，改写规则放在 system，便于并发请求复用前缀缓存（与桌面版 buildAdjustSystem 逐字相同）。 */
export function buildAdjustSystem(direction: WordAdjustDirection): string {
  const rules =
    direction === 'shrink'
      ? '缩写要求：优先删除重复表述、冗余修饰、空泛过渡和可以合并的说明，相近段落可以合并；保留实质信息、事实参数、数量、时限、责任分工和承诺，禁止通过删除必要信息满足字数。'
      : '扩写要求：围绕本节标题和写作重点补充具体的实施措施、执行条件、责任分工、检查方式或交付成果，可在原段落中补充，也可新增段落；新增内容不得与全局事实冲突，全局事实未明确的信息按本项目事实缺失处理要求执行，不虚构具体数值、人员、证书或业绩；禁止重复已有内容凑字数。';
  return `你负责调整投标正文中一个小节的篇幅，本轮任务是${direction === 'shrink' ? '缩写' : '扩写'}：按本节目标字数改写，输出调整后的完整小节 HTML。
字数口径：每个汉字计 1 字，连续的英文字母或数字计 1 字；标点、空白、HTML 标签和注释不计入。结果尽量接近目标字数。
${rules}
保留原有实质信息、事实参数和承诺，不改变原有结论；事实冲突以全局事实设定为准。
格式要求：输出受限 HTML 片段，以 <!-- app:block --> 开头，每个顶层块前单独一行 <!-- app:block -->。顶层只使用 p、ol、ul；原有块沿用原 id，新增块使用本节相同的 id 前缀续编，不与已有 id 重复。除空元素外每个元素都写出结束标签。不使用 h1～h6、Markdown、代码围栏或解释文字。不使用 LaTeX，公式、参数和单位使用普通文字、Unicode 数学符号及 <sup>、<sub> 表达，例如 22 ℃ ± 2 ℃、≥30 m<sup>3</sup>/(h·人)。
形如 <!-- app:keep-1 --> 的注释代表本节已有的图片或表格，不可修改：每个占位注释必须原样保留一次并保持原有先后顺序，不删除、不复制、不改写，其前面同样保留 <!-- app:block -->；可以在占位前后增删或改写文字段落。
只输出调整后的完整 HTML。`;
}

/** 改写请求用到的公共材料（服务端生成的写作材料：项目概述、全局事实设定、事实处理要求、用户额外要求）。 */
export interface WordAdjustMaterials {
  readonly overview: string;
  readonly facts: string;
  readonly decisions: { readonly global_facts_requirements: string; readonly user_requirement: string };
}

/** 各节共用的公共材料（单独一条 user 消息，与桌面版 sharedInput 逐字相同）。 */
export function wordAdjustSharedInput(materials: WordAdjustMaterials): string {
  const { overview, facts, decisions } = materials;
  return `项目概述：\n${overview}\n\n全局事实设定（完整内容）：\n${facts}\n\n本项目事实缺失处理要求：\n${decisions.global_facts_requirements}\n\n用户额外要求：\n${decisions.user_requirement || '无'}`;
}

/** 预热公共前缀的日志标题与说明（多于一节时先发，与桌面版 warmPromptPrefix 的参数相同）。 */
export const WORD_ADJUST_WARMUP_LOG_TITLE = '字数校正-公共前缀预热';

/** 改写结果的检查（桌面版 requestWithFollowUp 的 evaluate）：接受、可用但偏差过大（追问）、不可用（追问）。 */
export type FollowUpEvaluation<T> =
  | { readonly accept: true; readonly value: T }
  | { readonly accept?: false; readonly value: T; readonly distance: number; readonly feedback: string; readonly reason: string }
  | { readonly accept?: false; readonly value?: undefined; readonly feedback: string; readonly reason: string };

export interface WordAdjustSectionRequest {
  readonly logTitle: string;
  readonly messages: ChatMessage[];
  /** 检查一次回复；不可用时抛出（说明交回模型，见 requestWithFollowUp）。 */
  evaluate(reply: string): FollowUpEvaluation<{ html: string; words: number }>;
}

/**
 * 一节的改写请求与结果检查（与桌面版 adjustContentWordCount 中每节的部分相同）：模型只看到可改文字，目标按图片块和表格之外的字数
 * 换算；结果须保留全部占位、是有效的受限 HTML 且结构完整、图片结构与原文相同；没有朝目标方向变化时追问，偏差在容差内时接受，
 * 否则作为备选并追问一次。
 */
export function wordAdjustSectionRequest(input: {
  readonly state: Pick<WordAdjustState, 'direction'>;
  readonly materials: WordAdjustMaterials;
  readonly section: ContentWritingTarget;
  readonly job: WordAdjustJob;
  /** 本节当前的 HTML（工作区中的文件）。 */
  readonly html: string;
}): WordAdjustSectionRequest {
  const { state, materials, section, job, html: original } = input;
  const sign = state.direction === 'shrink' ? 1 : -1;
  const { text, blocks } = protectBlocks(original);
  const fixed = countHtmlWords(original) - countHtmlWords(text);
  const target = job.target_words - fixed;
  const amount = Math.abs(job.target_words - job.from_words);
  const tolerance = Math.max(WORD_ADJUST_MIN_TOLERANCE, Math.round(amount * WORD_ADJUST_TOLERANCE));
  const structure = imageStructure(original);
  const plan = section.content_plan as { writing_focus?: unknown } | undefined;
  const chapterPath = typeof section.chapter_path === 'string' && section.chapter_path ? section.chapter_path : section.title;
  const itemInput = `本节：${section.number} ${section.title}（${chapterPath}）\n本节写作重点：${(typeof plan?.writing_focus === 'string' && plan.writing_focus) || '未提供'}\n本节文字当前 ${countHtmlWords(text)} 字（不含占位注释代表的图片和表格），目标约 ${target} 字，需要${state.direction === 'shrink' ? '删减' : '补充'}约 ${amount} 字。\n\n本节当前 HTML：\n${text}`;
  return {
    logTitle: `字数校正-${section.number}-${section.title}`,
    messages: sharedPrefixMessages(buildAdjustSystem(state.direction), wordAdjustSharedInput(materials), itemInput),
    evaluate(reply) {
      const html = restoreBlocks(extractAiSource(reply, 'html').trim(), blocks);
      assertHtmlStructure(checkSectionHtml(html));
      if (imageStructure(html) !== structure) throw new WordAdjustOutputError('图片或表格与原文不一致，请原样保留全部占位注释');
      const words = countHtmlWords(html);
      const distance = Math.abs(words - job.target_words);
      const reason = `改写结果 ${words} 字，目标 ${job.target_words} 字`;
      const feedback = `本次结果的文字为 ${words - fixed} 字，目标约 ${target} 字。请在这一结果基础上再${words > job.target_words ? '删减' : '补充'}约 ${distance} 字，其他要求不变，重新输出完整 HTML。`;
      if ((job.from_words - words) * sign <= 0) return { feedback, reason };
      if (distance <= tolerance) return { accept: true, value: { html, words } };
      return { value: { html, words }, distance, feedback, reason };
    },
  };
}

/** 两次都没有可用结果时的错误（说明为最后一次的原因，记为本节失败、已保留原文）。 */
export class FollowUpExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FollowUpExhaustedError';
  }
}

/**
 * 同一对话至多请求两次（与桌面版 contentGenerationAiBatch.cjs 的 requestWithFollowUp 相同）：首次结果不理想时附上反馈追问一次；
 * 两次都未通过时取最接近要求的可用结果，没有可用结果时抛出 FollowUpExhaustedError。chat 的错误（服务端请求失败、中止）原样抛出。
 * evaluate 抛出的错误视为不可用，说明交回模型。
 */
export async function requestWithFollowUp<T>(input: {
  readonly messages: readonly ChatMessage[];
  chat(messages: ChatMessage[], attempt: number): Promise<string>;
  evaluate(reply: string): FollowUpEvaluation<T>;
}): Promise<T> {
  const conversation: ChatMessage[] = [...input.messages];
  let fallback: { value: T; distance: number } | null = null;
  let reason = '';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const reply = await input.chat([...conversation], attempt);
    let result: FollowUpEvaluation<T>;
    try {
      result = input.evaluate(reply);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { feedback: `上次输出不可用：${message}。请修正后按原要求重新输出。`, reason: message };
    }
    if (result.accept) return result.value;
    if ('distance' in result && (!fallback || result.distance < fallback.distance)) fallback = { value: result.value, distance: result.distance };
    reason = result.reason || result.feedback;
    conversation.push({ role: 'assistant', content: reply }, { role: 'user', content: result.feedback });
  }
  if (fallback) return fallback.value;
  throw new FollowUpExhaustedError(reason);
}

// ---- 结果与日志 ----

/** 工具结果：总字数变化、改写节数及失败小节原因（与桌面版 wordAdjustResult 相同）。 */
export function wordAdjustResult(state: WordAdjustState): Record<string, unknown> {
  return {
    initial_words: state.initial_words,
    final_words: state.final_words,
    minimum_words: state.minimum_words,
    maximum_words: state.maximum_words,
    in_range: state.in_range,
    rewritten: state.rewritten_section_ids.length,
    failed: Object.values(state.failures),
  };
}

/** 字数校正完成时的任务日志：总字数变化及失败小节原因，供用户定位需要手工处理的小节（与桌面版 onWordAdjustProgress 相同）。 */
export function wordAdjustCompletedLog(state: WordAdjustState): string {
  const failures = Object.values(state.failures);
  return (
    `字数校正：${state.initial_words} → ${state.final_words} 字（要求 ${wordRange(state)}），改写 ${state.rewritten_section_ids.length} 节` +
    (failures.length ? `，失败 ${failures.length} 节——${failures.map((item) => `${item.number} ${item.title}（${item.reason}）`).join('；')}` : '') +
    (state.in_range ? '。' : '；仍未达标，保留字数偏差。')
  );
}

/**
 * 写作阶段提交通过后的任务日志：本轮目标与实际字数，是否进入字数校正（与桌面版写作阶段 onComplete 的 onActivity 相同）。
 * enabled 为生成配置的“字数修复”（wordCountRepair），plan 为 enabled 时 planWordAdjustment 的结果。
 */
export function wordAdjustEntryLog(input: {
  readonly targets: readonly ContentWritingTarget[];
  readonly totalWords: number;
  readonly enabled: boolean;
  readonly plan: WordAdjustPlan | null;
}): string {
  const { targets, totalWords, enabled, plan } = input;
  const targetWords = targets.reduce((sum, section) => sum + sectionTargetWords(section), 0);
  const adjusting = Boolean(plan?.jobs.length);
  return (
    '首次正文生成：本轮目标 ' +
    (targetWords || '未设置') +
    ' 字，实际 ' +
    totalWords +
    ' 字；' +
    (adjusting ? `进入字数校正，按字数要求改写 ${plan!.jobs.length} 个小节。` : (plan ? '没有可调整的小节，保留字数偏差，' : enabled ? '' : '未开启字数修复，') + '进入一致性审计。')
  );
}
