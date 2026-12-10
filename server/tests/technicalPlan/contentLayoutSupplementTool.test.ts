// 业务工具 supplement-layout-sections 的执行（src/technicalPlan/contentLayoutSupplementTool.ts，路线图第 8 步 8.10h3）。工作区与 JobAi
// 换成内存中的替身（经 agent-gw 的长时调用交接见 tests/db/supplementLayoutSections.test.ts）：
// - 8.10h1 对照数据中桌面版 supplement-layout-sections 的 21 次完整执行（替身模型按脚本回复）经执行函数执行：每次请求的消息（含预热与
//   追问）、最终的各节 HTML、状态、工具结果、错误与任务日志与桌面版相同；
// - 步骤键（小节、留白键摘要、第几次补写、同一对话中第几次请求；预热为第几次预热）、计数随 checkpoint 保存、续跑时同一请求取回同样的
//   结果；
// - 写回依次进行；不在补写阶段与已提交；文件不存在或过大；截断；补写期间本节文件被删除；预热的失败不影响后续请求；
// - 连续 10 个服务商失败时中止剩余各处并按 AI_UPSTREAM_UNAVAILABLE 结束；余额不足、任务上限、模型不可用（暂停）、写回失败、中止是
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
import {
  LAYOUT_GAP_CHANGED_MESSAGE,
  LAYOUT_GAP_NOT_FOUND_MESSAGE,
  LAYOUT_NOT_SUPPLEMENTING_MESSAGE,
  LAYOUT_SUPPLEMENT_SYSTEM,
  LAYOUT_SUPPLEMENT_WARMUP_LOG_TITLE,
  layoutCheckCompletedLog,
  layoutCheckRechecked,
  layoutCheckSubmitted,
  layoutGapKey,
  layoutSupplementSharedInput,
  type LayoutCheckState,
  type LayoutGap,
} from '../../src/technicalPlan/contentLayoutCheck.ts';
import {
  createSupplementLayoutSectionsExecutor,
  layoutGapStepId,
  parseSupplementLayoutSectionsState,
  supplementLayoutSectionsTool,
  type SupplementLayoutSectionsOptions,
  type SupplementLayoutSectionsState,
} from '../../src/technicalPlan/contentLayoutSupplementTool.ts';
import { CONTENT_SECTION_TRUNCATED_MESSAGE, sharedPrefixMessages, type ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';

interface RecordedCall {
  logTitle: string;
  attempt: number;
  messages: ChatMessage[];
  output_token_limit?: number;
  reply?: string;
  error?: { message: string; isAiRequestError: boolean };
}
interface Run {
  name: string;
  targets: ContentWritingTarget[];
  files: Record<string, string>;
  strategies?: Record<string, string | string[]>;
  initial: LayoutCheckState;
  expected: {
    calls: RecordedCall[];
    state: LayoutCheckState;
    result: Record<string, unknown> | null;
    error: string | null;
    files: Record<string, string>;
    logs: string[];
  };
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentLayoutCheckCases.json', import.meta.url), 'utf8')) as { runs: Run[]; requests: Run[] };
// 与生成脚本相同的公共材料。
const FACTS = { facts: '# 全局事实\n\n工期 180 天。', decisions: { global_facts_requirements: '全局事实未明确的信息不写具体数值。' } };

const MODEL = { provider: 'deepseek', model: 'deepseek-chat' } as SupplementLayoutSectionsOptions['model'];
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

const execute = (instance: ReturnType<typeof createSupplementLayoutSectionsExecutor>, signal: AbortSignal = new AbortController().signal) =>
  instance.execute({ requestId: 'req-1', args: {}, signal });

const isWarmup = (stepKey: string) => stepKey.startsWith('content-layout-supplement-prefix:');
/** 步骤键的各段：小节 id、留白键摘要、第几次补写、第几次请求。 */
function stepOf(stepKey: string) {
  const [prefix, section, gap, n, index] = stepKey.split(':');
  expect(prefix).toBe('content-layout-supplement');
  return { section: section!, gap: gap!, n: Number(n), index: Number(index) };
}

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
 * 按桌面版的执行准备执行函数：材料、初始状态同桌面版；替身模型按日志标题、本处的消息与第几次请求取回桌面版的回复；补写期间图片块被
 * 改动（mutate）的，在请求时同样改动工作区中的文件。
 */
function desktopRun(run: Run) {
  const recorded: RecordedCall[] = [];
  const workspace = memoryRun(run.files);
  const sections = new Map(run.targets.map((section) => [section.id, section]));
  const { ai, calls } = fakeAi((request) => {
    if (isWarmup(request.stepKey)) {
      recorded.push({ logTitle: LAYOUT_SUPPLEMENT_WARMUP_LOG_TITLE, attempt: 1, messages: [...request.messages], output_token_limit: request.maxOutputTokens!, reply: '' });
      return { content: '' };
    }
    const step = stepOf(request.stepKey);
    const section = sections.get(step.section)!;
    const logTitle = `格式补写-${section.number}-${section.title}`;
    const own = request.messages[2]!.content;
    const call = run.expected.calls.find((item) => item.logTitle === logTitle && item.attempt === step.index && item.messages[2]?.content === own);
    if (!call) throw new Error(`桌面版没有第 ${step.index} 次 ${logTitle}`);
    recorded.push({ logTitle, attempt: step.index, messages: [...request.messages], ...(call.reply !== undefined ? { reply: call.reply } : {}), ...(call.error ? { error: call.error } : {}) });
    if (run.strategies?.[logTitle] === 'mutate') workspace.store.set(section.file, Buffer.from(workspace.text(section.file)!.replace(/<figure id="[^"]*"/, '<figure id="changed"'), 'utf8'));
    if (call.error) return call.error.isAiRequestError ? UPSTREAM(call.error.message) : new Error(call.error.message);
    return { content: call.reply! };
  });
  const instance = createSupplementLayoutSectionsExecutor({
    run: workspace,
    ai,
    model: MODEL,
    materials: { ...FACTS, decisions: { ...FACTS.decisions, targets: run.targets } },
    state: { layout: run.initial, attempts: {}, warmups: 0 },
    warmupSettleMs: 0,
  });
  return { instance, workspace, calls, recorded };
}

const sortCalls = (calls: readonly RecordedCall[]) => [...calls].map((call) => JSON.stringify(call)).sort();

describe('与桌面版 supplementLayoutGaps 对照', () => {
  it.each([...FIXTURE.runs, ...FIXTURE.requests.map((run) => ({ ...run, name: `单处回复：${run.name}` }))])('$name', async (run) => {
    const { instance, workspace, recorded } = desktopRun(run);
    let result: unknown = null;
    let error: string | null = null;
    try {
      result = await execute(instance);
    } catch (caught) {
      expect(caught).toBeInstanceOf(AgentToolRequestRejection);
      error = (caught as Error).message;
    }
    expect(sortCalls(recorded)).toEqual(sortCalls(run.expected.calls));
    for (const [path, content] of Object.entries(run.expected.files)) expect(workspace.text(path)).toBe(content);
    const state = instance.state().layout!;
    expect(state).toEqual(run.expected.state);
    expect(result).toEqual(run.expected.result);
    expect(error).toEqual(run.expected.error);
    expect(state.submission ? [layoutCheckCompletedLog(layoutCheckRechecked(layoutCheckSubmitted(state), []))] : []).toEqual(run.expected.logs);
    // 状态经 JSON 往返（随 checkpoint 保存）后不变。
    expect(parseSupplementLayoutSectionsState(JSON.parse(JSON.stringify(instance.state())))).toEqual(instance.state());
    expect(workspace.maxConcurrentWrites).toBeLessThanOrEqual(1);
  });

  it('已提交时直接返回结果，不调用模型、不写回', async () => {
    const run = FIXTURE.runs.find((item) => item.name === '一节一处一次通过')!;
    const { instance, workspace, calls } = desktopRun(run);
    const first = await execute(instance);
    const count = calls.length;
    const writes = workspace.writes.length;
    expect(await execute(instance)).toEqual(first);
    expect(calls).toHaveLength(count);
    expect(workspace.writes).toHaveLength(writes);
    // 提交校验通过之后（rechecking）与完成后不在补写阶段，交回 Agent。
    for (const layout of [layoutCheckSubmitted(instance.state().layout!), layoutCheckRechecked(layoutCheckSubmitted(instance.state().layout!), [])]) {
      const later = createSupplementLayoutSectionsExecutor({ run: workspace, ai: fakeAi(() => new Error('the model must not be called')).ai, model: MODEL, materials: { ...FACTS, decisions: { ...FACTS.decisions, targets: run.targets } }, state: { layout, attempts: {}, warmups: 0 } });
      expect(await rejection(execute(later))).toBe(LAYOUT_NOT_SUPPLEMENTING_MESSAGE);
    }
  });
});

// 以下用例：两个小节，第 1 节两张图（fig-1、fig-2），第 2 节一张图（fig-3）；每处建议 10 字（下限 7 字）。
const SECTION_1: ContentWritingTarget = { id: 'sec-1', number: '1.1', title: '第 1 节', file: '正文/sec-1.html' };
const SECTION_2: ContentWritingTarget = { id: 'sec-2', number: '1.2', title: '第 2 节', file: '正文/sec-2.html' };
const FIGURE = (id: string) => `<figure id="${id}"><img alt="${id}" data-app-asset-ref="图片/${id}.png"><figcaption>${id}</figcaption></figure>`;
const FILES = {
  [SECTION_1.file]: `<!-- app:block -->\n<p id="p1">前文</p>\n<!-- app:block -->\n${FIGURE('fig-1')}\n<!-- app:block -->\n<p id="p2">中间</p>\n<!-- app:block -->\n${FIGURE('fig-2')}`,
  [SECTION_2.file]: `<!-- app:block -->\n<p id="p3">前文</p>\n<!-- app:block -->\n${FIGURE('fig-3')}`,
};
const GAP = (section: ContentWritingTarget, figure: string, blockIndex: number): LayoutGap => ({
  section_id: section.id, file: section.file, block_index: blockIndex, figure_ids: [figure], page: 2, column: 1, gap_cm: 5, suggested_words: 10, preceding_text: '',
});
const LAYOUT: LayoutCheckState = {
  status: 'supplementing',
  jobs: [
    { section_id: 'sec-1', file: SECTION_1.file, original_words: 100, gaps: [GAP(SECTION_1, 'fig-1', 1), GAP(SECTION_1, 'fig-2', 3)] },
    { section_id: 'sec-2', file: SECTION_2.file, original_words: 100, gaps: [GAP(SECTION_2, 'fig-3', 1)] },
  ],
  completed_section_ids: [],
  failures: {},
  failed_gaps: [],
  remaining_gaps: [],
};
const KEYS = { 'fig-1': layoutGapKey('sec-1', { figure_ids: ['fig-1'] }), 'fig-2': layoutGapKey('sec-1', { figure_ids: ['fig-2'] }), 'fig-3': layoutGapKey('sec-2', { figure_ids: ['fig-3'] }) };
const SECTION_OF = { 'fig-1': SECTION_1, 'fig-2': SECTION_1, 'fig-3': SECTION_2 } as const;
type Figure = keyof typeof KEYS;
const figureOf = (request: JobChatRequest): Figure => /其后图片的图注：(fig-\d)/.exec(request.messages[2]!.content)![1] as Figure;
const passing = (request: JobChatRequest): Reply => ({ content: `${figureOf(request)}补写文字共十字` });
const MATERIALS = { ...FACTS, decisions: { ...FACTS.decisions, targets: [SECTION_1, SECTION_2] } };

function setup(reply: (request: JobChatRequest, index: number) => Reply | Promise<Reply>, extra: { state?: SupplementLayoutSectionsState; failWrite?: boolean; files?: Record<string, string>; guardLimit?: number } = {}) {
  const { ai, calls } = fakeAi(reply);
  const workspace = memoryRun(extra.files ?? FILES, extra.failWrite ? { failWrite: true } : {});
  const instance = createSupplementLayoutSectionsExecutor({
    run: workspace,
    ai,
    model: MODEL,
    materials: MATERIALS,
    state: extra.state ?? { layout: LAYOUT, attempts: {}, warmups: 0 },
    warmupSettleMs: 0,
    ...(extra.guardLimit !== undefined ? { guardLimit: extra.guardLimit } : {}),
  });
  return { instance, workspace, calls };
}
const key = (figure: Figure, n: number, index: number) => `content-layout-supplement:${SECTION_OF[figure].id}:${layoutGapStepId(KEYS[figure])}:${n}:${index}`;
const items = (calls: readonly JobChatRequest[]) => calls.filter((call) => !isWarmup(call.stepKey));

describe('步骤键与计数', () => {
  it('步骤键含小节、留白键摘要、第几次补写与同一对话中第几次请求；先预热；计数随状态保存；同节两处依次写回', async () => {
    let first = true;
    const { instance, calls, workspace } = setup((request) => {
      if (isWarmup(request.stepKey)) return { content: '' };
      // fig-1 第一次少于下限，追问一次。
      if (first && figureOf(request) === 'fig-1') {
        first = false;
        return { content: '太短' };
      }
      return passing(request);
    });
    const result = await execute(instance);
    expect(calls[0]!.stepKey).toBe('content-layout-supplement-prefix:1');
    expect(calls[0]!.maxOutputTokens).toBe(1);
    expect(calls[0]!.messages).toEqual(sharedPrefixMessages(LAYOUT_SUPPLEMENT_SYSTEM, layoutSupplementSharedInput(MATERIALS)));
    expect(items(calls).map((call) => call.stepKey).sort()).toEqual([key('fig-1', 1, 1), key('fig-1', 1, 2), key('fig-2', 1, 1), key('fig-3', 1, 1)].sort());
    expect(calls.every((call) => call.provider === 'deepseek' && call.model === 'deepseek-chat')).toBe(true);
    expect(items(calls).every((call) => call.maxOutputTokens === undefined)).toBe(true);
    expect(result).toEqual({ sections: 2, completed: 2, failed: [] });
    expect(workspace.text(SECTION_1.file)).toBe(
      `<!-- app:block -->\n<p id="p1">前文</p>\n<!-- app:block -->\n<p id="fig-1_lead">fig-1补写文字共十字</p>\n\n<!-- app:block -->\n${FIGURE('fig-1')}\n<!-- app:block -->\n<p id="p2">中间</p>\n<!-- app:block -->\n<p id="fig-2_lead">fig-2补写文字共十字</p>\n\n<!-- app:block -->\n${FIGURE('fig-2')}`,
    );
    expect(workspace.maxConcurrentWrites).toBe(1);
    expect(instance.state().attempts).toEqual({ [KEYS['fig-1']]: 1, [KEYS['fig-2']]: 1, [KEYS['fig-3']]: 1 });
    expect(instance.state().warmups).toBe(1);
  });

  it('图片标识不放进步骤键：含不允许字符的标识也得到合法的步骤键；只有一处时不预热', async () => {
    const files = { [SECTION_1.file]: `<p id="p1">前文</p>${FIGURE('图 1/甲')}`, [SECTION_2.file]: '<p>无图</p>' };
    const layout: LayoutCheckState = { ...LAYOUT, jobs: [{ section_id: 'sec-1', file: SECTION_1.file, original_words: 100, gaps: [GAP(SECTION_1, '图 1/甲', 1)] }] };
    const { instance, calls } = setup(() => ({ content: '补写文字共有十个字' }), { files, state: { layout, attempts: {}, warmups: 0 } });
    expect(await execute(instance)).toEqual({ sections: 1, completed: 1, failed: [] });
    expect(calls.map((call) => call.stepKey)).toEqual([`content-layout-supplement:sec-1:${layoutGapStepId('sec-1:图 1/甲')}:1:1`]);
    expect(calls[0]!.stepKey).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/);
  });

  it('两处指向同一图片块（一个图片块中的两张图）：只插入一次，后写回的一处内容不变、不写回，两处都算补写完成', async () => {
    const files = { ...FILES, [SECTION_2.file]: `<!-- app:block -->\n<p id="p3">前文</p>\n<!-- app:block -->\n<div id="pair">${FIGURE('fig-3')}${FIGURE('fig-4')}</div>` };
    const layout: LayoutCheckState = {
      ...LAYOUT,
      jobs: [{ section_id: 'sec-2', file: SECTION_2.file, original_words: 100, gaps: [GAP(SECTION_2, 'fig-3', 1), GAP(SECTION_2, 'fig-4', 1)] }],
    };
    const { instance, workspace } = setup((request) => (isWarmup(request.stepKey) ? { content: '' } : { content: '补写文字共有十个字' }), { files, state: { layout, attempts: {}, warmups: 0 } });
    expect(await execute(instance)).toEqual({ sections: 1, completed: 1, failed: [] });
    expect(workspace.writes).toEqual([SECTION_2.file]);
    expect(workspace.text(SECTION_2.file)!.match(/pair_lead/g)).toHaveLength(1);
  });

  it('找不到图片块：本处失败、不调用模型、不计数，不再重试', async () => {
    const files = { ...FILES, [SECTION_2.file]: '<p id="p3">前文</p>' };
    const { instance, calls } = setup((request) => (isWarmup(request.stepKey) ? { content: '' } : passing(request)), { files });
    expect(await execute(instance)).toEqual({ sections: 2, completed: 1, failed: [{ number: '1.2', title: '第 2 节', figure_id: 'fig-3', reason: LAYOUT_GAP_NOT_FOUND_MESSAGE }] });
    expect(items(calls).map((call) => figureOf(call)).sort()).toEqual(['fig-1', 'fig-2']);
    expect(instance.state().attempts[KEYS['fig-3']]).toBeUndefined();
    expect(instance.state().layout!.failures[KEYS['fig-3']]).toEqual({ reason: LAYOUT_GAP_NOT_FOUND_MESSAGE, retry: false });
  });

  it('续跑：服务端失败的位置接着编号重试，结果不可用的不再重试，已补写的跳过；预热接着编号', async () => {
    const files = { ...FILES, [SECTION_1.file]: FILES[SECTION_1.file]!.replace(`<!-- app:block -->\n${FIGURE('fig-2')}`, `<!-- app:block -->\n<p id="fig-2_lead">已补写</p>\n\n<!-- app:block -->\n${FIGURE('fig-2')}`) };
    const layout: LayoutCheckState = {
      ...LAYOUT,
      failures: { [KEYS['fig-1']]: { reason: '模型服务调用失败', retry: true }, [KEYS['fig-3']]: { reason: '补写 12 字，超过上限 10 字', retry: false } },
    };
    const { instance, calls } = setup(passing, { files, state: { layout, attempts: { [KEYS['fig-1']]: 1, [KEYS['fig-2']]: 1, [KEYS['fig-3']]: 1 }, warmups: 1 } });
    const result = await execute(instance);
    // 只剩 fig-1 一处：不预热。
    expect(calls.map((call) => call.stepKey)).toEqual([key('fig-1', 2, 1)]);
    expect(result).toEqual({ sections: 2, completed: 1, failed: [{ number: '1.2', title: '第 2 节', figure_id: 'fig-3', reason: '补写 12 字，超过上限 10 字' }] });
    expect(Object.keys(instance.state().layout!.failures)).toEqual([KEYS['fig-3']]);
    expect(instance.state().warmups).toBe(1);
  });

  it('续跑时同一请求取回同样的回复：结果与不中断时相同', async () => {
    // 第一次执行在 fig-3 写回前中止；用中止前保存的状态与工作区（同一 checkpoint 的快照）续跑，替身按步骤键回放。
    const byKey = new Map<string, Reply>();
    const memo = (request: JobChatRequest): Reply => {
      if (!byKey.has(request.stepKey)) byKey.set(request.stepKey, isWarmup(request.stepKey) ? { content: '' } : passing(request));
      return byKey.get(request.stepKey)!;
    };
    const checkpoint: SupplementLayoutSectionsState = { layout: LAYOUT, attempts: {}, warmups: 0 };
    const controller = new AbortController();
    const interrupted = setup(
      (request) => {
        if (!isWarmup(request.stepKey) && figureOf(request) === 'fig-3') return 'hang';
        setTimeout(() => controller.abort(), 20);
        return memo(request);
      },
      { state: checkpoint },
    );
    expect(await failure(execute(interrupted.instance, controller.signal))).toBeInstanceOf(JobInterruptedError);
    const resumed = setup(memo, { state: checkpoint });
    await execute(resumed.instance);
    const fresh = setup((request) => (isWarmup(request.stepKey) ? { content: '' } : passing(request)));
    await execute(fresh.instance);
    expect(resumed.instance.state()).toEqual(fresh.instance.state());
    expect(resumed.workspace.text(SECTION_1.file)).toBe(fresh.workspace.text(SECTION_1.file));
    expect(resumed.workspace.text(SECTION_2.file)).toBe(fresh.workspace.text(SECTION_2.file));
    expect([...byKey.keys()].sort()).toEqual(['content-layout-supplement-prefix:1', key('fig-1', 1, 1), key('fig-2', 1, 1), key('fig-3', 1, 1)].sort());
  });

  it('checkpoint 中的状态', () => {
    expect(parseSupplementLayoutSectionsState(undefined)).toEqual({ layout: null, attempts: {}, warmups: 0 });
    expect(parseSupplementLayoutSectionsState(null)).toEqual({ layout: null, attempts: {}, warmups: 0 });
    const valid = { layout: LAYOUT, attempts: { a: 1 }, warmups: 2 };
    expect(parseSupplementLayoutSectionsState(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    for (const raw of ['x', [], { ...valid, attempts: [] }, { ...valid, attempts: { a: -1 } }, { ...valid, attempts: { a: 1.5 } }, { ...valid, warmups: -1 }, { layout: null, attempts: {} }]) {
      expect(() => parseSupplementLayoutSectionsState(raw)).toThrow(TypeError);
    }
    expect(() => parseSupplementLayoutSectionsState({ ...valid, layout: { status: 'x' } })).toThrow('格式自检状态不合法');
  });
});

describe('交回 Agent 与本处失败', () => {
  it('没有格式自检状态或不在补写阶段时交回 Agent', async () => {
    for (const layout of [null, { ...LAYOUT, status: 'checking' as const }, { ...LAYOUT, status: 'rechecking' as const }, { ...LAYOUT, status: 'completed' as const }]) {
      const { instance, calls } = setup(passing, { state: { layout, attempts: {}, warmups: 0 } });
      expect(await rejection(execute(instance))).toBe(LAYOUT_NOT_SUPPLEMENTING_MESSAGE);
      expect(calls).toEqual([]);
    }
    const missing = createSupplementLayoutSectionsExecutor({ run: memoryRun(), ai: fakeAi(passing).ai, model: MODEL, materials: MATERIALS });
    expect(await rejection(execute(missing))).toBe(LAYOUT_NOT_SUPPLEMENTING_MESSAGE);
  });

  it('小节不存在或过大时交回 Agent，不调用模型', async () => {
    const absent = setup(passing, { files: { [SECTION_1.file]: FILES[SECTION_1.file]! } });
    expect(await rejection(execute(absent.instance))).toBe(`${SECTION_2.file} 不存在，无法补写排版留白`);
    const large = setup(passing, { files: { ...FILES, [SECTION_2.file]: 'x'.repeat(8 * 1024 * 1024 + 1) } });
    expect(await rejection(execute(large.instance))).toBe(`${SECTION_2.file} 过大，无法读取`);
    expect([...absent.calls, ...large.calls]).toEqual([]);
  });

  it('只读出状态中有留白的小节', async () => {
    const layout: LayoutCheckState = { ...LAYOUT, jobs: [LAYOUT.jobs[1]!] };
    // 第 1 节不存在也不影响（不在本轮补写的小节中）。
    const { instance } = setup(passing, { files: { [SECTION_2.file]: FILES[SECTION_2.file]! }, state: { layout, attempts: {}, warmups: 0 } });
    expect(await execute(instance)).toEqual({ sections: 1, completed: 1, failed: [] });
  });

  it('输出被截断：本处失败、不写回，不追问、不再重试', async () => {
    const { instance, calls, workspace } = setup((request) => (isWarmup(request.stepKey) ? { content: '' } : figureOf(request) === 'fig-3' ? { content: 'fig-3补写文字共十字', finishReason: 'length' } : passing(request)));
    expect(await execute(instance)).toEqual({ sections: 2, completed: 1, failed: [{ number: '1.2', title: '第 2 节', figure_id: 'fig-3', reason: CONTENT_SECTION_TRUNCATED_MESSAGE }] });
    expect(items(calls).filter((call) => figureOf(call) === 'fig-3').map((call) => call.stepKey)).toEqual([key('fig-3', 1, 1)]);
    expect(workspace.text(SECTION_2.file)).toBe(FILES[SECTION_2.file]);
    expect(instance.state().layout!.failures[KEYS['fig-3']]).toEqual({ reason: CONTENT_SECTION_TRUNCATED_MESSAGE, retry: false });
    expect(instance.state().layout!.submission).toEqual({});
  });

  it('补写期间本节文件被删除：按图片块已变化处理，本处失败；复查时交回 Agent', async () => {
    const { instance, workspace } = setup((request) => {
      if (isWarmup(request.stepKey)) return { content: '' };
      if (figureOf(request) === 'fig-3') workspace.store.delete(SECTION_2.file);
      return passing(request);
    });
    expect(await rejection(execute(instance))).toBe(`${SECTION_2.file} 不存在，无法补写排版留白`);
    expect(instance.state().layout!.failures[KEYS['fig-3']]).toEqual({ reason: LAYOUT_GAP_CHANGED_MESSAGE, retry: false });
  });

  it('预热的模型服务失败不影响后续请求', async () => {
    const { instance, calls } = setup((request) => (isWarmup(request.stepKey) ? UPSTREAM() : passing(request)));
    expect(await execute(instance)).toEqual({ sections: 2, completed: 2, failed: [] });
    expect(items(calls)).toHaveLength(3);
  });
});

describe('守卫与致命错误', () => {
  // 20 个小节各一张图，用于连续失败的守卫。
  const targets = Array.from({ length: 20 }, (_, index) => ({ ...SECTION_1, id: `sec-${index + 1}`, number: `1.${index + 1}`, title: `第 ${index + 1} 节`, file: `正文/sec-${index + 1}.html` }));
  const files = Object.fromEntries(targets.map((section, index) => [section.file, `<!-- app:block -->\n<p>前文</p>\n<!-- app:block -->\n${FIGURE(`fig-${index + 1}`)}`]));
  const layout: LayoutCheckState = { ...LAYOUT, jobs: targets.map((section, index) => ({ section_id: section.id, file: section.file, original_words: 100, gaps: [GAP(section, `fig-${index + 1}`, 1)] })) };
  function manySetup(reply: (request: JobChatRequest) => Reply | Promise<Reply>) {
    const { ai, calls } = fakeAi((request) => (isWarmup(request.stepKey) ? { content: '' } : reply(request)));
    const workspace = memoryRun(files);
    const instance = createSupplementLayoutSectionsExecutor({ run: workspace, ai, model: MODEL, materials: { ...FACTS, decisions: { ...FACTS.decisions, targets } }, state: { layout, attempts: {}, warmups: 0 }, warmupSettleMs: 0 });
    return { instance, workspace, calls };
  }

  it('连续 10 个服务商失败：中止剩余各处，按 AI_UPSTREAM_UNAVAILABLE 结束、不复查；已完成的保留在工作区与状态中', async () => {
    const { instance, workspace } = manySetup((request) => {
      if (stepOf(request.stepKey).section === 'sec-1') return { content: '补写文字共有十个字' };
      return new Promise((resolve) => setTimeout(() => resolve(UPSTREAM()), 10));
    });
    const error = await failure(execute(instance));
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
    expect(workspace.text('正文/sec-1.html')).toContain('<p id="fig-1_lead">补写文字共有十个字</p>');
    const state = instance.state().layout!;
    expect(state.submission).toBeUndefined();
    expect(state.completed_section_ids).toEqual(['sec-1']);
    // 守卫触发前与触发时的失败记为待重试（与桌面版相同），之后的按取消处理（不记入）。
    const failed = Object.values(state.failures);
    expect(failed.length).toBe(10);
    expect(failed.every((item) => item.retry)).toBe(true);
  });

  it('服务商失败之间有成功时不触发守卫：失败的位置记为待重试', async () => {
    const { instance } = manySetup((request) => {
      const n = Number(stepOf(request.stepKey).section.slice(4));
      const reply: Reply = n % 2 === 0 ? UPSTREAM() : { content: '补写文字共有十个字' };
      return new Promise<Reply>((resolve) => setTimeout(() => resolve(reply), n * 3));
    });
    const result = (await execute(instance)) as { completed: number; failed: { reason: string }[] };
    expect(result.completed).toBe(10);
    expect(result.failed).toHaveLength(10);
    expect(result.failed.every((item) => item.reason === '模型服务调用失败，本次调用不收费')).toBe(true);
  });

  const fatalCases: [string, () => Error][] = [
    ['余额不足', () => new JobBalanceExhaustedError()],
    ['任务上限', () => new JobTaskLimitError('task_cost_limit')],
    ['程序错误', () => new TypeError('bug')],
  ];
  it.each(fatalCases)('%s：中止剩余各处，抛出该错误，不记入状态', async (_name, make) => {
    const thrown = make();
    const { instance, workspace } = setup((request) => (isWarmup(request.stepKey) ? { content: '' } : figureOf(request) === 'fig-1' ? thrown : 'hang'));
    expect(await failure(execute(instance))).toBe(thrown);
    expect(instance.state().layout!.failures).toEqual({});
    expect(instance.state().layout!.submission).toBeUndefined();
    expect(workspace.writes).toEqual([]);
  });

  it.each(fatalCases)('预热时%s：不发出补写请求，抛出该错误', async (_name, make) => {
    const thrown = make();
    const { instance, calls } = setup((request) => (isWarmup(request.stepKey) ? thrown : passing(request)));
    expect(await failure(execute(instance))).toBe(thrown);
    expect(items(calls)).toEqual([]);
  });

  it('没有选择模型 / 所选模型不可用：暂停', async () => {
    const { instance } = setup(() => new JobError('AI_MODEL_DISABLED', '该模型已停用'));
    const error = await failure(execute(instance));
    expect(error).toBeInstanceOf(JobModelUnavailableError);
    expect((error as JobModelUnavailableError).reason).toBe('model_unavailable');
    expect(instance.state().layout!.failures).toEqual({});
  });

  it('写回失败是致命错误，不记入状态', async () => {
    const { instance } = setup((request) => (isWarmup(request.stepKey) ? { content: '' } : passing(request)), { failWrite: true });
    expect(((await failure(execute(instance))) as Error).message).toBe('sandbox copy-in failed');
    expect(instance.state().layout!.failures).toEqual({});
    expect(instance.state().layout!.completed_section_ids).toEqual([]);
  });

  it('请求中止：进行中的调用随之中止，按中断抛出', async () => {
    const controller = new AbortController();
    const { instance, calls } = setup((request) => {
      if (isWarmup(request.stepKey)) return { content: '' };
      setTimeout(() => controller.abort(), 5);
      return 'hang';
    });
    expect(await failure(execute(instance, controller.signal))).toBeInstanceOf(JobInterruptedError);
    expect(items(calls).length).toBe(3);
    expect(instance.state().layout!.failures).toEqual({});
  });
});

describe('内部入口一侧', () => {
  it('参数为空对象', () => {
    expect(supplementLayoutSectionsTool.name).toBe('supplement-layout-sections');
    expect(supplementLayoutSectionsTool.argumentsSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});
