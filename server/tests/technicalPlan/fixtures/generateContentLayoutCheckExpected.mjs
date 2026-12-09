// 生成 contentLayoutCheckCases.json：格式自检的输入与桌面版 client/electron/services/contentGenerationLayoutTools.cjs、
// contentGenerationLayout.cjs 的结果（cheerio 1.2.0，版本见 client/package-lock.json）。server/ 的测试不安装 cheerio，所以按桌面版的
// 结果预先生成、随仓库提交（tests/technicalPlan/contentLayoutCheck.test.ts 逐条核对）：
// - locate：locateGap；prompt：buildLayoutPrompt；tool：工具的名称、标签与说明；
// - requests：在临时工作区中执行一处补写（supplement-layout-sections 的 execute），记下请求的消息与 evaluate 对各种回复的结论
//   （经 requestWithFollowUp 的追问消息取得：不可用的原因、追问的反馈）；
// - runs：在临时工作区写入正文编排决策.json、全局事实设定.md 与各节 HTML，按 supplement-layout-sections 的 execute 执行
//   supplementLayoutGaps，模型换成按脚本回复的替身：记下每次请求（日志标题、第几次、消息）与回复、最终的各节 HTML 与状态、工具结果，
//   以及按提交通过、复查后的状态写的任务日志（桌面版 contentGenerationTask.cjs 的 onLayoutProgress 在 completed 时写的）；
// - checks：runContentLayoutCheck 的状态变化（检测 → 补写或完成、复查 → 完成），导出与测量换成替身：版式取
//   tests/sandbox/samples 中 docx-editor 的单栏 / 两栏完整结果。
// 回复按脚本生成（scripted），文字与调用顺序无关：测试按日志标题、本处的图注与第几次调用取回同一回复。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateContentLayoutCheckExpected.mjs。
// 多于一处时桌面版先预热公共前缀并等待 1.5 秒，完整生成约需 15 秒。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const STUBBED = new Set(['docx', 'electron', 'image-size', 'mime-types']);
const stub = new Proxy(function stubbed() {}, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : stub),
  apply: () => stub,
  construct: () => stub,
});
const original = Module._load;
Module._load = function load(request, parent, isMain) {
  if (STUBBED.has(request)) return stub;
  return original.call(this, request, parent, isMain);
};
const tools = require('../../../../client/electron/services/contentGenerationLayoutTools.cjs');
const { runContentLayoutCheck } = require('../../../../client/electron/services/contentGenerationLayout.cjs');
Module._load = original;

const casesFile = fileURLToPath(new URL('./contentLayoutCheckCases.json', import.meta.url));
const sampleLayout = (name) => JSON.parse(gunzipSync(readFileSync(new URL(`../../sandbox/samples/docx-editor-layout-${name}.json.gz`, import.meta.url))).toString('utf8'));

const block = (html) => `<!-- app:block -->\n${html}`;
const para = (id, text) => block(`<p id="${id}">${text}</p>`);
const figure = (id, caption, extra = '') => `<figure id="${id}"${extra}><img alt="${caption}" data-app-asset-ref="图片/${id}.png"><figcaption>${caption}</figcaption></figure>`;
const IMAGE_TEXT = (id, figureId) => `<table id="${id}" data-app-preset="imageText"><tbody><tr><td>${figure(figureId, '左图')}</td><td>右侧说明</td></tr></tbody></table>`;

// ---- locate ----
const locate = [
  { name: '按图片标识、前有分隔注释', html: `${para('p1', '第一段')}\n${para('p2', '第二段')}\n${block(figure('fig-1', '总体架构图'))}`, gap: { figure_ids: ['fig-1'], block_index: 2 } },
  { name: '前文只取最近两个段落或列表', html: `${para('p1', '甲')}\n${block('<ul id="u1"><li>乙 一</li><li>乙  二</li></ul>')}\n${block('<h3 id="h">小标题</h3>')}\n${para('p3', '丙\n 丁')}\n${block(figure('fig-1', '图'))}`, gap: { figure_ids: ['fig-1'], block_index: 4 } },
  { name: '没有分隔注释时插在图片块之前', html: `<p id="p1">前</p>\n${figure('fig-1', '图')}`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
  { name: '分隔注释与图片块之间有文字', html: `<p id="p1">前</p>\n<!-- app:block -->\n文字\n${figure('fig-1', '图')}`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
  { name: '图片表格中的图片', html: `${para('p1', '前')}\n${block(IMAGE_TEXT('tbl-1', 'fig-2'))}`, gap: { figure_ids: ['fig-2'], block_index: 1 } },
  { name: '多个图注', html: `${para('p1', '前')}\n${block(`<table id="tbl-2" data-app-preset="threeImages"><tr><td>${figure('fig-a', ' 图甲 ')}</td><td>${figure('fig-b', '图乙')}</td></tr></table>`)}`, gap: { figure_ids: ['fig-b', 'fig-a'], block_index: 1 } },
  { name: '图片标识找不到', html: `${para('p1', '前')}\n${block(figure('fig-1', '图'))}`, gap: { figure_ids: ['fig-9'], block_index: 1 } },
  { name: '有图片标识时不按下标', html: `${para('p1', '前')}\n${block(figure('fig-1', '图'))}`, gap: { figure_ids: ['fig-9'], block_index: 1 } },
  { name: '没有图片标识时按下标', html: `${para('p1', '前')}\n${block('<figure><img alt="x"></figure>')}`, gap: { figure_ids: [], block_index: 1 } },
  { name: '按下标的块没有图片', html: `${para('p1', '前')}\n${para('p2', '后')}`, gap: { figure_ids: [], block_index: 1 } },
  { name: '下标超出', html: `${para('p1', '前')}`, gap: { figure_ids: [], block_index: 5 } },
  { name: '图片块没有 id 时用图片标识', html: `${para('p1', '前')}\n${block(`<div>${figure('fig-1', '图')}</div>`)}`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
  { name: '图片块与图片都没有 id', html: `${para('p1', '前')}\n${block('<figure><img alt="x"></figure>')}`, gap: { figure_ids: [], block_index: 1 } },
  { name: '已补写', html: `${para('p1', '前')}\n<!-- app:block -->\n<p id="fig-1_lead">补写</p>\n\n${block(figure('fig-1', '图'))}`, gap: { figure_ids: ['fig-1'], block_index: 2 } },
  { name: '补写 id 在 template 中', html: `${block('<p id="p1">前<template><span id="fig-1_lead">x</span></template></p>')}\n${block(figure('fig-1', '图'))}`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
  { name: '长 id 截断', html: `${para('p1', '前')}\n${block(figure(`f${'x'.repeat(70)}`, '图'))}`, gap: { figure_ids: [`f${'x'.repeat(70)}`], block_index: 1 } },
  { name: 'CRLF', html: `<!-- app:block -->\r\n<p id="p1">前\r\n文</p>\r\n<!-- app:block -->\r\n${figure('fig-1', '图\r\n注')}\r\n`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
  { name: '其他注释不是分隔注释', html: `${para('p1', '前')}\n<!-- 说明 -->\n${figure('fig-1', '图')}`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
  { name: 'template 中的图片', html: `${para('p1', '前')}\n${block(`<p id="p2">x<template>${figure('fig-t', '模板图')}</template></p>`)}`, gap: { figure_ids: ['fig-t'], block_index: 1 } },
  { name: '图注中的实体与标签', html: `${para('p1', 'a&amp;b <strong>粗</strong>')}\n${block('<figure id="fig-1"><img alt="x"><figcaption>图 &lt;1&gt; <em>说明</em></figcaption></figure>')}`, gap: { figure_ids: ['fig-1'], block_index: 1 } },
];

// ---- runs ----
const target = (n, extra = {}) => ({
  id: `sec-${n}`, number: `1.${n}`, title: `第 ${n} 节`, file: `正文/sec-${n}.html`, chapter_path: `第一章 / 第 ${n} 节`,
  content_plan: { writing_focus: `第 ${n} 节的写作重点` }, ...extra,
});
const gap = (n, figureId, words, extra = {}) => ({
  section_id: `sec-${n}`, file: `正文/sec-${n}.html`, block_index: 1, figure_ids: figureId ? [figureId] : [], target_text: '图',
  page: 2, column: 1, gap_cm: 5.2, suggested_words: words, preceding_text: '版式中的前文', ...extra,
});
const job = (n, gaps, words = 800) => ({ section_id: `sec-${n}`, file: `正文/sec-${n}.html`, original_words: words, gaps });
const supplementing = (jobs, extra = {}) => ({ status: 'supplementing', jobs, completed_section_ids: [], failures: {}, failed_gaps: [], remaining_gaps: [], ...extra });

const HAN = '项目实施过程中各环节衔接紧密保障质量';
const words = (n) => Array.from({ length: n }, (_v, i) => HAN[i % HAN.length]).join('');

// 按脚本回复：策略按“日志标题#图注”或日志标题给出，取补写字数的上下限生成。
function scripted(strategies, workspace) {
  return ({ logTitle, caption, maximum, minimum, attempt }) => {
    const strategy = strategies[`${logTitle}#${caption}`] ?? strategies[logTitle] ?? 'ok';
    const steps = Array.isArray(strategy) ? strategy : [strategy];
    const step = steps[Math.min(attempt, steps.length) - 1];
    switch (step) {
      case 'ok': return words(maximum);
      case 'min': return words(minimum);
      case 'short': return words(minimum - 1);
      case 'shorter': return words(Math.max(1, minimum - 3));
      case 'long': return words(maximum + 1);
      case 'html': return `<p>${words(maximum)}</p>`;
      case 'empty': return '```text\n \n```';
      case 'fenced': return `\`\`\`text\n${words(minimum)}\n\`\`\``;
      case 'wrong-fence': return `\`\`\`html\n${words(minimum)}\n\`\`\``;
      case 'multiline': return `${words(2)}\n  ${words(minimum - 2)}\r\n`;
      case 'amp': return `A&B ${words(minimum)}`;
      case 'gt': return `${words(minimum)} > 1`;
      case 'ai-error': {
        const error = new Error('模型服务暂时不可用');
        error.isAiRequestError = true;
        throw error;
      }
      case 'mutate': {
        const file = join(workspace, `正文/sec-${logTitle.split('-')[1].split('.')[1]}.html`);
        writeFileSync(file, readFileSync(file, 'utf8').replace(/<figure id="[^"]*"/, '<figure id="changed"'), 'utf8');
        return words(maximum);
      }
      default: throw new Error(`unknown strategy ${step}`);
    }
  };
}

const sec = (n, figureIds) => [para(`s${n}_p1`, `第 ${n} 节前文`), ...figureIds.map((id, i) => `${para(`s${n}_p${i + 2}`, `段落 ${i + 2}`)}\n${block(figure(id, `图 ${n}-${i + 1}`))}`)].join('\n');

const runs = [
  { name: '一节一处一次通过', targets: [target(1)], files: { '正文/sec-1.html': sec(1, ['fig-1']) }, state: supplementing([job(1, [gap(1, 'fig-1', 40)])]) },
  {
    name: '同节两处（其中一处追问）与按下标定位',
    targets: [target(1), target(2)],
    files: { '正文/sec-1.html': sec(1, ['fig-1', 'fig-2']), '正文/sec-2.html': `${para('s2_p1', '前文')}\n${block('<figure><img alt="x" data-app-asset-ref="图片/a.png"><figcaption>无标识的图</figcaption></figure>')}` },
    state: supplementing([job(1, [gap(1, 'fig-1', 30, { block_index: 2 }), gap(1, 'fig-2', 50, { block_index: 4 })]), job(2, [gap(2, '', 20)])]),
    strategies: { '格式补写-1.1-第 1 节#图 1-2': ['short', 'ok'] },
  },
  {
    name: '两次超过上限、两次少于下限',
    targets: [target(1), target(2)],
    files: { '正文/sec-1.html': sec(1, ['fig-1']), '正文/sec-2.html': sec(2, ['fig-2']) },
    state: supplementing([job(1, [gap(1, 'fig-1', 20)]), job(2, [gap(2, 'fig-2', 20)])]),
    strategies: { '格式补写-1.1-第 1 节': ['long', 'long'], '格式补写-1.2-第 2 节': ['short', 'shorter'] },
  },
  {
    name: '不可用的输出后追问',
    targets: [target(1), target(2), target(3), target(4), target(5)],
    files: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`正文/sec-${n}.html`, sec(n, [`fig-${n}`])])),
    state: supplementing([1, 2, 3, 4, 5].map((n) => job(n, [gap(n, `fig-${n}`, 24)]))),
    strategies: {
      '格式补写-1.1-第 1 节': ['html', 'fenced'],
      '格式补写-1.2-第 2 节': ['empty', 'multiline'],
      '格式补写-1.3-第 3 节': ['wrong-fence', 'amp'],
      '格式补写-1.4-第 4 节': ['gt', 'min'],
      '格式补写-1.5-第 5 节': ['long', 'html'],
    },
  },
  {
    name: '服务端失败与图片块在补写期间变化',
    targets: [target(1), target(2), target(3)],
    files: { '正文/sec-1.html': sec(1, ['fig-1']), '正文/sec-2.html': sec(2, ['fig-2']), '正文/sec-3.html': sec(3, ['fig-3']) },
    state: supplementing([job(1, [gap(1, 'fig-1', 20)]), job(2, [gap(2, 'fig-2', 20)]), job(3, [gap(3, 'fig-3', 20)])]),
    strategies: { '格式补写-1.2-第 2 节': 'ai-error', '格式补写-1.3-第 3 节': 'mutate' },
  },
  {
    name: '找不到图片块',
    targets: [target(1)],
    files: { '正文/sec-1.html': sec(1, ['fig-1']) },
    state: supplementing([job(1, [gap(1, 'fig-9', 20), gap(1, 'fig-1', 20)])]),
  },
  {
    name: '继续：服务端失败的重试、结果不可用的不再重试、已补写的跳过',
    targets: [target(1), target(2), target(3)],
    files: {
      '正文/sec-1.html': sec(1, ['fig-1']),
      '正文/sec-2.html': sec(2, ['fig-2']),
      '正文/sec-3.html': `${para('s3_p1', '前')}\n<!-- app:block -->\n<p id="fig-3_lead">已补写</p>\n\n${block(figure('fig-3', '图 3-1'))}`,
    },
    state: supplementing([job(1, [gap(1, 'fig-1', 20)]), job(2, [gap(2, 'fig-2', 20)]), job(3, [gap(3, 'fig-3', 20)])], {
      completed_section_ids: ['sec-3'],
      failures: { 'sec-1:fig-1': { reason: '模型服务暂时不可用', retry: true }, 'sec-2:fig-2': { reason: '补写 25 字，超过上限 20 字', retry: false } },
    }),
  },
  {
    name: '已提交时直接返回结果',
    targets: [target(1)],
    files: { '正文/sec-1.html': sec(1, ['fig-1']) },
    state: supplementing([job(1, [gap(1, 'fig-1', 20)])], { failed_gaps: [{ section_id: 'sec-1', number: '1.1', title: '第 1 节', figure_id: 'fig-1', reason: '补写未完成' }], submission: {} }),
  },
  {
    name: '没有分隔注释、图片表格、CRLF 与长 id',
    targets: [target(1), target(2), target(3), target(4)],
    files: {
      '正文/sec-1.html': `<p id="p1">前文</p>\n${figure('fig-1', '图 1-1')}`,
      '正文/sec-2.html': `${para('s2_p1', '前文')}\n${block(IMAGE_TEXT('tbl-2', 'fig-2'))}`,
      '正文/sec-3.html': `<!-- app:block -->\r\n<p id="p1">前文</p>\r\n<!-- app:block -->\r\n${figure('fig-3', '图 3-1')}\r\n`,
      '正文/sec-4.html': `${para('s4_p1', '前文')}\n${block(figure(`f${'y'.repeat(70)}`, '图 4-1'))}`,
    },
    state: supplementing([job(1, [gap(1, 'fig-1', 20)]), job(2, [gap(2, 'fig-2', 20)]), job(3, [gap(3, 'fig-3', 20)]), job(4, [gap(4, `f${'y'.repeat(70)}`, 20)])]),
  },
  { name: '不在补写阶段', targets: [target(1)], files: { '正文/sec-1.html': sec(1, ['fig-1']) }, state: { ...supplementing([]), status: 'rechecking' } },
];

async function withWorkspace(input, run) {
  const workspace = mkdtempSync(join(tmpdir(), 'content-layout-check-'));
  const write = (path, content) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content, 'utf8');
  };
  try {
    write('正文编排决策.json', JSON.stringify({ targets: input.targets, global_facts_requirements: '全局事实未明确的信息不写具体数值。' }));
    write('全局事实设定.md', '# 全局事实\n\n工期 180 天。');
    for (const [path, content] of Object.entries(input.files)) write(path, content);
    return await run(workspace, write);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

const readFiles = (workspace, input) => Object.fromEntries(input.targets.map((section) => [section.file, readFileSync(join(workspace, section.file), 'utf8')]));

// 桌面版 contentGenerationTask.cjs 的 onLayoutProgress 在 completed 时写的任务日志。
const completedLog = (state) => {
  const gaps = state.jobs.reduce((sum, item) => sum + item.gaps.length, 0);
  const supplement = gaps ? `格式补写：补写 ${gaps - state.failed_gaps.length} 处`
    + (state.failed_gaps.length ? `，${state.failed_gaps.length} 处未补写——${state.failed_gaps.map((item) => `${item.number} ${item.title} 图 ${item.figure_id || '未定位'} 前（${item.reason}）`).join('；')}` : '') + '。' : '';
  return supplement + (state.remaining_gaps.length
    ? `格式自检补写后仍有 ${state.remaining_gaps.length} 处明显留白，本轮不再补写：${state.remaining_gaps.map((item) => `第${item.page}页第${item.column}栏约${item.gap_cm}cm`).join('；')}`
    : gaps ? '复查未发现需要补写的明显页栏留白。' : '格式自检完成，未发现本次目标小节中需要补写的明显页栏留白。');
};

const createTool = (store, aiService, workspace) => tools.createContentGenerationLayoutTools(
  { aiService, signal: new AbortController().signal, layout: store },
  { Type: { Object: () => ({}) }, workspaceDir: workspace },
).find((entry) => entry.name === 'supplement-layout-sections');

const ITEM_CAPTION = /其后图片的图注：(.*)\n补写字数：(\d+)～(\d+) 字。$/s;

async function execute(input, initial, strategies) {
  return withWorkspace(input, async (workspace) => {
    let state = initial;
    const store = { get: () => state, save(next) { state = next; } };
    const calls = [];
    const counts = new Map();
    const reply = scripted(strategies, workspace);
    const aiService = {
      async chat({ logTitle, messages, output_token_limit: limit }) {
        const call = { logTitle, attempt: 1, messages: messages.map((message) => ({ ...message })), ...(limit ? { output_token_limit: limit } : {}) };
        calls.push(call);
        if (limit) {
          call.reply = '';
          return '';
        }
        const [, caption, minimum, maximum] = messages[2].content.match(ITEM_CAPTION);
        const key = `${logTitle}\n${messages[2].content}`;
        call.attempt = (counts.get(key) ?? 0) + 1;
        counts.set(key, call.attempt);
        try {
          call.reply = reply({ logTitle, caption, minimum: Number(minimum), maximum: Number(maximum), attempt: call.attempt });
        } catch (error) {
          call.error = { message: error.message, isAiRequestError: error.isAiRequestError === true };
          throw error;
        }
        return call.reply;
      },
    };
    const tool = createTool(store, aiService, workspace);
    let result = null;
    let error = null;
    try {
      result = JSON.parse((await tool.execute('call', {}, undefined)).content[0].text);
    } catch (thrown) {
      error = thrown.message;
    }
    // 提交通过后（桌面版 runContentGenerationAgent 中 submission 已有时保存为 rechecking），复查没有留白时完成的任务日志。
    const logs = state.submission ? [completedLog({ ...state, submission: null, status: 'completed', remaining_gaps: [] })] : [];
    return { calls, state, result, error, files: readFiles(workspace, input), logs };
  });
}

const data = { tool: null, locate: [], prompt: [], requests: [], runs: [], checks: [], logs: [] };
for (const item of locate) data.locate.push({ ...item, expected: (({ leadId, inserted, insertAt, preceding, caption }) => ({ leadId, inserted, insertAt, preceding, caption }))(tools.locateGap(item.html, item.gap) ?? {}), found: tools.locateGap(item.html, item.gap) !== null });

for (const item of runs) {
  const { strategies = {}, state, ...input } = item;
  data.runs.push({ ...input, strategies, initial: state, expected: await execute(input, state, strategies) });
}

// 单处补写的各种回复：桌面版 evaluate 的结论经追问消息取得（不可用：“上次输出不可用：原因。…”；备选与超限：反馈）。
const REPLIES = ['ok', 'min', 'short', 'long', 'html', 'empty', 'fenced', 'wrong-fence', 'multiline', 'amp', 'gt'];
for (const first of REPLIES) {
  const input = { targets: [target(1, first === 'ok' ? { chapter_path: '', content_plan: {} } : {})], files: { '正文/sec-1.html': sec(1, ['fig-1']) } };
  const expected = await execute(input, supplementing([job(1, [gap(1, 'fig-1', first === 'min' ? 7 : 24)])]), { '格式补写-1.1-第 1 节': [first, 'ok'] });
  data.requests.push({ name: first, ...input, initial: supplementing([job(1, [gap(1, 'fig-1', first === 'min' ? 7 : 24)])]), expected });
}

const toolEntry = createTool({ get: () => null }, null, tmpdir());
data.tool = { name: toolEntry.name, label: toolEntry.label, description: toolEntry.description, stage_tools: tools.LAYOUT_TOOLS, not_supplementing: null };
try {
  await toolEntry.execute('call', {}, undefined);
} catch (error) {
  data.tool.not_supplementing = error.message;
}
const two = supplementing([job(1, [gap(1, 'fig-1', 20), gap(1, 'fig-2', 30)]), job(2, [gap(2, 'fig-3', 40)])]);
data.prompt.push({ name: 'supplementing', state: two, expected: tools.buildLayoutPrompt(two) });
data.prompt.push({ name: 'submitted', state: { ...two, submission: {} }, expected: tools.buildLayoutPrompt({ ...two, submission: {} }) });

// ---- 完成时的任务日志 ----
const completedStates = [
  { name: '没有留白', state: { status: 'completed', jobs: [], completed_section_ids: [], failures: {}, failed_gaps: [], remaining_gaps: [] } },
  { name: '全部补写、复查没有留白', state: { ...two, status: 'completed', submission: null } },
  {
    name: '有未补写的位置与复查后仍有的留白',
    state: {
      ...two, status: 'completed', submission: null,
      failed_gaps: [{ section_id: 'sec-1', number: '1.1', title: '第 1 节', figure_id: 'fig-1', reason: '补写未完成' }, { section_id: 'sec-1', number: '1.1', title: '第 1 节', figure_id: '', reason: '未找到对应的图片块' }],
      remaining_gaps: [gap(1, 'fig-1', 20, { page: 3, column: 2, gap_cm: 4.5 }), gap(2, 'fig-3', 40, { page: 7, column: 0, gap_cm: 3.05 })],
    },
  },
  { name: '没有补写、复查后仍有留白', state: { status: 'completed', jobs: [], completed_section_ids: [], failures: {}, failed_gaps: [], remaining_gaps: [gap(1, 'fig-1', 20)] } },
];
for (const item of completedStates) data.logs.push({ ...item, expected: completedLog(item.state) });

// ---- runContentLayoutCheck 的状态变化（导出与测量换成替身） ----
const SOURCES = [
  { name: 'app_layout_0', section_id: 's1', file: '第一章.html', block_index: 12, figure_ids: ['fig-1'], text: '总体架构图', image: true },
  { name: 'app_layout_1', section_id: 's1', file: '第一章.html', block_index: 20, figure_ids: ['fig-2'], text: '部署图', image: true },
];
const checks = [
  { name: '单栏：有留白时进入补写', layout: 's1', twoColumn: false, sections: [{ section_id: 's0', file: '正文/s0.html', words: 10 }, { section_id: 's1', file: '正文/s1.html', words: 1200 }], initial: null },
  { name: '两栏：有留白时进入补写', layout: 's2', twoColumn: true, sections: [{ section_id: 's1', file: '正文/s1.html', words: 1200 }], initial: null },
  { name: '目标中没有留白的小节时完成', layout: 's1', twoColumn: false, sections: [{ section_id: 's2', file: '正文/s2.html', words: 5 }], initial: null },
  { name: '复查后完成并记下仍有的留白', layout: 's1', twoColumn: false, sections: [{ section_id: 's1', file: '正文/s1.html', words: 1200 }], initial: { ...supplementing([job(1, [gap(1, 'fig-1', 20)])]), status: 'rechecking', submission: null } },
  { name: '已在补写时不再检测', layout: 's1', twoColumn: false, sections: [{ section_id: 's1', file: '正文/s1.html', words: 1200 }], initial: supplementing([job(1, [gap(1, 'fig-1', 20)])]) },
];
for (const item of checks) {
  let state = item.initial;
  const exports = [];
  const exporter = {
    prepare: () => ({ export_format: { page: item.twoColumn ? { orientation: 'landscape', two_column: true } : { orientation: 'portrait', two_column: false } } }),
    async build(_snapshot, options) {
      exports.push({ layoutCheck: options.layoutCheck });
      return { buffer: Buffer.from('docx'), layoutSources: SOURCES };
    },
  };
  const final = await runContentLayoutCheck({
    exporter, snapshot: undefined, result: { sections: item.sections }, signal: new AbortController().signal,
    layout: { get: () => state, save(next) { state = next; } }, layoutDocument: async () => sampleLayout(item.layout),
  });
  data.checks.push({ name: item.name, layout: item.layout, twoColumn: item.twoColumn, sources: SOURCES, sections: item.sections, initial: item.initial, expected: { state: final, exports: exports.length } });
}

writeFileSync(casesFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
