// 字数校正的纯逻辑（src/technicalPlan/contentWordAdjust.ts，路线图第 8 步 8.10e1）。与桌面版逐条核对：
// - fixtures/contentWordAdjustCases.json 由 fixtures/generateContentWordAdjustExpected.mjs 用桌面版（cheerio 1.2.0）预先生成并提交：
//   占位与换回、调整量的分配、阶段提示词、工具的名称与说明；
// - runs：桌面版 adjustContentWordCount 在临时工作区中的完整执行（模型为按脚本回复的替身）。这里用本模块的各个转换按同样的顺序
//   重放（各节依次执行；回复按日志标题与第几次调用取回），每次请求的消息（含预热与追问）、最终的各节 HTML、状态、工具结果与任务
//   日志都与桌面版相同。工具的执行（并发、计费、写回工作区）随 8.10e2，那时的执行函数另有测试。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/ai/gateway.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import type { ContentWordCountControl } from '../../src/technicalPlan/contentWordCount.ts';
import {
  ADJUST_WORD_COUNT_TOOL,
  ADJUST_WORD_COUNT_TOOL_DESCRIPTION,
  ADJUST_WORD_COUNT_TOOL_LABEL,
  buildAdjustSystem,
  buildWordAdjustPrompt,
  createWordAdjustState,
  finishWordAdjustRound,
  FollowUpExhaustedError,
  parseWordAdjustState,
  pendingWordAdjustJobs,
  planWordAdjustment,
  protectBlocks,
  reconcileWordAdjustState,
  recordWordAdjustFailure,
  recordWordAdjustSuccess,
  requestWithFollowUp,
  restoreBlocks,
  sectionWordCount,
  WORD_ADJUST_TOOLS,
  WORD_ADJUST_WARMUP_LOG_TITLE,
  wordAdjustCompletedLog,
  wordAdjustCurrentWords,
  wordAdjustEntryLog,
  wordAdjustResult,
  wordAdjustSectionRequest,
  wordAdjustSharedInput,
  WordAdjustOutputError,
  type WordAdjustMaterials,
  type WordAdjustPlan,
  type WordAdjustState,
} from '../../src/technicalPlan/contentWordAdjust.ts';
import { sharedPrefixMessages } from '../../src/technicalPlan/contentSectionWriting.ts';
import { countHtmlWords } from '../../src/technicalPlan/readableWords.ts';

interface Workspace {
  name: string;
  targets: ContentWritingTarget[];
  word_control: ContentWordCountControl;
  files: Record<string, string>;
}
interface RecordedCall {
  logTitle: string;
  warmup?: true;
  attempt?: number;
  messages: ChatMessage[];
  reply?: string;
  error?: { message: string; isAiRequestError: boolean };
}
interface Run extends Workspace {
  strategies: Record<string, unknown>;
  interrupted?: Record<string, string>;
  completed?: true;
  expected: {
    plan: WordAdjustPlan;
    initial: WordAdjustState;
    prompt: string;
    calls: RecordedCall[];
    state: WordAdjustState;
    result: Record<string, unknown>;
    files: Record<string, string | null>;
    logs: string[];
  };
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentWordAdjustCases.json', import.meta.url), 'utf8')) as {
  tool: { name: string; label: string; description: string; stage_tools: string[] };
  protect: { name: string; html: string; expected: { text: string; blocks: string[] } }[];
  restore: { name: string; text: string; blocks: string[]; expected: { html?: string; error?: string } }[];
  plan: (Workspace & { expected: WordAdjustPlan | null })[];
  prompt: { name: string; state: WordAdjustState; expected: string }[];
  runs: Run[];
};

// 与生成脚本写进临时工作区的材料相同（项目概述.md、全局事实设定.md、正文编排决策.json 的两项）。
const MATERIALS: WordAdjustMaterials = {
  overview: '# 项目概述\n\n某市政道路工程。',
  facts: '# 全局事实\n\n工期 180 日历天。',
  decisions: { global_facts_requirements: '事实缺失时写“按招标文件要求执行”。', user_requirement: '' },
};

const sectionsOf = (input: Workspace, files: Record<string, string> = input.files) =>
  new Map(input.targets.map((section) => [section.file, files[section.file] ?? null]));

describe('工具与阶段', () => {
  it('名称、标签、说明与阶段工具与桌面版相同', () => {
    expect({ name: ADJUST_WORD_COUNT_TOOL, label: ADJUST_WORD_COUNT_TOOL_LABEL, description: ADJUST_WORD_COUNT_TOOL_DESCRIPTION, stage_tools: [...WORD_ADJUST_TOOLS] }).toEqual(FIXTURE.tool);
  });

  it.each(FIXTURE.prompt)('阶段提示词：$name', ({ state, expected }) => {
    expect(buildWordAdjustPrompt(state)).toBe(expected);
  });
});

describe('图片块与表格的占位', () => {
  it.each(FIXTURE.protect)('protectBlocks：$name', ({ html, expected }) => {
    expect(protectBlocks(html)).toEqual(expected);
  });

  it.each(FIXTURE.restore)('restoreBlocks：$name', ({ text, blocks, expected }) => {
    if (expected.error !== undefined) {
      expect(() => restoreBlocks(text, blocks)).toThrow(WordAdjustOutputError);
      expect(() => restoreBlocks(text, blocks)).toThrow(expected.error);
    } else {
      expect(restoreBlocks(text, blocks)).toBe(expected.html);
    }
  });

  it('换回后与原文相同（原文中没有占位注释时）', () => {
    for (const { html } of FIXTURE.protect.filter((item) => !item.html.includes('app:keep'))) {
      const { text, blocks } = protectBlocks(html);
      expect(protectBlocks(restoreBlocks(text, blocks))).toEqual(protectBlocks(html));
    }
  });
});

describe('调整量的分配', () => {
  it.each(FIXTURE.plan)('$name', (input) => {
    expect(planWordAdjustment(input.targets, sectionsOf(input), input.word_control)).toEqual(input.expected);
  });
});

/** 按桌面版 adjustContentWordCount 的顺序重放（各节依次执行，回复按日志标题与第几次调用取回）。 */
async function replay(run: Run) {
  const files: Record<string, string | null> = { ...run.files };
  const replies = new Map<string, RecordedCall[]>();
  for (const call of run.expected.calls) {
    if (call.warmup) continue;
    replies.set(call.logTitle, [...(replies.get(call.logTitle) ?? []), call]);
  }
  const counts = new Map<string, number>();
  const calls: RecordedCall[] = [];
  const plan = planWordAdjustment(run.targets, sectionsOf(run, run.files), run.word_control)!;
  let state = run.completed ? run.expected.state : createWordAdjustState(plan);
  const initial = createWordAdjustState(plan);
  Object.assign(files, run.interrupted ?? {});
  const targets = new Map(run.targets.map((section) => [section.id, section]));
  const current = () => new Map(run.targets.map((section) => [section.file, files[section.file] ?? null]));
  while (state.status === 'running') {
    state = reconcileWordAdjustState(state, new Map(state.jobs.map((job) => [job.section_id, countHtmlWords(files[targets.get(job.section_id)!.file] ?? '')])));
    const pending = pendingWordAdjustJobs(state);
    if (pending.length > 1) calls.push({ logTitle: WORD_ADJUST_WARMUP_LOG_TITLE, warmup: true, messages: sharedPrefixMessages(buildAdjustSystem(state.direction), wordAdjustSharedInput(MATERIALS)) });
    for (const job of pending) {
      const section = targets.get(job.section_id)!;
      const request = wordAdjustSectionRequest({ state, materials: MATERIALS, section, job, html: files[section.file]! });
      try {
        const value = await requestWithFollowUp({
          messages: request.messages,
          async chat(messages) {
            const attempt = (counts.get(request.logTitle) ?? 0) + 1;
            counts.set(request.logTitle, attempt);
            const recorded = replies.get(request.logTitle)?.[attempt - 1];
            if (!recorded) throw new Error(`桌面版没有第 ${attempt} 次 ${request.logTitle}`);
            calls.push({ logTitle: request.logTitle, attempt, messages, ...(recorded.reply !== undefined ? { reply: recorded.reply } : {}), ...(recorded.error ? { error: recorded.error } : {}) });
            if (recorded.error) throw Object.assign(new Error(recorded.error.message), { isAiRequestError: recorded.error.isAiRequestError });
            return recorded.reply!;
          },
          evaluate: request.evaluate,
        });
        files[section.file] = value.html;
        state = recordWordAdjustSuccess(state, job.section_id, value.words);
      } catch (error) {
        const failure = error as Error & { isAiRequestError?: boolean };
        state = recordWordAdjustFailure(state, section, { message: failure.message, retry: failure.isAiRequestError === true });
      }
    }
    state = finishWordAdjustRound(state, sectionWordCount(run.targets, current(), run.word_control), () => planWordAdjustment(run.targets, current(), run.word_control));
  }
  return { plan, initial, calls, state, files, result: wordAdjustResult(state), logs: [wordAdjustCompletedLog(state)] };
}

// 并发执行时桌面版的请求、改写小节的先后与完成顺序有关：请求按内容排序后比对，改写小节按集合比对。
const sortCalls = (calls: readonly RecordedCall[]) => [...calls].map((call) => JSON.stringify(call)).sort();
const normalizeState = (state: WordAdjustState) => ({ ...state, rewritten_section_ids: [...state.rewritten_section_ids].sort() });

describe('字数校正的执行（与桌面版 adjustContentWordCount 对照）', () => {
  it.each(FIXTURE.runs)('$name', async (run) => {
    const actual = await replay(run);
    expect(actual.plan).toEqual(run.expected.plan);
    expect(actual.initial).toEqual(run.expected.initial);
    expect(buildWordAdjustPrompt(actual.initial)).toBe(run.expected.prompt);
    expect(sortCalls(actual.calls)).toEqual(sortCalls(run.expected.calls));
    expect(actual.files).toEqual(run.expected.files);
    expect(normalizeState(actual.state)).toEqual(normalizeState(run.expected.state));
    expect(actual.result).toEqual(run.expected.result);
    expect(actual.logs).toEqual(run.expected.logs);
  });

  it('覆盖追问、备选、失败、重试、第二轮与中断', () => {
    const results = FIXTURE.runs.map((run) => run.expected);
    expect(results.some((item) => item.calls.some((call) => call.attempt === 2))).toBe(true);
    expect(results.some((item) => item.calls.some((call) => call.error?.isAiRequestError))).toBe(true);
    expect(results.some((item) => item.state.history.length === 2)).toBe(true);
    expect(results.some((item) => Object.values(item.state.failures).some((failure) => failure.reason.endsWith('，已保留原文')))).toBe(true);
    expect(results.some((item) => item.calls.length === 1)).toBe(true);
  });
});

describe('其他', () => {
  const run = FIXTURE.runs[0]!;
  const plan = run.expected.plan;

  it('当前总字数随每节完成更新', () => {
    let state = createWordAdjustState(plan);
    expect(wordAdjustCurrentWords(state)).toBe(1400);
    state = recordWordAdjustSuccess(state, 'sec-1', 520);
    expect(wordAdjustCurrentWords(state)).toBe(1120);
    state = recordWordAdjustFailure(state, { id: 'sec-2', number: '1.2', title: '第 2 节' }, { message: '失败', retry: true });
    expect(wordAdjustCurrentWords(state)).toBe(1120);
  });

  it('成功后清除该节之前的失败，结果不可用的不再重试', () => {
    let state = createWordAdjustState(plan);
    state = recordWordAdjustFailure(state, { id: 'sec-1', number: '1.1', title: '第 1 节' }, { message: '服务端失败', retry: true });
    state = recordWordAdjustFailure(state, { id: 'sec-2', number: '1.2', title: '第 2 节' }, { message: '结果不可用', retry: false });
    expect(state.failures['sec-2']!.reason).toBe('结果不可用，已保留原文');
    expect(pendingWordAdjustJobs(state).map((job) => job.section_id)).toEqual(['sec-1']);
    state = recordWordAdjustSuccess(state, 'sec-1', 500);
    expect(Object.keys(state.failures)).toEqual(['sec-2']);
    expect(pendingWordAdjustJobs(state)).toEqual([]);
  });

  it('字数没有变化的小节不按中断处理', () => {
    const state = reconcileWordAdjustState(createWordAdjustState(plan), new Map([['sec-1', 800], ['sec-2', 600]]));
    expect(state.results).toEqual({});
  });

  it('偏差过大的可用结果作为备选、追问一次；没有推进时追问', () => {
    const section = run.targets[0]!;
    const request = wordAdjustSectionRequest({ state: { direction: 'shrink' }, materials: MATERIALS, section, job: plan.jobs[0]!, html: run.files[section.file]! });
    const write = (count: number) => `<!-- app:block -->\n<p id="s1_p1">${'字'.repeat(count)}</p>`;
    expect(request.evaluate(write(500))).toEqual({ accept: true, value: { html: write(500), words: 500 } });
    expect(request.evaluate(write(580))).toMatchObject({ accept: true });
    expect(request.evaluate(write(581))).toMatchObject({ value: { words: 581 }, distance: 81, reason: '改写结果 581 字，目标 500 字' });
    expect(request.evaluate(write(800))).toEqual({
      feedback: '本次结果的文字为 800 字，目标约 500 字。请在这一结果基础上再删减约 300 字，其他要求不变，重新输出完整 HTML。',
      reason: '改写结果 800 字，目标 500 字',
    });
    expect(() => request.evaluate('## 标题')).toThrow('必须输出带 app:block 分隔的有效受限 HTML 正文');
  });

  it('模型调用的错误原样抛出，两次都不可用时为最后一次的原因', async () => {
    const failure = new Error('上游失败');
    await expect(requestWithFollowUp({ messages: [], chat: () => Promise.reject(failure), evaluate: () => ({ accept: true, value: 1 }) })).rejects.toBe(failure);
    const seen: ChatMessage[][] = [];
    await expect(
      requestWithFollowUp({
        messages: [{ role: 'user', content: '原要求' }],
        chat: async (messages) => {
          seen.push(messages);
          return `回复 ${seen.length}`;
        },
        evaluate: (reply) => {
          throw new Error(`不可用 ${reply}`);
        },
      }),
    ).rejects.toThrow(new FollowUpExhaustedError('不可用 回复 2'));
    expect(seen[1]).toEqual([
      { role: 'user', content: '原要求' },
      { role: 'assistant', content: '回复 1' },
      { role: 'user', content: '上次输出不可用：不可用 回复 1。请修正后按原要求重新输出。' },
    ]);
  });

  it('进入字数校正的日志（与桌面版写作阶段结束时的消息相同）', () => {
    const targets = run.targets;
    expect(wordAdjustEntryLog({ targets, totalWords: 1400, enabled: true, plan })).toBe('首次正文生成：本轮目标 1000 字，实际 1400 字；进入字数校正，按字数要求改写 2 个小节。');
    expect(wordAdjustEntryLog({ targets, totalWords: 1400, enabled: true, plan: { ...plan, jobs: [] } })).toBe('首次正文生成：本轮目标 1000 字，实际 1400 字；没有可调整的小节，保留字数偏差，进入一致性审计。');
    expect(wordAdjustEntryLog({ targets, totalWords: 900, enabled: true, plan: null })).toBe('首次正文生成：本轮目标 1000 字，实际 900 字；进入一致性审计。');
    expect(wordAdjustEntryLog({ targets: [{ ...targets[0]!, content_plan: { target_words: 0 } }], totalWords: 900, enabled: false, plan: null })).toBe(
      '首次正文生成：本轮目标 未设置 字，实际 900 字；未开启字数修复，进入一致性审计。',
    );
  });

  it('checkpoint 中的状态', () => {
    expect(parseWordAdjustState(undefined)).toBeNull();
    expect(parseWordAdjustState(null)).toBeNull();
    for (const item of FIXTURE.runs) {
      const roundTrip = JSON.parse(JSON.stringify(item.expected.state)) as unknown;
      expect(parseWordAdjustState(roundTrip)).toEqual(item.expected.state);
    }
    const valid = createWordAdjustState(plan);
    const invalid: unknown[] = [
      'running',
      { ...valid, status: 'paused' },
      { ...valid, round: 0 },
      { ...valid, direction: 'up' },
      { ...valid, jobs: [{ section_id: 'sec-1', from_words: -1, target_words: 1 }] },
      { ...valid, results: { 'sec-1': { status: 'error', error: 'x' } } },
      { ...valid, failures: { 'sec-1': { number: '1.1', title: 't' } } },
      { ...valid, history: [{ round: 1 }] },
      { ...valid, rewritten_section_ids: [1] },
      { ...valid, status: 'completed' },
      { ...valid, final_words: 1.5 },
    ];
    for (const raw of invalid) expect(() => parseWordAdjustState(raw)).toThrow('字数校正状态不合法');
  });
});
