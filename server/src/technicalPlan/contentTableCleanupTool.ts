// 业务工具 remove-section-tables 的执行（路线图第 8 步 8.10e4；docs/SERVER_DESIGN.md 第 7.62 节），取代桌面版
// contentGenerationTableTools.cjs 中 removeDataTables 与 remove-section-tables 的 execute。纯逻辑（查找、数值核对、转换请求与结果检查、
// 写回位置与新块 id、状态的转换）在 contentTableCleanup.ts（8.10e3），这里按桌面版的顺序把它们组合起来，执行方式同 adjust-word-count（8.10e2）：
//
// - 内部入口一侧（removeSectionTablesTool）：长时工具（src/agent/toolRequests.ts），参数为空对象；次数与频率上限与 generate-sections 相同。
// - 执行者一侧（createRemoveSectionTablesExecutor，去表格阶段的提示词经 AgentPromptInput.longTools 给出，8.10e5 接入）：
//   1. 没有去表格状态（不在去表格阶段）时交回 Agent；已提交或已完成时直接返回结果（与桌面版相同，不再转换）；
//   2. 经 run.readFiles 读出全部目标小节 → startTableCleanup（清除服务端失败的记录、扫描、并入 section_ids）→ 各表格同时提交（由网关按
//      “组织 + 服务商”的并发排队），每个表格经 requestWithFollowUp 至多两次文本模型调用（经 JobAi：计费、冻结与结算、余额不足暂停、
//      任务上限与其他任务相同，没有公共材料、不预热）；结果通过检查后写回：依次进行，每次先读出本节的当前 HTML（同节其他表格可能已先
//      写回），经 applyTableConversion 按原表源码定位、整块替换后写入；成功与失败经 createTableSettlement 记录各节的完成；
//   3. 本批结束读出全部目标小节，finishTableCleanup 复查（遗留小节与原因，submission 置为 {}），返回 tableCleanupResult。
// - 失败的分类（与 adjust-word-count 相同）：
//   - 服务商一侧的失败（isAiUpstreamFailure，对应桌面版 isAiRequestError）：本表失败、记 retry，下次调用本工具时重试；计入连续失败守卫；
//   - 结果不可用（两次都不可用、输出被截断、原表在转换期间已变化）：本表失败、保留原表，不再重试；清零守卫的计数；
//   - 连续 10 个服务商失败且其间没有成功时守卫中止剩余各表，按 AI_UPSTREAM_UNAVAILABLE 结束任务（桌面版 failTask），不做复查；
//   - 没有选择模型 / 所选模型不可用等平台配置问题暂停任务（JobModelUnavailableError，#124 用户决定，与 #98 一致）；余额不足、达到任务
//     上限、任务中断、读出与写回失败、程序错误是致命错误：中止剩余各表（排队中的写回不再进行），执行者中止入口、按该错误结束。
// - 步骤键在续跑时可重算：`content-table-cleanup:<小节 id>:<表格键摘要>:<n>:<第几次请求>`。表格键（tableKey）含原表 id 或源码摘要，
//   由 Agent 写出的 id 不放进步骤键，取其 SHA-256 的前 16 位；n 为本任务中该表格第几次转换（从 1 开始，每次进入 requestWithFollowUp
//   加 1），第几次请求为同一对话中的 1 或 2（追问）。计数与去表格状态一起由 state() 交给任务、随 checkpoint 保存（8.10e5 写入）：
//   worker 崩溃后从上次的 checkpoint（连同当时的工作区快照）续跑，同一请求取回已保存的结果、不再扣费；服务端失败后的重试换用新的 n。
//
// 目标小节取服务端生成的写作材料（与字数校正相同），不读工作区中的 正文编排决策.json；工作区中只读写各节 HTML。日志不记模型输出与
// 正文。进度报告（桌面版 onActivity）不移植。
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
import { JobInterruptedError, type JobAi } from '../jobs/definitions.ts';
import { CONTENT_SECTION_TRUNCATED_MESSAGE, type ContentWritingTarget } from './contentSectionWriting.ts';
import {
  applyTableConversion,
  createTableSettlement,
  finishTableCleanup,
  parseTableCleanupState,
  recordTableFailure,
  REMOVE_SECTION_TABLES_TOOL,
  startTableCleanup,
  TableChangedError,
  tableCleanupResult,
  tableConversionRequest,
  type TableCleanupState,
  type TableJob,
} from './contentTableCleanup.ts';
import { FollowUpExhaustedError, requestWithFollowUp } from './contentWordAdjust.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';

/**
 * 内部入口一侧的工具（登记在 src/agent/toolRegistry.ts）。参数为空对象（与桌面版相同，不接受多余的键）；次数与频率上限与
 * generate-sections 相同（每次 50 秒的等待都计入）。
 */
export const REMOVE_SECTION_TABLES_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: REMOVE_SECTION_TABLES_TOOL,
  argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxArgumentBytes: 1024,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const removeSectionTablesTool = createAgentLongTool(REMOVE_SECTION_TABLES_TOOL_OPTIONS);

/** 不在去表格阶段时交给 Agent 的说明（与桌面版相同）。 */
export const TABLE_CLEANUP_NOT_ACTIVE_MESSAGE = '当前不在去表格阶段';

/** 去表格的状态与转换次数的计数（随任务的 checkpoint 保存，续跑时据此重算步骤键）。 */
export interface RemoveSectionTablesState {
  /** 去表格的持久状态（8.10e3；null 表示不在去表格阶段）。 */
  readonly cleanup: TableCleanupState | null;
  /** 表格键 → 已开始的转换次数（每次进入同一对话至多两次的请求加 1）。 */
  readonly attempts: Readonly<Record<string, number>>;
}

const MAX_COUNTER = 1_000_000;
const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNTER;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中的状态（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseRemoveSectionTablesState(raw: unknown): RemoveSectionTablesState {
  if (raw === null || raw === undefined) return { cleanup: null, attempts: {} };
  if (!isRecord(raw) || !isRecord(raw.attempts) || !Object.values(raw.attempts).every(isCounter)) throw new TypeError('remove-section-tables 的状态不合法');
  return { cleanup: parseTableCleanupState(raw.cleanup), attempts: { ...(raw.attempts as Record<string, number>) } };
}

/** 执行函数用到的写作材料（ContentSectionWritingMaterials 的子集：本轮目标小节）。 */
export interface RemoveSectionTablesMaterials {
  readonly decisions: { readonly targets: readonly ContentWritingTarget[] };
}

export interface RemoveSectionTablesOptions {
  /** 本次执行的工作区（读取与写回各节 HTML）。 */
  readonly run: Pick<AgentRun, 'readFiles' | 'writeFiles'>;
  readonly ai: JobAi;
  /** 组织选用的文本模型（resolveJobModel）。 */
  readonly model: JobModel;
  /** 服务端按 8.10c1 生成的写作材料。 */
  readonly materials: RemoveSectionTablesMaterials;
  /** 上次 checkpoint 中的状态，或进入去表格时新建的状态（createTableCleanupState，8.10e5）。 */
  readonly state?: RemoveSectionTablesState;
  /** 测试用：连续失败守卫的上限（默认 AI_UPSTREAM_FAILURE_LIMIT）。 */
  readonly guardLimit?: number;
}

export interface RemoveSectionTablesExecutor {
  readonly execute: AgentLongToolExecutor;
  /** 当前的状态（保存 checkpoint 时写入）。 */
  state(): RemoveSectionTablesState;
}

/** 输出达到长度上限被截断（与桌面版 reject_truncated_output 相同：本表失败、保留原表，不追问）。 */
class TableConversionTruncatedError extends Error {
  constructor() {
    super(CONTENT_SECTION_TRUNCATED_MESSAGE);
    this.name = 'TableConversionTruncatedError';
  }
}

/** 步骤键中的表格：表格键的 SHA-256 前 16 位（原表 id 由 Agent 写出，不直接放进步骤键）。 */
export const tableStepId = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 16);

export function createRemoveSectionTablesExecutor(options: RemoveSectionTablesOptions): RemoveSectionTablesExecutor {
  const { run, ai, model, materials } = options;
  const initial = parseRemoveSectionTablesState(options.state ?? null);
  let current = initial.cleanup;
  const attempts = new Map(Object.entries(initial.attempts));
  const targets = materials.decisions.targets;

  /** 读出全部目标小节；不存在的交回 Agent（桌面版读文件的错误原样交给 Agent，这里为固定说明）。 */
  async function readTargets(): Promise<Map<string, string>> {
    const files = await readSectionHtml(run, targets.map((section) => section.file));
    const sections = new Map<string, string>();
    for (const section of targets) {
      const html = files.get(section.file);
      if (html === null || html === undefined) throw new AgentToolRequestRejection(`${section.file} 不存在，无法去除表格`);
      sections.set(section.file, html);
    }
    return sections;
  }

  /** 没有选择模型 / 所选模型不可用（未登记、已停用、未定价、服务未配置）转成暂停（#98）；不计入连续失败。 */
  const chat = async (stepKey: string, messages: ChatMessage[], signal: AbortSignal): Promise<ChatResult> => {
    try {
      return await ai.chat({ provider: model.provider, model: model.model, messages, stepKey }, { signal });
    } catch (error) {
      throw jobModelUnavailableError(error) ?? error;
    }
  };

  /** 一批：各表格同时转换、依次写回（见文件头）。致命错误与守卫的错误在本批的调用都结束后抛出。 */
  async function runBatch(jobs: readonly TableJob[], settle: ReturnType<typeof createTableSettlement>, signal: AbortSignal): Promise<void> {
    const fatalController = new AbortController();
    const guard = createAiBatchGuard({ signal: AbortSignal.any([signal, fatalController.signal]), ...(options.guardLimit !== undefined ? { limit: options.guardLimit } : {}) });
    let fatal: { error: unknown } | null = null;
    const recordFatal = (error: unknown) => {
      fatal ??= { error };
      fatalController.abort();
    };
    // 写回依次进行（sandbox-runner 的放入不并发）；每次先读出本节的当前 HTML，读出到写入之间没有同节的其他写回。
    let writes: Promise<void> = Promise.resolve();
    const writeBack = (job: TableJob, blocks: readonly string[]): Promise<void> => {
      const next = writes.then(async () => {
        guard.signal.throwIfAborted();
        const html = (await readSectionHtml(run, [job.section.file])).get(job.section.file);
        // 本节文件已不在（转换期间被删除）同样按原表已变化处理。
        if (html === null || html === undefined) throw new TableChangedError();
        const next = applyTableConversion({ html, section: job.section, table: job.table, blocks });
        guard.signal.throwIfAborted();
        await run.writeFiles([{ path: job.section.file, data: Buffer.from(next, 'utf8') }]);
      });
      writes = next.catch(() => {});
      return next;
    };

    async function convertOne(job: TableJob): Promise<void> {
      try {
        guard.signal.throwIfAborted();
        const attempt = (attempts.get(job.key) ?? 0) + 1;
        attempts.set(job.key, attempt);
        const request = tableConversionRequest(job.section, job.table);
        const stepPrefix = `content-table-cleanup:${job.section.id}:${tableStepId(job.key)}:${attempt}`;
        const blocks = await requestWithFollowUp({
          messages: request.messages,
          chat: async (messages, index) => {
            const result = await chat(`${stepPrefix}:${index}`, messages, guard.signal);
            if (result.aborted) throw new JobInterruptedError();
            // 截断的回复不交给检查（桌面版 reject_truncated_output 在模型调用中抛出）。
            if (result.finishReason === 'length') throw new TableConversionTruncatedError();
            guard.signal.throwIfAborted();
            guard.success();
            return result.content;
          },
          evaluate: request.evaluate,
        });
        guard.signal.throwIfAborted();
        await writeBack(job, blocks);
        current = settle(current!, job, true);
      } catch (error) {
        // 本批已中止（守卫触发、致命错误、请求中止）之后的结果按取消处理，不记入状态（继续时重试）。
        if (guard.signal.aborted) return;
        // 本表失败、保留原表：服务商一侧的失败（计入守卫，继续时重试）与结果不可用（清零守卫的计数，不再重试）。
        if (isAiUpstreamFailure(error) || error instanceof FollowUpExhaustedError || error instanceof TableConversionTruncatedError || error instanceof TableChangedError) {
          guard.failure(error);
          current = settle(recordTableFailure(current!, job, { message: error.message, retry: isAiUpstreamFailure(error) }), job, false);
          return;
        }
        // 其余是致命错误：余额不足、任务上限、没有选择模型 / 所选模型不可用（暂停，#98）、中断等 JobAi 的错误，读出与写回失败，程序错误。
        recordFatal(error);
      }
    }

    await Promise.all(jobs.map(convertOne));
    await writes;
    if (fatal !== null) throw (fatal as { error: unknown }).error;
    if (signal.aborted) throw new JobInterruptedError();
    if (guard.error) throw guard.error;
  }

  async function execute(request: AgentToolRequestExecution): Promise<unknown> {
    if (current === null) throw new AgentToolRequestRejection(TABLE_CLEANUP_NOT_ACTIVE_MESSAGE);
    // 已提交或已完成时直接返回保存的结果，不再转换（与桌面版相同：进入下一阶段前失败、继续任务回到本阶段时读取结果）。
    if (current.submission || current.status === 'completed') return tableCleanupResult(current);
    const started = startTableCleanup(current, targets, await readTargets());
    current = started.state;
    await runBatch(started.jobs, createTableSettlement(started.jobs, started.scans), request.signal);
    // 本批结束按文件复查：没有数据表格的小节完成，仍有表格的小节连同原因记为遗留。
    current = finishTableCleanup(current, targets, await readTargets());
    return tableCleanupResult(current);
  }

  return {
    execute,
    state: () => ({ cleanup: current, attempts: Object.fromEntries(attempts) }),
  };
}
