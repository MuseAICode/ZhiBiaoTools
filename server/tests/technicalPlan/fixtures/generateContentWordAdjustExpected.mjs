// 生成 contentWordAdjustCases.json：字数校正的输入与桌面版 client/electron/services/contentGenerationWordTools.cjs 的结果
// （cheerio 1.2.0，版本见 client/package-lock.json）。server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、随仓库提交
// （tests/technicalPlan/contentWordAdjust.test.ts 逐条核对）：
// - protect：protectBlocks 的 text 与 blocks；restore：restoreBlocks 的结果或错误说明；
// - plan：在临时工作区写入正文编排决策.json 与各节 HTML，planWordAdjustment 的结果；prompt：buildWordAdjustPrompt；
// - runs：在临时工作区执行 adjustContentWordCount（validateHtml 与桌面版正文工具相同：assertHtmlStructure(checkSectionHtml(html))），
//   模型换成按脚本回复的替身：记下每次请求（日志标题、消息、是否预热）与回复、最终的各节 HTML 与状态、
//   工具结果（wordAdjustResult 未导出，按 adjust-word-count 的 execute 取得）与完成时的任务日志（桌面版 onWordAdjustProgress）。
// 回复按脚本生成（scripted），文字与调用顺序无关：测试按日志标题与第几次调用取回同一回复。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateContentWordAdjustExpected.mjs。
// 桌面版模块引用的 electron 等与字数校正无关的依赖换成桩（与 generateContentWordCountExpected.mjs 相同）。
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
const { checkSectionHtml } = require('../../../../client/electron/services/contentGenerationAgent.cjs');
const { assertHtmlStructure } = require('../../../../client/electron/utils/htmlStructure.cjs');
const words = require('../../../../client/electron/services/contentGenerationWordTools.cjs');
Module._load = original;

const casesFile = fileURLToPath(new URL('./contentWordAdjustCases.json', import.meta.url));

const chars = (n, char = '字') => char.repeat(n);
const para = (id, n, char) => `<!-- app:block -->\n<p id="${id}">${chars(n, char)}</p>`;
const FIGURE = '<!-- app:block -->\n<figure id="s_f1" data-app-generation="aiImage" data-app-size="wide"><img alt="示意图" data-app-asset-ref="图片/a.png"><template>示意图的提示词很长很长</template><figcaption>图 1 示意图</figcaption></figure>';
const TABLE = '<!-- app:block -->\n<table id="s_t1"><tbody><tr><td>参数一</td><td>100</td></tr><tr><td>参数二</td><td>200</td></tr></tbody></table>';

// ---- protect / restore ----
const protect = [
  { name: '只有段落', html: `${para('p1', 3)}\n${para('p2', 2)}` },
  { name: '顶层 figure 与 table', html: `${para('p1', 3)}\n${FIGURE}\n${TABLE}\n${para('p2', 2)}` },
  { name: '段落中的 img', html: '<!-- app:block -->\n<p id="p1">文字<img src="x.png" alt="a">后文</p>\n<!-- app:block -->\n<p id="p2">其他</p>' },
  { name: '列表中的表格', html: '<ul id="u1"><li>项<table><tr><td>1</td></tr></table></li></ul><ol id="o1"><li>二</li></ol>' },
  { name: 'template 中的表格', html: '<p id="p1">前<template><table><tr><td>提示</td></tr></table></template>后</p>' },
  { name: '图片表格', html: '<table data-app-preset="imageText"><tr><td><figure><img data-app-asset-ref="图片/b.png"><template>提示</template></figure></td><td>说明</td></tr></table>' },
  { name: 'CRLF 与实体', html: '<!-- app:block -->\r\n<p id="p1">a&amp;b&nbsp;c &lt;d&gt; “引号”</p>\r\n<!-- app:block -->\r\n<table id="t"><tr><td>x</td></tr></table>\r\n' },
  { name: '顶层文字与注释', html: '前置文字<!-- 普通注释 --><p>段</p>尾<figure><img src="a"></figure>' },
  { name: '属性的引号与重复', html: '<p id=\'p1\' class="a" class="b" data-x=\'say "hi"\'>文</p><table id=t1 border><tr><td title="a&quot;b">v</td></tr></table>' },
  { name: '未闭合与嵌套', html: '<p id="p1">一<p id="p2">二<div><figure><img></figure></div><span>三' },
  { name: 'svg 属性', html: '<p><svg><use xlink:href="#a" href="#b"></use></svg></p><table><tr><td><svg><image xlink:href="x.png"/></svg></td></tr></table>' },
  { name: '空', html: '' },
  { name: '已有占位注释', html: '<!-- app:keep-1 --><p>文</p><table><tr><td>1</td></tr></table>' },
];
const restore = [
  { name: '按顺序', text: 'a<!-- app:keep-1 -->b<!--app:keep-2-->c', blocks: ['<table>1</table>', '<figure>2</figure>'] },
  { name: '空白不同', text: '<!--   app:keep-1\n-->', blocks: ['<table>1</table>'] },
  { name: '缺少', text: 'a<!-- app:keep-1 -->', blocks: ['X', 'Y'] },
  { name: '顺序颠倒', text: '<!-- app:keep-2 --><!-- app:keep-1 -->', blocks: ['X', 'Y'] },
  { name: '重复', text: '<!-- app:keep-1 --><!-- app:keep-1 -->', blocks: ['X'] },
  { name: '多出', text: '<!-- app:keep-1 -->', blocks: [] },
  { name: '没有占位', text: '<p>a</p>', blocks: [] },
  { name: '编号前导零', text: '<!-- app:keep-01 -->', blocks: ['X'] },
  { name: '块中有替换符', text: '<!-- app:keep-1 -->', blocks: ['$& $1 $$'] },
];

// ---- plan / runs 的工作区 ----
const target = (n, targetWords, extra = {}) => ({
  id: `sec-${n}`,
  number: `1.${n}`,
  title: `第 ${n} 节`,
  file: `正文/sec-${n}.html`,
  chapter_path: `技术方案 > 第 ${n} 节`,
  content_plan: { writing_focus: `第 ${n} 节的写作重点`, target_words: targetWords },
  ...extra,
});
const control = (minimumWords, maximumWords, checkTotalWords = true) => ({ minimumWords, maximumWords, checkTotalWords });
const html = (n, count, ...extra) => [para(`s${n}_p1`, count), ...extra].join('\n');

const plan = [
  { name: '缩写：先拉回偏离目标的小节', targets: [target(1, 500), target(2, 500)], word_control: control(0, 1000), files: { '正文/sec-1.html': html(1, 800), '正文/sec-2.html': html(2, 600) } },
  { name: '扩写：上下限都有时落点不超过区间一半', targets: [target(1, 1000), target(2, 300)], word_control: control(1000, 1030), files: { '正文/sec-1.html': html(1, 400), '正文/sec-2.html': html(2, 300) } },
  { name: '在范围内', targets: [target(1, 500)], word_control: control(100, 1000), files: { '正文/sec-1.html': html(1, 500) } },
  { name: '不检查总字数', targets: [target(1, 500)], word_control: control(0, 100, false), files: { '正文/sec-1.html': html(1, 500) } },
  { name: '有缺失的小节', targets: [target(1, 500), target(2, 500)], word_control: control(0, 100), files: { '正文/sec-1.html': html(1, 500) } },
  { name: '空白的小节', targets: [target(1, 500), target(2, 500)], word_control: control(0, 100), files: { '正文/sec-1.html': html(1, 500), '正文/sec-2.html': '<!-- app:block -->\n<p id="x"> </p>' } },
  { name: '调整量太小', targets: [target(1, 0)], word_control: control(0, 990), files: { '正文/sec-1.html': html(1, 1000) } },
  { name: '可改文字太少', targets: [target(1, 0)], word_control: control(0, 100), files: { '正文/sec-1.html': html(1, 200, TABLE) } },
  { name: '图片与表格不计入可改文字', targets: [target(1, 600), target(2, 0)], word_control: control(0, 1200), files: { '正文/sec-1.html': html(1, 900, FIGURE, TABLE), '正文/sec-2.html': html(2, 700) } },
  { name: '没有目标字数时按可改文字分配', targets: [target(1, 0), target(2, 0), target(3, 0)], word_control: control(3000, 0), files: { '正文/sec-1.html': html(1, 800), '正文/sec-2.html': html(2, 1200), '正文/sec-3.html': html(3, 500) } },
  { name: '偏差相同时按目录顺序', targets: [target(1, 400), target(2, 400), target(3, 400)], word_control: control(0, 1500), files: { '正文/sec-1.html': html(1, 600), '正文/sec-2.html': html(2, 600), '正文/sec-3.html': html(3, 600) } },
  { name: '没有 content_plan', targets: [{ ...target(1, 0), content_plan: undefined }, target(2, 100)], word_control: control(0, 500), files: { '正文/sec-1.html': html(1, 600), '正文/sec-2.html': html(2, 600) } },
  { name: '扩写：低于下限且只设下限', targets: [target(1, 0)], word_control: control(1000, 0), files: { '正文/sec-1.html': html(1, 700) } },
  { name: 'CRLF 与配图提示词', targets: [target(1, 100)], word_control: control(0, 300), files: { '正文/sec-1.html': `${html(1, 500)}\r\n${FIGURE.replace(/\n/g, '\r\n')}` } },
];

// 按脚本回复：取本节请求中的目标与占位，按策略写出 HTML。
function scripted(strategies) {
  return ({ messages, attempt }) => {
    const item = messages[2].content;
    const section = item.match(/^本节：(\S+) /)[1];
    const goal = Number(item.match(/目标约 (\d+) 字/)[1]);
    const current = Number(item.match(/本节文字当前 (\d+) 字/)[1]);
    const keeps = [...item.slice(item.indexOf('本节当前 HTML：')).matchAll(/<!--\s*app:keep-(\d+)\s*-->/g)].map((match) => `<!-- app:block -->\n<!-- app:keep-${match[1]} -->`);
    const id = `s${section.split('.')[1]}`;
    const write = (count, extra = keeps) => [para(`${id}_p1`, count), ...extra].join('\n');
    const strategy = strategies[section] ?? 'exact';
    const steps = Array.isArray(strategy) ? strategy : [strategy];
    const step = steps[Math.min(attempt, steps.length) - 1];
    switch (step) {
      case 'exact': return write(goal);
      case 'fenced': return `说明文字\n\`\`\`html\n${write(goal)}\n\`\`\`\n后记`;
      case 'wrong-direction': return write(current);
      case 'far': return write(Math.round(goal + (current - goal) * 0.6));
      case 'farther': return write(Math.round(goal + (current - goal) * 0.8));
      case 'half': return write(Math.round((goal + current) / 2));
      case 'drop-keep': return write(goal, keeps.slice(1));
      case 'swap-keep': return write(goal, [...keeps].reverse());
      case 'add-img': return `${write(goal)}\n<!-- app:block -->\n<figure id="${id}_new" data-app-size="wide"><img alt="新"><template>新图</template></figure>`;
      case 'markdown': return `## 标题\n\n${chars(goal)}`;
      case 'unclosed': return `<!-- app:block -->\n<p id="${id}_p1">${chars(goal)}<strong>加粗</p>`;
      case 'ai-error': {
        const error = new Error('模型服务暂时不可用');
        error.isAiRequestError = true;
        throw error;
      }
      default: throw new Error(`unknown strategy ${step}`);
    }
  };
}

const runs = [
  { name: '缩写一次通过', targets: [target(1, 500), target(2, 500)], word_control: control(0, 1000), files: { '正文/sec-1.html': html(1, 800), '正文/sec-2.html': html(2, 600) }, strategies: { '1.2': 'fenced' } },
  { name: '扩写：方向不对时追问', targets: [target(1, 1000)], word_control: control(1000, 0), files: { '正文/sec-1.html': html(1, 700) }, strategies: { '1.1': ['wrong-direction', 'exact'] } },
  { name: '两次都偏差过大时取较近的', targets: [target(1, 300)], word_control: control(0, 500), files: { '正文/sec-1.html': html(1, 1000) }, strategies: { '1.1': ['farther', 'far'] } },
  { name: '两次都不可用时保留原文', targets: [target(1, 300), target(2, 300)], word_control: control(0, 900), files: { '正文/sec-1.html': html(1, 700), '正文/sec-2.html': html(2, 700) }, strategies: { '1.1': ['markdown', 'unclosed'] } },
  { name: '服务端失败时下次重试', targets: [target(1, 300), target(2, 300)], word_control: control(0, 900), files: { '正文/sec-1.html': html(1, 700), '正文/sec-2.html': html(2, 700) }, strategies: { '1.2': 'ai-error' } },
  { name: '图片与表格的占位', targets: [target(1, 500)], word_control: control(0, 600), files: { '正文/sec-1.html': html(1, 1000, FIGURE, TABLE) }, strategies: { '1.1': ['drop-keep', 'exact'] } },
  { name: '占位顺序颠倒与新增图片', targets: [target(1, 500), target(2, 500)], word_control: control(0, 1200), files: { '正文/sec-1.html': html(1, 1000, FIGURE, TABLE), '正文/sec-2.html': html(2, 900, FIGURE) }, strategies: { '1.1': ['swap-keep', 'swap-keep'], '1.2': ['add-img', 'add-img'] } },
  { name: '第二轮', targets: [target(1, 0), target(2, 0)], word_control: control(0, 1000), files: { '正文/sec-1.html': html(1, 1200), '正文/sec-2.html': html(2, 1200) }, strategies: { '1.1': 'half', '1.2': 'half' } },
  { name: '没有推进时不再分配', targets: [target(1, 0)], word_control: control(0, 500), files: { '正文/sec-1.html': html(1, 1000) }, strategies: { '1.1': ['markdown', 'markdown'] } },
  { name: '写回后、记录前中断', targets: [target(1, 500), target(2, 500)], word_control: control(0, 1000), files: { '正文/sec-1.html': html(1, 800), '正文/sec-2.html': html(2, 600) }, interrupted: { '正文/sec-1.html': html(1, 520) } },
  { name: '已完成的状态', targets: [target(1, 500)], word_control: control(0, 600), files: { '正文/sec-1.html': html(1, 800) }, completed: true },
];

async function withWorkspace(input, run) {
  const workspace = mkdtempSync(join(tmpdir(), 'content-word-adjust-'));
  const write = (path, content) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content, 'utf8');
  };
  try {
    write('正文编排决策.json', JSON.stringify({ targets: input.targets, word_control: input.word_control, global_facts_requirements: '事实缺失时写“按招标文件要求执行”。', user_requirement: input.user_requirement ?? '' }));
    write('项目概述.md', '# 项目概述\n\n某市政道路工程。');
    write('全局事实设定.md', '# 全局事实\n\n工期 180 日历天。');
    for (const [path, content] of Object.entries(input.files)) write(path, content);
    return await run(workspace, write);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

const data = { tool: null, protect: [], restore: [], plan: [], prompt: [], runs: [] };
for (const item of protect) data.protect.push({ ...item, expected: words.protectBlocks(item.html) });
for (const item of restore) {
  let expected;
  try {
    expected = { html: words.restoreBlocks(item.text, item.blocks) };
  } catch (error) {
    expected = { error: error.message };
  }
  data.restore.push({ ...item, expected });
}
for (const item of plan) data.plan.push({ ...item, expected: await withWorkspace(item, (workspace) => words.planWordAdjustment(workspace)) });

const readFiles = (workspace, input) => Object.fromEntries(input.targets.map((section) => {
  try {
    return [section.file, readFileSync(join(workspace, section.file), 'utf8')];
  } catch {
    return [section.file, null];
  }
}));

for (const item of runs) {
  const { strategies = {}, interrupted, completed, ...input } = item;
  const expected = await withWorkspace(input, async (workspace, write) => {
    const plan = words.planWordAdjustment(workspace);
    let state = words.createWordAdjustState(plan);
    const initial = state;
    if (completed) state = { ...state, status: 'completed', final_words: 800, in_range: false, history: [{ round: 1, before_words: 800, after_words: 800, success: 0, failed: 0 }] };
    for (const [path, content] of Object.entries(interrupted ?? {})) write(path, content);
    const store = { get: () => state, save(next) { state = next; } };
    const calls = [];
    const counts = new Map();
    const reply = scripted(strategies);
    const aiService = {
      async chat({ logTitle, messages, output_token_limit: outputTokenLimit }) {
        if (outputTokenLimit === 1) {
          calls.push({ logTitle, warmup: true, messages });
          return '';
        }
        const attempt = (counts.get(logTitle) ?? 0) + 1;
        counts.set(logTitle, attempt);
        const call = { logTitle, attempt, messages: messages.map((message) => ({ ...message })) };
        calls.push(call);
        try {
          call.reply = reply({ messages, attempt });
        } catch (error) {
          call.error = { message: error.message, isAiRequestError: error.isAiRequestError === true };
          throw error;
        }
        return call.reply;
      },
    };
    const logs = [];
    const tools = words.createContentGenerationWordTools(
      { aiService, signal: new AbortController().signal, activity: { pending: 0 }, wordAdjust: store, validateHtml: (html) => assertHtmlStructure(checkSectionHtml(html)) },
      { Type: { Object: () => ({}) }, workspaceDir: workspace, setActiveTools: () => {} },
    );
    const tool = tools.find((entry) => entry.name === words.WORD_ADJUST_TOOL);
    const result = await tool.execute('call', {}, undefined);
    if (state.status === 'completed') {
      const failures = Object.values(state.failures);
      logs.push(`字数校正：${state.initial_words} → ${state.final_words} 字（要求 ${state.minimum_words || '不限'}～${state.maximum_words || '不限'}），改写 ${state.rewritten_section_ids.length} 节`
        + (failures.length ? `，失败 ${failures.length} 节——${failures.map((entry) => `${entry.number} ${entry.title}（${entry.reason}）`).join('；')}` : '')
        + (state.in_range ? '。' : '；仍未达标，保留字数偏差。'));
    }
    return {
      plan,
      initial,
      prompt: words.buildWordAdjustPrompt(initial),
      calls,
      state,
      result: JSON.parse(result.content[0].text),
      files: readFiles(workspace, input),
      logs,
    };
  });
  data.runs.push({ ...input, strategies, ...(interrupted ? { interrupted } : {}), ...(completed ? { completed } : {}), expected });
}
const [toolEntry] = words.createContentGenerationWordTools({ wordAdjust: { get: () => null } }, { Type: { Object: () => ({}) }, workspaceDir: tmpdir() })
  .filter((entry) => entry.name === words.WORD_ADJUST_TOOL);
data.tool = { name: toolEntry.name, label: toolEntry.label, description: toolEntry.description, stage_tools: words.WORD_ADJUST_TOOLS };
const completedState = data.runs.find((run) => run.completed).expected.state;
data.prompt.push({ name: 'running', state: data.runs[0].expected.initial, expected: words.buildWordAdjustPrompt(data.runs[0].expected.initial) });
data.prompt.push({ name: 'completed', state: completedState, expected: words.buildWordAdjustPrompt(completedState) });
writeFileSync(casesFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
