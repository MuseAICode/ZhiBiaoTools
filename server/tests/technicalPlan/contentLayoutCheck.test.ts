// 格式自检的纯逻辑（src/technicalPlan/contentLayoutCheck.ts，路线图第 8 步 8.10h1）。与桌面版逐条核对：
// - 留白分析：直接调用桌面版 contentGenerationLayout.cjs 的 analyzeLayout（不依赖 cheerio），对合成的版式与 docx-editor 的单栏 / 两栏
//   样本（tests/sandbox/samples，经 render-layout 的投影）逐个比较结果；
// - fixtures/contentLayoutCheckCases.json 由 fixtures/generateContentLayoutCheckExpected.mjs 用桌面版（cheerio 1.2.0）预先生成并提交：
//   图片块的定位、阶段提示词、工具的名称与说明、完成时的任务日志、runContentLayoutCheck 的状态变化；
// - runs / requests：桌面版 supplement-layout-sections 在临时工作区中的完整执行（模型为按脚本回复的替身）。这里用本模块的各个转换
//   按同样的顺序重放（各处并发，回复按日志标题、本处的消息与第几次调用取回），每次请求的消息（含预热与追问）、最终的各节 HTML、
//   状态、工具结果与任务日志都与桌面版相同。工具的执行（计费、步骤键、写回工作区）随 8.10h3，那时的执行函数另有测试。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/ai/gateway.ts';
import { parseWordLayout, type LayoutBlock, type LayoutParagraph, type WordLayout } from '../../src/render/wordLayout.ts';
import {
  analyzeLayout,
  applyLayoutSupplement,
  buildLayoutPrompt,
  createLayoutCheckState,
  createLayoutSettlement,
  finishLayoutSupplement,
  LAYOUT_GAP_NOT_FOUND_MESSAGE,
  LAYOUT_NOT_SUPPLEMENTING_MESSAGE,
  LAYOUT_SUPPLEMENT_SYSTEM,
  LAYOUT_SUPPLEMENT_WARMUP_LOG_TITLE,
  LAYOUT_TOOLS,
  layoutCheckCompletedLog,
  layoutCheckInspected,
  layoutCheckRechecked,
  layoutCheckSubmitted,
  layoutGapKey,
  LayoutGapMissingError,
  layoutSupplementRequest,
  layoutSupplementResult,
  layoutSupplementSharedInput,
  locateLayoutGap,
  parseLayoutCheckState,
  recordLayoutFailure,
  startLayoutSupplement,
  SUPPLEMENT_LAYOUT_SECTIONS_TOOL,
  SUPPLEMENT_LAYOUT_SECTIONS_TOOL_DESCRIPTION,
  SUPPLEMENT_LAYOUT_SECTIONS_TOOL_LABEL,
  type LayoutCheckState,
  type LayoutGap,
  type LayoutResultSection,
  type LayoutSource,
} from '../../src/technicalPlan/contentLayoutCheck.ts';
import { sharedPrefixMessages, type ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import { requestWithFollowUp } from '../../src/technicalPlan/contentWordAdjust.ts';
// @ts-expect-error 沙箱镜像中的 JavaScript 模块，没有类型声明。
import * as projection from '../../sandbox/render-layout/layoutProjection.mjs';

const desktop = createRequire(import.meta.url)('../../../client/electron/services/contentGenerationLayout.cjs') as {
  analyzeLayout: (layout: unknown, sources: unknown[], targetIds: Set<string>, twoColumn?: boolean) => unknown[];
};

interface RecordedCall {
  logTitle: string;
  attempt: number;
  messages: ChatMessage[];
  output_token_limit?: number;
  reply?: string;
  error?: { message: string; isAiRequestError: boolean };
}
interface Expected {
  calls: RecordedCall[];
  state: LayoutCheckState;
  result: ReturnType<typeof layoutSupplementResult> | null;
  error: string | null;
  files: Record<string, string>;
  logs: string[];
}
interface Run {
  name: string;
  targets: ContentWritingTarget[];
  files: Record<string, string>;
  strategies?: Record<string, string | string[]>;
  initial: LayoutCheckState;
  expected: Expected;
}
interface Fixture {
  tool: { name: string; label: string; description: string; stage_tools: string[]; not_supplementing: string };
  locate: { name: string; html: string; gap: Pick<LayoutGap, 'figure_ids' | 'block_index'>; found: boolean; expected: Record<string, unknown> }[];
  prompt: { name: string; state: LayoutCheckState; expected: string }[];
  requests: Run[];
  runs: Run[];
  checks: { name: string; layout: string; twoColumn: boolean; sources: LayoutSource[]; sections: LayoutResultSection[]; initial: LayoutCheckState | null; expected: { state: LayoutCheckState; exports: number } }[];
  logs: { name: string; state: LayoutCheckState; expected: string }[];
}

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentLayoutCheckCases.json', import.meta.url), 'utf8')) as Fixture;
// 与生成脚本相同的公共材料。
const MATERIALS = { facts: '# 全局事实\n\n工期 180 天。', decisions: { global_facts_requirements: '全局事实未明确的信息不写具体数值。' } };
const projected = (name: string): WordLayout => {
  const full = JSON.parse(gunzipSync(readFileSync(new URL(`../sandbox/samples/docx-editor-layout-${name}.json.gz`, import.meta.url))).toString('utf8')) as unknown;
  return parseWordLayout(JSON.parse(JSON.stringify(projection.projectLayout(full))));
};

describe('与桌面版逐条对照', () => {
  it('工具的名称、标签、说明、阶段工具与不在补写阶段的说明', () => {
    expect(SUPPLEMENT_LAYOUT_SECTIONS_TOOL).toBe(FIXTURE.tool.name);
    expect(SUPPLEMENT_LAYOUT_SECTIONS_TOOL_LABEL).toBe(FIXTURE.tool.label);
    expect(SUPPLEMENT_LAYOUT_SECTIONS_TOOL_DESCRIPTION).toBe(FIXTURE.tool.description);
    expect(LAYOUT_TOOLS).toEqual(FIXTURE.tool.stage_tools);
    expect(LAYOUT_NOT_SUPPLEMENTING_MESSAGE).toBe(FIXTURE.tool.not_supplementing);
  });

  it.each(FIXTURE.locate)('定位：$name', ({ html, gap, found, expected }) => {
    const located = locateLayoutGap(html, gap);
    if (!found) expect(located).toBeNull();
    else expect(located).toEqual(expected);
  });

  it.each(FIXTURE.prompt)('阶段提示词：$name', ({ state, expected }) => {
    expect(buildLayoutPrompt(state)).toBe(expected);
  });

  it.each(FIXTURE.logs)('完成时的任务日志：$name', ({ state, expected }) => {
    expect(layoutCheckCompletedLog(state)).toBe(expected);
  });

  // 桌面版 runContentLayoutCheck：没有状态时创建；补写中或已完成时不再检测；检测后按结果小节的顺序归入 jobs；复查后完成。
  it.each(FIXTURE.checks)('检测与复查的状态变化：$name', ({ layout, twoColumn, sources, sections, initial, expected }) => {
    let state = initial ?? createLayoutCheckState();
    let exports = 0;
    const inspect = () => {
      exports += 1;
      return analyzeLayout(projected(layout), sources, new Set(sections.map((section) => section.section_id)), twoColumn);
    };
    if (state.status === 'checking') state = layoutCheckInspected(state, sections, inspect());
    else if (state.status === 'rechecking') state = layoutCheckRechecked(state, inspect());
    expect(exports).toBe(expected.exports);
    expect(JSON.parse(JSON.stringify(state))).toEqual(expected.state);
    expect(parseLayoutCheckState(JSON.parse(JSON.stringify(state)))).toEqual(JSON.parse(JSON.stringify(state)));
  });
});

// ---- 留白分析 ----

type ParagraphOptions = Partial<Omit<LayoutParagraph, 'lines' | 'box' | 'props'>> & {
  x?: number;
  y: number;
  width?: number;
  lines: (string | { text: string; height?: number; image?: boolean })[];
  lineHeight?: number;
  pageBreak?: boolean;
};
function paragraph(id: string, options: ParagraphOptions): LayoutParagraph {
  const lineHeight = options.lineHeight ?? 20;
  const lines = options.lines.map((line) => {
    const item = typeof line === 'string' ? { text: line } : line;
    return { box: { height: item.height ?? lineHeight }, drawings: item.image ? [{}] : [], spans: [{ text: item.text }] as [{ text: string }] };
  });
  const height = lines.reduce((sum, line) => sum + line.box.height, 0);
  return {
    kind: 'paragraph', paragraphId: id, fragmentIndex: options.fragmentIndex ?? 0,
    box: { x: options.x ?? 0, y: options.y, width: options.width ?? 400, height },
    styleId: options.styleId === undefined ? 'Normal' : options.styleId, outlineLevel: options.outlineLevel ?? null,
    props: options.pageBreak ? [{ localName: 'pageBreakBefore' }] : [], spacing: options.spacing ?? { before: 0, after: 0 }, lines,
  };
}
const TEXT = '项目实施过程中各环节衔接紧密保障质量与进度';
// 正文段落：每段 4 行（前 3 行完整），从 y 开始。
const body = (id: string, y: number, options: Partial<ParagraphOptions> = {}) => paragraph(id, { y, lines: [TEXT, TEXT, TEXT, '尾行'], ...options });
const page = (index: number, fragments: LayoutBlock[], height = 700, width = 400) => ({ index, contentBox: { width, height }, fragments });
const destinations = (pairs: [string, string][]) => pairs.map(([name, paragraphId]) => ({ anchor: { name, paragraphId } }));
const SOURCES: LayoutSource[] = [
  { name: 'app_layout_0', section_id: 's1', file: '正文/s1.html', block_index: 3, image: true, figure_ids: ['fig-1'], text: '' },
  { name: 'app_layout_1', section_id: 's1', file: '正文/s1.html', block_index: 4, image: false, figure_ids: [], text: '图后的段落' },
  { name: 'app_layout_2', section_id: 's1', heading: 2 },
  { name: 'app_layout_3', section_id: 's2', file: '正文/s2.html', block_index: 0, image: true, figure_ids: [], text: '' },
  { name: 'app_layout_4', section_id: 's1', file: '正文/s1.html', block_index: 7, image: true, text: '' },
];
// 基本情形：第 1 页正文到 y=480（留白 220 磅，约 7.8 厘米），第 2 页以 300 磅高的图片开始，其后是图注与下一个来源段落。
function base(change: { first?: LayoutBlock[]; second?: LayoutBlock[]; limit?: number; marks?: [string, string][] } = {}): WordLayout {
  return {
    version: 1,
    pages: [
      page(0, change.first ?? [body('a', 0), body('b', 80), body('c', 160), body('d', 240), body('e', 320), body('f', 400)], change.limit ?? 700),
      page(1, change.second ?? [paragraph('img', { y: 0, lines: [{ text: '', height: 300, image: true }] }), paragraph('cap', { y: 300, lines: ['图 1 总体架构'], styleId: 'Caption' }), body('next', 320)]),
    ],
    destinations: destinations(change.marks ?? [['app_layout_0', 'img'], ['app_layout_1', 'next']]),
  };
}
const twoColumns = (): WordLayout => {
  const left = (id: string, y: number) => body(id, y, { width: 190 });
  const right = (id: string, y: number) => body(id, y, { x: 210, width: 190 });
  return {
    version: 1,
    pages: [
      page(0, [
        paragraph('title', { y: 0, width: 400, lines: ['第一章'], styleId: 'Heading1', outlineLevel: 0 }),
        left('l1', 30), left('l2', 110), right('r1', 30), right('r2', 110),
        paragraph('band', { y: 200, width: 400, lines: ['通栏'], styleId: 'Heading2', outlineLevel: 1 }),
        left('l3', 230), left('l4', 310),
        paragraph('img2', { x: 210, y: 230, width: 190, lines: [{ text: '', height: 420, image: true }] }),
      ]),
      page(1, [paragraph('img', { y: 0, width: 190, lines: [{ text: '', height: 600, image: true }] }), right('r9', 0)]),
    ],
    destinations: destinations([['app_layout_0', 'img'], ['app_layout_4', 'img2'], ['app_layout_2', 'band']]),
  };
};
const tableBlock = (y: number, cells: LayoutBlock[][], height = 200): LayoutBlock => ({ kind: 'table', box: { x: 0, y, width: 400, height }, rows: [{ cells: cells.map((blocks) => ({ blocks })) }] });

const ANALYZE_CASES: { name: string; layout: WordLayout; targets?: string[]; twoColumn?: boolean; gaps: number }[] = [
  { name: '图片被挤到下一页', layout: base(), gaps: 1 },
  { name: '不是本轮目标', layout: base(), targets: ['s2'], gaps: 0 },
  { name: '图片块放得下', layout: base({ second: [paragraph('img', { y: 0, lines: [{ text: '', height: 150, image: true }] }), body('next', 160)] }), gaps: 0 },
  { name: '留白不足 3 厘米', layout: base({ limit: 560 }), gaps: 0 },
  { name: '跨页图片的续片', layout: base({ second: [paragraph('img', { y: 0, fragmentIndex: 1, lines: [{ text: '', height: 300, image: true }] }), body('next', 320)] }), gaps: 0 },
  { name: '显式分页', layout: base({ second: [paragraph('img', { y: 0, pageBreak: true, lines: [{ text: '', height: 300, image: true }] }), body('next', 320)] }), gaps: 0 },
  { name: '下一页从标题开始', layout: base({ marks: [['app_layout_2', 'img']] }), gaps: 0 },
  { name: '没有映射', layout: base({ marks: [] }), gaps: 0 },
  { name: '空行之后才是图片', layout: base({ second: [paragraph('blank', { y: 0, lines: [' '] }), paragraph('img', { y: 20, lines: [{ text: '', height: 300, image: true }] }), body('next', 330)], marks: [['app_layout_0', 'img'], ['app_layout_1', 'next']] }), gaps: 1 },
  { name: '空行带映射时以空行为准', layout: base({ second: [paragraph('blank', { y: 0, lines: [' '] }), paragraph('img', { y: 20, lines: [{ text: '', height: 300, image: true }] })], marks: [['app_layout_0', 'blank']] }), gaps: 0 },
  { name: '没有后续来源时图片块到页尾', layout: base({ marks: [['app_layout_0', 'img']] }), gaps: 1 },
  { name: '同一来源的后续段落属于图片块', layout: base({ marks: [['app_layout_0', 'img'], ['app_layout_0', 'next']] }), gaps: 1 },
  { name: '正文不是 Normal 样式', layout: base({ first: [body('a', 0, { styleId: 'BodyText' }), body('b', 80, { styleId: 'BodyText' })], limit: 400 }), gaps: 0 },
  { name: '正文有大纲级别', layout: base({ first: [body('a', 0, { outlineLevel: 2 }), body('f', 80, { outlineLevel: 2 })], limit: 400 }), gaps: 0 },
  { name: '只有单行段落', layout: base({ first: [paragraph('a', { y: 0, lines: [TEXT] }), paragraph('b', { y: 20, lines: [TEXT] })], limit: 400 }), gaps: 0 },
  { name: '宽度不同的段落不作样本', layout: base({ first: [body('a', 0, { width: 300 }), body('b', 80)], limit: 400 }), gaps: 1 },
  { name: '含图片的段落不作样本', layout: base({ first: [paragraph('a', { y: 0, lines: [TEXT, { text: TEXT, image: true }, '尾'] })], limit: 400 }), gaps: 0 },
  { name: '行高过大', layout: base({ first: [body('a', 0, { lineHeight: 60 })], limit: 470 }), gaps: 0 },
  { name: '段距使可用空间不足一行', layout: base({ first: [body('a', 0, { lineHeight: 30, spacing: { before: 60, after: 30 } })], limit: 250 }), gaps: 0 },
  { name: '段距减少建议字数', layout: base({ first: [body('a', 0, { spacing: { before: 12, after: 6 } })], limit: 380 }), gaps: 1 },
  { name: '最后一页', layout: { version: 1, pages: [page(0, [body('a', 0)])], destinations: [] }, gaps: 0 },
  { name: '空页', layout: { version: 1, pages: [page(0, []), page(1, [])], destinations: [] }, gaps: 0 },
  { name: '表格中的段落', layout: base({ first: [body('a', 0), tableBlock(100, [[body('t1', 0, { width: 190 })], [body('t2', 0, { width: 190 })]], 500)], second: [tableBlock(0, [[paragraph('img', { y: 0, width: 190, lines: [{ text: '', height: 300, image: true }] })], [body('t3', 0, { width: 190 })]], 320), body('next', 330)] }), gaps: 1 },
  { name: '其他块', layout: base({ first: [body('a', 0), { kind: 'floating', box: { x: 0, y: 400, width: 50, height: 50 } }] }), gaps: 1 },
  { name: '图片块与留白正好相等', layout: base({ second: [paragraph('img', { y: 0, lines: [{ text: '', height: 200, image: true }] }), paragraph('cap', { y: 200, lines: ['图注'], styleId: 'Caption' }), body('next', 220)] }), gaps: 0 },
  { name: '只取最近 8 段作样本', layout: base({ first: [...[0, 1, 2, 3].map((i) => body(`w${i}`, i * 80, { lineHeight: 26 })), ...[0, 1, 2, 3, 4, 5].map((i) => body(`n${i}`, 320 + i * 64, { lineHeight: 16, lines: [TEXT, TEXT.slice(0, 12), TEXT, '尾'] }))], limit: 960 }), gaps: 1 },
  { name: '宽度相差 10% 的段落不作样本', layout: base({ first: [{ kind: 'floating', box: { x: 0, y: 0, width: 400, height: 1 } }, body('a', 0, { width: 360 })], limit: 380 }), gaps: 0 },
  { name: '宽度相差 5% 的段落作样本', layout: base({ first: [{ kind: 'floating', box: { x: 0, y: 0, width: 400, height: 1 } }, body('a', 0, { width: 380 })], limit: 380 }), gaps: 1 },
  { name: '两栏（不按两栏分析）', layout: twoColumns(), gaps: 0 },
  { name: '两栏', layout: twoColumns(), twoColumn: true, gaps: 1 },
  {
    name: '下一栏是同一页的通栏图片',
    layout: {
      version: 1,
      pages: [page(0, [body('l1', 0, { width: 190 }), body('l2', 80, { width: 190 }), body('r1', 0, { x: 210, width: 190 }), paragraph('wide', { y: 200, width: 400, lines: [{ text: '', height: 300, image: true }] })]), page(1, [body('z', 0)])],
      destinations: destinations([['app_layout_0', 'wide']]),
    },
    twoColumn: true,
    gaps: 0,
  },
  { name: '同一页的通栏不作补写位置', layout: { ...twoColumns(), destinations: destinations([['app_layout_4', 'band']]) }, twoColumn: true, gaps: 0 },
];

describe('留白分析（与桌面版 analyzeLayout 对照）', () => {
  it.each(ANALYZE_CASES)('$name', ({ layout, targets = ['s1'], twoColumn = false, gaps }) => {
    const valid = parseWordLayout(JSON.parse(JSON.stringify(layout)));
    const expected = desktop.analyzeLayout(valid, SOURCES, new Set(targets), twoColumn);
    const actual = analyzeLayout(valid, SOURCES, new Set(targets), twoColumn);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(gaps);
  });

  it.each([
    ['s1', false],
    ['s2', true],
  ])('docx-editor 的样本（%s，两栏：%s）', (name, twoColumn) => {
    const sources = FIXTURE.checks[0]!.sources;
    for (const targets of [['s1'], ['s2'], ['s1', 's2']]) {
      const expected = desktop.analyzeLayout(projected(name), sources, new Set(targets), twoColumn);
      expect(analyzeLayout(projected(name), sources, new Set(targets), twoColumn)).toEqual(expected);
    }
    expect(analyzeLayout(projected(name), sources, new Set(['s1']), twoColumn).length).toBeGreaterThan(0);
  });

  it('很多块时不超出调用栈', () => {
    const fragments = Array.from({ length: 200_000 }, (_v, i) => ({ kind: 'floating', box: { x: 0, y: i / 1000, width: 1, height: 1 } }));
    const layout: WordLayout = { version: 1, pages: [page(0, fragments), page(1, [])], destinations: [] };
    expect(analyzeLayout(layout, SOURCES, new Set(['s1']))).toEqual([]);
  });
});

// ---- 补写的执行 ----

const ITEM = /\n补写字数：\d+～\d+ 字。$/;

// 按桌面版的顺序重放一次 supplement-layout-sections：不在补写阶段时交回 Agent；已提交时直接返回结果；否则开始 → 多于一处时预热 →
// 各处并发补写（请求前按当前 HTML 定位，写回时重新定位）→ 复查。回复取桌面版记录的（按日志标题、本处的消息与第几次调用）；
// 补写期间图片块被改动（mutate）的，在请求时同样改动。
async function replay(run: Run) {
  const files: Record<string, string> = { ...run.files };
  const current = () => new Map(Object.entries(files));
  const targets = new Map(run.targets.map((section) => [section.id, section]));
  let state = run.initial;
  const calls: RecordedCall[] = [];
  if (state.status !== 'supplementing') {
    return { calls, state, result: null, error: LAYOUT_NOT_SUPPLEMENTING_MESSAGE, files, logs: [] };
  }
  if (!state.submission) {
    const started = startLayoutSupplement(state, targets, current());
    state = started.state;
    const settle = createLayoutSettlement(started.items);
    if (started.items.length > 1) {
      const messages = sharedPrefixMessages(LAYOUT_SUPPLEMENT_SYSTEM, layoutSupplementSharedInput(MATERIALS));
      calls.push({ logTitle: LAYOUT_SUPPLEMENT_WARMUP_LOG_TITLE, attempt: 1, messages, output_token_limit: 1, reply: '' });
    }
    await Promise.all(started.items.map(async (item) => {
      try {
        const located = locateLayoutGap(files[item.section.file]!, item.gap);
        if (!located) throw new LayoutGapMissingError(LAYOUT_GAP_NOT_FOUND_MESSAGE);
        const request = layoutSupplementRequest({ materials: MATERIALS, section: item.section, gap: item.gap, located });
        const text = await requestWithFollowUp({
          messages: request.messages,
          chat: async (messages, attempt) => {
            const own = messages[2]!.content;
            const recorded = run.expected.calls.find((call) => call.logTitle === request.logTitle && call.attempt === attempt && call.messages[2]?.content === own);
            if (!recorded || !ITEM.test(own)) throw new Error(`桌面版没有第 ${attempt} 次 ${request.logTitle}`);
            calls.push({ logTitle: request.logTitle, attempt, messages, ...(recorded.reply !== undefined ? { reply: recorded.reply } : {}), ...(recorded.error ? { error: recorded.error } : {}) });
            if (run.strategies?.[request.logTitle] === 'mutate') files[item.section.file] = files[item.section.file]!.replace(/<figure id="[^"]*"/, '<figure id="changed"');
            if (recorded.error) throw Object.assign(new Error(recorded.error.message), { isAiRequestError: recorded.error.isAiRequestError });
            return recorded.reply!;
          },
          evaluate: request.evaluate,
        });
        files[item.section.file] = applyLayoutSupplement(files[item.section.file]!, item.gap, text);
        state = settle(state, item, true);
      } catch (error) {
        const failure = error as Error & { isAiRequestError?: boolean };
        state = recordLayoutFailure(state, item, { message: failure.message, retry: failure.isAiRequestError === true });
        state = settle(state, item, false);
      }
    }));
    state = finishLayoutSupplement(state, targets, current());
  }
  const logs = state.submission ? [layoutCheckCompletedLog(layoutCheckRechecked(layoutCheckSubmitted(state), []))] : [];
  return { calls, state, result: layoutSupplementResult(state), error: null, files, logs };
}

const sortCalls = (calls: readonly RecordedCall[]) => calls.map((call) => JSON.stringify(call)).sort();

describe('补写的执行（与桌面版 supplementLayoutGaps 对照）', () => {
  it.each([...FIXTURE.runs, ...FIXTURE.requests.map((run) => ({ ...run, name: `单处回复：${run.name}` }))])('$name', async (run) => {
    const actual = await replay(run);
    expect(sortCalls(actual.calls)).toEqual(sortCalls(run.expected.calls));
    expect(actual.files).toEqual(run.expected.files);
    expect(actual.state).toEqual(run.expected.state);
    expect(actual.result).toEqual(run.expected.result);
    expect(actual.error).toEqual(run.expected.error);
    expect(actual.logs).toEqual(run.expected.logs);
    expect(parseLayoutCheckState(actual.state)).toEqual(actual.state);
  });

  it('覆盖预热、追问、备选、失败、重试、图片块变化、找不到图片块与已提交', () => {
    const results = [...FIXTURE.runs, ...FIXTURE.requests].map((run) => run.expected);
    expect(results.some((item) => item.calls.some((call) => call.output_token_limit === 1))).toBe(true);
    expect(results.some((item) => item.calls.some((call) => call.attempt === 2))).toBe(true);
    expect(results.some((item) => item.calls.some((call) => call.error?.isAiRequestError))).toBe(true);
    expect(results.some((item) => item.state.failed_gaps.some((entry) => entry.reason === '图片块在补写期间已变化，未写回'))).toBe(true);
    expect(results.some((item) => item.state.failed_gaps.some((entry) => entry.reason === '未找到对应的图片块'))).toBe(true);
    expect(results.some((item) => Object.values(item.state.failures).some((failure) => failure.retry))).toBe(true);
    expect(results.some((item) => item.calls.length === 0 && item.result !== null)).toBe(true);
    expect(results.some((item) => Object.values(item.files).some((html) => html.includes('A&amp;B')))).toBe(true);
  });
});

describe('其他', () => {
  it('留白键：没有图片标识时按下标', () => {
    expect(layoutGapKey('s1', { figure_ids: ['f1', 'f2'], block_index: 3 })).toBe('s1:f1');
    expect(layoutGapKey('s1', { figure_ids: [], block_index: 3 })).toBe('s1:block-3');
  });

  it('写回：已补写时不变，找不到图片块时抛出', () => {
    const html = '<!-- app:block -->\n<p id="p1">前</p>\n<!-- app:block -->\n<figure id="f1"><img alt="x"></figure>';
    const once = applyLayoutSupplement(html, { figure_ids: ['f1'] }, 'a<b>&c');
    expect(once).toBe('<!-- app:block -->\n<p id="p1">前</p>\n<!-- app:block -->\n<p id="f1_lead">a&lt;b&gt;&amp;c</p>\n\n<!-- app:block -->\n<figure id="f1"><img alt="x"></figure>');
    expect(applyLayoutSupplement(once, { figure_ids: ['f1'] }, '再次')).toBe(once);
    expect(() => applyLayoutSupplement(html, { figure_ids: ['f9'] }, '文字')).toThrow(LayoutGapMissingError);
  });

  it('检查点中的状态按不可信数据校验', () => {
    expect(parseLayoutCheckState(null)).toBeNull();
    expect(parseLayoutCheckState(undefined)).toBeNull();
    expect(parseLayoutCheckState(createLayoutCheckState())).toEqual(createLayoutCheckState());
    const valid = FIXTURE.runs[1]!.expected.state;
    expect(parseLayoutCheckState(valid)).toEqual(valid);
    for (const invalid of [
      { ...valid, status: 'running' },
      { ...valid, jobs: [{ ...valid.jobs[0], gaps: [{ ...valid.jobs[0]!.gaps[0], suggested_words: 0 }] }] },
      { ...valid, jobs: [{ ...valid.jobs[0], gaps: [{ ...valid.jobs[0]!.gaps[0], gap_cm: Number.NaN }] }] },
      { ...valid, failures: { k: { reason: 'x' } } },
      { ...valid, failed_gaps: [{ section_id: 's' }] },
      { ...valid, remaining_gaps: 'x' },
      { ...valid, submission: { a: 1 } },
      [],
    ]) {
      expect(() => parseLayoutCheckState(invalid)).toThrow('格式自检状态不合法');
    }
  });

  it('请求的消息：章节路径与写作重点缺失时取标题与“未提供”，前文与图注为空时写“无”', () => {
    const section: ContentWritingTarget = { id: 'sec-1', number: '1.1', title: '第 1 节', file: '正文/sec-1.html' };
    const request = layoutSupplementRequest({ materials: MATERIALS, section, gap: { suggested_words: 10 }, located: { preceding: '', caption: '' } });
    expect(request.logTitle).toBe('格式补写-1.1-第 1 节');
    expect(request.messages.at(-1)).toEqual({ role: 'user', content: '本节：1.1 第 1 节（第 1 节）\n本节写作重点：未提供\n补写位置前文：\n无\n其后图片的图注：无\n补写字数：7～10 字。' });
    expect(request.evaluate('一二三四五六七')).toEqual({ accept: true, value: '一二三四五六七' });
  });
});
