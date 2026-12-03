// 业务工具 adjust-word-count 的执行（路线图第 8 步 8.10e2；docs/SERVER_DESIGN.md 第 7.60 节），取代桌面版 contentGenerationWordTools.cjs
// 中 adjustContentWordCount 与 adjust-word-count 的 execute。纯逻辑（占位、分配、状态的转换、改写请求与结果检查、同一对话至多两次请求）
// 在 contentWordAdjust.ts（8.10e1），这里按桌面版的顺序把它们组合起来：
//
// - 内部入口一侧（adjustWordCountTool）：长时工具（src/agent/toolRequests.ts），参数为空对象；次数与频率上限与 generate-sections 相同。
// - 执行者一侧（createAdjustWordCountExecutor，字数校正阶段的提示词经 AgentPromptInput.longTools 给出，8.10e5 接入）：
//   1. 没有字数校正状态（不在字数校正阶段）时交回 Agent；状态已完成时直接返回结果（与桌面版相同，不再改写、不再写清单）；
//   2. 每轮：经 run.readFiles 读出本轮各节的当前 HTML → reconcileWordAdjustState（写回后、记录前中断的按已完成处理）→
//      pendingWordAdjustJobs；多于一节时先预热公共前缀；各节同时提交（由网关按“组织 + 服务商”的并发排队），每节经
//      requestWithFollowUp 至多两次文本模型调用（经 JobAi：计费、冻结与结算、余额不足暂停、任务上限与其他任务相同），结果通过检查
//      后经 run.writeFiles 依次写回、再记入状态；本轮结束读出全部目标小节，finishWordAdjustRound 复查并决定是否再分配一轮；
//   3. 完成后把各节字数写进 `程序清单/正文字数统计.json`（与 check-word-count 相同的清单，桌面版 reportWordCount），返回
//      wordAdjustResult。
// - 失败的分类（与 generate-sections 相同，8.10c2b2）：
//   - 服务商一侧的失败（isAiUpstreamFailure，对应桌面版 isAiRequestError）：本节失败、记 retry，下次调用本工具时重试；计入连续失败守卫；
//   - 结果不可用（两次都不可用、输出被截断）：本节失败、保留原文，不再重试；清零守卫的计数；
//   - 连续 10 个服务商失败且其间没有成功时守卫中止剩余各节，按 AI_UPSTREAM_UNAVAILABLE 结束任务（桌面版 failTask）；
//   - 没有选择模型、所选模型不可用等平台配置问题暂停任务（JobModelUnavailableError，#124 用户决定，与 #98 一致）；余额不足、达到任务
//     上限、任务中断、写回失败与程序错误是致命错误：中止剩余各节（排队中的写回不再进行），执行者中止入口、按该错误结束。
// - 步骤键在续跑时可重算：每节 `content-word-adjust:<轮次>:<小节 id>:<n>:<第几次请求>`，n 为本任务中该小节第几次改写（从 1 开始，
//   每次进入 requestWithFollowUp 加 1），第几次请求为同一对话中的 1 或 2（追问）；预热为 `content-word-adjust-prefix:<m>`。计数与字数校正
//   状态一起由 state() 交给任务、随 checkpoint 保存（8.10e5 写入）：worker 崩溃后从上次的 checkpoint（连同当时的工作区快照）续跑，
//   同一请求取回已保存的结果、不再扣费，再次得到同样的检查结果；服务端失败后的重试换用新的 n。
//
// 材料取服务端的输入（与 generate-sections 相同）：目标小节、字数要求与公共材料来自 buildContentWritingFiles 生成的写作材料，不读工作区中
// 可能被 Agent 改动的副本；工作区中只读写各节 HTML。日志不记写作材料、模型输出与正文。进度报告（桌面版 onActivity）不移植。
import { AGENT_READ_MAX_FILES, AGENT_READ_TOTAL_MAX_BYTES, type AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import {
  AgentToolRequestRejection,
  createAgentLongTool,
  type AgentLongToolExecutor,
  type AgentLongToolOptions,
  type AgentToolRequestExecution,
} from '../agent/toolRequests.ts';
import type { ChatMessage, ChatResult } from '../ai/gateway.ts';
import { createAiBatchGuard, isAiUpstreamFailure } from '../jobs/aiBatchGuard.ts';
import type { JobModel } from '../jobs/chat.ts';
import { abortableDelay } from '../jobs/control.ts';
import { JobError, JobInterruptedError, type JobAi } from '../jobs/definitions.ts';
import { CONTENT_PREFIX_WARMUP_SETTLE_MS } from './contentSectionGeneration.ts';
import { CONTENT_SECTION_TRUNCATED_MESSAGE, sharedPrefixMessages, type ContentWritingTarget } from './contentSectionWriting.ts';
import {
  ADJUST_WORD_COUNT_TOOL,
  buildAdjustSystem,
  finishWordAdjustRound,
  FollowUpExhaustedError,
  parseWordAdjustState,
  pendingWordAdjustJobs,
  planWordAdjustment,
  reconcileWordAdjustState,
  recordWordAdjustFailure,
  recordWordAdjustSuccess,
  requestWithFollowUp,
  sectionWordCount,
  wordAdjustResult,
  wordAdjustSectionRequest,
  wordAdjustSharedInput,
  type WordAdjustJob,
  type WordAdjustMaterials,
  type WordAdjustState,
} from './contentWordAdjust.ts';
import { CONTENT_SECTION_READ_MAX_BYTES, contentWordCountReport, type ContentWordCountControl } from './contentWordCount.ts';
import { countHtmlWords } from './readableWords.ts';

/**
 * 内部入口一侧的工具（登记在 src/agent/toolRegistry.ts）。参数为空对象（与桌面版相同，不接受多余的键）；次数与频率上限与
 * generate-sections 相同（每次 50 秒的等待都计入）。
 */
export const ADJUST_WORD_COUNT_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: ADJUST_WORD_COUNT_TOOL,
  argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxArgumentBytes: 1024,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const adjustWordCountTool = createAgentLongTool(ADJUST_WORD_COUNT_TOOL_OPTIONS);

/** 不在字数校正阶段时交给 Agent 的说明（与桌面版相同）。 */
export const WORD_ADJUST_NOT_ACTIVE_MESSAGE = '当前不在字数校正阶段';

/** 字数校正的状态与改写次数的计数（随任务的 checkpoint 保存，续跑时据此重算步骤键）。 */
export interface AdjustWordCountState {
  /** 字数校正的持久状态（8.10e1；null 表示不在字数校正阶段）。 */
  readonly adjust: WordAdjustState | null;
  /** 小节 id → 已开始的改写次数（每次进入同一对话至多两次的请求加 1）。 */
  readonly attempts: Readonly<Record<string, number>>;
  /** 已发出的预热次数。 */
  readonly warmups: number;
}

const MAX_COUNTER = 1_000_000;
const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNTER;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中的状态（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseAdjustWordCountState(raw: unknown): AdjustWordCountState {
  if (raw === null || raw === undefined) return { adjust: null, attempts: {}, warmups: 0 };
  if (!isRecord(raw) || !isRecord(raw.attempts) || !isCounter(raw.warmups) || !Object.values(raw.attempts).every(isCounter)) {
    throw new TypeError('adjust-word-count 的状态不合法');
  }
  return { adjust: parseWordAdjustState(raw.adjust), attempts: { ...(raw.attempts as Record<string, number>) }, warmups: raw.warmups };
}

/** 执行函数用到的写作材料（ContentSectionWritingMaterials 的子集：目标小节、字数要求与改写请求的公共材料）。 */
export interface AdjustWordCountMaterials extends WordAdjustMaterials {
  readonly decisions: WordAdjustMaterials['decisions'] & {
    readonly word_control: ContentWordCountControl;
    readonly targets: readonly ContentWritingTarget[];
  };
}

export interface AdjustWordCountOptions {
  /** 本次执行的工作区（读取与写回各节 HTML、写清单）。 */
  readonly run: Pick<AgentRun, 'readFiles' | 'writeFiles'>;
  readonly ai: JobAi;
  /** 组织选用的文本模型（resolveJobModel）。 */
  readonly model: JobModel;
  /** 服务端按 8.10c1 生成的写作材料。 */
  readonly materials: AdjustWordCountMaterials;
  /** 上次 checkpoint 中的状态，或进入字数校正时新建的状态（createWordAdjustState，8.10e5）。 */
  readonly state?: AdjustWordCountState;
  /** 测试用：预热之后的等待。 */
  readonly warmupSettleMs?: number;
  /** 测试用：连续失败守卫的上限（默认 AI_UPSTREAM_FAILURE_LIMIT）。 */
  readonly guardLimit?: number;
}

export interface AdjustWordCountExecutor {
  readonly execute: AgentLongToolExecutor;
  /** 当前的状态（保存 checkpoint 时写入）。 */
  state(): AdjustWordCountState;
}

/** 输出达到长度上限被截断（与桌面版 reject_truncated_output 相同：本节失败、保留原文，不追问）。 */
class WordAdjustTruncatedError extends Error {
  constructor() {
    super(CONTENT_SECTION_TRUNCATED_MESSAGE);
    this.name = 'WordAdjustTruncatedError';
  }
}

/**
 * 读出各节的当前 HTML（小节文件 → 内容，不存在为 null，与桌面版 checkWordCount 按缺失处理相同）。超过单个上限的小节交回 Agent
 * （桌面版直接读取；正文入库上限为规范化后 2 MiB，这里只防止异常的文件）。去表格（8.10e4）共用。
 */
export async function readSectionHtml(run: Pick<AgentRun, 'readFiles'>, files: readonly string[]): Promise<Map<string, string | null>> {
  const sections = new Map<string, string | null>();
  let pending = [...new Set(files)];
  while (pending.length) {
    const batch = pending.slice(0, AGENT_READ_MAX_FILES);
    const read = await run.readFiles(batch, { maxFileBytes: CONTENT_SECTION_READ_MAX_BYTES, maxTotalBytes: AGENT_READ_TOTAL_MAX_BYTES });
    const retry: string[] = [];
    for (const path of batch) {
      const file = read.get(path);
      if (!file) sections.set(path, null);
      else if (file.data !== null) sections.set(path, file.data.toString('utf8'));
      else if (file.size > CONTENT_SECTION_READ_MAX_BYTES) throw new AgentToolRequestRejection(`${path} 过大，无法读取`);
      // 合计上限之外的（自身不超过单个上限）下一轮再读。
      else retry.push(path);
    }
    if (retry.length === batch.length) throw new TypeError('读取正文文件没有进展');
    pending = [...retry, ...pending.slice(batch.length)];
  }
  return sections;
}

export function createAdjustWordCountExecutor(options: AdjustWordCountOptions): AdjustWordCountExecutor {
  const { run, ai, model, materials } = options;
  const initial = parseAdjustWordCountState(options.state ?? null);
  let current = initial.adjust;
  const attempts = new Map(Object.entries(initial.attempts));
  let warmups = initial.warmups;
  const warmupSettleMs = options.warmupSettleMs ?? CONTENT_PREFIX_WARMUP_SETTLE_MS;
  const targetList = materials.decisions.targets;
  const targets = new Map(targetList.map((section) => [section.id, section]));
  const control = materials.decisions.word_control;
  const sharedInput = wordAdjustSharedInput(materials);

  const readSections = (files: readonly string[]) => readSectionHtml(run, files);

  /** 没有选择模型 / 所选模型不可用（未登记、已停用、未定价、服务未配置）转成暂停（#98）；不计入连续失败。 */
  const chat = async (stepKey: string, messages: ChatMessage[], signal: AbortSignal, maxOutputTokens?: number): Promise<ChatResult> => {
    try {
      return await ai.chat({ provider: model.provider, model: model.model, messages, stepKey, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) }, { signal });
    } catch (error) {
      throw jobModelUnavailableError(error) ?? error;
    }
  };

  /** 预热公共前缀（与桌面版 warmPromptPrefix 相同）：模型服务的普通失败不影响后续请求；暂停、上限、中断等照常抛出。 */
  async function warmUp(system: string, signal: AbortSignal): Promise<void> {
    warmups += 1;
    try {
      const result = await chat(`content-word-adjust-prefix:${warmups}`, sharedPrefixMessages(system, sharedInput), signal, 1);
      if (result.aborted) throw new JobInterruptedError();
      await abortableDelay(warmupSettleMs, signal);
    } catch (error) {
      if (signal.aborted) throw new JobInterruptedError();
      if (error instanceof JobError) return;
      throw error;
    }
  }

  /** 一轮：读出本轮各节、复核中断、改写未完成的小节（见文件头）。致命错误与守卫的错误在本轮的调用都结束后抛出。 */
  async function runRound(signal: AbortSignal): Promise<void> {
    const state = current!;
    const files = await readSections(state.jobs.map((job) => targets.get(job.section_id)!.file));
    const htmlOf = (job: WordAdjustJob) => files.get(targets.get(job.section_id)!.file) ?? null;
    for (const job of state.jobs) {
      if (htmlOf(job) === null) throw new AgentToolRequestRejection(`${targets.get(job.section_id)!.file} 不存在，无法进行字数校正`);
    }
    current = reconcileWordAdjustState(state, new Map(state.jobs.map((job) => [job.section_id, countHtmlWords(htmlOf(job)!)])));
    const pending = pendingWordAdjustJobs(current);
    if (!pending.length) return;

    const fatalController = new AbortController();
    const guard = createAiBatchGuard({ signal: AbortSignal.any([signal, fatalController.signal]), ...(options.guardLimit !== undefined ? { limit: options.guardLimit } : {}) });
    let fatal: { error: unknown } | null = null;
    const recordFatal = (error: unknown) => {
      fatal ??= { error };
      fatalController.abort();
    };
    // 写回依次进行（sandbox-runner 的放入不并发）。
    let writes: Promise<void> = Promise.resolve();
    const writeSection = (file: string, html: string): Promise<void> => {
      const next = writes.then(async () => {
        guard.signal.throwIfAborted();
        await run.writeFiles([{ path: file, data: Buffer.from(html, 'utf8') }]);
      });
      writes = next.catch(() => {});
      return next;
    };
    const system = buildAdjustSystem(current.direction);
    const round = current.round;

    async function adjustOne(job: WordAdjustJob): Promise<void> {
      const section = targets.get(job.section_id)!;
      try {
        guard.signal.throwIfAborted();
        const attempt = (attempts.get(section.id) ?? 0) + 1;
        attempts.set(section.id, attempt);
        const request = wordAdjustSectionRequest({ state: current!, materials, section, job, html: htmlOf(job)! });
        const value = await requestWithFollowUp({
          messages: request.messages,
          chat: async (messages, index) => {
            const result = await chat(`content-word-adjust:${round}:${section.id}:${attempt}:${index}`, messages, guard.signal);
            if (result.aborted) throw new JobInterruptedError();
            // 截断的回复不交给检查（桌面版 reject_truncated_output 在模型调用中抛出）。
            if (result.finishReason === 'length') throw new WordAdjustTruncatedError();
            guard.signal.throwIfAborted();
            guard.success();
            return result.content;
          },
          evaluate: request.evaluate,
        });
        guard.signal.throwIfAborted();
        await writeSection(section.file, value.html);
        current = recordWordAdjustSuccess(current!, section.id, value.words);
      } catch (error) {
        // 本批已中止（守卫触发、致命错误、请求中止）之后的结果按取消处理，不记入状态（继续时重试）。
        if (guard.signal.aborted) return;
        // 本节失败、保留原文：服务商一侧的失败（计入守卫，继续时重试）与结果不可用（清零守卫的计数，不再重试）。
        if (isAiUpstreamFailure(error) || error instanceof FollowUpExhaustedError || error instanceof WordAdjustTruncatedError) {
          guard.failure(error);
          current = recordWordAdjustFailure(current!, section, { message: error.message, retry: isAiUpstreamFailure(error) });
          return;
        }
        // 其余是致命错误：余额不足、任务上限、没有选择模型 / 所选模型不可用（暂停，#98）、中断等 JobAi 的错误，写回失败，程序错误。
        recordFatal(error);
      }
    }

    if (pending.length > 1) {
      try {
        await warmUp(system, guard.signal);
      } catch (error) {
        recordFatal(error);
      }
    }
    if (fatal === null) await Promise.all(pending.map(adjustOne));
    await writes;
    if (fatal !== null) throw (fatal as { error: unknown }).error;
    if (signal.aborted) throw new JobInterruptedError();
    if (guard.error) throw guard.error;
  }

  async function execute(request: AgentToolRequestExecution): Promise<unknown> {
    if (current === null) throw new AgentToolRequestRejection(WORD_ADJUST_NOT_ACTIVE_MESSAGE);
    if (current.status === 'completed') return wordAdjustResult(current);
    let sections: Map<string, string | null>;
    do {
      await runRound(request.signal);
      // 本轮结束复查总字数：仍未达标、本轮向目标推进且未到轮数上限时按最新字数再分配一轮。
      const latest = await readSections(targetList.map((section) => section.file));
      sections = latest;
      current = finishWordAdjustRound(current, sectionWordCount(targetList, latest, control), () => planWordAdjustment(targetList, latest, control));
    } while (current.status === 'running');
    // 与桌面版 reportWordCount 相同：完成后各节字数写进程序清单（最后一次复查读到的内容）。
    const { file } = contentWordCountReport(sectionWordCount(targetList, sections, control));
    await run.writeFiles([{ path: file.path, data: Buffer.from(file.content, 'utf8') }]);
    return wordAdjustResult(current);
  }

  return {
    execute,
    state: () => ({ adjust: current, attempts: Object.fromEntries(attempts), warmups }),
  };
}
