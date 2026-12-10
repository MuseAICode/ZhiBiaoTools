// 业务工具 supplement-layout-sections 的执行（路线图第 8 步 8.10h3；docs/SERVER_DESIGN.md 第 7.73 节），取代桌面版
// contentGenerationLayoutTools.cjs 中 supplementLayoutGaps 与 supplement-layout-sections 的 execute。纯逻辑（补写位置、请求与结果检查、
// 写回、状态的转换、复查与工具结果）在 contentLayoutCheck.ts（8.10h1），这里按桌面版的顺序把它们组合起来，执行方式同去表格（8.10e4）：
//
// - 内部入口一侧（supplementLayoutSectionsTool）：长时工具（src/agent/toolRequests.ts），参数为空对象；次数与频率上限与
//   generate-sections 相同。
// - 执行者一侧（createSupplementLayoutSectionsExecutor，格式补写阶段的提示词经 AgentPromptInput.longTools 给出，8.10h4 接入）：
//   1. 没有格式自检状态、或状态不是 supplementing（不在补写阶段）时交回 Agent（LAYOUT_NOT_SUPPLEMENTING_MESSAGE）；已提交（复查后
//      submission 为 {}）时直接返回结果（与桌面版相同，不再补写）；
//   2. 经 run.readFiles 读出各 job 的小节 → startLayoutSupplement（清除服务端失败的记录，跳过有失败记录或已补写的位置）→ 多于一处时
//      预热公共前缀 → 各处同时提交（由网关按“组织 + 服务商”的并发排队）：请求前按本节的 HTML locateLayoutGap（找不到时本处失败、
//      LAYOUT_GAP_NOT_FOUND_MESSAGE、不重试），每处经 requestWithFollowUp 至多两次文本模型调用（经 JobAi：计费、冻结与结算、余额不足
//      暂停、任务上限与其他任务相同）；结果通过检查后写回：依次进行，每次先读出本节的当前 HTML（同节其他位置可能已先插入），经
//      applyLayoutSupplement 重新定位后插入；成功与失败经 createLayoutSettlement 记录各节的完成；
//   3. 本批结束读出各 job 的小节，finishLayoutSupplement 按文件复查（未补写的位置连同原因记入 failed_gaps，submission 置为 {}），
//      返回 layoutSupplementResult。
//   请求前的定位用第 2 步读出的 HTML：桌面版各处在同一轮事件循环中同步读取并定位（预热之后、任何写回之前），读到的就是这一份内容。
// - 失败的分类（与去表格相同）：
//   - 服务商一侧的失败（isAiUpstreamFailure，对应桌面版 isAiRequestError）：本处失败、记 retry，下次调用本工具时重试；计入连续失败守卫；
//   - 结果不可用（两次都不可用、输出被截断、找不到图片块、图片块在补写期间已变化）：本处失败、不写回，不再重试；清零守卫的计数；
//   - 连续 10 个服务商失败且其间没有成功时守卫中止剩余各处，按 AI_UPSTREAM_UNAVAILABLE 结束任务（桌面版 failTask），不做复查；
//   - 没有选择模型 / 所选模型不可用等平台配置问题暂停任务（JobModelUnavailableError，#124 用户决定，与 #98 一致）；余额不足、达到任务
//     上限、任务中断、读出与写回失败、程序错误是致命错误：中止剩余各处（排队中的写回不再进行），执行者中止入口、按该错误结束。
// - 步骤键在续跑时可重算：`content-layout-supplement:<小节 id>:<留白键摘要>:<n>:<第几次请求>`。留白键（layoutGapKey）含图片标识，
//   由 Agent 写出，不放进步骤键，取其 SHA-256 的前 16 位；n 为本任务中该位置第几次补写（从 1 开始，每次进入 requestWithFollowUp
//   加 1），第几次请求为同一对话中的 1 或 2（追问）；预热为 `content-layout-supplement-prefix:<m>`。计数与格式自检状态一起由 state()
//   交给任务、随 checkpoint 保存（8.10h4 写入）：worker 崩溃后从上次的 checkpoint（连同当时的工作区快照）续跑，同一请求取回已保存的
//   结果、不再扣费；服务端失败后的重试换用新的 n。
//
// 本轮目标、全局事实与事实处理要求取服务端生成的写作材料（与字数校正、去表格相同），不读工作区中的 正文编排决策.json 与
// 全局事实设定.md；工作区中只读写各节 HTML。日志不记模型输出与正文。进度报告（桌面版 onActivity）不移植。
import { createHash } from 'node:crypto';
import type { AgentRun } from '../agent/execution.ts';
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
import {
  applyLayoutSupplement,
  createLayoutSettlement,
  finishLayoutSupplement,
  LAYOUT_GAP_CHANGED_MESSAGE,
  LAYOUT_GAP_NOT_FOUND_MESSAGE,
  LAYOUT_NOT_SUPPLEMENTING_MESSAGE,
  LAYOUT_SUPPLEMENT_SYSTEM,
  LayoutGapMissingError,
  layoutSupplementRequest,
  layoutSupplementResult,
  layoutSupplementSharedInput,
  locateLayoutGap,
  parseLayoutCheckState,
  recordLayoutFailure,
  startLayoutSupplement,
  SUPPLEMENT_LAYOUT_SECTIONS_TOOL,
  type LayoutCheckState,
  type LayoutSupplementItem,
  type LayoutSupplementMaterials,
} from './contentLayoutCheck.ts';
import { CONTENT_PREFIX_WARMUP_SETTLE_MS } from './contentSectionGeneration.ts';
import { CONTENT_SECTION_TRUNCATED_MESSAGE, sharedPrefixMessages, type ContentWritingTarget } from './contentSectionWriting.ts';
import { FollowUpExhaustedError, requestWithFollowUp } from './contentWordAdjust.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';

/**
 * 内部入口一侧的工具（登记在 src/agent/toolRegistry.ts）。参数为空对象（与桌面版相同，不接受多余的键）；次数与频率上限与
 * generate-sections 相同（每次 50 秒的等待都计入）。
 */
export const SUPPLEMENT_LAYOUT_SECTIONS_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: SUPPLEMENT_LAYOUT_SECTIONS_TOOL,
  argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxArgumentBytes: 1024,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const supplementLayoutSectionsTool = createAgentLongTool(SUPPLEMENT_LAYOUT_SECTIONS_TOOL_OPTIONS);

/** 格式自检的状态与补写、预热次数的计数（随任务的 checkpoint 保存，续跑时据此重算步骤键）。 */
export interface SupplementLayoutSectionsState {
  /** 格式自检的持久状态（8.10h1；null 表示没有进入格式自检）。 */
  readonly layout: LayoutCheckState | null;
  /** 留白键 → 已开始的补写次数（每次进入同一对话至多两次的请求加 1）。 */
  readonly attempts: Readonly<Record<string, number>>;
  /** 已发出的预热次数。 */
  readonly warmups: number;
}

const MAX_COUNTER = 1_000_000;
const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNTER;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中的状态（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseSupplementLayoutSectionsState(raw: unknown): SupplementLayoutSectionsState {
  if (raw === null || raw === undefined) return { layout: null, attempts: {}, warmups: 0 };
  if (!isRecord(raw) || !isRecord(raw.attempts) || !isCounter(raw.warmups) || !Object.values(raw.attempts).every(isCounter)) {
    throw new TypeError('supplement-layout-sections 的状态不合法');
  }
  return { layout: parseLayoutCheckState(raw.layout), attempts: { ...(raw.attempts as Record<string, number>) }, warmups: raw.warmups };
}

/** 执行函数用到的写作材料（ContentSectionWritingMaterials 的子集：本轮目标小节、全局事实与事实处理要求）。 */
export interface SupplementLayoutSectionsMaterials extends LayoutSupplementMaterials {
  readonly decisions: LayoutSupplementMaterials['decisions'] & { readonly targets: readonly ContentWritingTarget[] };
}

export interface SupplementLayoutSectionsOptions {
  /** 本次执行的工作区（读取与写回各节 HTML）。 */
  readonly run: Pick<AgentRun, 'readFiles' | 'writeFiles'>;
  readonly ai: JobAi;
  /** 组织选用的文本模型（resolveJobModel）。 */
  readonly model: JobModel;
  /** 服务端按 8.10c1 生成的写作材料。 */
  readonly materials: SupplementLayoutSectionsMaterials;
  /** 上次 checkpoint 中的状态，或检测后进入补写的状态（layoutCheckInspected，8.10h4）。 */
  readonly state?: SupplementLayoutSectionsState;
  /** 测试用：预热之后的等待。 */
  readonly warmupSettleMs?: number;
  /** 测试用：连续失败守卫的上限（默认 AI_UPSTREAM_FAILURE_LIMIT）。 */
  readonly guardLimit?: number;
}

export interface SupplementLayoutSectionsExecutor {
  readonly execute: AgentLongToolExecutor;
  /** 当前的状态（保存 checkpoint 时写入）。 */
  state(): SupplementLayoutSectionsState;
}

/** 输出达到长度上限被截断（与桌面版 reject_truncated_output 相同：本处失败、不写回，不追问）。 */
class LayoutSupplementTruncatedError extends Error {
  constructor() {
    super(CONTENT_SECTION_TRUNCATED_MESSAGE);
    this.name = 'LayoutSupplementTruncatedError';
  }
}

/** 步骤键中的位置：留白键的 SHA-256 前 16 位（图片标识由 Agent 写出，不直接放进步骤键）。 */
export const layoutGapStepId = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 16);

export function createSupplementLayoutSectionsExecutor(options: SupplementLayoutSectionsOptions): SupplementLayoutSectionsExecutor {
  const { run, ai, model, materials } = options;
  const initial = parseSupplementLayoutSectionsState(options.state ?? null);
  let current = initial.layout;
  const attempts = new Map(Object.entries(initial.attempts));
  let warmups = initial.warmups;
  const warmupSettleMs = options.warmupSettleMs ?? CONTENT_PREFIX_WARMUP_SETTLE_MS;
  const targets = new Map(materials.decisions.targets.map((section) => [section.id, section]));
  const sharedInput = layoutSupplementSharedInput(materials);

  /** 本轮各 job 的小节（状态中的小节来自本轮目标，缺少是程序错误）。 */
  const jobSections = (state: LayoutCheckState): ContentWritingTarget[] => [
    ...new Map(
      state.jobs.map((job) => {
        const section = targets.get(job.section_id);
        if (!section) throw new TypeError(`缺少小节 ${job.section_id} 的写作目标`);
        return [section.id, section] as const;
      }),
    ).values(),
  ];

  /** 读出各 job 的小节；不存在的交回 Agent（桌面版读文件的错误原样交给 Agent，这里为固定说明），过大的同样交回 Agent。 */
  async function readSections(state: LayoutCheckState): Promise<Map<string, string>> {
    const sections = jobSections(state);
    const files = await readSectionHtml(run, sections.map((section) => section.file));
    const result = new Map<string, string>();
    for (const section of sections) {
      const html = files.get(section.file);
      if (html === null || html === undefined) throw new AgentToolRequestRejection(`${section.file} 不存在，无法补写排版留白`);
      result.set(section.file, html);
    }
    return result;
  }

  /** 没有选择模型 / 所选模型不可用（未登记、已停用、未定价、服务未配置）转成暂停（#98）；不计入连续失败。 */
  const chat = async (stepKey: string, messages: ChatMessage[], signal: AbortSignal, maxOutputTokens?: number): Promise<ChatResult> => {
    try {
      return await ai.chat({ provider: model.provider, model: model.model, messages, stepKey, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) }, { signal });
    } catch (error) {
      throw jobModelUnavailableError(error) ?? error;
    }
  };

  /** 预热公共前缀（与桌面版 warmPromptPrefix 相同）：模型服务的普通失败不影响后续请求；暂停、上限、中断等照常抛出。 */
  async function warmUp(signal: AbortSignal): Promise<void> {
    warmups += 1;
    try {
      const result = await chat(`content-layout-supplement-prefix:${warmups}`, sharedPrefixMessages(LAYOUT_SUPPLEMENT_SYSTEM, sharedInput), signal, 1);
      if (result.aborted) throw new JobInterruptedError();
      await abortableDelay(warmupSettleMs, signal);
    } catch (error) {
      if (signal.aborted) throw new JobInterruptedError();
      if (error instanceof JobError) return;
      throw error;
    }
  }

  /** 一批：多于一处时先预热，各处同时补写、依次写回（见文件头）。致命错误与守卫的错误在本批的调用都结束后抛出。 */
  async function runBatch(
    items: readonly LayoutSupplementItem[],
    sections: ReadonlyMap<string, string>,
    settle: ReturnType<typeof createLayoutSettlement>,
    signal: AbortSignal,
  ): Promise<void> {
    const fatalController = new AbortController();
    const guard = createAiBatchGuard({ signal: AbortSignal.any([signal, fatalController.signal]), ...(options.guardLimit !== undefined ? { limit: options.guardLimit } : {}) });
    let fatal: { error: unknown } | null = null;
    const recordFatal = (error: unknown) => {
      fatal ??= { error };
      fatalController.abort();
    };
    // 写回依次进行（sandbox-runner 的放入不并发）；每次先读出本节的当前 HTML，读出到写入之间没有同节的其他写回。
    let writes: Promise<void> = Promise.resolve();
    const writeBack = (item: LayoutSupplementItem, text: string): Promise<void> => {
      const next = writes.then(async () => {
        guard.signal.throwIfAborted();
        const html = (await readSectionHtml(run, [item.section.file])).get(item.section.file);
        // 本节文件已不在（补写期间被删除）同样按图片块已变化处理。
        if (html === null || html === undefined) throw new LayoutGapMissingError(LAYOUT_GAP_CHANGED_MESSAGE);
        const next = applyLayoutSupplement(html, item.gap, text);
        guard.signal.throwIfAborted();
        // 已补写（同一位置在别处已插入）时内容不变，不写回（与桌面版相同）。
        if (next !== html) await run.writeFiles([{ path: item.section.file, data: Buffer.from(next, 'utf8') }]);
      });
      writes = next.catch(() => {});
      return next;
    };

    async function supplementOne(item: LayoutSupplementItem): Promise<void> {
      try {
        guard.signal.throwIfAborted();
        const located = locateLayoutGap(sections.get(item.section.file)!, item.gap);
        if (!located) throw new LayoutGapMissingError(LAYOUT_GAP_NOT_FOUND_MESSAGE);
        const attempt = (attempts.get(item.key) ?? 0) + 1;
        attempts.set(item.key, attempt);
        const request = layoutSupplementRequest({ materials, section: item.section, gap: item.gap, located });
        const stepPrefix = `content-layout-supplement:${item.section.id}:${layoutGapStepId(item.key)}:${attempt}`;
        const text = await requestWithFollowUp({
          messages: request.messages,
          chat: async (messages, index) => {
            const result = await chat(`${stepPrefix}:${index}`, messages, guard.signal);
            if (result.aborted) throw new JobInterruptedError();
            // 截断的回复不交给检查（桌面版 reject_truncated_output 在模型调用中抛出）。
            if (result.finishReason === 'length') throw new LayoutSupplementTruncatedError();
            guard.signal.throwIfAborted();
            guard.success();
            return result.content;
          },
          evaluate: request.evaluate,
        });
        guard.signal.throwIfAborted();
        await writeBack(item, text);
        current = settle(current!, item, true);
      } catch (error) {
        // 本批已中止（守卫触发、致命错误、请求中止）之后的结果按取消处理，不记入状态（继续时重试）。
        if (guard.signal.aborted) return;
        // 本处失败、不写回：服务商一侧的失败（计入守卫，继续时重试）与结果不可用（清零守卫的计数，不再重试）。
        if (isAiUpstreamFailure(error) || error instanceof FollowUpExhaustedError || error instanceof LayoutSupplementTruncatedError || error instanceof LayoutGapMissingError) {
          guard.failure(error);
          current = settle(recordLayoutFailure(current!, item, { message: error.message, retry: isAiUpstreamFailure(error) }), item, false);
          return;
        }
        // 其余是致命错误：余额不足、任务上限、没有选择模型 / 所选模型不可用（暂停，#98）、中断等 JobAi 的错误，读出与写回失败，程序错误。
        recordFatal(error);
      }
    }

    if (items.length > 1) {
      try {
        await warmUp(guard.signal);
      } catch (error) {
        recordFatal(error);
      }
    }
    if (fatal === null) await Promise.all(items.map(supplementOne));
    await writes;
    if (fatal !== null) throw (fatal as { error: unknown }).error;
    if (signal.aborted) throw new JobInterruptedError();
    if (guard.error) throw guard.error;
  }

  async function execute(request: AgentToolRequestExecution): Promise<unknown> {
    if (current === null || current.status !== 'supplementing') throw new AgentToolRequestRejection(LAYOUT_NOT_SUPPLEMENTING_MESSAGE);
    // 已提交时直接返回保存的结果，不再补写（与桌面版相同：复查前失败、继续任务回到本阶段时读取结果）。
    if (current.submission) return layoutSupplementResult(current);
    const sections = await readSections(current);
    const started = startLayoutSupplement(current, targets, sections);
    current = started.state;
    await runBatch(started.items, sections, createLayoutSettlement(started.items), request.signal);
    // 本批结束按文件复查：全部位置已插入补写的小节完成，其余位置连同原因记为未补写。
    current = finishLayoutSupplement(current, targets, await readSections(current));
    return layoutSupplementResult(current);
  }

  return {
    execute,
    state: () => ({ layout: current, attempts: Object.fromEntries(attempts), warmups }),
  };
}
