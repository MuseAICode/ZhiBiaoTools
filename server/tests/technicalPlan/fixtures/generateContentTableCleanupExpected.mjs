// 生成 contentTableCleanupCases.json：去表格的输入与桌面版 client/electron/services/contentGenerationTableTools.cjs 的结果
// （cheerio 1.2.0，版本见 client/package-lock.json）。server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、随仓库提交
// （tests/technicalPlan/contentTableCleanup.test.ts 逐条核对）：
// - hasData：hasDataTables；scan：scanTables；numbers：numbersOf；prompt：buildTableCleanupPrompt；tool：工具的名称、标签与说明；
// - runs：在临时工作区写入正文编排决策.json 与各节 HTML，按 remove-section-tables 的 execute 执行 removeDataTables，模型换成按脚本
//   回复的替身：记下每次请求（日志标题、第几次、消息）与回复、最终的各节 HTML 与状态、工具结果与完成时的任务日志（桌面版
//   contentGenerationTask.cjs 的 onTableCleanupProgress 在 completed 时写的，按提交通过后的状态生成）；
// - submission：在临时工作区写入各节 HTML，readContentGenerationResult(requireNoDataTables) 报告的 table 问题（collectTableSubmissionIssues
//   未导出，经它取得）。
// 回复按脚本生成（scripted），文字与调用顺序无关：测试按日志标题与第几次调用取回同一回复。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateContentTableCleanupExpected.mjs。
// 桌面版模块引用的 electron 等与去表格无关的依赖换成桩（与 generateContentWordAdjustExpected.mjs 相同）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const { readContentGenerationResult } = require('../../../../client/electron/services/contentGenerationAgent.cjs');
const tables = require('../../../../client/electron/services/contentGenerationTableTools.cjs');
Module._load = original;

const casesFile = fileURLToPath(new URL('./contentTableCleanupCases.json', import.meta.url));

const TABLE = (id, rows) => `<table${id ? ` id="${id}"` : ''}><tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const T1 = TABLE('t1', [['参数', '数值'], ['工期', '180 天'], ['质保', '24 个月']]);
const T2 = TABLE('t2', [['人员', '人数'], ['项目经理', '1'], ['技术员', '12']]);
const NOID_A = TABLE('', [['设备', '台数'], ['挖掘机', '3']]);
const NOID_B = TABLE('', [['材料', '用量'], ['水泥', '1,200 吨']]);
const IMAGE_TABLE = '<table data-app-preset="imageText"><tbody><tr><td><figure id="f1"><img alt="图" data-app-asset-ref="图片/a.png"><template>提示</template></figure></td><td>说明 5 项</td></tr></tbody></table>';
const block = (html) => `<!-- app:block -->\n${html}`;
const para = (id, text) => block(`<p id="${id}">${text}</p>`);

// ---- hasData / scan / numbers ----
const hasData = [
  { name: '没有表格', html: para('p1', '文字') },
  { name: '只有图片表格', html: block(IMAGE_TABLE) },
  { name: '数据表格', html: `${para('p1', '文字')}\n${block(T1)}` },
  { name: 'template 中的数据表格', html: '<p>前<template><table><tr><td>1</td></tr></table></template></p>' },
  { name: '图片表格中嵌套数据表格', html: '<table data-app-preset="fourImages"><tr><td><table><tr><td>1</td></tr></table></td></tr></table>' },
  { name: '其他版式按数据表格', html: '<table data-app-preset="ImageText"><tr><td>1</td></tr></table>' },
  { name: '空', html: '' },
];
const longText = '前文'.repeat(200);
const scan = [
  { name: '顶层数据表格与前文', html: `${para('p1', '本节说明，见下表。')}\n${block(T1)}` },
  { name: '第一个元素是表格', html: `${block(T1)}\n${para('p1', '后文')}` },
  { name: '没有 id', html: `${para('p1', '前')}\n${block(NOID_A)}` },
  { name: '图片表格保留', html: `${para('p1', '前')}\n${block(IMAGE_TABLE)}` },
  { name: '图片表格中嵌套数据表格', html: block('<table data-app-preset="threeImages"><tr><td><table id="in"><tr><td>1</td></tr></table></td></tr></table>') },
  { name: '单元格内含图片', html: block('<table id="tf"><tr><td><figure><img alt="x"></figure></td><td>2</td></tr></table>') },
  { name: '单元格内的 img', html: block('<table id="ti"><tr><td><img alt="x"></td></tr></table>') },
  { name: '不在顶层', html: `${block('<div><table id="d"><tr><td>1</td></tr></table></div>')}\n${block('<ul><li>项<table><tr><td>2</td></tr></table></li></ul>')}` },
  { name: 'template 中的表格', html: block('<p id="p1">前<template><table><tr><td>提示</td></tr></table></template>后</p>') },
  { name: '前文较长与嵌套', html: `${block(`<ul id="u1"><li>甲<strong>乙</strong></li><li>${longText}</li></ul>`)}\n${block(T2)}` },
  { name: '前一个元素是表格', html: `${block(T1)}\n${block(T2)}` },
  { name: 'CRLF 与实体', html: `<!-- app:block -->\r\n<p id="p1">a&amp;b&nbsp;c</p>\r\n<!-- app:block -->\r\n<table id="t"><tr><td>x&lt;1</td></tr></table>\r\n` },
  { name: '大写标签与属性', html: '<P ID="p1">文</P><TABLE ID="T1"><TR><TD>1</TD></TR></TABLE>' },
  { name: '未闭合的表格', html: `${para('p1', '前')}\n<!-- app:block -->\n<table id="u"><tr><td>1` },
  { name: '表格中的段落被移出', html: '<table id="fp"><tr><td>1</td></tr><p>表外文字</p></table><p id="p2">后</p>' },
  { name: '标题与表头', html: block('<table id="th"><caption>表 1 主要参数</caption><thead><tr><th>项</th><th>值</th></tr></thead><tbody><tr><td>温度</td><td>22 ℃</td></tr></tbody></table>') },
  { name: '多个顶层表格与顶层文字', html: `前置文字${block(T1)}中间文字${block(NOID_A)}${block(IMAGE_TABLE)}` },
  { name: '空', html: '' },
];
const numbers = [
  { name: '相邻单元格不粘连', html: '<table><tr><td>10</td><td>20</td></tr></table>' },
  { name: '全角与千分位', html: '<p>１２．５％，1,234,567 元，12,34 与 1,2345，３，０００</p>' },
  { name: '小数、百分比与重复', html: '<p>3.14 与 3.14，95% 与 95，.5 与 5.</p>' },
  { name: '上下标与列表', html: '<ul><li>10<sup>3</sup></li><li>H<sub>2</sub>O</li></ul><p>1</p><p>2</p>' },
  { name: 'template 与注释', html: '<p>7<template>8</template><!-- 9 --></p>' },
  { name: '属性中的数字不计', html: '<p id="p100" title="200">300</p>' },
  { name: '实体与空白', html: '<p>&#49;0&nbsp;20\n30</p>' },
  { name: '没有数字', html: '<p>文字</p>' },
];

// ---- runs ----
const target = (n, extra = {}) => ({ id: `sec-${n}`, number: `1.${n}`, title: `第 ${n} 节`, file: `正文/sec-${n}.html`, ...extra });

// 按脚本回复：取原表的数值，按策略写出 HTML。策略按“日志标题#原表 id”（没有 id 时为本节第几个表格，从 0 起）或日志标题给出。
function scripted(strategies, workspace) {
  return ({ logTitle, source, order, attempt }) => {
    const values = tables.numbersOf(source);
    const tableId = (source.match(/^<table[^>]*\bid="([^"]*)"/i) ?? [])[1] || `${order}`;
    const strategy = strategies[`${logTitle}#${tableId}`] ?? strategies[logTitle] ?? 'ok';
    const steps = Array.isArray(strategy) ? strategy : [strategy];
    const step = steps[Math.min(attempt, steps.length) - 1];
    const sentence = (list) => `<p>原表各项：${list.join('、') || '无数值'}。</p>`;
    switch (step) {
      case 'ok': return sentence(values);
      case 'list': return `<p>原表包括以下各项：</p>\n<ul><li>${values.join('</li><li>')}</li></ul>`;
      case 'fenced': return `说明\n\`\`\`html\n${sentence(values)}\n\`\`\`\n后记`;
      case 'with-id': return `<p id="model_id" class="x">保留：${values.join('、')}</p><ol><li>其余</li></ol>`;
      case 'full-width': return `<p>${values.map((value) => value.replace(/[0-9.%]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0))).join('、')}</p>`;
      case 'missing': return sentence(values.slice(0, -1));
      case 'top-table': return `<table><tr><td>${values.join('</td><td>')}</td></tr></table>`;
      case 'div': return `<div>${values.join('、')}</div>`;
      case 'text-outside': return `前言${sentence(values)}`;
      case 'img': return `<p><img alt="x">${values.join('、')}</p>`;
      case 'unclosed': return `<p>${values.join('、')}<strong>加粗</p>`;
      case 'empty': return '<!-- 没有内容 -->';
      case 'markdown': return `## 标题\n\n${values.join('、')}`;
      case 'two-fences': return '```html\n<p>1</p>\n```\n```html\n<p>2</p>\n```';
      case 'ai-error': {
        const error = new Error('模型服务暂时不可用');
        error.isAiRequestError = true;
        throw error;
      }
      case 'mutate': {
        const file = join(workspace, `正文/sec-${logTitle.split('-')[1].split('.')[1]}.html`);
        writeFileSync(file, readFileSync(file, 'utf8').replace('<td>', '<td>改动'), 'utf8');
        return sentence(values);
      }
      default: throw new Error(`unknown strategy ${step}`);
    }
  };
}

const runs = [
  { name: '一节一表一次通过', targets: [target(1)], files: { '正文/sec-1.html': `${para('s1_p1', '本节说明，见下表。')}\n${block(T1)}\n${para('s1_p2', '后文')}` } },
  {
    name: '同节两个没有 id 的表格、其中一个追问',
    targets: [target(1)],
    files: { '正文/sec-1.html': `${para('s1_p1', '前')}\n${block(NOID_A)}\n${para('s1_p2', '中')}\n${block(NOID_B)}` },
    strategies: { '去表格-1.1-第 1 节#0': ['missing', 'list'] },
  },
  {
    name: '图片表格、含图片与不在顶层的表格',
    targets: [target(1), target(2), target(3)],
    files: {
      '正文/sec-1.html': `${para('s1_p1', '前')}\n${block(IMAGE_TABLE)}`,
      '正文/sec-2.html': `${block('<table id="tf"><tr><td><figure><img alt="x"></figure></td><td>2</td></tr></table>')}\n${block(T2)}`,
      '正文/sec-3.html': `${block('<div><table id="d"><tr><td>1</td></tr></table></div>')}`,
    },
  },
  { name: '缺少数值后追问通过', targets: [target(1)], files: { '正文/sec-1.html': block(T1) }, strategies: { '去表格-1.1-第 1 节': ['missing', 'fenced'] } },
  { name: '两次都缺少数值', targets: [target(1)], files: { '正文/sec-1.html': block(T1) }, strategies: { '去表格-1.1-第 1 节': ['missing', 'missing'] } },
  {
    name: '不可用的输出',
    targets: [target(1), target(2), target(3), target(4), target(5)],
    files: {
      '正文/sec-1.html': block(T1),
      '正文/sec-2.html': block(T2),
      '正文/sec-3.html': block(TABLE('t3', [['a', '1']])),
      '正文/sec-4.html': block(TABLE('t4', [['b', '2']])),
      '正文/sec-5.html': block(TABLE('t5', [['c', '3']])),
    },
    strategies: {
      '去表格-1.1-第 1 节': ['top-table', 'div'],
      '去表格-1.2-第 2 节': ['text-outside', 'img'],
      '去表格-1.3-第 3 节': ['unclosed', 'markdown'],
      '去表格-1.4-第 4 节': ['empty', 'two-fences'],
      '去表格-1.5-第 5 节': ['two-fences', 'full-width'],
    },
  },
  { name: '服务端失败', targets: [target(1), target(2)], files: { '正文/sec-1.html': block(T1), '正文/sec-2.html': block(T2) }, strategies: { '去表格-1.2-第 2 节': 'ai-error' } },
  { name: '原表在转换期间变化', targets: [target(1)], files: { '正文/sec-1.html': `${block(T1)}\n${block(T2)}` }, strategies: { '去表格-1.1-第 1 节#t1': 'mutate' } },
  {
    name: '继续：服务端失败的重试、结果不可用的不再重试',
    targets: [target(1), target(2), target(3)],
    files: { '正文/sec-1.html': block(T1), '正文/sec-2.html': block(T2), '正文/sec-3.html': para('s3_p1', '已转换') },
    initial: {
      status: 'running', section_ids: ['sec-3', 'sec-1'], completed_section_ids: ['sec-3'], remaining_section_ids: [], remaining: [],
      failures: { 'sec-1:t1': { section_id: 'sec-1', reason: '模型服务暂时不可用', retry: true }, 'sec-2:t2': { section_id: 'sec-2', reason: '转换后缺少原表数值 12', retry: false } },
      submission: null,
    },
  },
  {
    name: '已提交时直接返回结果',
    targets: [target(1)],
    files: { '正文/sec-1.html': block(T1) },
    initial: { status: 'running', section_ids: ['sec-1'], completed_section_ids: [], remaining_section_ids: ['sec-1'], remaining: [{ section_id: 'sec-1', number: '1.1', title: '第 1 节', reason: '转换未完成' }], failures: {}, submission: {} },
  },
  {
    name: '新块 id 与已有 id 冲突',
    targets: [target(1, { number: '2.3（附）' }), target(2, { number: 'A.1' })],
    files: {
      '正文/sec-1.html': `${para('t1_c1', '已有')}\n${block(T1)}\n${para('t1_c2_2', '已有')}\n${block('<p id="t1_c2">已有</p>')}`,
      '正文/sec-2.html': `${block(NOID_A)}\n${block('<p id="A_1_tbl_c1">已有</p><template><p id="A_1_tbl_c2">模板中</p></template>')}`,
    },
    strategies: { '去表格-2.3（附）-第 1 节': 'with-id', '去表格-A.1-第 2 节': 'list' },
  },
  { name: 'CRLF 的小节', targets: [target(1)], files: { '正文/sec-1.html': `<!-- app:block -->\r\n<p id="p1">前文</p>\r\n<!-- app:block -->\r\n${T1}\r\n<!-- app:block -->\r\n<p id="p2">后文</p>\r\n` } },
  { name: '没有数据表格', targets: [target(1), target(2)], files: { '正文/sec-1.html': para('s1_p1', '文'), '正文/sec-2.html': block(IMAGE_TABLE) } },
  { name: '长 id 前缀截断', targets: [target(1)], files: { '正文/sec-1.html': block(TABLE(`t${'x'.repeat(60)}`, [['a', '1']])) }, strategies: { '去表格-1.1-第 1 节': 'list' } },
];

async function withWorkspace(input, run) {
  const workspace = mkdtempSync(join(tmpdir(), 'content-table-cleanup-'));
  const write = (path, content) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content, 'utf8');
  };
  try {
    write('正文编排决策.json', JSON.stringify({ targets: input.targets }));
    for (const [path, content] of Object.entries(input.files)) write(path, content);
    return await run(workspace, write);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

const readFiles = (workspace, input) => Object.fromEntries(input.targets.map((section) => {
  try {
    return [section.file, readFileSync(join(workspace, section.file), 'utf8')];
  } catch {
    return [section.file, null];
  }
}));

const completedLog = (state) => state.remaining.length
  ? `去表格结束：转换 ${state.completed_section_ids.length} 节，${state.remaining.length} 节保留表格——${state.remaining.map((item) => `${item.number} ${item.title}（${item.reason}）`).join('；')}。`
  : `去表格完成，已处理 ${state.completed_section_ids.length} 个小节，图片表格保留。`;

const createTool = (store, aiService, workspace) => tables.createContentGenerationTableTools(
  { aiService, signal: new AbortController().signal, tableCleanup: store },
  { Type: { Object: () => ({}) }, workspaceDir: workspace },
).find((entry) => entry.name === 'remove-section-tables');

const data = { tool: null, hasData: [], scan: [], numbers: [], prompt: [], runs: [], submission: [] };
for (const item of hasData) data.hasData.push({ ...item, expected: tables.hasDataTables(item.html) });
for (const item of scan) data.scan.push({ ...item, expected: tables.scanTables(item.html) });
for (const item of numbers) data.numbers.push({ ...item, expected: tables.numbersOf(item.html) });

for (const item of runs) {
  const { strategies = {}, initial, ...input } = item;
  const expected = await withWorkspace(input, async (workspace) => {
    let state = initial ?? { status: 'running', section_ids: [], completed_section_ids: [], remaining_section_ids: [], remaining: [], failures: {}, submission: null };
    const store = { get: () => state, save(next) { state = next; } };
    const calls = [];
    const counts = new Map();
    const reply = scripted(strategies, workspace);
    // 同一小节的各表格（日志标题相同）按原表源码区分；第几个表格按首次请求的顺序（各表格的首次请求按目录与文档顺序发出）。
    const tableOrder = new Map();
    const aiService = {
      async chat({ logTitle, messages }) {
        const item = messages[1].content;
        const source = item.slice(item.indexOf('待转换的表格：\n') + '待转换的表格：\n'.length);
        const key = `${logTitle}\n${source}`;
        if (!tableOrder.has(key)) tableOrder.set(key, [...tableOrder.keys()].filter((entry) => entry.startsWith(`${logTitle}\n`)).length);
        const attempt = (counts.get(key) ?? 0) + 1;
        counts.set(key, attempt);
        const call = { logTitle, attempt, messages: messages.map((message) => ({ ...message })) };
        calls.push(call);
        try {
          call.reply = reply({ logTitle, source, order: tableOrder.get(key), attempt });
        } catch (error) {
          call.error = { message: error.message, isAiRequestError: error.isAiRequestError === true };
          throw error;
        }
        return call.reply;
      },
    };
    const tool = createTool(store, aiService, workspace);
    const result = await tool.execute('call', {}, undefined);
    const submitted = state;
    // 提交通过后（桌面版 runContentGenerationAgent 中 submission 已有时保存为 completed）的任务日志。
    const completed = state.submission ? { ...state, submission: null, status: 'completed' } : state;
    return {
      initial: initial ?? null,
      calls,
      state: submitted,
      result: JSON.parse(result.content[0].text),
      files: readFiles(workspace, input),
      logs: completed.status === 'completed' ? [completedLog(completed)] : [],
    };
  });
  data.runs.push({ ...input, strategies, ...(initial ? { initial } : {}), expected });
}

const toolEntry = createTool({ get: () => null }, null, tmpdir());
data.tool = { name: toolEntry.name, label: toolEntry.label, description: toolEntry.description, stage_tools: tables.TABLE_CLEANUP_TOOLS };
const running = { status: 'running', section_ids: [], completed_section_ids: [], remaining_section_ids: [], remaining: [], failures: {}, submission: null };
data.prompt.push({ name: 'running', state: running, expected: tables.buildTableCleanupPrompt(running) });
data.prompt.push({ name: 'submitted', state: { ...running, submission: {} }, expected: tables.buildTableCleanupPrompt({ ...running, submission: {} }) });
data.prompt.push({ name: 'completed', state: { ...running, status: 'completed' }, expected: tables.buildTableCleanupPrompt({ ...running, status: 'completed' }) });

// ---- submission ----
const submission = [
  {
    name: '残留数据表格与已接受的小节',
    targets: [target(1), target(2), target(3), target(4), target(5)],
    files: {
      '正文/sec-1.html': `${para('s1_p1', '文字十个字以上的正文')}\n${block(T1)}`,
      '正文/sec-2.html': `${para('s2_p1', '文字')}\n${block(T2)}`,
      '正文/sec-3.html': `${para('s3_p1', '文字')}\n${block(IMAGE_TABLE)}`,
      '正文/sec-4.html': para('s4_p1', '只有段落'),
    },
    accepted: ['sec-2'],
  },
  { name: '没有接受的小节', targets: [target(1)], files: { '正文/sec-1.html': `${para('s1_p1', '文字')}\n${block('<p>a<template><table><tr><td>1</td></tr></table></template></p>')}` }, accepted: [] },
];
for (const item of submission) {
  const expected = await withWorkspace(item, (workspace) => {
    try {
      readContentGenerationResult(workspace, { requireNoDataTables: true, acceptedTableSectionIds: item.accepted });
      return [];
    } catch (error) {
      if (!error.issues) throw error;
      return error.issues.filter((issue) => issue.type === 'table');
    }
  });
  data.submission.push({ ...item, expected });
}

writeFileSync(casesFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
