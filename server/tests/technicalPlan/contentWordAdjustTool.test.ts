// 业务工具 adjust-word-count 的执行（src/technicalPlan/contentWordAdjustTool.ts，路线图第 8 步 8.10e2）。工作区与 JobAi 换成内存中的替身
// （经 agent-gw 的长时调用交接见 tests/db/adjustWordCount.test.ts）：
// - 8.10e1 对照数据中桌面版 adjustContentWordCount 的 11 次完整执行（替身模型按脚本回复）经执行函数执行：每次请求的消息（含预热与
//   追问）、最终的各节 HTML、状态、工具结果与桌面版相同；
// - 步骤键（轮次、小节、第几次改写、同一对话中第几次请求）、计数随 checkpoint 保存、续跑时同一请求取回同样的结果；
// - 写回依次进行、完成后写清单；不在字数校正阶段与已完成；文件不存在或过大；截断；
// - 连续 10 个服务商失败时中止剩余各节并按 AI_UPSTREAM_UNAVAILABLE 结束；余额不足、任务上限、模型不可用（暂停）、写回失败、中止是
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
  buildAdjustSystem,
  createWordAdjustState,
  planWordAdjustment,
  WORD_ADJUST_WARMUP_LOG_TITLE,
  wordAdjustSharedInput,
  type WordAdjustPlan,
  type WordAdjustState,
} from '../../src/technicalPlan/contentWordAdjust.ts';
import {
  adjustWordCountTool,
  createAdjustWordCountExecutor,
  parseAdjustWordCountState,
  WORD_ADJUST_NOT_ACTIVE_MESSAGE,
  type AdjustWordCountMaterials,
  type AdjustWordCountOptions,
  type AdjustWordCountState,
} from '../../src/technicalPlan/contentWordAdjustTool.ts';
import { CONTENT_WORD_COUNT_FILE, type ContentWordCountControl } from '../../src/technicalPlan/contentWordCount.ts';
import { sharedPrefixMessages } from '../../src/technicalPlan/contentSectionWriting.ts';

interface RecordedCall {
  logTitle: string;
  warmup?: true;
  attempt?: number;
  messages: ChatMessage[];
  reply?: string;
  error?: { message: string; isAiRequestError: boolean };
}
interface Run {
  name: string;
  targets: ContentWritingTarget[];
  word_control: ContentWordCountControl;
  files: Record<string, string>;
  interrupted?: Record<string, string>;
  completed?: true;
  expected: { plan: WordAdjustPlan; calls: RecordedCall[]; state: WordAdjustState; result: Record<string, unknown>; files: Record<string, string | null> };
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentWordAdjustCases.json', import.meta.url), 'utf8')) as { runs: Run[] };

const MODEL = { provider: 'deepseek', model: 'deepseek-chat' } as AdjustWordCountOptions['model'];
const UPSTREAM = (message = '模型服务调用失败，本次调用不收费') => new JobError('AI_UPSTREAM_ERROR', message);

/** 与 8.10e1 对照数据的生成脚本写进临时工作区的材料相同。 */
const materialsOf = (input: Pick<Run, 'targets' | 'word_control'>): AdjustWordCountMaterials => ({
  overview: '# 项目概述\n\n某市政道路工程。',
  facts: '# 全局事实\n\n工期 180 日历天。',
  decisions: { global_facts_requirements: '事实缺失时写“按招标文件要求执行”。', user_requirement: '', word_control: input.word_control, targets: input.targets },
});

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

const execute = (instance: ReturnType<typeof createAdjustWordCountExecutor>, signal: AbortSignal = new AbortController().signal) =>
  instance.execute({ requestId: 'req-1', args: {}, signal });

/** 步骤键中的小节 id（预热为 null）。 */
const sectionOfKey = (stepKey: string) => (stepKey.startsWith('content-word-adjust:') ? stepKey.split(':')[2]! : null);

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

/** 按桌面版的执行准备执行函数：材料、初始状态（中断与已完成的用例同桌面版），替身模型按日志标题与第几次调用取回桌面版的回复。 */
function desktopRun(run: Run) {
  const replies = new Map<string, RecordedCall[]>();
  for (const call of run.expected.calls) {
    if (call.warmup) continue;
    replies.set(call.logTitle, [...(replies.get(call.logTitle) ?? []), call]);
  }
  const titles = new Map(run.targets.map((section) => [section.id, `字数校正-${section.number}-${section.title}`]));
  const counts = new Map<string, number>();
  const recorded: RecordedCall[] = [];
  const { ai, calls } = fakeAi((request) => {
    const sectionId = sectionOfKey(request.stepKey);
    if (sectionId === null) {
      recorded.push({ logTitle: WORD_ADJUST_WARMUP_LOG_TITLE, warmup: true, messages: [...request.messages] });
      return { content: '' };
    }
    const logTitle = titles.get(sectionId)!;
    const attempt = (counts.get(logTitle) ?? 0) + 1;
    counts.set(logTitle, attempt);
    const call = replies.get(logTitle)?.[attempt - 1];
    if (!call) throw new Error(`桌面版没有第 ${attempt} 次 ${logTitle}`);
    recorded.push({ logTitle, attempt, messages: [...request.messages], ...(call.reply !== undefined ? { reply: call.reply } : {}), ...(call.error ? { error: call.error } : {}) });
    if (call.error) return call.error.isAiRequestError ? UPSTREAM(call.error.message) : new Error(call.error.message);
    return { content: call.reply! };
  });
  const workspace = memoryRun({ ...run.files, ...(run.interrupted ?? {}) });
  const plan = planWordAdjustment(run.targets, new Map(run.targets.map((section) => [section.file, run.files[section.file] ?? null])), run.word_control)!;
  const adjust = run.completed ? run.expected.state : createWordAdjustState(plan);
  const instance = createAdjustWordCountExecutor({ run: workspace, ai, model: MODEL, materials: materialsOf(run), state: { adjust, attempts: {}, warmups: 0 }, warmupSettleMs: 0 });
  return { instance, workspace, calls, recorded, plan };
}

// 各节同时提交：请求的先后与完成顺序有关，请求按内容排序后比对，改写小节按集合比对（与 8.10e1 的测试相同）。
const sortCalls = (calls: readonly RecordedCall[]) => [...calls].map((call) => JSON.stringify(call)).sort();
const normalizeState = (state: WordAdjustState) => ({ ...state, rewritten_section_ids: [...state.rewritten_section_ids].sort() });

describe('与桌面版 adjustContentWordCount 对照', () => {
  it.each(FIXTURE.runs)('$name', async (run) => {
    const { instance, workspace, recorded, plan } = desktopRun(run);
    expect(plan).toEqual(run.expected.plan);
    const result = await execute(instance);
    expect(sortCalls(recorded)).toEqual(sortCalls(run.expected.calls));
    for (const [path, content] of Object.entries(run.expected.files)) expect(workspace.text(path)).toBe(content);
    expect(normalizeState(instance.state().adjust!)).toEqual(normalizeState(run.expected.state));
    expect(result).toEqual(run.expected.result);
    // 状态经 JSON 往返（随 checkpoint 保存）后不变。
    expect(parseAdjustWordCountState(JSON.parse(JSON.stringify(instance.state())))).toEqual(instance.state());
  });

  it('完成后各节字数写进清单（与 check-word-count 的清单相同）；已完成的状态不再改写、不写清单', async () => {
    const run = FIXTURE.runs.find((item) => item.name === '缩写一次通过')!;
    const { instance, workspace } = desktopRun(run);
    await execute(instance);
    expect(JSON.parse(workspace.text(CONTENT_WORD_COUNT_FILE)!)).toEqual({
      total_words: 900,
      sections: [
        { section_id: 'sec-1', number: '1.1', file: '正文/sec-1.html', words: 500 },
        { section_id: 'sec-2', number: '1.2', file: '正文/sec-2.html', words: 400 },
      ],
      missing_section_ids: [],
    });
    expect(workspace.maxConcurrentWrites).toBe(1);
    const completed = desktopRun(FIXTURE.runs.find((item) => item.name === '已完成的状态')!);
    await execute(completed.instance);
    expect(completed.calls).toEqual([]);
    expect(completed.workspace.writes).toEqual([]);
    // 再次调用同样只返回结果。
    const writes = workspace.writes.length;
    expect(await execute(instance)).toEqual(run.expected.result);
    expect(workspace.writes).toHaveLength(writes);
  });
});

// 以下用例：两个小节各 700 字、上限 900 字（缩写），各节目标 300 字，分配到两节（与对照数据“服务端失败时下次重试”相同）。
const RUN = FIXTURE.runs.find((item) => item.name === '服务端失败时下次重试')!;
const SECTION_1 = RUN.targets[0]!;
const SECTION_2 = RUN.targets[1]!;
const WRITE = (n: number, count: number) => `<!-- app:block -->\n<p id="s${n}_p1">${'字'.repeat(count)}</p>`;

function setup(reply: (request: JobChatRequest, index: number) => Reply | Promise<Reply>, extra: { state?: AdjustWordCountState; failWrite?: boolean; files?: Record<string, string> } = {}) {
  const { ai, calls } = fakeAi(reply);
  const workspace = memoryRun(extra.files ?? RUN.files, extra.failWrite ? { failWrite: true } : {});
  const plan = planWordAdjustment(RUN.targets, new Map(RUN.targets.map((section) => [section.file, RUN.files[section.file]!])), RUN.word_control)!;
  const state = extra.state ?? { adjust: createWordAdjustState(plan), attempts: {}, warmups: 0 };
  const instance = createAdjustWordCountExecutor({ run: workspace, ai, model: MODEL, materials: materialsOf(RUN), state, warmupSettleMs: 0 });
  return { instance, workspace, calls, plan };
}
/**
 * 各节一次通过：第 1 轮目标为 420 / 462 字（容差 80），改写为 500 / 540 字，合计 1040 字仍超出上限；第 2 轮只分配到第 2 节（目标 382 字），
 * 改写后合计 882 字，达标。
 */
const passing = (request: JobChatRequest): Reply => {
  const id = sectionOfKey(request.stepKey);
  if (id === null) return { content: '' };
  const round = Number(request.stepKey.split(':')[1]);
  if (id === SECTION_1.id) return { content: WRITE(1, round === 1 ? 500 : 300) };
  return { content: WRITE(2, round === 1 ? 540 : 382) };
};

describe('步骤键与计数', () => {
  it('步骤键含轮次、小节、第几次改写与同一对话中第几次请求；预热每次提交加 1；计数随状态保存', async () => {
    let first = true;
    const { instance, calls } = setup((request) => {
      // 第 1 节第一次的结果没有推进，追问一次。
      if (first && sectionOfKey(request.stepKey) === SECTION_1.id) {
        first = false;
        return { content: WRITE(1, 700) };
      }
      return passing(request);
    });
    await execute(instance);
    expect(calls.map((call) => call.stepKey).sort()).toEqual(
      [
        'content-word-adjust-prefix:1',
        `content-word-adjust:1:${SECTION_1.id}:1:1`,
        `content-word-adjust:1:${SECTION_1.id}:1:2`,
        `content-word-adjust:1:${SECTION_2.id}:1:1`,
        `content-word-adjust:2:${SECTION_2.id}:2:1`,
      ].sort(),
    );
    // 预热的请求：公共前缀，输出至多 1 个 token。
    const warmup = calls.find((call) => call.stepKey === 'content-word-adjust-prefix:1')!;
    expect(warmup.messages).toEqual(sharedPrefixMessages(buildAdjustSystem('shrink'), wordAdjustSharedInput(materialsOf(RUN))));
    expect(warmup.maxOutputTokens).toBe(1);
    expect(calls.every((call) => call.provider === 'deepseek' && call.model === 'deepseek-chat')).toBe(true);
    expect(instance.state()).toMatchObject({ attempts: { [SECTION_1.id]: 1, [SECTION_2.id]: 2 }, warmups: 1, adjust: { status: 'completed', round: 2, final_words: 882, in_range: true } });
  });

  it('续跑：从上次 checkpoint 的状态与计数接着编号；服务端失败后的重试换用新的编号', async () => {
    const plan = planWordAdjustment(RUN.targets, new Map(RUN.targets.map((section) => [section.file, RUN.files[section.file]!])), RUN.word_control)!;
    const failed = {
      ...createWordAdjustState(plan),
      results: { [SECTION_2.id]: { status: 'error' as const, error: '模型服务调用失败', retry: true } },
    };
    const { instance, calls } = setup(passing, { state: { adjust: failed, attempts: { [SECTION_1.id]: 1, [SECTION_2.id]: 1 }, warmups: 1 } });
    await execute(instance);
    // checkpoint 中第 1 节还没有结果（工作区中仍是原文）、第 2 节服务端失败待重试：都接着编号。
    expect(calls.map((call) => call.stepKey).sort()).toEqual(
      ['content-word-adjust-prefix:2', `content-word-adjust:1:${SECTION_1.id}:2:1`, `content-word-adjust:1:${SECTION_2.id}:2:1`, `content-word-adjust:2:${SECTION_2.id}:3:1`].sort(),
    );
    expect(instance.state().adjust).toMatchObject({ status: 'completed', final_words: 882, failures: {} });
  });

  it('续跑时同一请求取回同样的回复：结果与不中断时相同', async () => {
    // 第一次执行在第 2 节写回前中止；用中止前保存的状态与工作区（同一 checkpoint 的快照）续跑，替身按步骤键回放。
    const byKey = new Map<string, Reply>();
    const memo = (request: JobChatRequest): Reply => {
      if (!byKey.has(request.stepKey)) byKey.set(request.stepKey, passing(request));
      return byKey.get(request.stepKey)!;
    };
    const plan = planWordAdjustment(RUN.targets, new Map(RUN.targets.map((section) => [section.file, RUN.files[section.file]!])), RUN.word_control)!;
    const checkpoint: AdjustWordCountState = { adjust: createWordAdjustState(plan), attempts: {}, warmups: 0 };
    const controller = new AbortController();
    const interrupted = setup(
      (request) => {
        if (sectionOfKey(request.stepKey) === SECTION_2.id) return 'hang';
        const reply = memo(request);
        if (sectionOfKey(request.stepKey) === SECTION_1.id) setTimeout(() => controller.abort(), 20);
        return reply;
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
  });

  it('checkpoint 中的状态', () => {
    expect(parseAdjustWordCountState(undefined)).toEqual({ adjust: null, attempts: {}, warmups: 0 });
    expect(parseAdjustWordCountState(null)).toEqual({ adjust: null, attempts: {}, warmups: 0 });
    const plan = planWordAdjustment(RUN.targets, new Map(RUN.targets.map((section) => [section.file, RUN.files[section.file]!])), RUN.word_control)!;
    const valid = { adjust: createWordAdjustState(plan), attempts: { a: 1 }, warmups: 2 };
    expect(parseAdjustWordCountState(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    for (const raw of ['x', [], { ...valid, warmups: -1 }, { ...valid, attempts: [] }, { ...valid, attempts: { a: 1.5 } }, { attempts: {} }]) {
      expect(() => parseAdjustWordCountState(raw)).toThrow(TypeError);
    }
    expect(() => parseAdjustWordCountState({ ...valid, adjust: { status: 'x' } })).toThrow('字数校正状态不合法');
  });
});

describe('交回 Agent 与本节失败', () => {
  it('不在字数校正阶段时交回 Agent', async () => {
    const { instance, calls } = setup(passing, { state: { adjust: null, attempts: {}, warmups: 0 } });
    expect(await rejection(execute(instance))).toBe(WORD_ADJUST_NOT_ACTIVE_MESSAGE);
    expect(calls).toEqual([]);
    const missing = createAdjustWordCountExecutor({ run: memoryRun(), ai: fakeAi(passing).ai, model: MODEL, materials: materialsOf(RUN) });
    expect(await rejection(execute(missing))).toBe(WORD_ADJUST_NOT_ACTIVE_MESSAGE);
  });

  it('要改写的小节不存在或过大时交回 Agent，不调用模型', async () => {
    const absent = setup(passing, { files: { [SECTION_1.file]: RUN.files[SECTION_1.file]! } });
    expect(await rejection(execute(absent.instance))).toBe(`${SECTION_2.file} 不存在，无法进行字数校正`);
    const large = setup(passing, { files: { ...RUN.files, [SECTION_2.file]: 'x'.repeat(8 * 1024 * 1024 + 1) } });
    expect(await rejection(execute(large.instance))).toBe(`${SECTION_2.file} 过大，无法读取`);
    expect([...absent.calls, ...large.calls]).toEqual([]);
  });

  it('输出被截断：本节失败、保留原文，不追问、不再重试', async () => {
    const { instance, calls, workspace } = setup((request) =>
      sectionOfKey(request.stepKey) === SECTION_1.id ? { content: WRITE(1, 300), finishReason: 'length' } : passing(request),
    );
    const result = (await execute(instance)) as { failed: unknown[] };
    expect(result.failed).toEqual([{ number: '1.1', title: '第 1 节', reason: `${CONTENT_SECTION_TRUNCATED_MESSAGE}，已保留原文` }]);
    // 每轮都是新的分配（第 2 轮再分配到第 1 节）；同一对话不追问。
    expect(calls.filter((call) => sectionOfKey(call.stepKey) === SECTION_1.id).map((call) => call.stepKey)).toEqual([`content-word-adjust:1:${SECTION_1.id}:1:1`, `content-word-adjust:2:${SECTION_1.id}:2:1`]);
    expect(workspace.text(SECTION_1.file)).toBe(RUN.files[SECTION_1.file]);
  });

  it('预热的服务商失败忽略，各节照常改写', async () => {
    const { instance } = setup((request) => (sectionOfKey(request.stepKey) === null ? UPSTREAM() : passing(request)));
    expect(await execute(instance)).toMatchObject({ final_words: 882, in_range: true, rewritten: 2, failed: [] });
  });
});

describe('守卫与致命错误', () => {
  // 20 个小节各 700 字，上限 4000：分配到全部 20 节（各节目标 420 字），用于连续失败的守卫。
  const many: Run = (() => {
    const targets = Array.from({ length: 20 }, (_, index) => ({ ...SECTION_1, id: `sec-${index + 1}`, number: `1.${index + 1}`, title: `第 ${index + 1} 节`, file: `正文/sec-${index + 1}.html` }));
    const files = Object.fromEntries(targets.map((section, index) => [section.file, WRITE(index + 1, 700)]));
    return { ...RUN, targets, files, word_control: { minimumWords: 0, maximumWords: 4000, checkTotalWords: true } };
  })();
  function manySetup(reply: (request: JobChatRequest) => Reply | Promise<Reply>) {
    const { ai, calls } = fakeAi(reply);
    const workspace = memoryRun(many.files);
    const plan = planWordAdjustment(many.targets, new Map(many.targets.map((section) => [section.file, many.files[section.file]!])), many.word_control)!;
    const instance = createAdjustWordCountExecutor({ run: workspace, ai, model: MODEL, materials: materialsOf(many), state: { adjust: createWordAdjustState(plan), attempts: {}, warmups: 0 }, warmupSettleMs: 0 });
    return { instance, workspace, calls, plan };
  }

  it('连续 10 个服务商失败：中止剩余各节，按 AI_UPSTREAM_UNAVAILABLE 结束；已完成的保留在工作区与状态中', async () => {
    const { instance, workspace, plan } = manySetup((request) => {
      const id = sectionOfKey(request.stepKey);
      if (id === null) return { content: '' };
      // 第 1 节成功（先完成），之后各节都是服务商失败。
      if (id === 'sec-1') return { content: WRITE(1, 400) };
      return new Promise((resolve) => setTimeout(() => resolve(UPSTREAM()), 10));
    });
    expect(plan.jobs.length).toBe(20);
    const error = await failure(execute(instance));
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
    expect(workspace.text('正文/sec-1.html')).toBe(WRITE(1, 400));
    const state = instance.state().adjust!;
    expect(state.status).toBe('running');
    expect(state.results['sec-1']).toEqual({ status: 'success', words: 400 });
    // 守卫触发前与触发时的失败记为待重试（与桌面版相同），之后的按取消处理（不记入）。
    const failed = Object.values(state.results).filter((item) => item.status === 'error');
    expect(failed.length).toBe(10);
    expect(failed.every((item) => item.status === 'error' && item.retry)).toBe(true);
  });

  it('服务商失败之间有成功时不触发守卫（每轮 10 个失败与 10 个成功交替）：失败的小节记为待重试，下一轮重试', async () => {
    const { instance } = manySetup((request) => {
      const id = sectionOfKey(request.stepKey);
      if (id === null) return { content: '' };
      const n = Number(id.slice(4));
      const round = Number(request.stepKey.split(':')[1]);
      // 按小节错开完成的时间，失败与成功依次交替。
      const reply: Reply = n % 2 === 0 ? UPSTREAM() : { content: WRITE(n, round === 1 ? 400 : 300) };
      return new Promise<Reply>((resolve) => setTimeout(() => resolve(reply), n * 3));
    });
    const result = (await execute(instance)) as { failed: { reason: string }[] };
    expect(result.failed).toHaveLength(10);
    expect(result.failed.every((item) => item.reason === '模型服务调用失败，本次调用不收费')).toBe(true);
  });

  const fatalCases: [string, () => Error][] = [
    ['余额不足', () => new JobBalanceExhaustedError()],
    ['任务上限', () => new JobTaskLimitError('task_cost_limit')],
    ['程序错误', () => new TypeError('bug')],
  ];
  it.each(fatalCases)('%s：中止剩余各节，抛出该错误，不记入状态', async (_name, make) => {
    const thrown = make();
    const { instance, workspace } = setup((request) => {
      const id = sectionOfKey(request.stepKey);
      if (id === SECTION_1.id) return thrown;
      if (id === SECTION_2.id) return 'hang';
      return { content: '' };
    });
    expect(await failure(execute(instance))).toBe(thrown);
    expect(instance.state().adjust!.results).toEqual({});
    expect(workspace.writes).toEqual([]);
  });

  it('没有选择模型 / 所选模型不可用：暂停（预热与改写中都一样）', async () => {
    const disabled = setup((request) => (sectionOfKey(request.stepKey) === null ? { content: '' } : new JobError('AI_MODEL_DISABLED', '该模型已停用')));
    const error = await failure(execute(disabled.instance));
    expect(error).toBeInstanceOf(JobModelUnavailableError);
    expect((error as JobModelUnavailableError).reason).toBe('model_unavailable');
    const warmup = setup(() => new JobError('AI_MODEL_NOT_CONFIGURED', '尚未选择文本模型'));
    const paused = await failure(execute(warmup.instance));
    expect((paused as JobModelUnavailableError).reason).toBe('model_not_configured');
    expect(warmup.calls.map((call) => call.stepKey)).toEqual(['content-word-adjust-prefix:1']);
  });

  it('写回失败是致命错误，不记入状态', async () => {
    const { instance } = setup(passing, { failWrite: true });
    expect(((await failure(execute(instance))) as Error).message).toBe('sandbox copy-in failed');
    expect(instance.state().adjust!.results).toEqual({});
  });

  it('请求中止：进行中的调用随之中止，按中断抛出', async () => {
    const controller = new AbortController();
    const { instance, calls } = setup((request) => {
      if (sectionOfKey(request.stepKey) !== null) setTimeout(() => controller.abort(), 5);
      return sectionOfKey(request.stepKey) === null ? { content: '' } : 'hang';
    });
    expect(await failure(execute(instance, controller.signal))).toBeInstanceOf(JobInterruptedError);
    expect(calls.length).toBe(3);
    expect(instance.state().adjust!.results).toEqual({});
  });
});

describe('内部入口一侧', () => {
  it('参数为空对象，次数与频率上限与 generate-sections 相同', () => {
    expect(adjustWordCountTool.name).toBe('adjust-word-count');
    expect(adjustWordCountTool.argumentsSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});
