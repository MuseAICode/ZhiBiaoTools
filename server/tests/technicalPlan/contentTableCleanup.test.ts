// 去表格的纯逻辑（src/technicalPlan/contentTableCleanup.ts，路线图第 8 步 8.10e3）。与桌面版逐条核对：
// - fixtures/contentTableCleanupCases.json 由 fixtures/generateContentTableCleanupExpected.mjs 用桌面版（cheerio 1.2.0）预先生成并提交：
//   数据表格的查找、数值、阶段提示词、工具的名称与说明、提交校验的残留数据表格；
// - runs：桌面版 removeDataTables 在临时工作区中的完整执行（模型为按脚本回复的替身）。这里用本模块的各个转换按同样的顺序重放
//   （各表格并发，回复按日志标题、原表与第几次调用取回），每次请求的消息（含追问）、最终的各节 HTML、状态、工具结果与任务日志都与
//   桌面版相同。工具的执行（计费、步骤键、写回工作区）随 8.10e4，那时的执行函数另有测试。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/ai/gateway.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import {
  applyTableConversion,
  buildTableCleanupPrompt,
  collectTableSubmissionIssues,
  completeTableCleanup,
  contentSectionFacts,
  createTableCleanupState,
  createTableSettlement,
  finishTableCleanup,
  hasDataTables,
  numbersOf,
  parseTableCleanupState,
  recordTableFailure,
  REMOVE_SECTION_TABLES_TOOL,
  REMOVE_SECTION_TABLES_TOOL_DESCRIPTION,
  REMOVE_SECTION_TABLES_TOOL_LABEL,
  scanTables,
  startTableCleanup,
  TABLE_CLEANUP_TOOLS,
  TABLE_CONVERT_SYSTEM,
  TableChangedError,
  tableCleanupCompletedLog,
  tableCleanupResult,
  tableConversionRequest,
  tableKey,
  type TableCleanupState,
  type TableScan,
} from '../../src/technicalPlan/contentTableCleanup.ts';
import { requestWithFollowUp } from '../../src/technicalPlan/contentWordAdjust.ts';
import { countHtmlWords } from '../../src/technicalPlan/readableWords.ts';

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
    result: ReturnType<typeof tableCleanupResult>;
    files: Record<string, string | null>;
    logs: string[];
  };
}
interface Fixture {
  tool: { name: string; label: string; description: string; stage_tools: string[] };
  hasData: { name: string; html: string; expected: boolean }[];
  scan: { name: string; html: string; expected: TableScan }[];
  numbers: { name: string; html: string; expected: string[] }[];
  prompt: { name: string; state: TableCleanupState; expected: string }[];
  runs: Run[];
  submission: { name: string; targets: ContentWritingTarget[]; files: Record<string, string>; accepted: string[]; expected: unknown[] }[];
}

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentTableCleanupCases.json', import.meta.url), 'utf8')) as Fixture;
const ITEM_SOURCE = '待转换的表格：\n';

describe('与桌面版逐条对照', () => {
  it('工具的名称、标签、说明与阶段工具', () => {
    expect(REMOVE_SECTION_TABLES_TOOL).toBe(FIXTURE.tool.name);
    expect(REMOVE_SECTION_TABLES_TOOL_LABEL).toBe(FIXTURE.tool.label);
    expect(REMOVE_SECTION_TABLES_TOOL_DESCRIPTION).toBe(FIXTURE.tool.description);
    expect(TABLE_CLEANUP_TOOLS).toEqual(FIXTURE.tool.stage_tools);
  });

  it.each(FIXTURE.hasData)('是否含数据表格：$name', ({ html, expected }) => {
    expect(hasDataTables(html)).toBe(expected);
  });

  it.each(FIXTURE.scan)('查找：$name', ({ html, expected }) => {
    expect(scanTables(html)).toEqual(expected);
  });

  it.each(FIXTURE.numbers)('数值：$name', ({ html, expected }) => {
    expect(numbersOf(html)).toEqual(expected);
  });

  it.each(FIXTURE.prompt)('阶段提示词：$name', ({ state, expected }) => {
    expect(buildTableCleanupPrompt(state)).toBe(expected);
  });

  it.each(FIXTURE.submission)('提交校验的残留数据表格：$name', ({ targets, files, accepted, expected }) => {
    const inspections = targets.map((section) => {
      const html = files[section.file] ?? null;
      return {
        section: { section_id: section.id, number: section.number, title: section.title, file: section.file, words: html === null ? 0 : countHtmlWords(html) },
        facts: contentSectionFacts(html),
      };
    });
    expect(collectTableSubmissionIssues(inspections, accepted)).toEqual(expected);
  });
});

// 按桌面版的顺序重放一次 remove-section-tables：已提交或已完成时直接返回结果；否则开始 → 各表格并发转换（写回时按当前 HTML 定位）
// → 复查。回复取桌面版记录的（按日志标题、原表与第几次调用）；转换期间原表被改动（mutate）的，在请求时同样改动。
async function replay(run: Run) {
  const files: Record<string, string> = { ...run.files };
  const current = () => new Map(Object.entries(files));
  let state = run.initial ?? createTableCleanupState();
  const initial = run.initial ?? null;
  const calls: RecordedCall[] = [];
  if (!state.submission && state.status !== 'completed') {
    const started = startTableCleanup(state, run.targets, current());
    state = started.state;
    const settle = createTableSettlement(started.jobs, started.scans);
    await Promise.all(started.jobs.map(async (job) => {
      const request = tableConversionRequest(job.section, job.table);
      try {
        const blocks = await requestWithFollowUp({
          messages: request.messages,
          chat: async (messages, attempt) => {
            const source = messages[1]!.content.slice(messages[1]!.content.indexOf(ITEM_SOURCE) + ITEM_SOURCE.length);
            const recorded = run.expected.calls.find((call) => call.logTitle === request.logTitle && call.attempt === attempt && call.messages[1]!.content.endsWith(`${ITEM_SOURCE}${source}`));
            if (!recorded) throw new Error(`桌面版没有第 ${attempt} 次 ${request.logTitle}`);
            calls.push({ logTitle: request.logTitle, attempt, messages, ...(recorded.reply !== undefined ? { reply: recorded.reply } : {}), ...(recorded.error ? { error: recorded.error } : {}) });
            if (run.strategies[`${request.logTitle}#${job.table.id}`] === 'mutate') files[job.section.file] = files[job.section.file]!.replace('<td>', '<td>改动');
            if (recorded.error) throw Object.assign(new Error(recorded.error.message), { isAiRequestError: recorded.error.isAiRequestError });
            return recorded.reply!;
          },
          evaluate: request.evaluate,
        });
        files[job.section.file] = applyTableConversion({ html: files[job.section.file]!, section: job.section, table: job.table, blocks });
        state = settle(state, job, true);
      } catch (error) {
        const failure = error as Error & { isAiRequestError?: boolean };
        state = recordTableFailure(state, job, { message: failure.message, retry: failure.isAiRequestError === true });
        state = settle(state, job, false);
      }
    }));
    state = finishTableCleanup(state, run.targets, current());
  }
  const completed = state.submission ? completeTableCleanup(state) : state;
  return { initial, calls, state, files, result: tableCleanupResult(state), logs: completed.status === 'completed' ? [tableCleanupCompletedLog(completed)] : [] };
}

const sortCalls = (calls: readonly RecordedCall[]) => calls.map((call) => JSON.stringify(call)).sort();

describe('去表格的执行（与桌面版 removeDataTables 对照）', () => {
  it.each(FIXTURE.runs)('$name', async (run) => {
    const actual = await replay(run);
    expect(actual.initial).toEqual(run.expected.initial);
    expect(sortCalls(actual.calls)).toEqual(sortCalls(run.expected.calls));
    expect(actual.files).toEqual(run.expected.files);
    expect(actual.state).toEqual(run.expected.state);
    expect(actual.result).toEqual(run.expected.result);
    expect(actual.logs).toEqual(run.expected.logs);
  });

  it('覆盖追问、失败、重试、原表变化、已提交与 id 冲突', () => {
    const results = FIXTURE.runs.map((run) => run.expected);
    expect(results.some((item) => item.calls.some((call) => call.attempt === 2))).toBe(true);
    expect(results.some((item) => item.calls.some((call) => call.error?.isAiRequestError))).toBe(true);
    expect(results.some((item) => item.state.remaining.some((entry) => entry.reason === '原表格在转换期间已变化，未写回'))).toBe(true);
    expect(results.some((item) => item.calls.length === 0 && item.result.sections > 0)).toBe(true);
    expect(results.some((item) => Object.values(item.files).some((html) => html?.includes('_c1_2')))).toBe(true);
    expect(results.some((item) => Object.values(item.state.failures).some((failure) => !failure.retry))).toBe(true);
  });
});

describe('其他', () => {
  const section: ContentWritingTarget = { id: 'sec-1', number: '1.1', title: '第 1 节', file: '正文/sec-1.html' };
  const TABLE = '<table><tr><td>工期</td><td>180</td></tr></table>';

  it('请求的消息：没有公共材料，表格前文为空时写“无”', () => {
    const [table] = scanTables(TABLE).tables;
    const request = tableConversionRequest(section, table!);
    expect(request.logTitle).toBe('去表格-1.1-第 1 节');
    expect(request.messages).toEqual([
      { role: 'system', content: TABLE_CONVERT_SYSTEM },
      { role: 'user', content: `本节：1.1 第 1 节\n表格前文：无\n\n待转换的表格：\n${TABLE}` },
    ]);
    expect(request.evaluate('<p>工期 180 天</p>')).toEqual({ accept: true, value: ['<p>工期 180 天</p>'] });
    expect(request.evaluate('<p>工期</p>')).toEqual({
      feedback: '转换结果缺少原表中的数值：180。请保留原表全部数值、单位和条件，重新输出完整转换结果。',
      reason: '转换后缺少原表数值 180',
    });
    expect(() => request.evaluate('<p>180</p><h2>标题</h2>')).toThrow('顶层只能使用 p、ul 或 ol');
    expect(() => request.evaluate('<p>180<template><table></table></template></p>')).toThrow('转换结果不能包含表格或图片');
  });

  it('没有 id 的表格按源码的 SHA-256 取键', () => {
    expect(tableKey('sec-1', { id: 't1', source: TABLE })).toBe('sec-1:t1');
    expect(tableKey('sec-1', { id: '', source: TABLE })).toMatch(/^sec-1:[0-9a-f]{16}$/);
    expect(tableKey('sec-1', { id: '', source: TABLE })).not.toBe(tableKey('sec-1', { id: '', source: `${TABLE} ` }));
  });

  it('写回时找不到原表', () => {
    const [table] = scanTables(TABLE).tables;
    expect(() => applyTableConversion({ html: '<p>已改动</p>', section, table: table!, blocks: ['<p>180</p>'] })).toThrow(TableChangedError);
  });

  it('一节的表格全部转换成功、且没有不能转换的表格时才计入完成', () => {
    const html = `${TABLE}<p>中</p><table id="b"><tr><td>2</td></tr></table>`;
    const targets = [section, { ...section, id: 'sec-2', file: '正文/sec-2.html' }];
    const sections = new Map([[section.file, html], ['正文/sec-2.html', '<table id="c"><tr><td><img alt="x"></td></tr></table><table id="d"><tr><td>3</td></tr></table>']]);
    const started = startTableCleanup(createTableCleanupState(), targets, sections);
    expect(started.state.section_ids).toEqual(['sec-1', 'sec-2']);
    expect(started.jobs.map((job) => job.key)).toEqual([tableKey('sec-1', started.jobs[0]!.table), 'sec-1:b', 'sec-2:d']);
    const settle = createTableSettlement(started.jobs, started.scans);
    let state = settle(started.state, started.jobs[0]!, true);
    expect(state.completed_section_ids).toEqual([]);
    state = settle(state, started.jobs[1]!, true);
    expect(state.completed_section_ids).toEqual(['sec-1']);
    state = settle(state, started.jobs[2]!, true);
    expect(state.completed_section_ids).toEqual(['sec-1']);
  });

  it('失败的表格不再转换；服务端失败的在下次开始时重试', () => {
    const sections = new Map([[section.file, '<table id="a"><tr><td>1</td></tr></table><table id="b"><tr><td>2</td></tr></table>']]);
    const started = startTableCleanup(createTableCleanupState(), [section], sections);
    let state = recordTableFailure(started.state, started.jobs[0]!, { message: '模型服务暂时不可用', retry: true });
    state = recordTableFailure(state, started.jobs[1]!, { message: '没有输出段落或列表', retry: false });
    const again = startTableCleanup(state, [section], sections);
    expect(again.jobs.map((job) => job.key)).toEqual(['sec-1:a']);
    expect(Object.keys(again.state.failures)).toEqual(['sec-1:b']);
    const finished = finishTableCleanup(again.state, [section], sections);
    expect(finished.remaining).toEqual([{ section_id: 'sec-1', number: '1.1', title: '第 1 节', reason: '转换未完成；没有输出段落或列表' }]);
    expect(finished.submission).toEqual({});
    expect(completeTableCleanup(finished)).toMatchObject({ status: 'completed', submission: null });
  });

  it('遗留原因去重', () => {
    const sections = new Map([[section.file, '<div><table><tr><td>1</td></tr></table></div><ul><li><table><tr><td>2</td></tr></table></li></ul>']]);
    const started = startTableCleanup(createTableCleanupState(), [section], sections);
    expect(started.jobs).toEqual([]);
    expect(finishTableCleanup(started.state, [section], sections).remaining).toEqual([{ section_id: 'sec-1', number: '1.1', title: '第 1 节', reason: '表格不在顶层' }]);
  });

  it('缺少小节的 HTML 是程序错误', () => {
    expect(() => startTableCleanup(createTableCleanupState(), [section], new Map())).toThrow(TypeError);
  });

  it('文件不存在的小节没有数据表格', () => {
    expect(contentSectionFacts(null)).toEqual({ has_data_tables: false });
  });

  it('checkpoint 中的状态', () => {
    expect(parseTableCleanupState(undefined)).toBeNull();
    expect(parseTableCleanupState(null)).toBeNull();
    for (const run of FIXTURE.runs) {
      const roundTrip = JSON.parse(JSON.stringify(run.expected.state)) as unknown;
      expect(parseTableCleanupState(roundTrip)).toEqual(run.expected.state);
      expect(parseTableCleanupState(completeTableCleanup(run.expected.state))).toEqual(completeTableCleanup(run.expected.state));
    }
    const valid = createTableCleanupState();
    const invalid: unknown[] = [
      'running',
      { ...valid, status: 'paused' },
      { ...valid, section_ids: [1] },
      { ...valid, completed_section_ids: null },
      { ...valid, remaining_section_ids: 'sec-1' },
      { ...valid, remaining: [{ section_id: 'sec-1', number: '1.1', title: 't' }] },
      { ...valid, failures: { 'sec-1:t1': { section_id: 'sec-1', reason: 'x' } } },
      { ...valid, failures: [] },
      { ...valid, submission: { issues: [] } },
      { ...valid, submission: [] },
    ];
    for (const raw of invalid) expect(() => parseTableCleanupState(raw)).toThrow('去表格状态不合法');
  });
});
