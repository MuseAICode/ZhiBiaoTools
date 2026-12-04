// 一致性审计的台账提取与 recheck-sections 的执行（src/technicalPlan/contentConsistencyLedger.ts，路线图第 8 步 8.10f2）。工作区、受保护文件
// 的登记与 JobAi 换成内存中的替身（经 agent-gw 的长时调用交接见 tests/db/recheckSections.test.ts）：
// - 8.10f1 对照数据中桌面版 extractConsistencyLedger 的 7 次与 recheck-sections 的 3 次执行（替身模型按脚本回复）经执行函数执行：每次请求
//   （含预热）的消息、台账 JSON 与 Markdown、工具结果与桌面版相同；对照数据生成时 requestJson 换成了不修复的替身，这里按桌面版 requestJson
//   每次不合法的结果先修复、共 3 次，最终原因为“failureMessage：原因”（台账与结果中的原因按此换算）；
// - requestConsistencyJson：修复成功、修复遇到服务商失败后重新请求、3 次都失败、首次请求的错误原样抛出；
// - 步骤键（小节、第几次核对、第几次请求、修复）、计数随 checkpoint 保存、续跑时同一请求取回同样的结果；
// - 连续 10 个服务商失败时中止剩余各节并按 AI_UPSTREAM_UNAVAILABLE 结束（已完成的写进台账）；余额不足、任务上限、模型不可用（暂停）、
//   程序错误、中止；预热失败不影响核对；目标小节不存在或过大；不在比对修复中。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { AgentToolRequestRejection } from '../../src/agent/toolRequests.ts';
import type { ChatMessage, ChatResult } from '../../src/ai/gateway.ts';
import { buildJsonRepairMessages } from '../../src/ai/json.ts';
import { AI_UPSTREAM_UNAVAILABLE } from '../../src/jobs/aiBatchGuard.ts';
import {
  JobBalanceExhaustedError,
  JobError,
  JobInterruptedError,
  JobModelUnavailableError,
  JobTaskLimitError,
  type JobAi,
  type JobChatRequest,
} from '../../src/jobs/definitions.ts';
import {
  buildLedgerMarkdown,
  CONSISTENCY_LEDGER_FILE,
  CONSISTENCY_LEDGER_JSON,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  consistencyExtractionRequest,
  consistencyExtractionWarmupMessages,
  consistencyLedgerJson,
  type ConsistencyLedger,
  type ConsistencyOutlineItem,
  type ConsistencyState,
} from '../../src/technicalPlan/contentConsistency.ts';
import {
  CONSISTENCY_LEDGER_GROUP,
  ConsistencyJsonError,
  ConsistencySectionUnreadableError,
  createConsistencyLedgerChecker,
  createRecheckSectionsExecutor,
  parseConsistencyLedgerCounters,
  recheckSectionsTool,
  requestConsistencyJson,
  type ConsistencyLedgerCounters,
  type ConsistencyLedgerOptions,
} from '../../src/technicalPlan/contentConsistencyLedger.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';

interface RecordedCall {
  kind: 'warmup' | 'json';
  logTitle: string;
  progressLabel?: string;
  failureMessage?: string;
  messages: ChatMessage[];
  reply?: unknown;
  error?: string;
}
interface Workspace {
  name: string;
  targets: ContentWritingTarget[];
  completed?: ContentWritingTarget[];
  outline?: ConsistencyOutlineItem[];
  facts?: string;
  files: Record<string, string>;
  ledger?: ConsistencyLedger;
  replies: Record<string, unknown>;
}
interface Cases {
  extract: (Workspace & { checkChanges: boolean; expected: { calls: RecordedCall[]; ledger: ConsistencyLedger; ledgerJson: unknown; ledgerMarkdown: string | null } })[];
  recheck: (Workspace & {
    state: Partial<ConsistencyState>;
    params: { section_ids: string[] };
    expected: { calls: RecordedCall[]; result?: unknown; error?: string; ledgerJson: unknown; ledgerMarkdown: string | null };
  })[];
}
const cases = JSON.parse(readFileSync(new URL('./fixtures/contentConsistencyCases.json', import.meta.url), 'utf8')) as Cases;
const DEFAULT_FACTS = '## 项目\n服务期一年，项目经理 1 名。';

const MODEL = { provider: 'deepseek', model: 'deepseek-chat' } as ConsistencyLedgerOptions['model'];
const UPSTREAM = (message = '模型服务调用失败，本次调用不收费') => new JobError('AI_UPSTREAM_ERROR', message);

type Reply = { content: string } | Error | 'hang';

/** JobAi 的替身：按请求给出回复；同一步骤键的请求取回第一次的结果（与 JobAi 的已保存结果相同，不再调用回复函数）。 */
function fakeAi(reply: (request: JobChatRequest, index: number) => Reply | Promise<Reply>) {
  const calls: JobChatRequest[] = [];
  const saved = new Map<string, string>();
  const ai: JobAi = {
    async chat(request, options = {}) {
      const result = (content: string, aborted: boolean, reused = false): ChatResult => ({
        requestId: `r-${calls.length}`,
        content,
        reasoningContent: '',
        toolCalls: [],
        finishReason: aborted ? null : 'stop',
        aborted,
        reused,
        usage: {} as ChatResult['usage'],
        billing: { status: 'billed', amount: 0n },
      });
      if (saved.has(request.stepKey)) return result(saved.get(request.stepKey)!, false, true);
      const index = calls.length;
      calls.push(request);
      const value = await reply(request, index);
      if (value instanceof Error) throw value;
      if (value === 'hang') {
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) return resolve();
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return result('', true);
      }
      saved.set(request.stepKey, value.content);
      return result(value.content, false);
    },
  } as JobAi;
  return { ai, calls };
}

/** 内存中的工作区与受保护文件的登记（readFiles 的上限与执行者相同：超过的只给大小）。 */
function memoryRun(files: Record<string, string>, ledger?: ConsistencyLedger | null, options: { failWrite?: boolean } = {}) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'utf8')]));
  const originals = new Map<string, Buffer>();
  if (ledger) originals.set(CONSISTENCY_LEDGER_JSON, Buffer.from(JSON.stringify(ledger), 'utf8'));
  const writes: { group: string; paths: string[]; replace: boolean }[] = [];
  return {
    store,
    originals,
    writes,
    text: (path: string) => store.get(path)?.toString('utf8') ?? null,
    sandbox: { id: 'sandbox' } as never,
    async readFiles(paths: readonly string[], limits: { maxFileBytes?: number; maxTotalBytes?: number } = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      const result = new Map<string, AgentWorkspaceFile>();
      let total = 0;
      for (const path of paths) {
        const data = store.get(path);
        if (!data) continue;
        const keep = data.length <= (limits.maxFileBytes ?? Infinity) && total + data.length <= (limits.maxTotalBytes ?? Infinity);
        if (keep) total += data.length;
        result.set(path, { size: data.length, data: keep ? data : null });
      }
      return result;
    },
    baseline: {
      original: (path: string) => originals.get(path) ?? null,
      async write(_sandbox: unknown, group: string, list: readonly { path: string; data: Buffer }[], opts: { replace?: boolean } = {}) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (options.failWrite) throw new Error('sandbox copy-in failed');
        writes.push({ group, paths: list.map((file) => file.path), replace: opts.replace === true });
        for (const file of list) {
          store.set(file.path, file.data);
          originals.set(file.path, file.data);
        }
      },
    } as never,
  };
}

/** 步骤键的各段。 */
function stepOf(stepKey: string) {
  const parts = stepKey.split(':');
  if (parts[0] === 'content-consistency-prefix') return { kind: 'warmup' as const, n: Number(parts[1]) };
  expect(parts[0]).toBe('content-consistency-check');
  return { kind: 'check' as const, section: parts[1]!, n: Number(parts[2]), attempt: Number(parts[3]), repair: parts[4] === 'repair' };
}

const materialsOf = (workspace: Workspace) => ({ targets: workspace.targets, completedSections: workspace.completed ?? [], outline: workspace.outline ?? [], facts: workspace.facts ?? DEFAULT_FACTS });

/**
 * 按对照数据准备执行函数：替身模型按小节的日志标题与第几次核对取回桌面版的回复（与生成脚本相同：“日志标题#第几次”或日志标题，没有时为空
 * 结果）；修复请求回复同样的内容；'ai-error' 为服务商一侧的失败。
 */
function desktopRun(workspace: Workspace, options: { counters?: ConsistencyLedgerCounters } = {}) {
  const sections = new Map([...workspace.targets, ...(workspace.completed ?? [])].map((section) => [section.id, section]));
  const run = memoryRun(workspace.files, workspace.ledger ?? null);
  const { ai, calls } = fakeAi((request) => {
    const step = stepOf(request.stepKey);
    if (step.kind === 'warmup') return { content: '' };
    const section = sections.get(step.section)!;
    const logTitle = `一致性核对-${section.number}-${section.title}`;
    const output = workspace.replies[`${logTitle}#${step.n}`] ?? workspace.replies[logTitle] ?? { issues: [], facts: [] };
    if (output === 'ai-error') return UPSTREAM('模型服务暂时不可用');
    return { content: JSON.stringify(output) };
  });
  const checker = createConsistencyLedgerChecker({ run, ai, model: MODEL, materials: materialsOf(workspace), warmupSettleMs: 0, ...(options.counters ? { counters: options.counters } : {}) });
  return { checker, run, calls };
}

/** 桌面版的请求（预热与各节第一次请求）与这里的请求对照：顺序同桌面版（并发提交，记录顺序即发出顺序）。 */
function expectDesktopCalls(calls: readonly JobChatRequest[], expected: readonly RecordedCall[], facts: string) {
  const first = calls.filter((call) => {
    const step = stepOf(call.stepKey);
    return step.kind === 'warmup' || (step.attempt === 1 && !step.repair);
  });
  expect(first.map((call) => call.messages)).toEqual(expected.map((call) => call.messages));
  for (const [index, call] of expected.entries()) {
    if (call.kind === 'warmup') {
      expect(call.messages).toEqual(consistencyExtractionWarmupMessages(facts));
      expect(stepOf(first[index]!.stepKey).kind).toBe('warmup');
      expect(first[index]!.maxOutputTokens).toBe(1);
    }
  }
  // 结果不合法的节：每次先修复、共 3 次请求（修复消息与桌面版 buildJsonRepairMessages 相同）。
  for (const call of expected.filter((item) => item.kind === 'json' && item.error !== undefined)) {
    const id = first.find((request) => request.messages === undefined || JSON.stringify(request.messages) === JSON.stringify(call.messages))!;
    const section = stepOf(id.stepKey) as { section: string; n: number };
    const own = calls.filter((request) => {
      const step = stepOf(request.stepKey);
      return step.kind === 'check' && step.section === section.section && step.n === section.n;
    });
    expect(own.map((request) => request.stepKey.split(':').slice(3).join(':'))).toEqual(['1', '1:repair', '2', '2:repair', '3', '3:repair']);
    expect(own[1]!.messages).toEqual(buildJsonRepairMessages(JSON.stringify(call.reply), [call.error!], call.progressLabel!));
  }
}

/** 对照数据中的原因（生成时 requestJson 不修复）换算成“failureMessage：原因”。 */
function desktopFailures(calls: readonly RecordedCall[]): Map<string, string> {
  return new Map(calls.filter((call) => call.kind === 'json' && call.error !== undefined).map((call) => [call.logTitle, `${call.failureMessage}：${call.error}`]));
}
function convertLedger(ledger: ConsistencyLedger, workspace: Workspace, calls: readonly RecordedCall[]): ConsistencyLedger {
  const converted = desktopFailures(calls);
  const sections = new Map([...workspace.targets, ...(workspace.completed ?? [])].map((section) => [section.id, section]));
  const failures = Object.fromEntries(
    Object.entries(ledger.failures).map(([id, reason]) => {
      const section = sections.get(id);
      return [id, (section && converted.get(`一致性核对-${section.number}-${section.title}`)) ?? reason];
    }),
  );
  return { ...ledger, failures };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('应当失败');
    },
    (caught: unknown) => caught,
  );
}

describe('台账提取（与桌面版 extractConsistencyLedger 对照）', () => {
  it.each(cases.extract)('$name', async (workspace) => {
    const { checker, run, calls } = desktopRun(workspace);
    const progress: [number, number][] = [];
    const outcome = await checker.extract({ checkChanges: workspace.checkChanges, signal: new AbortController().signal, onProgress: (completed, total) => progress.push([completed, total]) });
    expectDesktopCalls(calls, workspace.expected.calls, workspace.facts ?? DEFAULT_FACTS);
    const expected = convertLedger(workspace.expected.ledger, workspace, workspace.expected.calls);
    expect(outcome.ledger).toEqual(expected);
    expect(outcome.failed).toBe(Object.keys(expected.failures).length);
    if (workspace.expected.ledgerMarkdown === null) {
      // 沿用台账、不重写文件。
      expect(outcome.unchanged).toBe(true);
      expect(run.writes).toEqual([]);
      expect(progress).toEqual([]);
      return;
    }
    expect(outcome.unchanged).toBe(false);
    expect(run.writes).toEqual([{ group: CONSISTENCY_LEDGER_GROUP, paths: [CONSISTENCY_LEDGER_JSON, CONSISTENCY_LEDGER_FILE], replace: true }]);
    expect(JSON.parse(run.text(CONSISTENCY_LEDGER_JSON)!)).toEqual(convertLedger(workspace.expected.ledgerJson as ConsistencyLedger, workspace, workspace.expected.calls));
    // 失败原因的先后为各节结束的先后（并发，与桌面版相同）。
    expect(run.text(CONSISTENCY_LEDGER_JSON)).toBe(consistencyLedgerJson(outcome.ledger));
    expect(run.text(CONSISTENCY_LEDGER_FILE)).toBe(buildLedgerMarkdown(outcome.scope.sections, outcome.ledger));
    if (desktopFailures(workspace.expected.calls).size === 0) expect(run.text(CONSISTENCY_LEDGER_FILE)).toBe(workspace.expected.ledgerMarkdown);
    // 进度：开始时为已有结果的小节数，之后每节成功加一。
    expect(progress[0]![1]).toBe(outcome.scope.sections.length);
    expect(progress.at(-1)![0]).toBe(Object.keys(expected.sections).filter((id) => outcome.scope.sections.some((section) => section.id === id)).length);
  });

  it('目标小节不存在：不核对、不写台账', async () => {
    const workspace = cases.extract[0]!;
    const { checker, run, calls } = desktopRun({ ...workspace, files: Object.fromEntries(Object.entries(workspace.files).filter(([path]) => path !== workspace.targets[0]!.file)) });
    const error = await failure(checker.extract({ checkChanges: true, signal: new AbortController().signal }));
    expect(error).toBeInstanceOf(ConsistencySectionUnreadableError);
    expect((error as Error).message).toBe(`${workspace.targets[0]!.file} 不存在，无法进行一致性核对`);
    expect(calls).toEqual([]);
    expect(run.writes).toEqual([]);
  });

  it('小节文件过大：不核对', async () => {
    const workspace = cases.extract[0]!;
    const { checker, calls } = desktopRun({ ...workspace, files: { ...workspace.files, [workspace.targets[0]!.file]: 'x'.repeat(8 * 1024 * 1024 + 1) } });
    const error = await failure(checker.extract({ checkChanges: true, signal: new AbortController().signal }));
    expect(error).toBeInstanceOf(ConsistencySectionUnreadableError);
    expect((error as Error).message).toBe(`${workspace.targets[0]!.file} 过大，无法读取`);
    expect(calls).toEqual([]);
  });
});

describe('recheck-sections（与桌面版对照）', () => {
  it.each(cases.recheck)('$name', async (workspace) => {
    const { checker, run, calls } = desktopRun(workspace);
    const execute = createRecheckSectionsExecutor({ checker, consistency: () => ({ status: 'extracting', ...workspace.state }) as ConsistencyState });
    const request = execute({ requestId: 'req-1', args: workspace.params, signal: new AbortController().signal });
    if (workspace.expected.error !== undefined) {
      const error = await failure(request);
      expect(error).toBeInstanceOf(AgentToolRequestRejection);
      expect((error as Error).message).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
      expect(workspace.expected.error).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
      expect(calls).toEqual([]);
      expect(run.writes).toEqual([]);
      return;
    }
    const result = (await request) as { unresolved: { section_id: string; error: string }[] };
    expectDesktopCalls(calls, workspace.expected.calls, workspace.facts ?? DEFAULT_FACTS);
    const stored = workspace.ledger!;
    const expected = convertLedger((workspace.expected.ledgerJson ?? stored) as ConsistencyLedger, workspace, workspace.expected.calls);
    expect(JSON.parse(run.text(CONSISTENCY_LEDGER_JSON)!)).toEqual(expected);
    const converted = expected.failures;
    const desktopResult = workspace.expected.result as { unresolved: { section_id: string; error: string }[] };
    expect(result).toEqual({
      ...desktopResult,
      unresolved: desktopResult.unresolved.map((item) => (item.error === (workspace.expected.ledgerJson as ConsistencyLedger | null)?.failures?.[item.section_id] ? { ...item, error: converted[item.section_id] } : item)),
    });
    // 与桌面版相同：结束时总是重写台账 Markdown 并刷新登记（整组替换）。
    expect(run.writes).toEqual([{ group: CONSISTENCY_LEDGER_GROUP, paths: [CONSISTENCY_LEDGER_JSON, CONSISTENCY_LEDGER_FILE], replace: true }]);
    if (desktopFailures(workspace.expected.calls).size === 0) expect(run.text(CONSISTENCY_LEDGER_FILE)).toBe(workspace.expected.ledgerMarkdown);
  });

  it('审计状态为空或不在比对修复中时交回 Agent', async () => {
    const { checker } = desktopRun(cases.recheck[0]!);
    for (const state of [null, { status: 'extracting' }, { status: 'completed' }]) {
      const execute = createRecheckSectionsExecutor({ checker, consistency: () => state as ConsistencyState | null });
      const error = await failure(execute({ requestId: 'r', args: { section_ids: ['sec-2'] }, signal: new AbortController().signal }));
      expect(error).toBeInstanceOf(AgentToolRequestRejection);
      expect((error as Error).message).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
    }
  });

  it('审计范围中的目标小节不存在时交回 Agent（固定说明），不写台账', async () => {
    const workspace = cases.recheck[0]!;
    const { checker, run } = desktopRun({ ...workspace, files: Object.fromEntries(Object.entries(workspace.files).filter(([path]) => path !== workspace.targets[0]!.file)) });
    const execute = createRecheckSectionsExecutor({ checker, consistency: () => ({ status: 'running' }) as ConsistencyState });
    const error = await failure(execute({ requestId: 'r', args: workspace.params, signal: new AbortController().signal }));
    expect(error).toBeInstanceOf(AgentToolRequestRejection);
    expect((error as Error).message).toBe(`${workspace.targets[0]!.file} 不存在，无法进行一致性核对`);
    expect(run.writes).toEqual([]);
  });

  it('没有已保存的台账是程序错误', async () => {
    const workspace = cases.recheck[0]!;
    const { ledger: _ledger, ...withoutLedger } = workspace;
    const { checker } = desktopRun(withoutLedger);
    expect(await failure(checker.recheck(['sec-2'], new AbortController().signal))).toBeInstanceOf(TypeError);
  });

  it('参数：至少一项、不重复、每项非空且至多 64 个字符', () => {
    expect(recheckSectionsTool.name).toBe('recheck-sections');
    expect(recheckSectionsTool.argumentsSchema).toEqual({
      type: 'object',
      properties: { section_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 64 }, minItems: 1, maxItems: 2000, uniqueItems: true } },
      required: ['section_ids'],
      additionalProperties: false,
    });
  });
});

describe('requestConsistencyJson（桌面版 requestJson）', () => {
  const section = { id: 's', number: '1', title: '甲', file: 'a.html' };
  const request = consistencyExtractionRequest(section, '<p id="a">文</p>', '事实');
  const valid = JSON.stringify({ issues: [], facts: [] });
  const invalid = JSON.stringify({ issues: [{ type: '其他' }], facts: [] });
  function run(replies: (string | Error)[]) {
    const keys: string[] = [];
    const messages: ChatMessage[][] = [];
    const promise = requestConsistencyJson({
      ...request,
      chat: async (list, key) => {
        keys.push(key);
        messages.push(list);
        const reply = replies.shift()!;
        if (reply instanceof Error) throw reply;
        return reply;
      },
    });
    return { promise, keys, messages };
  }

  it('第一次即可用', async () => {
    const { promise, keys } = run([valid]);
    expect(await promise).toEqual({ issues: [], facts: [] });
    expect(keys).toEqual(['1']);
  });

  it('不能解析时先修复（JSON 语法错误），修复成功即返回', async () => {
    const { promise, keys, messages } = run(['不是 JSON', valid]);
    expect(await promise).toEqual({ issues: [], facts: [] });
    expect(keys).toEqual(['1', '1:repair']);
    const repair = messages[1]!.map((message) => message.content).join('\n');
    const issue = repair.match(/JSON 语法错误：[^\n]*/)![0];
    expect(messages[1]).toEqual(buildJsonRepairMessages('不是 JSON', [issue], request.progressLabel));
  });

  it('修复遇到服务商失败时重新请求', async () => {
    const { promise, keys } = run([invalid, UPSTREAM(), valid]);
    expect(await promise).toEqual({ issues: [], facts: [] });
    expect(keys).toEqual(['1', '1:repair', '2']);
  });

  it('3 次都不可用：原因为“failureMessage：最后一次的原因”', async () => {
    const { promise, keys } = run([invalid, invalid, invalid, invalid, invalid, '{']);
    const error = await failure(promise);
    expect(error).toBeInstanceOf(ConsistencyJsonError);
    expect((error as Error).message.startsWith(`${request.failureMessage}：`)).toBe(true);
    expect(keys).toEqual(['1', '1:repair', '2', '2:repair', '3', '3:repair']);
  });

  it('最后一次修复遇到服务商失败时抛出该错误；首次请求与修复中的其他错误原样抛出', async () => {
    const upstream = UPSTREAM();
    expect(await failure(run([invalid, invalid, invalid, invalid, invalid, upstream]).promise)).toBe(upstream);
    const first = UPSTREAM('首次');
    expect(await failure(run([first]).promise)).toBe(first);
    const balance = new JobBalanceExhaustedError();
    const { promise, keys } = run([invalid, balance]);
    expect(await failure(promise)).toBe(balance);
    expect(keys).toEqual(['1', '1:repair']);
  });
});

describe('步骤键与续跑', () => {
  const targets = Array.from({ length: 3 }, (_, index) => ({ id: `sec-${index + 1}`, number: `1.${index + 1}`, title: `第 ${index + 1} 节`, file: `正文/sec-${index + 1}.html` }));
  const files = Object.fromEntries(targets.map((section, index) => [section.file, `<p id="p${index}">服务期一年</p>`]));
  const workspace: Workspace = { name: '', targets, files, replies: {} };

  it('首次：预热与各节的键；计数可随 checkpoint 保存', async () => {
    const { checker, calls } = desktopRun(workspace);
    await checker.extract({ checkChanges: true, signal: new AbortController().signal });
    expect(calls.map((call) => call.stepKey).sort()).toEqual(['content-consistency-check:sec-1:1:1', 'content-consistency-check:sec-2:1:1', 'content-consistency-check:sec-3:1:1', 'content-consistency-prefix:1']);
    const counters = checker.counters();
    expect(counters).toEqual({ checks: { 'sec-1': 1, 'sec-2': 1, 'sec-3': 1 }, warmups: 1 });
    expect(parseConsistencyLedgerCounters(JSON.parse(JSON.stringify(counters)))).toEqual(counters);
  });

  it('续跑：从 checkpoint 的计数接着编号；同一键取回已保存的结果', async () => {
    const first = desktopRun(workspace);
    await first.checker.extract({ checkChanges: true, signal: new AbortController().signal });
    const counters = first.checker.counters();
    // 重新核对已有结果的小节时（台账失效）编号接着上次。
    const second = desktopRun({ ...workspace, files: Object.fromEntries(Object.entries(files).map(([path, html]) => [path, `${html}<p>改</p>`])) }, { counters });
    await second.checker.extract({ checkChanges: true, signal: new AbortController().signal });
    expect(second.calls.map((call) => call.stepKey).sort()).toEqual(['content-consistency-check:sec-1:2:1', 'content-consistency-check:sec-2:2:1', 'content-consistency-check:sec-3:2:1', 'content-consistency-prefix:2']);
    // 中断前保存的计数（未递增）续跑时键相同：替身取回已保存的结果。
    const { ai, calls } = fakeAi(() => ({ content: JSON.stringify({ issues: [], facts: [] }) }));
    const runA = memoryRun(files);
    await createConsistencyLedgerChecker({ run: runA, ai, model: MODEL, materials: materialsOf(workspace), warmupSettleMs: 0 }).extract({ checkChanges: true, signal: new AbortController().signal });
    const runB = memoryRun(files);
    await createConsistencyLedgerChecker({ run: runB, ai, model: MODEL, materials: materialsOf(workspace), warmupSettleMs: 0 }).extract({ checkChanges: true, signal: new AbortController().signal });
    expect(calls).toHaveLength(4);
    expect(runB.text(CONSISTENCY_LEDGER_JSON)).toBe(runA.text(CONSISTENCY_LEDGER_JSON));
  });

  it('计数不合法是程序错误', () => {
    expect(parseConsistencyLedgerCounters(null)).toEqual({ checks: {}, warmups: 0 });
    for (const bad of [{ checks: { a: -1 }, warmups: 0 }, { checks: [], warmups: 0 }, { checks: {}, warmups: 1.5 }, 'x']) {
      expect(() => parseConsistencyLedgerCounters(bad)).toThrow('一致性核对的计数不合法');
    }
  });
});

describe('失败的处理', () => {
  const targets = Array.from({ length: 20 }, (_, index) => ({ id: `sec-${index + 1}`, number: `1.${index + 1}`, title: `第 ${index + 1} 节`, file: `正文/sec-${index + 1}.html` }));
  const files = Object.fromEntries(targets.map((section, index) => [section.file, `<p id="p${index}">服务期一年</p>`]));
  const empty = { content: JSON.stringify({ issues: [], facts: [] }) };
  function setup(reply: (request: JobChatRequest) => Reply | Promise<Reply>, options: { failWrite?: boolean } = {}) {
    const { ai, calls } = fakeAi(reply);
    const run = memoryRun(files, null, options);
    const checker = createConsistencyLedgerChecker({ run, ai, model: MODEL, materials: { targets, completedSections: [], outline: [], facts: DEFAULT_FACTS }, warmupSettleMs: 0 });
    return { checker, run, calls };
  }
  const sectionOf = (request: JobChatRequest) => {
    const step = stepOf(request.stepKey);
    return step.kind === 'check' ? step.section : null;
  };
  const extract = (checker: ReturnType<typeof setup>['checker'], signal = new AbortController().signal) => checker.extract({ checkChanges: true, signal });

  it('连续 10 个服务商失败：中止剩余各节，按 AI_UPSTREAM_UNAVAILABLE 结束；已完成的核对写进台账', async () => {
    const { checker, run } = setup((request) => {
      const section = sectionOf(request);
      if (section === null || section === 'sec-1') return empty;
      return new Promise((resolve) => setTimeout(() => resolve(UPSTREAM()), 10));
    });
    const error = await failure(extract(checker));
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
    const ledger = JSON.parse(run.text(CONSISTENCY_LEDGER_JSON)!) as ConsistencyLedger;
    expect(Object.keys(ledger.sections)).toEqual(['sec-1']);
    // 守卫触发前与触发时的失败记入台账（与桌面版相同），之后的按取消处理。
    expect(Object.keys(ledger.failures)).toHaveLength(10);
    expect(run.text(CONSISTENCY_LEDGER_FILE)).not.toBeNull();
  });

  it('服务商失败之间有成功时不触发守卫：失败的小节记入台账', async () => {
    const { checker } = setup((request) => {
      const section = sectionOf(request);
      if (section === null) return empty;
      const n = Number(section.slice(4));
      return new Promise<Reply>((resolve) => setTimeout(() => resolve(n % 2 === 0 ? UPSTREAM() : empty), n * 3));
    });
    const outcome = await extract(checker);
    expect(outcome.failed).toBe(10);
    expect(Object.values(outcome.ledger.failures).every((reason) => reason === '模型服务调用失败，本次调用不收费')).toBe(true);
  });

  const fatalCases: [string, () => Error][] = [
    ['余额不足', () => new JobBalanceExhaustedError()],
    ['任务上限', () => new JobTaskLimitError('task_cost_limit')],
    ['程序错误', () => new TypeError('bug')],
  ];
  it.each(fatalCases)('%s：中止剩余各节，抛出该错误；已完成的核对写进台账，不记失败', async (_name, make) => {
    const thrown = make();
    const { checker, run } = setup((request) => {
      const section = sectionOf(request);
      if (section === null || section === 'sec-1') return empty;
      return section === 'sec-2' ? new Promise((resolve) => setTimeout(() => resolve(thrown), 5)) : 'hang';
    });
    expect(await failure(extract(checker))).toBe(thrown);
    const ledger = JSON.parse(run.text(CONSISTENCY_LEDGER_JSON)!) as ConsistencyLedger;
    expect(Object.keys(ledger.sections)).toEqual(['sec-1']);
    expect(ledger.failures).toEqual({});
  });

  it('没有选择模型 / 所选模型不可用：暂停', async () => {
    const { checker } = setup((request) => (sectionOf(request) === null ? empty : new JobError('AI_MODEL_DISABLED', '该模型已停用')));
    const error = await failure(extract(checker));
    expect(error).toBeInstanceOf(JobModelUnavailableError);
    expect((error as JobModelUnavailableError).reason).toBe('model_unavailable');
  });

  it('预热的普通失败不影响核对；预热时余额不足为致命错误，不核对', async () => {
    const ok = setup((request) => (sectionOf(request) === null ? UPSTREAM() : empty));
    expect((await extract(ok.checker)).failed).toBe(0);
    const thrown = new JobBalanceExhaustedError();
    const fatal = setup((request) => (sectionOf(request) === null ? thrown : empty));
    expect(await failure(extract(fatal.checker))).toBe(thrown);
    expect(fatal.calls).toHaveLength(1);
  });

  it('台账写入失败按该错误结束', async () => {
    const { checker } = setup(() => empty, { failWrite: true });
    expect(((await failure(extract(checker))) as Error).message).toBe('sandbox copy-in failed');
  });

  it('请求中止：进行中的调用随之中止，按中断抛出，不写台账', async () => {
    const controller = new AbortController();
    const { checker, run } = setup((request) => {
      if (sectionOf(request) === null) return empty;
      setTimeout(() => controller.abort(), 5);
      return 'hang';
    });
    expect(await failure(extract(checker, controller.signal))).toBeInstanceOf(JobInterruptedError);
    expect(run.writes).toEqual([]);
  });
});
