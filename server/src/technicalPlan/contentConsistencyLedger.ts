// 一致性审计的台账提取与 recheck-sections 的执行（路线图第 8 步 8.10f2；docs/SERVER_DESIGN.md 第 7.66 节），取代桌面版
// contentGenerationConsistencyTools.cjs 中的 checkLedgerSections、extractConsistencyLedger 与 recheck-sections 的 execute，以及它们用到的
// aiService.requestJson（collectJsonResponseWithConfig）。纯逻辑（审计范围、台账的复用与记录、核对请求与结果整理、台账 Markdown、重新核对的
// 范围与结果）在 contentConsistency.ts（8.10f1），这里按桌面版的顺序把它们组合起来，执行方式同 adjust-word-count（8.10e2）：
//
// - 台账提取（createConsistencyLedgerChecker 的 extract，8.10f4 在进入审计时调用）：读出审计范围（本轮目标与文件存在的已完成小节）的各节与
//   已保存的台账 → reuseConsistencyLedger（比对修复中续跑且没有缺失的小节时沿用台账，不重写文件）→ 多于一节时预热公共前缀 → 各节同时提交
//   （由网关按“组织 + 服务商”的并发排队），每节经 requestConsistencyJson 核对 → 成功 recordLedgerSuccess、失败 recordLedgerFailure →
//   台账 JSON 与 Markdown 写进工作区并登记为受保护文件（整组替换）。
// - recheck-sections（长时工具，createRecheckSectionsExecutor）：审计状态不在 running 时交回 Agent；planConsistencyRecheck 决定要核对的小节
//   （审计范围内尚无核对结果的），核对方式与台账提取相同，结束后重写台账 JSON 与 Markdown 并刷新登记，返回 consistencyRecheckResult。
// - requestConsistencyJson（桌面版 requestJson）：至多 3 次请求，每次输出解析或整理失败时先请模型修复一次，仍失败再重新请求；3 次都失败时
//   原因为 `failureMessage：最后一次的原因`。整理与校验用 8.10f1 的 parse（与桌面版的 normalizer / validator 相同）。
// - 失败的分类（与 adjust-word-count 相同）：服务商一侧的失败（isAiUpstreamFailure）为本节核对失败，计入连续失败守卫；结果不可用
//   （3 次都不合法）为本节核对失败，清零守卫的计数；两者的原因都记入台账，由主 Agent 重新核对或自行核对（与桌面版相同）。连续 10 个服务商
//   失败且其间没有成功时守卫中止剩余各节，按 AI_UPSTREAM_UNAVAILABLE 结束任务；没有选择模型 / 所选模型不可用暂停任务；余额不足、任务上限、
//   中断、读出与写入失败、程序错误是致命错误：中止剩余各节，按该错误结束。守卫触发、暂停与致命错误时，本批已完成的核对仍写进台账（与桌面版
//   逐节写入台账、结束时总是重写 Markdown 相同；请求已中止时不写）。
// - 步骤键在续跑时可重算：`content-consistency-check:<小节 id>:<n>:<第几次请求>`，修复为 `…:<第几次请求>:repair`；n 为本任务中该小节第几次
//   核对（台账提取与重新核对共用计数）；预热为 `content-consistency-prefix:<m>`。计数由 state() 交给任务、随 checkpoint 保存（8.10f4 写入）。
//
// 材料取服务端的输入：目标、已完成小节、完整目录与全局事实设定由调用方给出（8.10f4 取服务端生成的材料），不读工作区中可能被 Agent 改动的
// 副本；已保存的台账只取受保护文件的登记原件（不读回沙箱中的副本）。日志不记模型输出与正文。进度报告（桌面版 onActivity）不移植。
import type { AgentRun } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import {
  AgentToolRequestRejection,
  createAgentLongTool,
  type AgentLongToolExecutor,
  type AgentLongToolOptions,
  type AgentToolRequestExecution,
} from '../agent/toolRequests.ts';
import { AGENT_TOOL_REQUEST_ARGS_MAX_BYTES } from '../agent/toolRequests.ts';
import type { ChatMessage, ChatResult } from '../ai/gateway.ts';
import { buildJsonRepairMessages, jsonIssues, parseJsonContent } from '../ai/json.ts';
import { createAiBatchGuard, isAiUpstreamFailure, type AiBatchGuard } from '../jobs/aiBatchGuard.ts';
import type { JobModel } from '../jobs/chat.ts';
import { abortableDelay } from '../jobs/control.ts';
import { JobError, JobInterruptedError, type JobAi } from '../jobs/definitions.ts';
import {
  buildLedgerMarkdown,
  CONSISTENCY_LEDGER_FILE,
  CONSISTENCY_LEDGER_JSON,
  CONSISTENCY_LEDGER_VERSION,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  consistencyAuditScope,
  consistencyExtractionRequest,
  consistencyExtractionWarmupMessages,
  consistencyLedgerJson,
  consistencyRecheckResult,
  ConsistencyExtractionOutputError,
  parseConsistencyLedger,
  planConsistencyRecheck,
  RECHECK_SECTIONS_TOOL,
  recordLedgerFailure,
  recordLedgerSuccess,
  reuseConsistencyLedger,
  type ConsistencyAuditScope,
  type ConsistencyAuditSection,
  type ConsistencyLedger,
  type ConsistencyOutlineItem,
  type ConsistencyState,
} from './contentConsistency.ts';
import { CONTENT_PREFIX_WARMUP_SETTLE_MS } from './contentSectionGeneration.ts';
import { SECTION_ID_MAX_LENGTH } from './contentSectionImageTools.ts';
import type { ContentWritingTarget } from './contentSectionWriting.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';
import { TECHNICAL_PLAN_OUTLINE_NODES_MAX } from './outline.ts';

/** 台账 JSON 与 Markdown 的受保护文件分组（桌面版 BASELINE_GROUPS.ledger）。 */
export const CONSISTENCY_LEDGER_GROUP = 'content-consistency-ledger';
/** 一次 JSON 请求至多请求的次数（与桌面版 requestJson 默认的 max_retries 2 相同）。 */
export const CONSISTENCY_JSON_ATTEMPTS = 3;

// ---- requestJson ----

/** 3 次请求（含修复）都没有得到可用结果（桌面版 jsonFailureError）。 */
export class ConsistencyJsonError extends Error {
  constructor(failureMessage: string, reason: string) {
    super(reason ? `${failureMessage}：${reason}` : failureMessage);
    this.name = 'ConsistencyJsonError';
  }
}

/** 输出不能解析为 JSON（parseJsonContent 的错误）。 */
class InvalidJsonOutput extends Error {
  readonly parseError: unknown;
  constructor(parseError: unknown) {
    super(parseError instanceof Error ? parseError.message : String(parseError));
    this.name = 'InvalidJsonOutput';
    this.parseError = parseError;
  }
}

const isOutputError = (error: unknown): error is Error => error instanceof InvalidJsonOutput || error instanceof ConsistencyExtractionOutputError;

/**
 * 请求 JSON 结果（与桌面版 aiService.requestJson / collectJsonResponseWithConfig 相同）：至多 CONSISTENCY_JSON_ATTEMPTS 次请求；每次输出解析或
 * 整理失败时先请模型修复一次（修复消息与 buildJsonRepairMessages 相同），修复结果仍失败、或修复请求遇到服务商一侧的失败时重新请求；都失败时抛
 * ConsistencyJsonError（原因为最后一次的错误说明）。首次请求的错误（服务商失败、中止等）原样抛出；最后一次修复遇到服务商失败时抛出该错误。
 * chat 的 key 为 `<第几次请求>` 或 `<第几次请求>:repair`。
 */
export async function requestConsistencyJson<T>(input: {
  readonly messages: readonly ChatMessage[];
  readonly progressLabel: string;
  readonly failureMessage: string;
  parse(output: unknown): T;
  chat(messages: ChatMessage[], key: string): Promise<string>;
}): Promise<T> {
  const decode = (content: string): T => {
    let raw: unknown;
    try {
      raw = parseJsonContent(content);
    } catch (error) {
      throw new InvalidJsonOutput(error);
    }
    return input.parse(raw);
  };
  for (let attempt = 1; attempt <= CONSISTENCY_JSON_ATTEMPTS; attempt += 1) {
    const content = await input.chat([...input.messages], `${attempt}`);
    let issues: string[];
    try {
      return decode(content);
    } catch (error) {
      if (!isOutputError(error)) throw error;
      issues = jsonIssues(error instanceof InvalidJsonOutput ? error.parseError : error);
    }
    try {
      return decode(await input.chat(buildJsonRepairMessages(content, issues, input.progressLabel), `${attempt}:repair`));
    } catch (error) {
      const upstream = isAiUpstreamFailure(error);
      if (!isOutputError(error) && !upstream) throw error;
      if (attempt === CONSISTENCY_JSON_ATTEMPTS) {
        if (upstream) throw error;
        throw new ConsistencyJsonError(input.failureMessage, error.message.trim());
      }
    }
  }
  throw new TypeError('unreachable');
}

// ---- 台账提取与重新核对 ----

/** 审计范围的输入（8.10f4 取服务端生成的材料）。 */
export interface ConsistencyLedgerMaterials {
  readonly targets: readonly ContentWritingTarget[];
  /** 已完成的其他小节（正文编排决策.json 的 completed_sections）。 */
  readonly completedSections: readonly ContentWritingTarget[];
  /** 完整目录（正文完整目录.json）。 */
  readonly outline: readonly ConsistencyOutlineItem[];
  /** 全局事实设定（全局事实设定.md 的内容）。 */
  readonly facts: string;
}

/** 核对次数与预热次数的计数（随任务的 checkpoint 保存，续跑时据此重算步骤键）。 */
export interface ConsistencyLedgerCounters {
  /** 小节 id → 已开始的核对次数。 */
  readonly checks: Readonly<Record<string, number>>;
  readonly warmups: number;
}

const MAX_COUNTER = 1_000_000;
const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNTER;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析 checkpoint 中的计数（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseConsistencyLedgerCounters(raw: unknown): ConsistencyLedgerCounters {
  if (raw === null || raw === undefined) return { checks: {}, warmups: 0 };
  if (!isRecord(raw) || !isRecord(raw.checks) || !isCounter(raw.warmups) || !Object.values(raw.checks).every(isCounter)) {
    throw new TypeError('一致性核对的计数不合法');
  }
  return { checks: { ...(raw.checks as Record<string, number>) }, warmups: raw.warmups };
}

/** 审计范围中的小节文件不能读取（不存在或过大）：台账提取时由任务处理（8.10f4），recheck-sections 交回 Agent。 */
export class ConsistencySectionUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsistencySectionUnreadableError';
  }
}

export interface ConsistencyLedgerOptions {
  /** 本次执行的工作区（读取各节；台账经受保护文件的登记写入）。 */
  readonly run: Pick<AgentRun, 'readFiles' | 'sandbox' | 'baseline'>;
  readonly ai: JobAi;
  /** 组织选用的文本模型（resolveJobModel）。 */
  readonly model: JobModel;
  readonly materials: ConsistencyLedgerMaterials;
  /** 上次 checkpoint 中的计数。 */
  readonly counters?: ConsistencyLedgerCounters;
  /** 测试用：预热之后的等待。 */
  readonly warmupSettleMs?: number;
  /** 测试用：连续失败守卫的上限（默认 AI_UPSTREAM_FAILURE_LIMIT）。 */
  readonly guardLimit?: number;
}

export interface ConsistencyExtractionOutcome {
  readonly ledger: ConsistencyLedger;
  readonly scope: ConsistencyAuditScope;
  /** 核对失败的小节数（大于 0 时任务写 consistencyLedgerFailureLog）。 */
  readonly failed: number;
  /** 是否沿用了已有台账、没有重写文件（比对修复中续跑且没有缺失的小节）。 */
  readonly unchanged: boolean;
}

export interface ConsistencyLedgerChecker {
  /**
   * 台账提取（桌面版 extractConsistencyLedger）：checkChanges 为审计状态不是 running（核对阶段按正文哈希复用，比对修复中续跑只补缺失的小节）。
   * onProgress 为已有结果的小节数与审计范围的小节数（桌面版保存进审计状态的 extract_completed / extract_total）。
   */
  extract(input: { checkChanges: boolean; signal: AbortSignal; onProgress?: (completed: number, total: number) => void }): Promise<ConsistencyExtractionOutcome>;
  /** 重新核对（recheck-sections 的执行）：sectionIds 为 Agent 给出的小节 id。 */
  recheck(sectionIds: readonly string[], signal: AbortSignal): Promise<ReturnType<typeof consistencyRecheckResult>>;
  /** 当前的计数（保存 checkpoint 时写入）。 */
  counters(): ConsistencyLedgerCounters;
}

export function createConsistencyLedgerChecker(options: ConsistencyLedgerOptions): ConsistencyLedgerChecker {
  const { run, ai, model, materials } = options;
  const initial = parseConsistencyLedgerCounters(options.counters ?? null);
  const checks = new Map(Object.entries(initial.checks));
  let warmups = initial.warmups;
  const warmupSettleMs = options.warmupSettleMs ?? CONTENT_PREFIX_WARMUP_SETTLE_MS;

  /** 审计范围与各节的当前 HTML：目标小节不存在、范围中的小节过大时抛 ConsistencySectionUnreadableError。 */
  async function readScope(): Promise<{ scope: ConsistencyAuditScope; html: Map<string, string> }> {
    let files: Map<string, string | null>;
    try {
      files = await readSectionHtml(run, [...materials.targets, ...materials.completedSections].map((section) => section.file));
    } catch (error) {
      if (error instanceof AgentToolRequestRejection) throw new ConsistencySectionUnreadableError(error.message);
      throw error;
    }
    const existingFiles = new Set([...files].filter(([, html]) => html !== null).map(([file]) => file));
    const scope = consistencyAuditScope({ targets: materials.targets, completedSections: materials.completedSections, outline: materials.outline, existingFiles });
    for (const section of scope.targets) {
      if (!existingFiles.has(section.file)) throw new ConsistencySectionUnreadableError(`${section.file} 不存在，无法进行一致性核对`);
    }
    return { scope, html: new Map([...files].filter((entry): entry is [string, string] => entry[1] !== null)) };
  }

  /** 已保存的台账：只取受保护文件的登记原件（没有登记或续跑后原件不可用时为 null）。 */
  function storedLedger(): ConsistencyLedger | null {
    const original = run.baseline.original(CONSISTENCY_LEDGER_JSON);
    return original === null ? null : parseConsistencyLedger(JSON.parse(original.toString('utf8')) as unknown);
  }

  /** 台账 JSON 与 Markdown 写进工作区并登记为受保护文件（整组替换，桌面版 writeLedgerJson、LEDGER_FILE 与 protectLedger）。 */
  async function writeLedger(sections: readonly ConsistencyAuditSection[], ledger: ConsistencyLedger, signal: AbortSignal): Promise<void> {
    await run.baseline.write(
      run.sandbox,
      CONSISTENCY_LEDGER_GROUP,
      [
        { path: CONSISTENCY_LEDGER_JSON, data: Buffer.from(consistencyLedgerJson(ledger), 'utf8') },
        { path: CONSISTENCY_LEDGER_FILE, data: Buffer.from(buildLedgerMarkdown(sections, ledger), 'utf8') },
      ],
      { replace: true, signal },
    );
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
      const result = await chat(`content-consistency-prefix:${warmups}`, consistencyExtractionWarmupMessages(materials.facts), signal, 1);
      if (result.aborted) throw new JobInterruptedError();
      await abortableDelay(warmupSettleMs, signal);
    } catch (error) {
      if (signal.aborted) throw new JobInterruptedError();
      if (error instanceof JobError) return;
      throw error;
    }
  }

  /**
   * 并发核对指定小节（桌面版 checkLedgerSections）：成功写入 sections，失败原因记入 failures。返回本批结束时的台账与要抛出的错误（守卫触发、
   * 暂停、致命错误与中断，在本批的调用都结束后给出），由调用方先写台账再抛出。
   */
  async function checkSections(
    start: ConsistencyLedger,
    pending: readonly ConsistencyAuditSection[],
    html: ReadonlyMap<string, string>,
    signal: AbortSignal,
    onChecked: (ledger: ConsistencyLedger) => void = () => {},
  ): Promise<{ ledger: ConsistencyLedger; error: unknown }> {
    let ledger = start;
    const fatalController = new AbortController();
    const guard: AiBatchGuard = createAiBatchGuard({ signal: AbortSignal.any([signal, fatalController.signal]), ...(options.guardLimit !== undefined ? { limit: options.guardLimit } : {}) });
    let fatal: { error: unknown } | null = null;
    const recordFatal = (error: unknown) => {
      fatal ??= { error };
      fatalController.abort();
    };

    async function checkOne(section: ConsistencyAuditSection): Promise<void> {
      try {
        guard.signal.throwIfAborted();
        const n = (checks.get(section.id) ?? 0) + 1;
        checks.set(section.id, n);
        const content = html.get(section.file)!;
        const request = consistencyExtractionRequest(section, content, materials.facts);
        const result = await requestConsistencyJson({
          messages: request.messages,
          progressLabel: request.progressLabel,
          failureMessage: request.failureMessage,
          parse: request.parse,
          chat: async (messages, key) => {
            const reply = await chat(`content-consistency-check:${section.id}:${n}:${key}`, messages, guard.signal);
            if (reply.aborted) throw new JobInterruptedError();
            guard.signal.throwIfAborted();
            return reply.content;
          },
        });
        guard.signal.throwIfAborted();
        guard.success();
        ledger = recordLedgerSuccess(ledger, section, content, result);
        onChecked(ledger);
      } catch (error) {
        // 本批已中止（守卫触发、致命错误、请求中止）之后的结果按取消处理，不记入台账。
        if (guard.signal.aborted) return;
        // 本节核对失败：服务商一侧的失败（计入守卫）与结果不可用（清零守卫的计数），原因记入台账交给主 Agent。
        if (isAiUpstreamFailure(error) || error instanceof ConsistencyJsonError) {
          guard.failure(error);
          ledger = recordLedgerFailure(ledger, section.id, error.message);
          return;
        }
        // 其余是致命错误：余额不足、任务上限、没有选择模型 / 所选模型不可用（暂停，#98）、中断等 JobAi 的错误，程序错误。
        recordFatal(error);
      }
    }

    if (pending.length > 1) {
      try {
        await warmUp(guard.signal);
      } catch (error) {
        recordFatal(error);
      }
    }
    if (fatal === null) await Promise.all(pending.map(checkOne));
    if (fatal !== null) return { ledger, error: (fatal as { error: unknown }).error };
    if (signal.aborted) return { ledger, error: new JobInterruptedError() };
    return { ledger, error: guard.error };
  }

  /** 写台账后抛出本批的错误（请求已中止时不写；写入失败时仍抛出本批的错误）。 */
  async function settle(sections: readonly ConsistencyAuditSection[], batch: { ledger: ConsistencyLedger; error: unknown }, signal: AbortSignal): Promise<ConsistencyLedger> {
    if (batch.error === null) {
      await writeLedger(sections, batch.ledger, signal);
      return batch.ledger;
    }
    if (!signal.aborted) {
      try {
        await writeLedger(sections, batch.ledger, signal);
      } catch {
        // 保留本批的错误。
      }
    }
    throw batch.error;
  }

  async function extract(input: { checkChanges: boolean; signal: AbortSignal; onProgress?: (completed: number, total: number) => void }): Promise<ConsistencyExtractionOutcome> {
    const { scope, html } = await readScope();
    const reused = reuseConsistencyLedger({ sections: scope.sections, stored: storedLedger(), html, checkChanges: input.checkChanges });
    // 比对修复中续跑且没有缺失的小节时直接沿用台账，不重写文件（与桌面版相同）。
    if (reused.unchanged) return { ledger: reused.ledger, scope, failed: 0, unchanged: true };
    const total = scope.sections.length;
    const done = (ledger: ConsistencyLedger) => scope.sections.filter((section) => ledger.sections[section.id]).length;
    input.onProgress?.(done(reused.ledger), total);
    const batch = reused.pending.length
      ? await checkSections(reused.ledger, reused.pending, html, input.signal, (current) => input.onProgress?.(done(current), total))
      : { ledger: reused.ledger, error: null };
    const ledger = await settle(scope.sections, batch, input.signal);
    return { ledger, scope, failed: Object.keys(ledger.failures).length, unchanged: false };
  }

  async function recheck(sectionIds: readonly string[], signal: AbortSignal): Promise<ReturnType<typeof consistencyRecheckResult>> {
    const { scope, html } = await readScope();
    const stored = storedLedger();
    // 比对修复阶段一定已有台账（台账提取后才进入 running）；没有是程序错误。
    if (stored === null) throw new TypeError('一致性台账不可用');
    const ledger: ConsistencyLedger = { ...stored, version: stored.version ?? CONSISTENCY_LEDGER_VERSION };
    const { pending, skipped } = planConsistencyRecheck(sectionIds, scope.sections, ledger);
    // 与桌面版相同：结束时总是重写台账 Markdown 并刷新登记。
    const next = await settle(scope.sections, pending.length ? await checkSections(ledger, pending, html, signal) : { ledger, error: null }, signal);
    return consistencyRecheckResult(sectionIds, skipped, next);
  }

  return {
    extract,
    recheck,
    counters: () => ({ checks: Object.fromEntries(checks), warmups }),
  };
}

// ---- recheck-sections ----

/**
 * 内部入口一侧的工具（登记在 src/agent/toolRegistry.ts）。参数与桌面版相同（section_ids：至少一项、不重复、每项非空），另限定每项至多
 * SECTION_ID_MAX_LENGTH 个字符、至多 TECHNICAL_PLAN_OUTLINE_NODES_MAX 项（与 list-section-images 相同）；次数与频率上限与 generate-sections 相同。
 */
export const RECHECK_SECTIONS_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: RECHECK_SECTIONS_TOOL,
  argumentsSchema: {
    type: 'object',
    properties: {
      section_ids: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: SECTION_ID_MAX_LENGTH },
        minItems: 1,
        maxItems: TECHNICAL_PLAN_OUTLINE_NODES_MAX,
        uniqueItems: true,
      },
    },
    required: ['section_ids'],
    additionalProperties: false,
  },
  maxArgumentBytes: AGENT_TOOL_REQUEST_ARGS_MAX_BYTES,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const recheckSectionsTool = createAgentLongTool(RECHECK_SECTIONS_TOOL_OPTIONS);

/**
 * recheck-sections 的执行函数（8.10f4 经阶段提示词的 longTools 给出）：审计状态不在 running 时交回 Agent（与桌面版 requireAuditing 相同）；
 * 审计范围中的小节文件不存在或过大时交回 Agent（固定说明）。服务端连续失败、暂停与致命错误按 checker 抛出（执行者按该错误结束）。
 */
export function createRecheckSectionsExecutor(input: { checker: ConsistencyLedgerChecker; consistency: () => ConsistencyState | null }): AgentLongToolExecutor {
  return async (request: AgentToolRequestExecution): Promise<unknown> => {
    const state = input.consistency();
    if (!state || state.status !== 'running') throw new AgentToolRequestRejection(CONSISTENCY_NOT_RUNNING_MESSAGE);
    const sectionIds = (request.args as { section_ids: string[] }).section_ids;
    try {
      return await input.checker.recheck(sectionIds, request.signal);
    } catch (error) {
      if (error instanceof ConsistencySectionUnreadableError) throw new AgentToolRequestRejection(error.message);
      throw error;
    }
  };
}
