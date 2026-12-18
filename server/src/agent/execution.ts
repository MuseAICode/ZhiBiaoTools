// worker 端的 Agent 执行（路线图第 8 步 8.6d1、8.6d2；docs/SERVER_DESIGN.md 第 7.27、7.28 节）。
//
// 桌面版的 piRuntimeService.runTask 在主进程中驱动 Pi 会话；Web 版的 Pi 会话在 agent 沙箱中，由 worker 逐条提示词驱动（#90）：
// 沙箱内的入口每次只执行一条提示词，阶段、提交校验、修复与重试、续跑的现场都在 worker 一侧。执行者给 agent 队列中登记了
// agentWorkspace 的任务提供 context.agent（src/jobs/runner.ts），任务经它：
// - open()：新建沙箱（任务类型登记的模板），为本次执行签发任务令牌（有效期 = 模板的入口墙钟），续跑时放入上次的工作区快照并从
//   checkpoint 重建受保护文件的登记、取回原件（8.5c、8.6c2b）；
// - prompt()：每条提示词之前先还原被改动的受保护文件，再经 runAgentPrompt 执行（先写下本阶段的业务工具，8.6c1）；
// - runStage()：一个阶段的提交校验与修复（与桌面版相同的提交策略，src/agent/submission.ts），执行失败按原因重试；
// - compact()（8.6d2）：阶段交接的上下文压缩（与桌面版 runStageCompaction 相同）：开始前登记待补压缩，成功或无需压缩时清除；
//   可选压缩失败时按原上下文继续并保留登记，续跑时在该阶段要求发出前补做；该阶段的要求发出后不再补做；
// - assistantText()（8.6d2）：从工作区的会话文件取回 Agent 最后一条回复的全文（不经入口的标准输出，按不可信内容处理）；
// - checkpoint()：先还原受保护文件，再经 context.agentWorkspace.saveCheckpoint 保存快照与 checkpoint（会话文件名、阶段、
//   已发出的阶段、待补压缩、受保护文件的登记、同时保存的快照 id 与任务自己的状态）；超出存储配额时 JobStorageQuotaError，会话随沙箱结束；
// - close()：销毁沙箱、作废令牌（任务在 finally 中调用，withAgentRun 代为调用）。
// - childPrompt() / removeFiles()（8.10c3b2）：长时工具执行期间在同一沙箱内运行子会话（同一令牌，同时至多 AGENT_CHILD_SESSION_CONCURRENCY
//   个，失败按数据库中的事实判断），删除工作区中的文件（还原本批以外被子会话新建的小节）。
// - 跨任务续用（8.7b，桌面版 persistent_task.mode = 'resume'）：调整类任务首次执行时经 open({ continueFrom }) 接着另一个任务的会话
//   （src/agent/continuation.ts 按快照 id 找到与当前快照同一对的现场）：放入该类任务当前的快照，续接会话与受保护文件的登记，阶段、
//   已发出的阶段与待补压缩清空（新任务的要求照常发出）。之后的检查点与续跑与普通任务相同。失败后重试（8.10b2，retainStages）接着的是
//   同一件事的失败任务，阶段、已发出的阶段与待补压缩保留（任务只发“继续之前的任务”）。
//
// - 第二个持久会话（8.11c0，#168 决定 1 选 A）：提示词、阶段与压缩可以指定命名会话（session，任务代码中的常量；每次执行至多
//   AGENT_MAX_NAMED_SESSIONS 个），与主会话在同一沙箱、同一任务令牌中运行：会话文件、阶段、已发出的阶段与待补压缩各自独立，随同一个
//   检查点保存（工作区快照同时包含各会话文件），续跑时各自恢复；轮数、费用与计费都计入同一任务（同一令牌经 agent-gw 计入）。
//   主会话与命名会话的提示词与压缩逐条进行（同一时刻至多一条，后来的排队等待，不失败）：业务工具的范围（8.6c1，按本次执行写下）
//   因此始终是正在执行的那一条的阶段工具，命名会话的提示词调用不了主会话阶段的业务工具，反之亦然；同时在途的模型请求至多为这一条加
//   AGENT_CHILD_SESSION_CONCURRENCY 个子会话，不超过 agent-gw 每令牌的限额。受保护文件、令牌、网络与“写入失败即作废”对两个会话
//   相同（同一个登记与同一个沙箱）。与子会话（8.10c3b2）不同：子会话只在长时工具执行期间运行、不登记业务工具、不跨执行续用。
//   会话文件互相保护（8.11c）：有命名会话时，每条提示词与压缩之前先还原受保护文件，再把其他会话的会话文件登记为受保护文件（分组
//   AGENT_SESSION_GUARD_GROUP，整组替换；自己的会话文件解除登记，可以追加）。一个会话改动另一个会话的会话文件，在下一条提示词、压缩、
//   提交校验或检查点之前放回原件，另一个会话续接的始终是它自己写出的上下文。
//   跨任务续用（continueFrom）时只续接主会话，命名会话不带过去（与桌面版新任务新建还原会话相同，8.11c）；失败后重试（retainStages）
//   时命名会话与主会话一样保留会话文件与阶段。
// 入口的结果与失败代码都是沙箱的说法，不被采信：失败后按数据库中的事实判断原因（#92 登记）——本次执行的失败报告（8.4b）、任务的
// 费用与轮数上限（8.3a）、任务是否仍在本次执行中、令牌是否已到期，入口报告模型调用失败时再看模型调用路由在本条提示词（或压缩）
// 中记下的拒绝原因（8.6d3，src/agent/modelRejections.ts：余额不足暂停、模型不可用失败）；只有这些都不能说明时，才按入口的代码决定
// 是否重试（模型调用失败、连不上平台入口）或失败。给用户看的说明都是固定的文字，不含入口的输出、Agent 写出的内容与文件名。
// 本次执行的墙钟（令牌有效期）在 worker 一侧累计执行：每次执行入口时只给剩余的时间，到期即以 AGENT_TIME_LIMIT 失败。
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { withOrgContext, type TenantContext } from '../db/tenant.ts';
import {
  JobBalanceExhaustedError,
  JobError,
  JobInterruptedError,
  JobModelUnavailableError,
  JobStorageQuotaError,
  JobTaskLimitError,
  type JobContext,
} from '../jobs/definitions.ts';
import { createSandboxWithRetry } from '../sandbox/createWithRetry.ts';
import { SandboxArchiveError, archivePathKey, validateRelativePath, visitArchive } from '../sandbox/archive.ts';
import { SandboxError, type SandboxRef } from '../sandbox/driver.ts';
import { AGENT_ENTRY_COMMAND, SANDBOX_TEMPLATES } from '../sandbox/templates.ts';
import type { RunRef } from '../jobs/store.ts';
import { findAgentJobBudget } from './budget.ts';
import { AGENT_SESSION_FILE_READ_MAX_BYTES, agentAssistantTextLimit, extractAgentAssistantText, type AgentAssistantText } from './assistantText.ts';
import {
  AGENT_COMPACTION_INSTRUCTIONS_MAX_CHARS,
  AGENT_ENTRY_FAILED_CODE,
  encodeAgentEntryRequest,
  AGENT_MAX_TURNS_PER_PROMPT,
  AGENT_CHILD_TIMEOUT_RANGE,
  AGENT_NATIVE_TOOLS,
  runAgentChildPrompt,
  runAgentCompaction,
  runAgentPrompt,
  runAgentRemove,
  type AgentEntryErrorCode,
  type AgentEntryResult,
  type AgentNativeTool,
  type AgentPromptTool,
} from './entry.ts';
import { AGENT_REPORTED_FAILURE_CODE, AGENT_REPORTED_FAILURE_FALLBACK_MESSAGE, findAgentFailureReport } from './failureReport.ts';
import { agentModelRejectionMark, agentModelRejectionSince } from './modelRejections.ts';
import {
  buildAgentExecutionRetryPrompt,
  buildAgentSubmissionRepairPrompt,
  createAgentSubmissionPolicy,
  restoredFilesNotice,
  AGENT_MAX_EXECUTION_RETRIES,
  type AgentSubmissionIssue,
  type AgentSubmissionReport,
} from './submission.ts';
import { issueAgentJobToken, revokeAgentJobTokens, type IssuedAgentToken } from './tokenStore.ts';
import { serveAgentToolRequests, type AgentLongToolExecutor } from './toolRequests.ts';
import { createAgentWorkspaceBaseline, type AgentWorkspaceBaseline, type AgentWorkspaceBaselineState } from './workspaceBaseline.ts';
import { AGENT_WORKSPACE_REJECTED_CODE, AGENT_WORKSPACE_RESTORE_FAILED_CODE, agentWorkspaceRejectedMessage, agentWorkspaceRejectionCategory, type JobAgentWorkspace } from './workspaceJob.ts';
import type { WorkspaceSandboxDriver } from './workspaceSandbox.ts';

/** agent 队列可用的沙箱模板（templates.ts）：正文生成类任务用 agent-content（2 小时），其余用 agent（30 分钟）。 */
export const AGENT_SANDBOX_TEMPLATES = ['agent', 'agent-content'] as const;
export type AgentSandboxTemplate = (typeof AGENT_SANDBOX_TEMPLATES)[number];

export const AGENT_TIME_LIMIT_CODE = 'AGENT_TIME_LIMIT';
export const AGENT_SANDBOX_FAILED_CODE = 'AGENT_SANDBOX_FAILED';
export const AGENT_SANDBOX_BUSY_CODE = 'AGENT_SANDBOX_BUSY';
export const AGENT_UNAVAILABLE_CODE = 'AGENT_UNAVAILABLE';
export const AGENT_MODEL_FAILED_CODE = 'AGENT_MODEL_FAILED';
export const AGENT_GATEWAY_FAILED_CODE = 'AGENT_GATEWAY_FAILED';
export const AGENT_PROMPT_TURN_LIMIT_CODE = 'AGENT_PROMPT_TURN_LIMIT';
export const AGENT_SESSION_INVALID_CODE = 'AGENT_SESSION_INVALID';
export const AGENT_SUBMISSION_FAILED_CODE = 'AGENT_SUBMISSION_FAILED';
export const AGENT_COMPACTION_FAILED_CODE = 'AGENT_COMPACTION_FAILED';

const SANDBOX_FAILED_MESSAGE = 'Agent 沙箱执行失败，任务已停止，请稍后重新发起';
const SESSION_MISSING_MESSAGE = '上次保存的 Agent 会话不可用，请重新发起任务';
const SESSION_INVALID_MESSAGE = 'Agent 会话不可用，任务已停止，请重新发起任务';
/** 模型调用失败与连不上平台入口时给 Agent 与用户看的原因（固定文字，不采信沙箱的说法）。 */
const MODEL_FAILED_REASON = '模型调用失败';
const GATEWAY_FAILED_REASON = '连接平台服务失败';
const COMPACTION_FAILED_MESSAGE = 'Agent 上下文压缩失败，任务已停止，请稍后重新发起';
/** 可选压缩按原上下文继续的入口代码（判断完数据库中的事实之后）：模型调用失败、连不上平台入口、入口内部错误。 */
const OPTIONAL_COMPACTION_TOLERATED: readonly AgentEntryErrorCode[] = ['MODEL_FAILED', 'GATEWAY_UNAVAILABLE', 'GATEWAY_FAILED', 'INTERNAL'];

/** 新建沙箱时 SANDBOX_BUSY / SANDBOX_UNAVAILABLE 的重试间隔（与导出相同的起步值）。 */
export const AGENT_SANDBOX_CREATE_DELAYS_MS: readonly number[] = Object.freeze([5_000, 15_000, 30_000]);

/** checkpoint 中执行者的现场放在这个键下，任务自己的状态在 task 下。 */
const CHECKPOINT_VERSION = 1;
/** 阶段名：任务代码中的常量（与受保护文件的分组名同一规则）。 */
const STAGE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_STAGE_INDEX = 10_000;
const SNAPSHOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 每次执行至多的命名会话（8.11c0：正文生成的原方案还原会话）。 */
export const AGENT_MAX_NAMED_SESSIONS = 1;
/** 其他会话的会话文件的受保护文件分组（8.11c，见文件头）。任务不使用这个分组名。 */
export const AGENT_SESSION_GUARD_GROUP = 'agent-sessions';
const AGENT_SESSION_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

/** readFiles 的默认上限。 */
export const AGENT_READ_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const AGENT_READ_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
export const AGENT_READ_MAX_FILES = 256;
/** writeFiles 的上限。 */
export const AGENT_WRITE_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const AGENT_WRITE_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
export const AGENT_WRITE_MAX_FILES = 256;

/**
 * 子会话（8.10c3b2）：同一次执行中同时运行的子会话至多这么多个，超出的排队。agent-gw 限定同一令牌同时进行的请求至多 4 个
 * （gateway.ts 的 maxInFlightPerToken），主会话在长时工具执行期间占 1 个（等待工具结果），每个子会话同时至多 1 个模型调用。
 * 桌面版按文本并发上限的 2 倍限制子 Agent 数（agentService.cjs 的 CHILD_AGENT_CONCURRENCY_MULTIPLIER）。
 */
export const AGENT_CHILD_SESSION_CONCURRENCY = 3;
/** 子会话一条提示词之内至多的轮数（桌面版 CHILD_AGENT_MAX_TURNS_PER_PROMPT）。 */
export const AGENT_CHILD_MAX_TURNS_PER_PROMPT = 100;
/** 子会话一条提示词的墙钟（桌面版子任务的 timeout_ms 30 分钟；由入口执行）。 */
export const AGENT_CHILD_TIMEOUT_MS = 30 * 60_000;
/** 入口没有在墙钟到期后按时结束时，worker 再等这么久后中止 exec（终止整个沙箱）。 */
export const AGENT_CHILD_TIMEOUT_GRACE_MS = 60_000;

/** 组织选用的模型的上下文长度与输出上限（入口的 Pi 会话按它压缩与截断，8.6b）。 */
export interface AgentModelLimits {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

/** 未给出时的模型上限（与桌面版 context_length_limit 的默认值、输出上限 32,768 相同，再截到平台的 AI_MAX_OUTPUT_TOKENS）。 */
export const DEFAULT_AGENT_CONTEXT_WINDOW = 400_000;
export const DEFAULT_AGENT_MAX_OUTPUT_TOKENS = 32_768;

/** 待补的阶段交接压缩（桌面版 compaction_pending）：压缩完成前登记，续跑时在该阶段的要求发出前补做。 */
export interface AgentCompactionPending {
  /** 压缩之后要进入的阶段。 */
  readonly stage: string;
  readonly instructions: string;
  /** 可选压缩：失败时按原上下文继续。 */
  readonly optional: boolean;
}

/** 一个会话的现场（主会话的各项直接写在 AgentRunState 中，命名会话的在 sessions 中，8.11c0）。 */
export interface AgentSessionState {
  readonly session: string | null;
  readonly stage: string | null;
  readonly stageIndex: number;
  readonly promptedStage: string | null;
  readonly compactionPending: AgentCompactionPending | null;
}

/** 写进 jobs.checkpoint 的执行者现场（不含任何令牌与文件内容）。 */
export interface AgentRunState {
  readonly version: 1;
  /** Pi 的会话文件名（工作区 pi-sessions/ 中）；还没有会话时为 null。 */
  readonly session: string | null;
  /** 当前阶段与序号（任务给出）；还没有发出提示词时为 null / 0。 */
  readonly stage: string | null;
  readonly stageIndex: number;
  /** 已在会话中发出过要求的阶段（桌面版 prompted_stage）：续跑时任务据此只发“继续之前的任务”。 */
  readonly promptedStage: string | null;
  /** 待补的阶段交接压缩（8.6d2）；8.6d1 写下的 checkpoint 没有这一项，按 null 读出。 */
  readonly compactionPending: AgentCompactionPending | null;
  /** 受保护文件的登记（8.6c2b 的 toState）。 */
  readonly baseline: AgentWorkspaceBaselineState;
  /**
   * 与本现场同时保存的工作区快照 id（8.7b）：续跑与跨任务续用时放入的快照须是它，否则会话与快照不是同一对、不可用。
   * 8.7b 之前写下的现场没有这一项，按 null 读出（续跑时不核对）。
   */
  readonly snapshot: string | null;
  /**
   * 命名会话的现场（8.11c0，会话名 → 现场）：没有命名会话时不写这一项，8.11c0 之前写下的现场没有，按空读出。各会话的会话文件互不相同。
   */
  readonly sessions?: Readonly<Record<string, AgentSessionState>>;
}

export interface AgentRunCheckpoint {
  readonly agent: AgentRunState;
  readonly task: Record<string, unknown> | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const isStage = (value: unknown): value is string => typeof value === 'string' && STAGE_PATTERN.test(value);

const isCompactionInstructions = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= AGENT_COMPACTION_INSTRUCTIONS_MAX_CHARS;

function parseCompactionPending(value: unknown): AgentCompactionPending | null {
  if (value === null) return null;
  if (!isPlainObject(value) || Object.keys(value).length !== 3 || !isStage(value.stage) || !isCompactionInstructions(value.instructions) || typeof value.optional !== 'boolean') {
    throw new TypeError('Agent 的 checkpoint 不合法');
  }
  return { stage: value.stage, instructions: value.instructions, optional: value.optional };
}

const isSessionFile = (value: unknown): value is string => typeof value === 'string' && AGENT_SESSION_FILE.test(value);

/** 一个命名会话的现场（逐项检查，形状不对时抛 TypeError）。 */
function parseSessionState(value: unknown): AgentSessionState {
  if (!isPlainObject(value) || Object.keys(value).length !== 5) throw new TypeError('Agent 的 checkpoint 不合法');
  const { session, stage, stageIndex, promptedStage } = value;
  if (
    (session !== null && !isSessionFile(session)) ||
    (stage !== null && !isStage(stage)) ||
    !Number.isSafeInteger(stageIndex) || (stageIndex as number) < 0 || (stageIndex as number) > MAX_STAGE_INDEX ||
    (promptedStage !== null && !isStage(promptedStage))
  ) {
    throw new TypeError('Agent 的 checkpoint 不合法');
  }
  return { session, stage, stageIndex: stageIndex as number, promptedStage, compactionPending: parseCompactionPending(value.compactionPending) };
}

/** 命名会话（8.11c0）：名称合法、至多 AGENT_MAX_NAMED_SESSIONS 个，会话文件与主会话及彼此都不相同。 */
function parseNamedSessions(value: unknown, main: string | null): Record<string, AgentSessionState> {
  if (!isPlainObject(value)) throw new TypeError('Agent 的 checkpoint 不合法');
  const entries = Object.entries(value);
  if (entries.length > AGENT_MAX_NAMED_SESSIONS) throw new TypeError('Agent 的 checkpoint 不合法');
  const files = new Set(main === null ? [] : [main]);
  const result: Record<string, AgentSessionState> = {};
  for (const [name, raw] of entries) {
    if (!isStage(name)) throw new TypeError('Agent 的 checkpoint 不合法');
    const state = parseSessionState(raw);
    if (state.session !== null) {
      if (files.has(state.session)) throw new TypeError('Agent 的 checkpoint 不合法');
      files.add(state.session);
    }
    result[name] = state;
  }
  return result;
}

/**
 * 从 jobs.checkpoint 读出执行者的现场：checkpoint 为 null 或没有 agent 键时返回 null（首次执行，或任务自己保存的 checkpoint）；
 * 形状不对时抛 TypeError（checkpoint 由 worker 写入，仍逐项检查）。受保护文件的登记由 createAgentWorkspaceBaseline 再检查。
 */
export function parseAgentRunCheckpoint(checkpoint: Record<string, unknown> | null): AgentRunCheckpoint | null {
  if (checkpoint === null || !Object.hasOwn(checkpoint, 'agent')) return null;
  const agent = checkpoint.agent;
  const task = Object.hasOwn(checkpoint, 'task') ? checkpoint.task : null;
  if (!isPlainObject(agent) || (task !== null && !isPlainObject(task))) throw new TypeError('Agent 的 checkpoint 不合法');
  const { version, session, stage, stageIndex, promptedStage, baseline } = agent;
  const snapshot = Object.hasOwn(agent, 'snapshot') ? agent.snapshot : null;
  if (
    version !== CHECKPOINT_VERSION ||
    (session !== null && !isSessionFile(session)) ||
    (stage !== null && !isStage(stage)) ||
    !Number.isSafeInteger(stageIndex) || (stageIndex as number) < 0 || (stageIndex as number) > MAX_STAGE_INDEX ||
    (promptedStage !== null && !isStage(promptedStage)) ||
    (snapshot !== null && (typeof snapshot !== 'string' || !SNAPSHOT_ID.test(snapshot))) ||
    !isPlainObject(baseline)
  ) {
    throw new TypeError('Agent 的 checkpoint 不合法');
  }
  const sessions = Object.hasOwn(agent, 'sessions') ? parseNamedSessions(agent.sessions, session as string | null) : {};
  return {
    agent: {
      version: CHECKPOINT_VERSION,
      session: session as string | null,
      stage: stage as string | null,
      stageIndex: stageIndex as number,
      promptedStage: promptedStage as string | null,
      compactionPending: parseCompactionPending(Object.hasOwn(agent, 'compactionPending') ? agent.compactionPending : null),
      baseline: baseline as unknown as AgentWorkspaceBaselineState,
      snapshot: snapshot as string | null,
      ...(Object.keys(sessions).length > 0 ? { sessions } : {}),
    },
    task: task as Record<string, unknown> | null,
  };
}

/** 一条提示词。会话由执行者管理（续接上一条的会话文件），不由任务指定。 */
export interface AgentPromptInput {
  /**
   * 命名会话（8.11c0，任务代码中的常量，与阶段名同一规则）：省略时为主会话。命名会话有自己的会话文件、阶段与已发出的阶段，
   * 与主会话的提示词逐条进行（见文件头）。
   */
  readonly session?: string;
  /** 本条提示词所属的阶段（任务代码中的常量）。 */
  readonly stage: string;
  /** 阶段序号；省略时沿用当前的。 */
  readonly stageIndex?: number;
  readonly prompt: string;
  /** 启用的原生工具、本地工具与业务工具（业务工具须是任务类型登记的 agentTools 的子集）。 */
  readonly tools: readonly AgentPromptTool[];
  /** 本条提示词之内至多的轮数；省略时为入口的上限。 */
  readonly maxTurns?: number;
  readonly jsonSchemas?: Readonly<Record<string, unknown>>;
  /** 生成配置中的“HTML 配图版式优化”（8.10d5c）：写进入口的请求，只影响配图工具桩的说明。 */
  readonly htmlImageOptimization?: boolean;
  /** 章节重写（8.11d1）：写进入口的请求，只影响配图工具桩的说明（任务文件与清单在 单节修改 子目录）。 */
  readonly sectionModification?: boolean;
  /**
   * 本条提示词执行期间由执行者执行的长时业务工具（8.10c2b1，src/agent/toolRequests.ts）：工具名 → 执行函数。工具名须是任务类型
   * 登记的 agentTools；Agent 调用这些工具时内部入口只登记请求并等待，执行者认领、执行并写下结果。执行函数抛出
   * AgentToolRequestRejection 时说明交给 Agent、本条提示词继续；抛出其他错误时入口被中止（沙箱随之不可用），prompt 按该错误结束
   * （中止时为 JobInterruptedError）。
   */
  readonly longTools?: Readonly<Record<string, AgentLongToolExecutor>>;
}

export interface AgentPromptOutcome {
  readonly turns: number;
  readonly stopReason: 'stop' | 'length';
  /** 发出提示词之前还原的受保护文件。 */
  readonly restored: readonly string[];
}

/**
 * 执行失败、可以在同一会话中重试（模型调用失败、连不上平台入口）：原因是固定的文字。runStage 按 maxExecutionRetries 重试，
 * 用完后以 jobError 失败；任务直接调用 prompt 时自行决定。
 */
export class AgentPromptRetryableError extends Error {
  readonly reason: string;
  readonly jobError: JobError;

  constructor(reason: string, jobError: JobError) {
    super(reason, { cause: jobError });
    this.name = 'AgentPromptRetryableError';
    this.reason = reason;
    this.jobError = jobError;
  }
}

/** 子会话的一条提示词（8.10c3b2，桌面版 editContentSections 的子 Agent）。 */
export interface AgentChildPromptInput {
  readonly prompt: string;
  /** 续接的子会话（同一次执行中的执行重试，取上一次结果的 session）；省略或 null 时新建。 */
  readonly session?: string | null;
  /** 启用的原生工具；省略时为全部原生工具（桌面版 SECTION_EDIT_CHILD_TOOLS，另有沙箱内处理的 report-failure）。 */
  readonly tools?: readonly AgentNativeTool[];
  /** 省略时为 AGENT_CHILD_MAX_TURNS_PER_PROMPT。 */
  readonly maxTurns?: number;
  /** 本条提示词的墙钟；省略时为 AGENT_CHILD_TIMEOUT_MS（不超过本次执行剩余的时间）。 */
  readonly timeoutMs?: number;
  /** 中止本条提示词：中止 exec 会终止整个沙箱，只用于本批因致命错误放弃时。 */
  readonly signal?: AbortSignal;
}

/**
 * 子会话一条提示词的结果。completed：正常结束；reported：子 Agent 报告失败（reason 为它写的原因，来自沙箱，只作为纯文本交回同一个
 * 主 Agent）；turn-limit / time-limit：轮数或墙钟到达上限；session-invalid：子会话文件不可用（被改动或删除）；model-failed：模型调用
 * 失败或连不上平台入口（按数据库中的事实判断之后仍可重试，reason 为固定文字），调用方可以在同一子会话中重试。
 * 余额不足、任务上限、模型不可用、任务已不在执行、本次执行的时限、沙箱失败、结果不符合协议等由调用方的任务处理，按原因抛出。
 */
export interface AgentChildPromptOutcome {
  readonly status: 'completed' | 'reported' | 'turn-limit' | 'time-limit' | 'session-invalid' | 'model-failed';
  /** 子会话文件名（续接用）；入口没有写出会话文件时为 null。 */
  readonly session: string | null;
  readonly turns: number;
  readonly reason: string | null;
}

/** 阶段交接的上下文压缩（8.6d2，桌面版 compact_before_prompt）。 */
export interface AgentCompactionInput {
  /** 压缩的会话（8.11c0）：省略时为主会话。 */
  readonly session?: string;
  /** 压缩之后要进入的阶段（任务代码中的常量）。 */
  readonly stage: string;
  /** 压缩指令（总结时保留什么、不摘录什么）。 */
  readonly instructions: string;
  /** 可选压缩（默认 false）：模型调用失败等时按原上下文继续，登记保留到该阶段的要求发出为止。必须的压缩失败时任务失败。 */
  readonly optional?: boolean;
  /** 给出时，登记待补压缩之后、压缩之前保存检查点（与桌面版相同：压缩中被暂停时，续跑在该阶段要求发出前补做）。 */
  readonly checkpoint?: { readonly task: Record<string, unknown> | null; readonly progress?: number };
}

/** compact 的结果：compacted 已压缩；noop 无需压缩（还没有会话、会话太短、刚压缩过）；failed 可选压缩失败、按原上下文继续。 */
export type AgentCompactionStatus = 'compacted' | 'noop' | 'failed';

export interface AgentStageOptions<V> extends AgentPromptInput {
  /** 本阶段的结果文件（执行重试的提示词中给出，与桌面版 output_file 相同）。 */
  readonly outputFile: string;
  /** 执行失败后的重试次数（0～3，默认 1，与桌面版 max_retries 相同）。 */
  readonly maxExecutionRetries?: number;
  /**
   * 提交校验：按固定规则校验工作区中的结果（经 run.readFiles 读取，内容按不可信数据处理；受保护文件只用 baseline.original）。
   * attempt 为第几次提交，restored 为校验前刚还原的受保护文件。
   */
  validate(input: { attempt: number; restored: readonly string[] }): Promise<AgentSubmissionReport<V>>;
  /** 提交修复中的业务说明（文件与工具细节）；省略时为“本次结果文件：…。在当前会话和工作区修复，保留已完成内容。” */
  repairPrompt?(input: { report: AgentSubmissionReport<V>; mode: 'normal' | 'change-strategy' | 'minimum'; attempt: number }): string | Promise<string>;
  /** 执行失败后的重试提示词；返回 null 时不重试、按失败结束；省略时用桌面版的默认说明。 */
  retryPrompt?(input: { reason: string; attempt: number; maxRetries: number }): string | null | Promise<string | null>;
  /** 给出时，每条提示词成功执行之后（提交校验之前）保存检查点，任务的状态取它的返回值。 */
  checkpointAfterPrompt?(): Record<string, unknown> | null;
}

export interface AgentStageResult<V> {
  readonly value: V | null;
  /** 接受时仍遗留的问题（质量问题，或连续两次没有进展后接受的问题）。 */
  readonly acceptedIssues: readonly AgentSubmissionIssue[];
  /** 本阶段发出的提交修复次数与执行重试次数。 */
  readonly repairs: number;
  readonly executionRetries: number;
}

/** 工作区中读出的文件（readFiles）：内容来自沙箱，按不可信数据处理。超过单个文件上限的只给出大小。 */
export interface AgentWorkspaceFile {
  readonly size: number;
  readonly data: Buffer | null;
}

export interface AgentRun {
  readonly sandbox: SandboxRef;
  /** 受保护文件的登记（8.6c2b）：任务经 baseline.write 放入输入资料。 */
  readonly baseline: AgentWorkspaceBaseline;
  /** 是否从本任务的 checkpoint 续跑（放入了上次的工作区快照）。 */
  readonly resumed: boolean;
  /** 是否接着另一个任务的会话（8.7b，open({ continueFrom })）：放入了该类任务当前的快照，阶段与已发出的阶段从空开始（retainStages 时保留，8.10b2）。 */
  readonly continued: boolean;
  /** 续跑后原件仍不可用的受保护文件：任务须重新 baseline.write，否则需要还原时任务失败。 */
  readonly unavailableProtectedFiles: readonly string[];
  /** checkpoint 中任务自己的状态（首次执行、接着另一个任务的会话时为 null）。 */
  readonly taskCheckpoint: Record<string, unknown> | null;
  readonly session: string | null;
  readonly stage: string | null;
  readonly stageIndex: number;
  /** 该阶段的要求是否已在会话中发出（续跑时任务据此只发“继续之前的任务”）；session 为命名会话（8.11c0），省略时为主会话。 */
  wasPrompted(stage: string, session?: string): boolean;
  /** 命名会话的现场（8.11c0，副本）：还没有用过的会话为空的现场。上面的 session / stage / stageIndex / compactionPending 是主会话的。 */
  sessionState(session: string): AgentSessionState;
  /** 待补的阶段交接压缩（8.6d2）。 */
  readonly compactionPending: AgentCompactionPending | null;
  /**
   * 阶段交接的上下文压缩（见文件头）。续跑后第一条提示词之前，若 checkpoint 中有该阶段的待补压缩、而该阶段的要求还没有发出，
   * 执行者先自动补做，任务不必自己调用。
   */
  compact(input: AgentCompactionInput): Promise<AgentCompactionStatus>;
  /**
   * 从工作区的会话文件取回 Agent 最后一条回复的全文（8.6d2；桌面版 assistant_text）。还没有会话、会话文件不存在或过大、
   * 内容不合法、没有回复时返回 null。内容来自沙箱，按不可信的 AI 内容处理。
   */
  assistantText(options?: { maxChars?: number; session?: string }): Promise<AgentAssistantText | null>;
  /** 读出工作区中的文件（不存在的不在结果中）。路径按 agent 工作区的规则校验，不合法时抛 TypeError。 */
  readFiles(paths: readonly string[], options?: { maxFileBytes?: number; maxTotalBytes?: number }): Promise<ReadonlyMap<string, AgentWorkspaceFile>>;
  /**
   * 写入工作区中的文件（8.10c2b1：长时工具的执行函数写回结果）。路径按 agent 工作区的放入规则校验、不能重复，受保护文件不能经这里
   * 写入（它们由 baseline.write 登记），不合法时抛 TypeError；单个文件与合计不超过 AGENT_WRITE_FILE_MAX_BYTES /
   * AGENT_WRITE_TOTAL_MAX_BYTES。已有的同名文件被替换。放入失败（含中止）时可能留下写了一半的文件：本次执行的沙箱随之不可用（之后的提示词、
   * 读取与检查点都失败），快照不会带上它。
   */
  writeFiles(files: readonly { path: string; data: Buffer }[]): Promise<void>;
  /**
   * 删除工作区中的文件（8.10c3b2：还原本批以外被子会话新建的小节）。路径规则与 writeFiles 相同，受保护文件不能删除，不合法时抛 TypeError；
   * 不存在的跳过。经入口在沙箱内执行（remove 请求）。
   */
  removeFiles(paths: readonly string[]): Promise<void>;
  /**
   * 在子会话中执行一条提示词（8.10c3b2，见 AgentChildPromptInput）：只能在一条提示词执行期间（长时工具的执行函数中）调用，否则抛
   * TypeError。同一沙箱内与主会话、其他子会话同时运行（至多 AGENT_CHILD_SESSION_CONCURRENCY 个，超出的排队），用同一个任务令牌：
   * 模型调用经 agent-gw 计入本任务的计费、轮数与费用上限。子会话的工具只有原生工具与 report-failure（不经 worker），不改动
   * 本条提示词的业务工具范围。
   */
  childPrompt(input: AgentChildPromptInput): Promise<AgentChildPromptOutcome>;
  /** 执行一条提示词（见文件头）。可以重试的失败抛 AgentPromptRetryableError，其余按原因抛 JobError / 暂停类错误 / JobInterruptedError。 */
  prompt(input: AgentPromptInput): Promise<AgentPromptOutcome>;
  /** 一个阶段：发出提示词、提交校验、按提交策略修复，执行失败按原因重试。 */
  runStage<V>(options: AgentStageOptions<V>): Promise<AgentStageResult<V>>;
  /** 检查点：先还原受保护文件，再保存工作区快照与 checkpoint（{ agent: 现场, task }）。 */
  checkpoint(task: Record<string, unknown> | null, progress?: number): Promise<void>;
  /** 销毁沙箱、作废令牌；可以重复调用。 */
  close(): Promise<void>;
}

export interface AgentOpenOptions {
  /**
   * 跨任务续用（8.7b）：接着另一个任务的会话（findContinuableAgentSession 找到的现场，须有会话与快照 id）。只能用于首次执行
   * （resuming 为 false）；续跑时放入本任务的快照，不能再给出。放入的快照不是该现场的快照时以 AGENT_WORKSPACE_RESTORE_FAILED 失败。
   */
  readonly continueFrom?: AgentRunState;
  /**
   * 失败后重试（8.10b2，桌面版 retryFailedSections 的 continuingPlanning）：与 continueFrom 一起给出，接着的是同一件事的失败任务，
   * 保留阶段、已发出的阶段与待补压缩（任务据此只发“继续之前的任务”）；不给出时按跨任务续用清空。
   */
  readonly retainStages?: boolean;
}

/** 任务上下文中的 Agent（context.agent）。 */
export interface JobAgent {
  readonly template: AgentSandboxTemplate;
  /** checkpoint 中是否有执行者的现场（本次执行是续跑）。 */
  readonly resuming: boolean;
  /** 打开本次执行的沙箱与会话；一次执行只能打开一次。 */
  open(options?: AgentOpenOptions): Promise<AgentRun>;
}

export interface JobAgentOptions {
  db: Kysely<Database>;
  driver: WorkspaceSandboxDriver;
  run: RunRef;
  tenant: TenantContext;
  template: AgentSandboxTemplate;
  /** 任务类型登记的 agentTools。 */
  allowedTools: readonly string[];
  model: AgentModelLimits;
  checkpoint: Record<string, unknown> | null;
  workspace: JobAgentWorkspace;
  context: Pick<JobContext<unknown>, 'jobId' | 'signal' | 'log'>;
  /** 新建沙箱的重试间隔（测试用）。 */
  createDelaysMs?: readonly number[];
  /** 执行者查询长时工具请求的间隔（测试用；默认 AGENT_TOOL_REQUEST_SERVE_POLL_MS）。 */
  toolRequestPollMs?: number;
}

/** 一次执行的墙钟（令牌有效期）：模板中入口命令的墙钟。 */
export function agentRunWallClockMs(template: AgentSandboxTemplate): number {
  const command = SANDBOX_TEMPLATES[template].commands[AGENT_ENTRY_COMMAND];
  if (!command) throw new TypeError('agent 模板没有入口命令');
  return command.timeoutMs;
}

function timeLimitError(template: AgentSandboxTemplate): JobError {
  return new JobError(AGENT_TIME_LIMIT_CODE, `Agent 执行超过本任务的时限（${Math.round(agentRunWallClockMs(template) / 60_000)} 分钟），任务已停止`);
}

/** 工作区不符合取回规则时与检查点相同的失败（说明只写类别）。 */
function workspaceRejected(error: SandboxError | SandboxArchiveError): JobError {
  const reason = error instanceof SandboxArchiveError ? error.reason : error.cause instanceof SandboxArchiveError ? error.cause.reason : null;
  return new JobError(AGENT_WORKSPACE_REJECTED_CODE, agentWorkspaceRejectedMessage(agentWorkspaceRejectionCategory(reason)), { cause: error });
}

const READ_LIMITS = SANDBOX_TEMPLATES.agent.output;
const WRITE_LIMITS = SANDBOX_TEMPLATES.agent.input;

function normalizeWritePath(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('工作区文件的路径必须是字符串');
  try {
    return validateRelativePath(raw, WRITE_LIMITS, false);
  } catch (error) {
    if (error instanceof SandboxArchiveError) throw new TypeError(`工作区文件的路径不合法（${error.reason}）`);
    throw error;
  }
}

/** 本条提示词的长时工具：工具名须是任务类型登记的 agentTools，值须是函数。 */
function parseLongTools(raw: AgentPromptInput['longTools'], allowedTools: readonly string[]): ReadonlyMap<string, AgentLongToolExecutor> {
  const result = new Map<string, AgentLongToolExecutor>();
  if (raw === undefined) return result;
  if (!isPlainObject(raw)) throw new TypeError('longTools 必须是对象');
  for (const [name, executor] of Object.entries(raw)) {
    if (!allowedTools.includes(name)) throw new TypeError(`长时工具 ${name} 不是任务类型登记的业务工具`);
    if (typeof executor !== 'function') throw new TypeError(`长时工具 ${name} 的执行函数不合法`);
    result.set(name, executor);
  }
  return result;
}

/**
 * 路径能否经 readFiles 读取（8.10d2）：不合法时 readFiles 抛 TypeError（按程序错误结束本次执行），由 Agent 写出的路径（正文中的配图引用、
 * 任务文件中的路径）须先经这里筛掉，按不存在处理。
 */
export function isAgentReadablePath(raw: string): boolean {
  try {
    normalizeReadPath(raw);
    return true;
  } catch {
    return false;
  }
}

function normalizeReadPath(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('工作区文件的路径必须是字符串');
  try {
    return validateRelativePath(raw, READ_LIMITS, false);
  } catch (error) {
    if (error instanceof SandboxArchiveError) throw new TypeError(`工作区文件的路径不合法（${error.reason}）`);
    throw error;
  }
}

interface RunFacts {
  running: boolean;
  failureReported: boolean;
  exhaustedReason: 'task_cost_limit' | 'task_turn_limit' | null;
}

/** 本次执行在数据库中的事实（失败后判断原因用）。 */
async function readRunFacts(db: Kysely<Database>, run: RunRef): Promise<RunFacts> {
  const facts = await withOrgContext(db, run.orgId, async (trx) => {
    const job = await trx.selectFrom('jobs').select(['status', 'pause_requested']).where('id', '=', run.jobId).where('run_id', '=', run.runId).executeTakeFirst();
    const report = await findAgentFailureReport(trx, run.jobId, run.runId);
    return { running: job?.status === 'running' && !job.pause_requested, failureReported: report !== null };
  });
  const budget = await findAgentJobBudget(db, run);
  return { ...facts, exhaustedReason: budget?.exhaustedReason ?? null };
}

export function createJobAgent(options: JobAgentOptions): JobAgent {
  const { db, driver, run, tenant, template, context } = options;
  const parsed = parseAgentRunCheckpoint(options.checkpoint);
  let opened = false;
  return Object.freeze({
    template,
    resuming: parsed !== null,
    async open(openOptions: AgentOpenOptions = {}): Promise<AgentRun> {
      if (opened) throw new TypeError('一次执行只能打开一次 Agent 沙箱');
      if (openOptions.retainStages && openOptions.continueFrom === undefined) throw new TypeError('retainStages 只能与 continueFrom 一起给出');
      const inherited = openOptions.continueFrom === undefined ? null : continuationCheckpoint(openOptions.continueFrom, parsed, openOptions.retainStages === true);
      opened = true;
      return openAgentRun(options, inherited ?? parsed, { db, driver, run, tenant, template, context }, inherited !== null);
    },
  });
}

/**
 * 跨任务续用的现场：形状同 checkpoint 逐项检查，须有会话与快照 id；阶段、已发出的阶段与待补压缩清空（失败后重试 retainStages 时保留），
 * 任务状态为空。
 */
function continuationCheckpoint(source: AgentRunState, own: AgentRunCheckpoint | null, retainStages: boolean): AgentRunCheckpoint {
  if (own !== null) throw new TypeError('续跑的执行不能接着其他任务的会话');
  const parsed = parseAgentRunCheckpoint({ agent: source as unknown as Record<string, unknown> });
  if (!parsed || parsed.agent.session === null || parsed.agent.snapshot === null) throw new TypeError('接着的会话必须有会话文件与快照');
  if (retainStages) return { agent: parsed.agent, task: null };
  // 命名会话（8.11c）不带过去：新任务的命名会话从新的会话文件开始（与桌面版新任务新建还原会话相同）。
  const { sessions: _dropped, ...main } = parsed.agent;
  return { agent: { ...main, stage: null, stageIndex: 0, promptedStage: null, compactionPending: null }, task: null };
}

async function openAgentRun(
  options: JobAgentOptions,
  parsed: AgentRunCheckpoint | null,
  deps: Pick<JobAgentOptions, 'db' | 'driver' | 'run' | 'tenant' | 'template' | 'context'>,
  continued: boolean,
): Promise<AgentRun> {
  const { db, driver, run, tenant, template, context } = deps;
  const signal = context.signal;
  // 受保护文件的登记在建沙箱之前检查（不合法时不建沙箱）。
  const baseline: AgentWorkspaceBaseline = createAgentWorkspaceBaseline({ driver }, parsed?.agent.baseline ?? null);
  let sandbox: SandboxRef | null = null;
  let token: IssuedAgentToken | null = null;
  let closed = false;
  let broken: Error | null = null;

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (sandbox) await driver.destroy(sandbox).catch(() => {});
    await revokeAgentJobTokens(db, run).catch(() => 0);
  }

  /** 沙箱操作的错误：中止按中止，取回不符合规则按工作区被拒绝，其余为沙箱失败（之后沙箱不再使用）。 */
  function sandboxFailure(error: unknown): unknown {
    if (signal.aborted) return new JobInterruptedError();
    if (error instanceof SandboxError) {
      if (error.code === 'SANDBOX_ABORTED') return new JobInterruptedError();
      broken ??= error;
      if (error.code === 'SANDBOX_OUTPUT_REJECTED') return workspaceRejected(error);
      return new JobError(AGENT_SANDBOX_FAILED_CODE, SANDBOX_FAILED_MESSAGE, { cause: error });
    }
    if (error instanceof JobError || error instanceof JobStorageQuotaError) broken ??= error;
    return error;
  }

  try {
    sandbox = await createSandboxWithRetry(driver, context, {
      template,
      delaysMs: options.createDelaysMs ?? AGENT_SANDBOX_CREATE_DELAYS_MS,
      busy: (cause) => new JobError(AGENT_SANDBOX_BUSY_CODE, 'Agent 服务繁忙（沙箱数已达上限），请稍后重新发起', { cause }),
      unavailable: (cause) => new JobError(AGENT_UNAVAILABLE_CODE, 'Agent 服务暂不可用，请稍后重新发起', { cause }),
      busyLog: '沙箱数已达上限，稍后重试',
      unavailableLog: 'Agent 服务暂不可用，稍后重试',
    }).catch((error: unknown) => {
      throw error instanceof SandboxError ? sandboxFailure(error) : error;
    });
    token = await issueAgentJobToken(db, run, agentRunWallClockMs(template));
    // 本次执行已结束（被收回、已结束）或已请求暂停：不签发，按中止收尾。
    if (!token) throw new JobInterruptedError();
    let unavailable: string[] = [];
    if (parsed) {
      const restored = await options.workspace.restore(sandbox);
      // checkpoint 中有会话、快照却不在了：会话不可用，不从头开始（从头开始会重新调用模型、重新扣费，由用户决定）。
      if (!restored) {
        if (parsed.agent.session !== null || Object.keys(parsed.agent.baseline.groups ?? {}).length > 0) {
          throw new JobError(AGENT_WORKSPACE_RESTORE_FAILED_CODE, SESSION_MISSING_MESSAGE);
        }
      } else if (parsed.agent.snapshot !== null && restored.id !== parsed.agent.snapshot) {
        // 当前的快照已被其他任务替换（8.7b）：与现场中的会话不是同一对。
        throw new JobError(AGENT_WORKSPACE_RESTORE_FAILED_CODE, SESSION_MISSING_MESSAGE);
      } else {
        unavailable = await baseline.recover(sandbox, { signal }).catch((error: unknown) => {
          throw sandboxFailure(error);
        });
      }
    }
    return createRun(unavailable);
  } catch (error) {
    await close();
    throw error;
  }

  function createRun(unavailable: readonly string[]): AgentRun {
    const current = sandbox!;
    const issued = token!;
    type MutableSession = { -readonly [K in keyof AgentSessionState]: AgentSessionState[K] };
    // 主会话的现场（state）与命名会话的现场（named，8.11c0）。
    const state: MutableSession = {
      session: parsed?.agent.session ?? null,
      stage: parsed?.agent.stage ?? null,
      stageIndex: parsed?.agent.stageIndex ?? 0,
      promptedStage: parsed?.agent.promptedStage ?? null,
      compactionPending: parsed?.agent.compactionPending ?? null,
    };
    const named = new Map<string, MutableSession>(Object.entries(parsed?.agent.sessions ?? {}).map(([name, value]) => [name, { ...value }]));
    /** 提示词、压缩所属的会话：省略为主会话；命名会话首次使用时建立（至多 AGENT_MAX_NAMED_SESSIONS 个）。 */
    function sessionOf(name: string | undefined, create: boolean): MutableSession | null {
      if (name === undefined) return state;
      if (!isStage(name)) throw new TypeError('会话名不合法');
      const existing = named.get(name);
      if (existing || !create) return existing ?? null;
      if (named.size >= AGENT_MAX_NAMED_SESSIONS) throw new TypeError(`每次执行至多 ${AGENT_MAX_NAMED_SESSIONS} 个命名会话`);
      const created: MutableSession = { session: null, stage: null, stageIndex: 0, promptedStage: null, compactionPending: null };
      named.set(name, created);
      return created;
    }
    /** 其他会话正在用的会话文件（入口给出的会话文件与它们相同时不采信：会话不能混用）。 */
    function otherSessionFiles(own: MutableSession): Set<string> {
      return new Set([state, ...named.values()].filter((item) => item !== own && item.session !== null).map((item) => item.session!));
    }
    // 正在执行的提示词数（子会话只能在此期间运行）与子会话的排队（8.10c3b2）。
    let activePrompts = 0;
    let runningChildren = 0;
    const childWaiters: Array<() => void> = [];
    // 主会话与命名会话的提示词、压缩逐条进行（8.11c0，见文件头）：后来的排队；提示词执行期间（长时工具中）不能再发出。
    const exclusiveScope = new AsyncLocalStorage<true>();
    let exclusiveTail: Promise<void> = Promise.resolve();
    async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
      if (exclusiveScope.getStore()) throw new TypeError('提示词或压缩执行期间不能再发出提示词或压缩（子会话用 childPrompt）');
      const previous = exclusiveTail;
      let release!: () => void;
      exclusiveTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await previous;
        return await exclusiveScope.run(true, fn);
      } finally {
        release();
      }
    }
    // 续跑后各会话的第一条提示词之前检查一次 checkpoint 中该会话的待补压缩（桌面版 resumePendingCompaction）。
    const resumeCompactionChecked = new Set<MutableSession>(parsed === null ? [state] : []);
    const allowedTools = options.allowedTools;
    const model = options.model;

    function assertUsable(): void {
      if (closed) throw new TypeError('Agent 沙箱已关闭');
      if (broken) throw broken instanceof JobError || broken instanceof JobStorageQuotaError || broken instanceof JobBalanceExhaustedError || broken instanceof JobModelUnavailableError ? broken : new JobError(AGENT_SANDBOX_FAILED_CODE, SANDBOX_FAILED_MESSAGE, { cause: broken });
      if (signal.aborted) throw new JobInterruptedError();
    }

    async function restoreProtected(): Promise<string[]> {
      try {
        return await baseline.restore(current, { signal });
      } catch (error) {
        throw sandboxFailure(error);
      }
    }

    /** 需要调整会话文件的保护（8.11c）：有其他会话的会话文件，或分组中还有登记（命名会话不再使用、跨任务续用带来的登记）。 */
    function sessionGuardNeeded(own: MutableSession): boolean {
      return otherSessionFiles(own).size > 0 || baseline.paths(AGENT_SESSION_GUARD_GROUP).length > 0;
    }

    /**
     * 把其他会话的会话文件登记为受保护文件（8.11c，见文件头），整组替换：own 的会话文件解除登记。调用之前已还原受保护文件，读到的是
     * 各会话自己写出的内容。还不在工作区中的跳过；读不出（超过上限）或登记超过受保护文件的上限时以会话不可用失败。
     */
    async function guardOtherSessions(own: MutableSession): Promise<void> {
      if (!sessionGuardNeeded(own)) return;
      const paths = [...otherSessionFiles(own)].map((file) => `pi-sessions/${file}`);
      const read = paths.length > 0 ? await readFiles(paths, { maxFileBytes: AGENT_SESSION_FILE_READ_MAX_BYTES }) : new Map<string, AgentWorkspaceFile>();
      const files: { path: string; data: Buffer }[] = [];
      for (const path of paths) {
        const file = read.get(path);
        if (file === undefined) continue;
        if (file.data === null) throw new JobError(AGENT_SESSION_INVALID_CODE, SESSION_INVALID_MESSAGE);
        files.push({ path, data: file.data });
      }
      try {
        await baseline.write(current, AGENT_SESSION_GUARD_GROUP, files, { replace: true, signal });
      } catch (error) {
        if (error instanceof TypeError) throw new JobError(AGENT_SESSION_INVALID_CODE, SESSION_INVALID_MESSAGE, { cause: error });
        throw sandboxFailure(error);
      }
    }

    async function logRestored(restored: readonly string[]): Promise<void> {
      if (restored.length === 0) return;
      // 路径是平台登记的受保护文件（不是 Agent 写出的名字），日志只给数量与前 20 个。
      await context.log(`已还原 ${restored.length} 个被改动的程序文件`, { count: restored.length, paths: restored.slice(0, 20) });
    }

    /**
     * 失败后按数据库中的事实判断原因（不采信入口的说法）。rejectionMark 是执行入口之前本次执行被拒绝的次数：只采信这之后
     * 模型调用路由记下的拒绝。
     */
    async function explainFailure(code: AgentEntryErrorCode | null, cause: unknown, maxTurns: number, deadlinePassed: boolean, rejectionMark: number): Promise<Error> {
      if (signal.aborted) return new JobInterruptedError();
      const facts = await readRunFacts(db, run);
      // 失败报告：finishRun 按数据库中的报告以 AGENT_REPORTED_FAILURE 失败，原因取报告。
      if (facts.failureReported) return new JobError(AGENT_REPORTED_FAILURE_CODE, AGENT_REPORTED_FAILURE_FALLBACK_MESSAGE, { cause });
      if (facts.exhaustedReason) return new JobTaskLimitError(facts.exhaustedReason, { cause });
      if (!facts.running) return new JobInterruptedError();
      if (deadlinePassed || Date.now() >= issued.expiresAt.getTime()) return timeLimitError(template);
      switch (code) {
        case 'MODEL_FAILED': {
          // 模型调用路由在本条提示词（或压缩）中记下的拒绝原因（8.6d3）：余额不足以冻结（含可用余额不低于 1 元、但不够一次冻结）
          // 一律暂停（充值后从 checkpoint 续跑）；没有选择模型 / 所选模型不可用同样暂停（#98 确认，在设置中选择可用的模型后续跑）；
          // 没有记下时按模型调用失败重试。
          const rejected = await agentModelRejectionSince(db, run, rejectionMark);
          switch (rejected) {
            case 'insufficient_balance':
              return new JobBalanceExhaustedError({ cause });
            case 'model_not_configured':
            case 'model_unavailable':
              return new JobModelUnavailableError(rejected, { cause });
            case null:
              return new AgentPromptRetryableError(MODEL_FAILED_REASON, new JobError(AGENT_MODEL_FAILED_CODE, '模型调用失败，任务已停止，请稍后重新发起', { cause }));
          }
        }
        case 'GATEWAY_UNAVAILABLE':
        case 'GATEWAY_FAILED':
          return new AgentPromptRetryableError(GATEWAY_FAILED_REASON, new JobError(AGENT_GATEWAY_FAILED_CODE, 'Agent 连接平台服务失败，任务已停止，请稍后重新发起', { cause }));
        case 'TURN_LIMIT':
          return new JobError(AGENT_PROMPT_TURN_LIMIT_CODE, `Agent 在一条提示词之后已连续执行 ${maxTurns} 轮仍未结束，任务已停止`, { cause });
        case 'SESSION_INVALID':
          return new JobError(AGENT_SESSION_INVALID_CODE, SESSION_INVALID_MESSAGE, { cause });
        default:
          // 其余（令牌无效、报告失败或执行已结束却查不到对应的事实、请求被拒绝、入口内部错误、结果不符合协议）：
          // 沙箱的说法不可信，按入口失败结束。
          return new JobError(AGENT_ENTRY_FAILED_CODE, 'Agent 入口执行失败', { cause });
      }
    }

    async function prompt(input: AgentPromptInput): Promise<AgentPromptOutcome> {
      // 先检查请求（不合法时不排队）。
      if (input.session !== undefined) sessionOf(input.session, false);
      if (!isStage(input.stage)) throw new TypeError('阶段名不合法');
      return exclusive(() => promptExclusive(input));
    }

    async function promptExclusive(input: AgentPromptInput): Promise<AgentPromptOutcome> {
      assertUsable();
      const own = sessionOf(input.session, true)!;
      if (input.stageIndex !== undefined && !(Number.isSafeInteger(input.stageIndex) && input.stageIndex >= 0 && input.stageIndex <= MAX_STAGE_INDEX)) {
        throw new TypeError('阶段序号不合法');
      }
      const maxTurns = input.maxTurns ?? AGENT_MAX_TURNS_PER_PROMPT;
      const longTools = parseLongTools(input.longTools, options.allowedTools);
      if (!resumeCompactionChecked.has(own)) {
        resumeCompactionChecked.add(own);
        // 续跑时该阶段的要求尚未发出而交接压缩未完成（失败或被暂停）：先补做压缩，再发出阶段要求。
        const pending = own.compactionPending;
        if (pending && pending.stage === input.stage && own.promptedStage !== input.stage) await runCompaction(own, pending);
      }
      const remaining = issued.expiresAt.getTime() - Date.now();
      if (remaining <= 0) throw timeLimitError(template);
      // 每条提示词之前还原被改动的受保护文件（8.6c2b），再登记其他会话的会话文件（8.11c）。
      const restored = await restoreProtected();
      await logRestored(restored);
      await guardOtherSessions(own);
      own.stage = input.stage;
      if (input.stageIndex !== undefined) own.stageIndex = input.stageIndex;
      // 续接的会话中，提示词一旦发出就已写进会话文件（即使本条失败）；新建会话失败时会话文件名未知，下一条重新新建。
      if (own.session !== null) own.promptedStage = input.stage;
      // 阶段要求发出后不再补做该阶段的交接压缩（与桌面版相同）。
      if (own.compactionPending?.stage === input.stage) own.compactionPending = null;
      // 执行入口之前的拒绝次数：失败后只采信本条提示词中记下的拒绝（8.6d3）。
      const rejectionMark = await agentModelRejectionMark(db, run);
      const deadline = AbortSignal.timeout(Math.max(1, issued.expiresAt.getTime() - Date.now()));
      // 长时业务工具（8.10c2b1）：本条提示词执行期间认领并执行请求；执行函数的致命错误中止入口。
      const servingStop = new AbortController();
      const fatalAbort = new AbortController();
      const execSignal = AbortSignal.any([signal, deadline, fatalAbort.signal]);
      let fatal: { error: unknown } | null = null;
      const serving = longTools.size === 0
        ? Promise.resolve()
        : serveAgentToolRequests({
            db,
            ref: { tenant, jobId: run.jobId, runId: run.runId },
            executors: longTools,
            signal: AbortSignal.any([execSignal, servingStop.signal]),
            ...(options.toolRequestPollMs !== undefined ? { pollMs: options.toolRequestPollMs } : {}),
          }).then((error) => {
            // 本条提示词已结束后停止认领时中止的执行不算（Agent 已不再等待结果）。
            if (error !== null && !servingStop.signal.aborted) {
              fatal = { error };
              fatalAbort.abort();
            }
          });
      const stopServing = async () => {
        servingStop.abort();
        await serving;
        if (fatal === null) return;
        // 入口已被中止：沙箱不再可用。
        const error = (fatal as { error: unknown }).error;
        broken ??= error instanceof Error ? error : new Error('agent tool request failed');
        if (signal.aborted) throw new JobInterruptedError();
        if (deadline.aborted) throw timeLimitError(template);
        throw error;
      };
      let result;
      activePrompts += 1;
      try {
        result = await runAgentPrompt(
          db,
          driver,
          current,
          run,
          {
            action: 'prompt',
            token: issued.token,
            prompt: input.prompt,
            session: own.session,
            tools: input.tools,
            maxTurns,
            model,
            ...(input.jsonSchemas !== undefined ? { jsonSchemas: input.jsonSchemas } : {}),
            ...(input.htmlImageOptimization === true ? { htmlImageOptimization: true } : {}),
            ...(input.sectionModification === true ? { sectionModification: true } : {}),
          },
          allowedTools,
          { signal: execSignal },
        );
      } catch (error) {
        activePrompts -= 1;
        await stopServing();
        if (error instanceof TypeError) throw error;
        // 沙箱操作失败（中止 exec 会终止整个沙箱）、入口超时或结果不符合协议：之后只能关闭。
        if (error instanceof SandboxError || (error instanceof JobError && error.code === AGENT_ENTRY_FAILED_CODE)) broken ??= error;
        const explained = await explainFailure(null, error, maxTurns, deadline.aborted, rejectionMark);
        if (explained instanceof JobError && explained.code === AGENT_ENTRY_FAILED_CODE) {
          throw error instanceof SandboxError ? new JobError(AGENT_SANDBOX_FAILED_CODE, SANDBOX_FAILED_MESSAGE, { cause: error }) : error;
        }
        throw explained;
      }
      activePrompts -= 1;
      await stopServing();
      if (!result.ok) {
        if (result.code === 'RUN_ENDED' && signal.aborted) throw new JobInterruptedError();
        const explained = await explainFailure(result.code, new Error(`agent entry reported ${result.code}`), maxTurns, false, rejectionMark);
        if (!(explained instanceof AgentPromptRetryableError)) broken ??= explained;
        throw explained;
      }
      if (result.action !== 'prompt') throw new JobError(AGENT_ENTRY_FAILED_CODE, 'Agent 入口执行失败');
      // 入口给出的会话文件是其他会话的：不采信（会话不能混用），之后不再使用这个沙箱。
      if (otherSessionFiles(own).has(result.session)) {
        const mixed = new JobError(AGENT_ENTRY_FAILED_CODE, 'Agent 入口执行失败');
        broken ??= mixed;
        throw mixed;
      }
      own.session = result.session;
      own.promptedStage = input.stage;
      return { turns: result.turns, stopReason: result.stopReason, restored };
    }

    /** 执行一次压缩（compact 与续跑时的补做共用）：pending 已登记在 state 中。 */
    async function runCompaction(own: MutableSession, pending: AgentCompactionPending, retryNotice = false): Promise<AgentCompactionStatus> {
      assertUsable();
      await context.log(retryNotice ? '上下文压缩未完成，正在重新压缩' : 'Agent 正在压缩上下文', { stage: pending.stage, optional: pending.optional });
      // 还没有会话（没有发出过提示词）：没有可压缩的上下文。
      if (own.session === null) {
        own.compactionPending = null;
        await context.log('当前上下文无需压缩，继续执行下一阶段', { stage: pending.stage });
        return 'noop';
      }
      if (issued.expiresAt.getTime() - Date.now() <= 0) throw timeLimitError(template);
      // 有命名会话时（8.11c）：先放回被另一个会话改动的会话文件，再改为登记其他会话的会话文件（压缩追加到自己的会话文件）。
      if (sessionGuardNeeded(own)) {
        await logRestored(await restoreProtected());
        await guardOtherSessions(own);
      }
      const rejectionMark = await agentModelRejectionMark(db, run);
      const deadline = AbortSignal.timeout(Math.max(1, issued.expiresAt.getTime() - Date.now()));
      const execSignal = AbortSignal.any([signal, deadline]);
      let result;
      try {
        result = await runAgentCompaction(
          db,
          driver,
          current,
          run,
          { action: 'compact', token: issued.token, session: own.session, instructions: pending.instructions, model },
          options.allowedTools,
          { signal: execSignal },
        );
      } catch (error) {
        if (error instanceof TypeError) throw error;
        if (error instanceof SandboxError || (error instanceof JobError && error.code === AGENT_ENTRY_FAILED_CODE)) broken ??= error;
        const explained = await explainFailure(null, error, 0, deadline.aborted, rejectionMark);
        if (explained instanceof JobError && explained.code === AGENT_ENTRY_FAILED_CODE) {
          throw error instanceof SandboxError ? new JobError(AGENT_SANDBOX_FAILED_CODE, SANDBOX_FAILED_MESSAGE, { cause: error }) : error;
        }
        throw explained;
      }
      if (result.ok) {
        if (result.action !== 'compact') throw new JobError(AGENT_ENTRY_FAILED_CODE, 'Agent 入口执行失败');
        own.compactionPending = null;
        await context.log(result.compacted ? 'Agent 上下文压缩完成' : '当前上下文无需压缩，继续执行下一阶段', { stage: pending.stage });
        return result.compacted ? 'compacted' : 'noop';
      }
      if (result.code === 'RUN_ENDED' && signal.aborted) throw new JobInterruptedError();
      const explained = await explainFailure(result.code, new Error(`agent entry reported ${result.code}`), 0, false, rejectionMark);
      // 数据库中的事实（中止、失败报告、上限、执行已结束、时限、余额不足）优先；之后才看是否可选。
      const tolerable = explained instanceof AgentPromptRetryableError || (explained instanceof JobError && explained.code === AGENT_ENTRY_FAILED_CODE && result.code === 'INTERNAL');
      if (tolerable && OPTIONAL_COMPACTION_TOLERATED.includes(result.code)) {
        if (pending.optional) {
          // 可选压缩只用于缩减上下文：保留登记，按原上下文继续（说明是固定文字，不含入口的输出）。
          await context.log('上下文压缩失败，按原上下文继续', { stage: pending.stage });
          return 'failed';
        }
        const failed = new JobError(AGENT_COMPACTION_FAILED_CODE, COMPACTION_FAILED_MESSAGE, { cause: explained });
        broken ??= failed;
        throw failed;
      }
      if (!(explained instanceof AgentPromptRetryableError)) broken ??= explained;
      throw explained instanceof AgentPromptRetryableError ? explained.jobError : explained;
    }

    async function compact(input: AgentCompactionInput): Promise<AgentCompactionStatus> {
      if (!isStage(input.stage)) throw new TypeError('阶段名不合法');
      if (!isCompactionInstructions(input.instructions)) throw new TypeError('压缩指令不合法');
      if (input.optional !== undefined && typeof input.optional !== 'boolean') throw new TypeError('optional 必须是布尔值');
      if (input.session !== undefined) sessionOf(input.session, false);
      return exclusive(async () => {
        assertUsable();
        const own = sessionOf(input.session, true)!;
        const pending: AgentCompactionPending = { stage: input.stage, instructions: input.instructions, optional: input.optional === true };
        // 再次压缩同一阶段（例如与程序步骤并行的压缩失败后补做）时说明“重新压缩”。
        const retry = own.compactionPending?.stage === pending.stage;
        own.compactionPending = pending;
        // 任务自己发起了压缩：续跑时不再自动补做。
        resumeCompactionChecked.add(own);
        if (input.checkpoint) await checkpoint(input.checkpoint.task, input.checkpoint.progress);
        return runCompaction(own, pending, retry);
      });
    }

    async function assistantText(limits: { maxChars?: number; session?: string } = {}): Promise<AgentAssistantText | null> {
      assertUsable();
      // 先检查上限（不合法时不读取）。
      const maxChars = agentAssistantTextLimit(limits.maxChars);
      const own = sessionOf(limits.session, false);
      if (own === null || own.session === null) return null;
      const path = `pi-sessions/${own.session}`;
      const file = (await readFiles([path], { maxFileBytes: AGENT_SESSION_FILE_READ_MAX_BYTES, maxTotalBytes: AGENT_SESSION_FILE_READ_MAX_BYTES })).get(path);
      if (!file?.data) return null;
      return extractAgentAssistantText(file.data, maxChars);
    }

    async function readFiles(paths: readonly string[], limits: { maxFileBytes?: number; maxTotalBytes?: number } = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      assertUsable();
      if (!Array.isArray(paths) || paths.length > AGENT_READ_MAX_FILES) throw new TypeError('一次读取的文件过多');
      const maxFileBytes = limits.maxFileBytes ?? AGENT_READ_FILE_MAX_BYTES;
      const maxTotalBytes = limits.maxTotalBytes ?? AGENT_READ_TOTAL_MAX_BYTES;
      if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0 || maxFileBytes > AGENT_READ_TOTAL_MAX_BYTES || !Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0 || maxTotalBytes > AGENT_READ_TOTAL_MAX_BYTES) {
        throw new TypeError('读取上限不合法');
      }
      const wanted = new Map<string, string>();
      for (const raw of paths) wanted.set(archivePathKey(normalizeReadPath(raw), READ_LIMITS), normalizeReadPath(raw));
      const result = new Map<string, AgentWorkspaceFile>();
      if (wanted.size === 0) return result;
      let total = 0;
      let currentFile: { path: string; size: number; parts: Buffer[] | null } | null = null;
      const finish = () => {
        if (!currentFile) return;
        result.set(currentFile.path, { size: currentFile.size, data: currentFile.parts ? Buffer.concat(currentFile.parts) : null });
        currentFile = null;
      };
      try {
        const archive = await driver.copyOutArchive(current, { signal });
        await visitArchive(archive.chunks, READ_LIMITS, {
          file(path, size) {
            finish();
            const requested = wanted.get(archivePathKey(path, READ_LIMITS));
            // 只按请求时的写法取（大小写不同的同名文件不算），超过上限的只给大小。
            if (requested === undefined || requested !== path) return;
            const keep = size <= maxFileBytes && total + size <= maxTotalBytes;
            if (keep) total += size;
            currentFile = { path, size, parts: keep ? [] : null };
          },
          data(bytes) {
            currentFile?.parts?.push(Buffer.from(bytes));
          },
        });
        finish();
      } catch (error) {
        if (error instanceof SandboxArchiveError) {
          broken ??= error;
          throw workspaceRejected(error);
        }
        throw sandboxFailure(error);
      }
      return result;
    }

    async function writeFiles(files: readonly { path: string; data: Buffer }[]): Promise<void> {
      assertUsable();
      if (!Array.isArray(files) || files.length > AGENT_WRITE_MAX_FILES) throw new TypeError('一次写入的文件过多');
      const keys = new Set<string>();
      const protectedKeys = new Set(
        Object.values(baseline.toState().groups).flatMap((group) => Object.keys(group).map((path) => archivePathKey(path, WRITE_LIMITS))),
      );
      let total = 0;
      const prepared: { path: string; data: Buffer }[] = [];
      for (const file of files) {
        if (!isPlainObject(file) || !Buffer.isBuffer(file.data)) throw new TypeError('写入的文件不合法');
        const path = normalizeWritePath(file.path);
        const key = archivePathKey(path, WRITE_LIMITS);
        if (keys.has(key)) throw new TypeError('写入的文件路径重复');
        keys.add(key);
        if (protectedKeys.has(key)) throw new TypeError('受保护文件不能经 writeFiles 写入');
        if (file.data.length > AGENT_WRITE_FILE_MAX_BYTES) throw new TypeError('写入的文件过大');
        total += file.data.length;
        if (total > AGENT_WRITE_TOTAL_MAX_BYTES) throw new TypeError('写入的文件合计过大');
        prepared.push({ path, data: file.data });
      }
      if (prepared.length === 0) return;
      try {
        await driver.copyIn(current, prepared, { signal });
      } catch (error) {
        // 放入是沙箱内的 tar 直接解到 /workspace，中途失败（含中止）可能留下写了一半的文件：之后本次执行的沙箱一律不再使用，
        // 不能再保存检查点（快照不会带上半截文件），续跑放入的是此前检查点的快照。
        broken ??= error instanceof Error ? error : new Error('agent workspace write failed');
        throw sandboxFailure(error);
      }
    }

    async function removeFiles(paths: readonly string[]): Promise<void> {
      assertUsable();
      if (!Array.isArray(paths) || paths.length > AGENT_WRITE_MAX_FILES) throw new TypeError('一次删除的文件过多');
      const protectedKeys = new Set(
        Object.values(baseline.toState().groups).flatMap((group) => Object.keys(group).map((path) => archivePathKey(path, WRITE_LIMITS))),
      );
      const keys = new Set<string>();
      const prepared: string[] = [];
      for (const raw of paths) {
        const path = normalizeWritePath(raw);
        const key = archivePathKey(path, WRITE_LIMITS);
        if (keys.has(key)) throw new TypeError('删除的文件路径重复');
        keys.add(key);
        if (protectedKeys.has(key)) throw new TypeError('受保护文件不能经 removeFiles 删除');
        prepared.push(path);
      }
      if (prepared.length === 0) return;
      if (issued.expiresAt.getTime() - Date.now() <= 0) throw timeLimitError(template);
      const deadline = AbortSignal.timeout(Math.max(1, issued.expiresAt.getTime() - Date.now()));
      let result: AgentEntryResult;
      try {
        result = await runAgentRemove(driver, current, { action: 'remove', token: issued.token, paths: prepared }, { signal: AbortSignal.any([signal, deadline]) });
      } catch (error) {
        if (error instanceof TypeError) throw error;
        if (deadline.aborted && !signal.aborted) {
          broken ??= error instanceof Error ? error : new Error('agent remove timed out');
          throw timeLimitError(template);
        }
        if (error instanceof JobError && error.code === AGENT_ENTRY_FAILED_CODE) {
          broken ??= error;
          throw error;
        }
        throw sandboxFailure(error);
      }
      if (result.ok && result.action === 'remove') return;
      if (!result.ok && result.code === 'RUN_ENDED' && signal.aborted) throw new JobInterruptedError();
      const explained = await explainFailure(result.ok ? null : result.code, new Error('agent remove failed'), 0, false, await agentModelRejectionMark(db, run));
      broken ??= explained;
      throw explained instanceof AgentPromptRetryableError ? explained.jobError : explained;
    }

    async function acquireChildSlot(abort: AbortSignal): Promise<() => void> {
      if (runningChildren >= AGENT_CHILD_SESSION_CONCURRENCY) {
        await new Promise<void>((resolve, reject) => {
          const grant = () => {
            abort.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = () => {
            const index = childWaiters.indexOf(grant);
            if (index >= 0) childWaiters.splice(index, 1);
            reject(new JobInterruptedError());
          };
          childWaiters.push(grant);
          abort.addEventListener('abort', onAbort, { once: true });
        });
      }
      runningChildren += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        runningChildren -= 1;
        // 名额交给排在最前的等待者（它在 resolve 之后自行计入）。
        childWaiters.shift()?.();
      };
    }

    async function childPrompt(input: AgentChildPromptInput): Promise<AgentChildPromptOutcome> {
      assertUsable();
      if (activePrompts === 0) throw new TypeError('子会话只能在一条提示词执行期间（长时工具的执行函数中）运行');
      if (!isPlainObject(input)) throw new TypeError('子会话的输入不合法');
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) throw new TypeError('signal 不合法');
      const tools = input.tools ?? AGENT_NATIVE_TOOLS;
      const maxTurns = input.maxTurns ?? AGENT_CHILD_MAX_TURNS_PER_PROMPT;
      const requestedTimeout = input.timeoutMs ?? AGENT_CHILD_TIMEOUT_MS;
      if (!Number.isSafeInteger(requestedTimeout) || requestedTimeout < AGENT_CHILD_TIMEOUT_RANGE.min || requestedTimeout > AGENT_CHILD_TIMEOUT_RANGE.max) {
        throw new TypeError('子会话的墙钟不合法');
      }
      const request = {
        action: 'child-prompt' as const,
        token: issued.token,
        prompt: input.prompt,
        session: input.session ?? null,
        tools,
        maxTurns,
        timeoutMs: requestedTimeout,
        model,
      };
      // 先检查请求（不合法时不排队、不执行）。
      encodeAgentEntryRequest(request);
      const abort = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
      const release = await acquireChildSlot(abort);
      try {
        assertUsable();
        if (abort.aborted) throw new JobInterruptedError();
        const remaining = issued.expiresAt.getTime() - Date.now();
        if (remaining <= 0) throw timeLimitError(template);
        // 入口按 timeoutMs 结束本条提示词；本次执行剩余的时间更短时以它为准（到期即本次执行的时限）。
        const timeoutMs = Math.max(AGENT_CHILD_TIMEOUT_RANGE.min, Math.min(requestedTimeout, remaining));
        const rejectionMark = await agentModelRejectionMark(db, run);
        const deadline = AbortSignal.timeout(Math.max(1, remaining));
        const childDeadline = AbortSignal.timeout(timeoutMs + AGENT_CHILD_TIMEOUT_GRACE_MS);
        let result: AgentEntryResult;
        try {
          result = await runAgentChildPrompt(driver, current, { ...request, timeoutMs }, { signal: AbortSignal.any([abort, deadline, childDeadline]) });
        } catch (error) {
          if (error instanceof TypeError) throw error;
          // 中止或超时的 exec 会终止整个沙箱；入口超时、结果不符合协议同样不再使用沙箱。
          if (error instanceof SandboxError || (error instanceof JobError && error.code === AGENT_ENTRY_FAILED_CODE)) broken ??= error;
          if (abort.aborted) throw new JobInterruptedError();
          if (error instanceof SandboxError && error.code === 'SANDBOX_ABORTED' && !deadline.aborted) {
            // 入口没有在墙钟到期后结束（childDeadline）：沙箱已被终止。
            throw new JobError(AGENT_SANDBOX_FAILED_CODE, SANDBOX_FAILED_MESSAGE, { cause: error });
          }
          const explained = await explainFailure(null, error, maxTurns, deadline.aborted, rejectionMark);
          if (explained instanceof JobError && explained.code === AGENT_ENTRY_FAILED_CODE) {
            throw error instanceof SandboxError ? new JobError(AGENT_SANDBOX_FAILED_CODE, SANDBOX_FAILED_MESSAGE, { cause: error }) : error;
          }
          throw explained instanceof AgentPromptRetryableError ? explained.jobError : explained;
        }
        if (result.ok) {
          if (result.action !== 'child-prompt') throw new JobError(AGENT_ENTRY_FAILED_CODE, 'Agent 入口执行失败');
          const base = { session: result.session, turns: result.turns };
          switch (result.outcome) {
            case 'stop':
            case 'length':
              return { ...base, status: 'completed', reason: null };
            case 'reported':
              return { ...base, status: 'reported', reason: result.reason };
            case 'turn-limit':
            case 'time-limit':
              return { ...base, status: result.outcome, reason: null };
            case 'model-failed':
              return explainChildFailure('MODEL_FAILED', base, maxTurns, rejectionMark);
          }
        }
        if (result.code === 'RUN_ENDED' && signal.aborted) throw new JobInterruptedError();
        return explainChildFailure(result.code, { session: request.session, turns: 0 }, maxTurns, rejectionMark);
      } finally {
        release();
      }
    }

    /** 子会话的失败按数据库中的事实判断：能重试的交给调用方，会话文件不可用只影响本子会话，其余按原因抛出（之后沙箱不再使用）。 */
    async function explainChildFailure(code: AgentEntryErrorCode, base: { session: string | null; turns: number }, maxTurns: number, rejectionMark: number): Promise<AgentChildPromptOutcome> {
      const explained = await explainFailure(code, new Error(`agent child entry reported ${code}`), maxTurns, false, rejectionMark);
      if (explained instanceof AgentPromptRetryableError) return { ...base, status: 'model-failed', reason: explained.reason };
      if (explained instanceof JobError && explained.code === AGENT_SESSION_INVALID_CODE) return { session: null, turns: base.turns, status: 'session-invalid', reason: null };
      broken ??= explained;
      throw explained;
    }

    async function checkpoint(task: Record<string, unknown> | null, progress?: number): Promise<void> {
      assertUsable();
      if (task !== null && !isPlainObject(task)) throw new TypeError('任务的 checkpoint 必须是对象');
      // 快照中的受保护文件须是原件（续跑时从快照中取回原件，8.6c2b）。
      const restored = await restoreProtected();
      await logRestored(restored);
      const sessions = Object.fromEntries([...named].map(([name, value]) => [name, { ...value }]));
      const agentState = {
        version: CHECKPOINT_VERSION as typeof CHECKPOINT_VERSION,
        ...state,
        baseline: baseline.toState(),
        // 命名会话（8.11c0）：没有时不写这一项（与之前的现场相同）。
        ...(named.size > 0 ? { sessions } : {}),
      };
      try {
        // 快照 id 写进现场：续跑与跨任务续用时据此确认放入的快照与会话是同一对（8.7b）。
        await options.workspace.saveCheckpoint(
          current,
          (saved) => ({ agent: { ...agentState, snapshot: saved.id }, task }) satisfies AgentRunCheckpoint as unknown as Record<string, unknown>,
          progress,
        );
      } catch (error) {
        // 超出存储配额：任务应立即退出、会话随沙箱结束；工作区被拒绝、过大：任务失败。
        throw sandboxFailure(error);
      }
    }

    function promptInput(stage: AgentPromptInput, text: string, first: boolean): AgentPromptInput {
      const { stage: name, tools, maxTurns, jsonSchemas, htmlImageOptimization, sectionModification, longTools, stageIndex, session } = stage;
      return {
        // 阶段的每条提示词（要求、执行重试、提交修复）都在同一会话中（8.11c0）。
        ...(session !== undefined ? { session } : {}),
        stage: name,
        prompt: text,
        tools,
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(jsonSchemas !== undefined ? { jsonSchemas } : {}),
        ...(htmlImageOptimization === true ? { htmlImageOptimization: true } : {}),
        ...(sectionModification === true ? { sectionModification: true } : {}),
        // 长时工具（8.10c2b1）随每条提示词交给 prompt（8.10d5c 修正：之前没有传，阶段中的长时工具不会被执行者认领）。
        ...(longTools !== undefined ? { longTools } : {}),
        ...(first && stageIndex !== undefined ? { stageIndex } : {}),
      };
    }

    async function runStage<V>(stage: AgentStageOptions<V>): Promise<AgentStageResult<V>> {
      const maxRetries = stage.maxExecutionRetries ?? 1;
      if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > AGENT_MAX_EXECUTION_RETRIES) throw new TypeError('执行重试次数不合法');
      if (typeof stage.outputFile !== 'string') throw new TypeError('结果文件不合法');
      normalizeReadPath(stage.outputFile);
      const policy = createAgentSubmissionPolicy();
      let text = stage.prompt;
      let executionRetries = 0;
      let first = true;
      for (;;) {
        try {
          await prompt(promptInput(stage, text, first));
        } catch (error) {
          if (!(error instanceof AgentPromptRetryableError)) throw error;
          if (executionRetries >= maxRetries) throw error.jobError;
          executionRetries += 1;
          const retry = stage.retryPrompt
            ? await stage.retryPrompt({ reason: error.reason, attempt: executionRetries, maxRetries })
            : buildAgentExecutionRetryPrompt(error.reason, stage.outputFile, executionRetries, maxRetries);
          if (retry === null) throw error.jobError;
          await context.log(`Agent 正在自动重试：${error.reason}`, { stage: stage.stage, attempt: executionRetries, maxRetries });
          text = retry;
          first = false;
          continue;
        }
        first = false;
        if (stage.checkpointAfterPrompt) await checkpoint(stage.checkpointAfterPrompt());
        // 提交校验之前还原被改动的受保护文件（8.6c2b）；还原本身不算校验失败。
        const restored = await restoreProtected();
        await logRestored(restored);
        const report = await stage.validate({ attempt: policy.attempts + 1, restored });
        const decision = policy.inspect(report);
        if (decision.action === 'stop') {
          const blocking = report.issues.filter((issue) => issue.severity === 'blocking').map((issue) => issue.message);
          throw new JobError(AGENT_SUBMISSION_FAILED_CODE, `已按最低完成目标再修复一轮，仍存在阻塞流程的问题，任务已停止：\n${blocking.join('\n')}`);
        }
        if (decision.action === 'accept') {
          if (report.issues.length > 0) {
            await context.log(`仍有 ${report.issues.length} 项质量问题，保留当前结果继续后续流程`, { stage: stage.stage, issues: report.issues.length });
          }
          return { value: report.value, acceptedIssues: report.issues, repairs: policy.attempts, executionRetries };
        }
        const business = stage.repairPrompt
          ? await stage.repairPrompt({ report, mode: decision.mode, attempt: decision.attempt })
          : `本次结果文件：${stage.outputFile}。在当前会话和工作区修复，保留已完成内容。`;
        text = buildAgentSubmissionRepairPrompt(report, decision, [restoredFilesNotice(restored), business].filter(Boolean).join('\n'));
        await context.log(`Agent 正在自动修复（第 ${decision.attempt} 次）`, { stage: stage.stage, attempt: decision.attempt, mode: decision.mode, issues: report.issues.length });
      }
    }

    return {
      sandbox: current,
      baseline,
      resumed: parsed !== null && !continued,
      continued,
      unavailableProtectedFiles: Object.freeze([...unavailable]),
      taskCheckpoint: parsed?.task ?? null,
      get session() {
        return state.session;
      },
      get stage() {
        return state.stage;
      },
      get stageIndex() {
        return state.stageIndex;
      },
      wasPrompted: (stage: string, session?: string) => {
        if (!isStage(stage)) return false;
        const own = sessionOf(session, false);
        return own !== null && own.promptedStage === stage;
      },
      sessionState: (session: string) => {
        const own = sessionOf(session, false);
        return Object.freeze(own ? { ...own } : { session: null, stage: null, stageIndex: 0, promptedStage: null, compactionPending: null });
      },
      get compactionPending() {
        return state.compactionPending;
      },
      compact,
      assistantText,
      readFiles,
      writeFiles,
      removeFiles,
      childPrompt,
      prompt,
      runStage,
      checkpoint,
      close,
    };
  }
}

/**
 * 打开本次执行的 Agent 沙箱并执行 fn，结束（含失败、中止）时销毁沙箱、作废令牌。context.agent 为 null（agent 队列以外的任务、
 * 未登记 agentWorkspace、worker 未配置对象存储或 sandbox-runner）时抛 JobError(AGENT_UNAVAILABLE)。
 */
export async function withAgentRun<T>(agent: JobAgent | null, fn: (run: AgentRun) => Promise<T>, options?: AgentOpenOptions): Promise<T> {
  if (!agent) throw new JobError(AGENT_UNAVAILABLE_CODE, 'Agent 服务暂不可用，请稍后重新发起');
  const run = await agent.open(options);
  try {
    return await fn(run);
  } finally {
    await run.close();
  }
}
