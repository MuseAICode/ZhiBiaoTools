// 业务工具 remove-section-tables 的执行（src/technicalPlan/contentTableCleanupTool.ts，路线图第 8 步 8.10e4）。工作区与 JobAi 换成内存中的
// 替身（经 agent-gw 的长时调用交接见 tests/db/removeSectionTables.test.ts）：
// - 8.10e3 对照数据中桌面版 removeDataTables 的 14 次完整执行（替身模型按脚本回复）经执行函数执行：每次请求的消息（含追问）、最终的
//   各节 HTML、状态、工具结果与任务日志与桌面版相同；
// - 步骤键（小节、表格键摘要、第几次转换、同一对话中第几次请求）、计数随 checkpoint 保存、续跑时同一请求取回同样的结果；
// - 写回依次进行；不在去表格阶段与已提交；文件不存在或过大；截断；转换期间本节文件被删除；
// - 连续 10 个服务商失败时中止剩余各表并按 AI_UPSTREAM_UNAVAILABLE 结束；余额不足、任务上限、模型不可用（暂停）、写回失败、中止是
//   致命错误。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { AgentToolRequestRejection } from '../../src/agent/toolRequests.ts';
import type { ChatMessage, ChatResult } from '../../src/ai/gateway.ts';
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
import { CONTENT_SECTION_TRUNCATED_MESSAGE, type ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import {
  completeTableCleanup,
  createTableCleanupState,
  TABLE_CHANGED_MESSAGE,
  TABLE_CONVERT_SYSTEM,
  tableCleanupCompletedLog,
  tableKey,
  type TableCleanupState,
} from '../../src/technicalPlan/contentTableCleanup.ts';
import {
  createRemoveSectionTablesExecutor,
  parseRemoveSectionTablesState,
  removeSectionTablesTool,
  TABLE_CLEANUP_NOT_ACTIVE_MESSAGE,
  tableStepId,
  type RemoveSectionTablesOptions,
  type RemoveSectionTablesState,
} from '../../src/technicalPlan/contentTableCleanupTool.ts';

interface RecordedCall {
  logTitle: string;
  attempt: number;
  messages: ChatMessage[];
  reply?: string;
  error?: { message: string; isAiRequestError: boolean };
}
interface Run {
  name: string;
  targets: ContentWritingTarget[];
  files: Record<string, string>;
  strategies: Record<string, string | string[]>;
  initial?: TableCleanupState;
  expected: {
    initial: TableCleanupState | null;
    calls: RecordedCall[];
    state: TableCleanupState;
    result: Record<string, unknown>;
    files: Record<string, string | null>;
    logs: string[];
  };
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentTableCleanupCases.json', import.meta.url), 'utf8')) as { runs: Run[] };
const ITEM_SOURCE = '待转换的表格：\n';

const MODEL = { provider: 'deepseek', model: 'deepseek-chat' } as RemoveSectionTablesOptions['model'];
const UPSTREAM = (message = '模型服务调用失败，本次调用不收费') => new JobError('AI_UPSTREAM_ERROR', message);

/** 内存中的工作区（readFiles 的上限与执行者相同：超过的只给大小）。 */
function memoryRun(files: Record<string, string> = {}, options: { failWrite?: boolean } = {}) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'utf8')]));
  const writes: string[] = [];
  let writing = 0;
  let maxConcurrentWrites = 0;
  return {
    store,
    writes,
    text: (path: string) => store.get(path)?.toString('utf8') ?? null,
    get maxConcurrentWrites() {
      return maxConcurrentWrites;
    },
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
    async writeFiles(list: readonly { path: string; data: Buffer }[]): Promise<void> {
      writing += 1;
      maxConcurrentWrites = Math.max(maxConcurrentWrites, writing);
      await new Promise((resolve) => setTimeout(resolve, 2));
      writing -= 1;
      if (options.failWrite) throw new Error('sandbox copy-in failed');
      for (const file of list) {
        store.set(file.path, file.data);
        writes.push(file.path);
      }
    },
  };
}

type Reply = { content: string; finishReason?: string | null } | Error | 'hang';

/** JobAi 的替身：按请求给出回复；'hang' 一直等到 signal 中止（结果为 aborted）。 */
function fakeAi(reply: (request: JobChatRequest, index: number) => Reply | Promise<Reply>) {
  const calls: JobChatRequest[] = [];
  const ai: JobAi = {
    async chat(request, options = {}) {
      const index = calls.length;
      calls.push(request);
      const value = await reply(request, index);
      if (value instanceof Error) throw value;
      const result = (content: string, finishReason: string | null, aborted: boolean): ChatResult => ({
        requestId: `r-${index}`,
        content,
        reasoningContent: '',
        toolCalls: [],
        finishReason,
        aborted,
        reused: false,
        usage: {} as ChatResult['usage'],
        billing: { status: 'billed', amount: 0n },
      });
      if (value === 'hang') {
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) return resolve();
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return result('', null, true);
      }
      return result(value.content, value.finishReason ?? 'stop', false);
    },
  };
  return { ai, calls };
}

const execute = (instance: ReturnType<typeof createRemoveSectionTablesExecutor>, signal: AbortSignal = new AbortController().signal) =>
  instance.execute({ requestId: 'req-1', args: {}, signal });

/** 步骤键的各段：小节 id、表格键摘要、第几次转换、第几次请求。 */
function stepOf(stepKey: string) {
  const [prefix, section, table, n, index] = stepKey.split(':');
  expect(prefix).toBe('content-table-cleanup');
  return { section: section!, table: table!, n: Number(n), index: Number(index) };
}
/** 请求中的原表源码。 */
const sourceOf = (messages: readonly ChatMessage[]) => messages[1]!.content.slice(messages[1]!.content.indexOf(ITEM_SOURCE) + ITEM_SOURCE.length);

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AgentToolRequestRejection);
  return (error as Error).message;
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('应当失败');
    },
    (caught: unknown) => caught,
  );
}

/**
 * 按桌面版的执行准备执行函数：材料、初始状态同桌面版；替身模型按日志标题、原表与第几次请求取回桌面版的回复；转换期间原表被改动
 * （mutate）的，在请求时同样改动工作区中的文件。
 */
function desktopRun(run: Run) {
  const recorded: RecordedCall[] = [];
  const workspace = memoryRun(run.files);
  const sections = new Map(run.targets.map((section) => [section.id, section]));
  const { ai, calls } = fakeAi((request) => {
    const step = stepOf(request.stepKey);
    const section = sections.get(step.section)!;
    const logTitle = `去表格-${section.number}-${section.title}`;
    const source = sourceOf(request.messages);
    const call = run.expected.calls.find((item) => item.logTitle === logTitle && item.attempt === step.index && item.messages[1]!.content.endsWith(`${ITEM_SOURCE}${source}`));
    if (!call) throw new Error(`桌面版没有第 ${step.index} 次 ${logTitle}`);
    recorded.push({ logTitle, attempt: step.index, messages: [...request.messages], ...(call.reply !== undefined ? { reply: call.reply } : {}), ...(call.error ? { error: call.error } : {}) });
    const id = /^<table[^>]*\sid="([^"]*)"/.exec(source)?.[1] ?? '';
    if (run.strategies[`${logTitle}#${id}`] === 'mutate') workspace.store.set(section.file, Buffer.from(workspace.text(section.file)!.replace('<td>', '<td>改动'), 'utf8'));
    if (call.error) return call.error.isAiRequestError ? UPSTREAM(call.error.message) : new Error(call.error.message);
    return { content: call.reply! };
  });
  const instance = createRemoveSectionTablesExecutor({
    run: workspace,
    ai,
    model: MODEL,
    materials: { decisions: { targets: run.targets } },
    state: { cleanup: run.initial ?? createTableCleanupState(), attempts: {} },
  });
  return { instance, workspace, calls, recorded };
}

const sortCalls = (calls: readonly RecordedCall[]) => [...calls].map((call) => JSON.stringify(call)).sort();

describe('与桌面版 removeDataTables 对照', () => {
  it.each(FIXTURE.runs)('$name', async (run) => {
    const { instance, workspace, recorded } = desktopRun(run);
    const result = await execute(instance);
    expect(sortCalls(recorded)).toEqual(sortCalls(run.expected.calls));
    for (const [path, content] of Object.entries(run.expected.files)) expect(workspace.text(path)).toBe(content);
    const state = instance.state().cleanup!;
    expect(state).toEqual(run.expected.state);
    expect(result).toEqual(run.expected.result);
    const completed = state.submission ? completeTableCleanup(state) : state;
    expect(completed.status === 'completed' ? [tableCleanupCompletedLog(completed)] : []).toEqual(run.expected.logs);
    // 状态经 JSON 往返（随 checkpoint 保存）后不变。
    expect(parseRemoveSectionTablesState(JSON.parse(JSON.stringify(instance.state())))).toEqual(instance.state());
    expect(workspace.maxConcurrentWrites).toBeLessThanOrEqual(1);
  });

  it('已提交或已完成时直接返回结果，不调用模型、不写回', async () => {
    const run = FIXTURE.runs.find((item) => item.name === '一节一表一次通过')!;
    const { instance, workspace, calls } = desktopRun(run);
    const first = await execute(instance);
    const count = calls.length;
    const writes = workspace.writes.length;
    expect(await execute(instance)).toEqual(first);
    const completed = createRemoveSectionTablesExecutor({
      run: workspace,
      ai: fakeAi(() => new Error('the model must not be called')).ai,
      model: MODEL,
      materials: { decisions: { targets: run.targets } },
      state: { cleanup: completeTableCleanup(instance.state().cleanup!), attempts: {} },
    });
    expect(await execute(completed)).toEqual(first);
    expect(calls).toHaveLength(count);
    expect(workspace.writes).toHaveLength(writes);
  });
});

// 以下用例：两个小节，第 1 节两个表格（t1、t2），第 2 节一个表格（t3）。
const SECTION_1: ContentWritingTarget = { id: 'sec-1', number: '1.1', title: '第 1 节', file: '正文/sec-1.html' };
const SECTION_2: ContentWritingTarget = { id: 'sec-2', number: '1.2', title: '第 2 节', file: '正文/sec-2.html' };
const TABLE = (id: string, value: number) => `<table id="${id}"><tr><td>工期</td><td>${value}</td></tr></table>`;
const FILES = {
  [SECTION_1.file]: `<p id="p1">前文</p>\n\n<!-- app:block -->\n${TABLE('t1', 180)}\n\n<!-- app:block -->\n${TABLE('t2', 90)}`,
  [SECTION_2.file]: `${TABLE('t3', 30)}`,
};
const KEYS = { t1: tableKey(SECTION_1.id, { id: 't1', source: '' }), t2: tableKey(SECTION_1.id, { id: 't2', source: '' }), t3: tableKey(SECTION_2.id, { id: 't3', source: '' }) };
const tableOf = (request: JobChatRequest) => /^<table id="([^"]*)"/.exec(sourceOf(request.messages))![1] as 't1' | 't2' | 't3';
const VALUE = { t1: 180, t2: 90, t3: 30 } as const;
const passing = (request: JobChatRequest): Reply => ({ content: `<p>工期 ${VALUE[tableOf(request)]} 天</p>` });

function setup(reply: (request: JobChatRequest, index: number) => Reply | Promise<Reply>, extra: { state?: RemoveSectionTablesState; failWrite?: boolean; files?: Record<string, string>; guardLimit?: number } = {}) {
  const { ai, calls } = fakeAi(reply);
  const workspace = memoryRun(extra.files ?? FILES, extra.failWrite ? { failWrite: true } : {});
  const instance = createRemoveSectionTablesExecutor({
    run: workspace,
    ai,
    model: MODEL,
    materials: { decisions: { targets: [SECTION_1, SECTION_2] } },
    state: extra.state ?? { cleanup: createTableCleanupState(), attempts: {} },
    ...(extra.guardLimit !== undefined ? { guardLimit: extra.guardLimit } : {}),
  });
  return { instance, workspace, calls };
}
const key = (table: keyof typeof KEYS, section: ContentWritingTarget, n: number, index: number) => `content-table-cleanup:${section.id}:${tableStepId(KEYS[table])}:${n}:${index}`;

describe('步骤键与计数', () => {
  it('步骤键含小节、表格键摘要、第几次转换与同一对话中第几次请求；计数随状态保存；同节两个表格依次写回', async () => {
    let first = true;
    const { instance, calls, workspace } = setup((request) => {
      // t1 第一次缺少数值，追问一次。
      if (first && tableOf(request) === 't1') {
        first = false;
        return { content: '<p>工期</p>' };
      }
      return passing(request);
    });
    const result = await execute(instance);
    expect(calls.map((call) => call.stepKey).sort()).toEqual([key('t1', SECTION_1, 1, 1), key('t1', SECTION_1, 1, 2), key('t2', SECTION_1, 1, 1), key('t3', SECTION_2, 1, 1)].sort());
    expect(calls[0]!.messages[0]).toEqual({ role: 'system', content: TABLE_CONVERT_SYSTEM });
    expect(calls.every((call) => call.provider === 'deepseek' && call.model === 'deepseek-chat' && call.maxOutputTokens === undefined)).toBe(true);
    expect(result).toEqual({ sections: 2, converted: 2, remaining: [] });
    expect(workspace.text(SECTION_1.file)).toBe('<p id="p1">前文</p>\n\n<!-- app:block -->\n<p id="t1_c1">工期 180 天</p>\n\n<!-- app:block -->\n<p id="t2_c1">工期 90 天</p>');
    expect(workspace.maxConcurrentWrites).toBe(1);
    expect(instance.state().attempts).toEqual({ [KEYS.t1]: 1, [KEYS.t2]: 1, [KEYS.t3]: 1 });
  });

  it('原表 id 不放进步骤键：含不允许字符的 id 也得到合法的步骤键', async () => {
    const files = { [SECTION_1.file]: '<table id="表 1/甲"><tr><td>5</td></tr></table>', [SECTION_2.file]: '<p>无表格</p>' };
    const { instance, calls } = setup(() => ({ content: '<p>5</p>' }), { files });
    await execute(instance);
    expect(calls.map((call) => call.stepKey)).toEqual([`content-table-cleanup:sec-1:${tableStepId('sec-1:表 1/甲')}:1:1`]);
    expect(calls[0]!.stepKey).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/);
  });

  it('续跑：服务端失败的表格接着编号重试，结果不可用的不再重试', async () => {
    const cleanup: TableCleanupState = {
      ...createTableCleanupState(),
      section_ids: ['sec-1', 'sec-2'],
      failures: {
        [KEYS.t1]: { section_id: 'sec-1', reason: '模型服务调用失败', retry: true },
        [KEYS.t3]: { section_id: 'sec-2', reason: '没有输出段落或列表', retry: false },
      },
    };
    const { instance, calls } = setup(passing, { state: { cleanup, attempts: { [KEYS.t1]: 1, [KEYS.t2]: 1, [KEYS.t3]: 2 } } });
    const result = await execute(instance);
    // 第 1 节的两个表格都还在工作区中（t2 在 checkpoint 时还没有结果）：都接着编号；t3 不再转换。
    expect(calls.map((call) => call.stepKey).sort()).toEqual([key('t1', SECTION_1, 2, 1), key('t2', SECTION_1, 2, 1)].sort());
    expect(result).toEqual({ sections: 2, converted: 1, remaining: [{ number: '1.2', title: '第 2 节', reason: '没有输出段落或列表' }] });
    expect(Object.keys(instance.state().cleanup!.failures)).toEqual([KEYS.t3]);
  });

  it('续跑时同一请求取回同样的回复：结果与不中断时相同', async () => {
    // 第一次执行在 t3 写回前中止；用中止前保存的状态与工作区（同一 checkpoint 的快照）续跑，替身按步骤键回放。
    const byKey = new Map<string, Reply>();
    const memo = (request: JobChatRequest): Reply => {
      if (!byKey.has(request.stepKey)) byKey.set(request.stepKey, passing(request));
      return byKey.get(request.stepKey)!;
    };
    const checkpoint: RemoveSectionTablesState = { cleanup: createTableCleanupState(), attempts: {} };
    const controller = new AbortController();
    const interrupted = setup(
      (request) => {
        if (tableOf(request) === 't3') return 'hang';
        setTimeout(() => controller.abort(), 20);
        return memo(request);
      },
      { state: checkpoint },
    );
    expect(await failure(execute(interrupted.instance, controller.signal))).toBeInstanceOf(JobInterruptedError);
    const resumed = setup(memo, { state: checkpoint });
    await execute(resumed.instance);
    const fresh = setup(passing);
    await execute(fresh.instance);
    expect(resumed.instance.state()).toEqual(fresh.instance.state());
    expect(resumed.workspace.text(SECTION_1.file)).toBe(fresh.workspace.text(SECTION_1.file));
    expect(resumed.workspace.text(SECTION_2.file)).toBe(fresh.workspace.text(SECTION_2.file));
    expect([...byKey.keys()].sort()).toEqual([key('t1', SECTION_1, 1, 1), key('t2', SECTION_1, 1, 1), key('t3', SECTION_2, 1, 1)].sort());
  });

  it('checkpoint 中的状态', () => {
    expect(parseRemoveSectionTablesState(undefined)).toEqual({ cleanup: null, attempts: {} });
    expect(parseRemoveSectionTablesState(null)).toEqual({ cleanup: null, attempts: {} });
    const valid = { cleanup: createTableCleanupState(), attempts: { a: 1 } };
    expect(parseRemoveSectionTablesState(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    for (const raw of ['x', [], { ...valid, attempts: [] }, { ...valid, attempts: { a: -1 } }, { ...valid, attempts: { a: 1.5 } }, { cleanup: null }]) {
      expect(() => parseRemoveSectionTablesState(raw)).toThrow(TypeError);
    }
    expect(() => parseRemoveSectionTablesState({ ...valid, cleanup: { status: 'x' } })).toThrow('去表格状态不合法');
  });
});

describe('交回 Agent 与本表失败', () => {
  it('不在去表格阶段时交回 Agent', async () => {
    const { instance, calls } = setup(passing, { state: { cleanup: null, attempts: {} } });
    expect(await rejection(execute(instance))).toBe(TABLE_CLEANUP_NOT_ACTIVE_MESSAGE);
    expect(calls).toEqual([]);
    const missing = createRemoveSectionTablesExecutor({ run: memoryRun(), ai: fakeAi(passing).ai, model: MODEL, materials: { decisions: { targets: [SECTION_1] } } });
    expect(await rejection(execute(missing))).toBe(TABLE_CLEANUP_NOT_ACTIVE_MESSAGE);
  });

  it('目标小节不存在或过大时交回 Agent，不调用模型', async () => {
    const absent = setup(passing, { files: { [SECTION_1.file]: FILES[SECTION_1.file]! } });
    expect(await rejection(execute(absent.instance))).toBe(`${SECTION_2.file} 不存在，无法去除表格`);
    const large = setup(passing, { files: { ...FILES, [SECTION_2.file]: 'x'.repeat(8 * 1024 * 1024 + 1) } });
    expect(await rejection(execute(large.instance))).toBe(`${SECTION_2.file} 过大，无法读取`);
    expect([...absent.calls, ...large.calls]).toEqual([]);
  });

  it('输出被截断：本表失败、保留原表，不追问、不再重试', async () => {
    const { instance, calls, workspace } = setup((request) => (tableOf(request) === 't3' ? { content: '<p>工期 30 天</p>', finishReason: 'length' } : passing(request)));
    expect(await execute(instance)).toEqual({ sections: 2, converted: 1, remaining: [{ number: '1.2', title: '第 2 节', reason: CONTENT_SECTION_TRUNCATED_MESSAGE }] });
    expect(calls.filter((call) => tableOf(call) === 't3').map((call) => call.stepKey)).toEqual([key('t3', SECTION_2, 1, 1)]);
    expect(workspace.text(SECTION_2.file)).toBe(FILES[SECTION_2.file]);
    expect(instance.state().cleanup!.failures[KEYS.t3]).toEqual({ section_id: 'sec-2', reason: CONTENT_SECTION_TRUNCATED_MESSAGE, retry: false });
    expect(instance.state().cleanup!.submission).toEqual({});
  });

  it('转换期间本节文件被删除：按原表已变化处理，本表失败', async () => {
    const { instance, workspace } = setup((request) => {
      if (tableOf(request) === 't3') workspace.store.delete(SECTION_2.file);
      return passing(request);
    });
    const error = await rejection(execute(instance));
    // 复查时读不到第 2 节，交回 Agent；失败已记下。
    expect(error).toBe(`${SECTION_2.file} 不存在，无法去除表格`);
    expect(instance.state().cleanup!.failures[KEYS.t3]).toEqual({ section_id: 'sec-2', reason: TABLE_CHANGED_MESSAGE, retry: false });
  });
});

describe('守卫与致命错误', () => {
  // 20 个小节各一个表格，用于连续失败的守卫。
  const targets = Array.from({ length: 20 }, (_, index) => ({ ...SECTION_1, id: `sec-${index + 1}`, number: `1.${index + 1}`, title: `第 ${index + 1} 节`, file: `正文/sec-${index + 1}.html` }));
  const files = Object.fromEntries(targets.map((section, index) => [section.file, TABLE(`t${index + 1}`, index + 1)]));
  function manySetup(reply: (request: JobChatRequest) => Reply | Promise<Reply>) {
    const { ai, calls } = fakeAi(reply);
    const workspace = memoryRun(files);
    const instance = createRemoveSectionTablesExecutor({ run: workspace, ai, model: MODEL, materials: { decisions: { targets } }, state: { cleanup: createTableCleanupState(), attempts: {} } });
    return { instance, workspace, calls };
  }

  it('连续 10 个服务商失败：中止剩余各表，按 AI_UPSTREAM_UNAVAILABLE 结束、不复查；已完成的保留在工作区与状态中', async () => {
    const { instance, workspace } = manySetup((request) => {
      if (stepOf(request.stepKey).section === 'sec-1') return { content: '<p>工期 1</p>' };
      return new Promise((resolve) => setTimeout(() => resolve(UPSTREAM()), 10));
    });
    const error = await failure(execute(instance));
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
    expect(workspace.text('正文/sec-1.html')).toBe('<p id="t1_c1">工期 1</p>');
    const state = instance.state().cleanup!;
    expect(state.submission).toBeNull();
    expect(state.completed_section_ids).toEqual(['sec-1']);
    // 守卫触发前与触发时的失败记为待重试（与桌面版相同），之后的按取消处理（不记入）。
    const failed = Object.values(state.failures);
    expect(failed.length).toBe(10);
    expect(failed.every((item) => item.retry)).toBe(true);
  });

  it('服务商失败之间有成功时不触发守卫：失败的表格记为待重试', async () => {
    const { instance } = manySetup((request) => {
      const n = Number(stepOf(request.stepKey).section.slice(4));
      const reply: Reply = n % 2 === 0 ? UPSTREAM() : { content: `<p>工期 ${n}</p>` };
      return new Promise<Reply>((resolve) => setTimeout(() => resolve(reply), n * 3));
    });
    const result = (await execute(instance)) as { converted: number; remaining: { reason: string }[] };
    expect(result.converted).toBe(10);
    expect(result.remaining).toHaveLength(10);
    expect(result.remaining.every((item) => item.reason === '模型服务调用失败，本次调用不收费')).toBe(true);
  });

  const fatalCases: [string, () => Error][] = [
    ['余额不足', () => new JobBalanceExhaustedError()],
    ['任务上限', () => new JobTaskLimitError('task_cost_limit')],
    ['程序错误', () => new TypeError('bug')],
  ];
  it.each(fatalCases)('%s：中止剩余各表，抛出该错误，不记入状态', async (_name, make) => {
    const thrown = make();
    const { instance, workspace } = setup((request) => (tableOf(request) === 't1' ? thrown : 'hang'));
    expect(await failure(execute(instance))).toBe(thrown);
    expect(instance.state().cleanup!.failures).toEqual({});
    expect(instance.state().cleanup!.submission).toBeNull();
    expect(workspace.writes).toEqual([]);
  });

  it('没有选择模型 / 所选模型不可用：暂停', async () => {
    const { instance } = setup(() => new JobError('AI_MODEL_DISABLED', '该模型已停用'));
    const error = await failure(execute(instance));
    expect(error).toBeInstanceOf(JobModelUnavailableError);
    expect((error as JobModelUnavailableError).reason).toBe('model_unavailable');
    expect(instance.state().cleanup!.failures).toEqual({});
  });

  it('写回失败是致命错误，不记入状态', async () => {
    const { instance } = setup(passing, { failWrite: true });
    expect(((await failure(execute(instance))) as Error).message).toBe('sandbox copy-in failed');
    expect(instance.state().cleanup!.failures).toEqual({});
    expect(instance.state().cleanup!.completed_section_ids).toEqual([]);
  });

  it('请求中止：进行中的调用随之中止，按中断抛出', async () => {
    const controller = new AbortController();
    const { instance, calls } = setup(() => {
      setTimeout(() => controller.abort(), 5);
      return 'hang';
    });
    expect(await failure(execute(instance, controller.signal))).toBeInstanceOf(JobInterruptedError);
    expect(calls.length).toBe(3);
    expect(instance.state().cleanup!.failures).toEqual({});
  });
});

describe('内部入口一侧', () => {
  it('参数为空对象', () => {
    expect(removeSectionTablesTool.name).toBe('remove-section-tables');
    expect(removeSectionTablesTool.argumentsSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});
