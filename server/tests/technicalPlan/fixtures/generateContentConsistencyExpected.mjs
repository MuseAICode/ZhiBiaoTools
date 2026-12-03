// 生成 contentConsistencyCases.json：一致性审计的输入与桌面版 client/electron/services/contentGenerationConsistencyTools.cjs 的结果
// （cheerio 1.2.0，版本见 client/package-lock.json）。server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、随仓库提交
// （tests/technicalPlan/contentConsistency.test.ts 逐条核对）：
// - auditText：sectionAuditText；prompt：buildConsistencyPrompt；tools：阶段工具清单与四个工具的名称、标签与说明；
// - extract：在临时工作区写入 正文编排决策.json、正文完整目录.json、全局事实设定.md、各节 HTML 与已有台账，执行 extractConsistencyLedger，
//   模型换成按脚本回复的替身（requestJson 对脚本给出的 JSON 执行请求中的 normalizer 与 validator，不做 JSON 修复）：记下每次请求、
//   返回的台账、写出的台账 JSON 与 Markdown；
// - search / recheck / repair：在临时工作区中执行 search-sections、recheck-sections、repair-sections 的 execute；repair-sections 的
//   editContentSections 换成按脚本写回各节的替身（记下收到的任务与要求），记下各次保存的审计状态、程序清单与交给模型的结果；
// - submission：collectConsistencySubmissionIssues；completedLog：审计完成时的任务日志（桌面版 contentGenerationTask.cjs 的
//   onConsistencyProgress 在 completed 时写的，未导出，这里按同样的写法生成）。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateContentConsistencyExpected.mjs。
// 桌面版模块引用的 electron 等与审计无关的依赖换成桩（与 generateContentTableCleanupExpected.mjs 相同）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
// repair-sections 的子会话换成替身：按当前运行的脚本写回各节。
let editSections = async () => {
  throw new Error('editContentSections 未设置');
};
const original = Module._load;
Module._load = function load(request, parent, isMain) {
  if (STUBBED.has(request)) return stub;
  const loaded = original.call(this, request, parent, isMain);
  if (request === './contentGenerationEditTools.cjs' && parent?.filename?.endsWith('contentGenerationConsistencyTools.cjs')) {
    return { ...loaded, editContentSections: (options) => editSections(options) };
  }
  return loaded;
};
const consistency = require('../../../../client/electron/services/contentGenerationConsistencyTools.cjs');
Module._load = original;

const casesFile = fileURLToPath(new URL('./contentConsistencyCases.json', import.meta.url));

const block = (html) => `<!-- app:block -->\n${html}`;
const para = (id, text) => block(`<p id="${id}">${text}</p>`);
const target = (n, extra = {}) => ({ id: `sec-${n}`, number: `1.${n}`, title: `第 ${n} 节`, file: `正文/sec-${n}.html`, ...extra });
const done = (n, extra = {}) => ({ id: `ref-${n}`, number: `2.${n}`, title: `已完成 ${n}`, file: `正文/ref-${n}.html`, ...extra });
const outlineOf = (ids) => [{ id: 'root', children: ids.map((id) => ({ id })) }];

// ---- auditText ----
const auditText = [
  { name: '段落与没有 id 的块', html: `${para('p1', '服务期 一年。')}\n<!-- app:block -->\n<p>没有 id</p>\n<p></p>\n<p id="p4">  多个   空白\n换行 </p>` },
  { name: '上下标', html: '<p id="s">10<sup>3</sup> 与 H<sub>2</sub>O，x<sup>n+1</sup>，y<sup>-2</sup>，z<sup>1.5</sup>，空<sup> </sup>，a<sub>i,j</sub></p>' },
  { name: '上下标中的尖括号与嵌套', html: '<p id="s">a<sup>x&lt;y</sup> b<sub>2<sup>3</sup></sub> c<sup>1<sup>2</sup></sup></p>' },
  { name: '换行', html: '<p id="b">第一行<br>第二行<br/>第三行</p>' },
  { name: '图片与图注', html: `${block('<figure id="f1"><img alt="替代文字" data-app-asset-ref="图片/a.png"><figcaption>图 1 组织架构</figcaption><template>生图提示词</template></figure>')}\n${block('<figure id="f2"><img alt="只有替代文字"></figure>')}\n${block('<figure><img></figure>')}\n${block('<figure id="f4"><img alt=""><figcaption>  </figcaption></figure>')}` },
  { name: '表格', html: block('<table id="t1"><caption>表 1 主要参数</caption><thead><tr><th>项</th><th>值</th></tr></thead><tbody><tr><td>工期</td><td>180 天</td></tr><tr><td><figure id="tf"><img alt="示意"><figcaption>示意图</figcaption></figure>说明</td><td><p>多段</p><p>文字</p></td></tr></tbody></table>') },
  { name: '嵌套表格与空表格', html: `${block('<table id="t2"><tr><td>外<table><tr><td>内1</td><td>内2</td></tr></table></td></tr></table>')}\n${block('<table id="t3"><tr><td></td></tr></table>')}` },
  { name: '图片表格', html: block('<table data-app-preset="imageText" id="it"><tr><td><figure id="g1"><img alt="a"><template>提示</template></figure></td><td>说明文字</td></tr></table>') },
  { name: '列表', html: `${block('<ol id="o1"><li>第一项</li><li> 第二  项 </li><li><ul><li>嵌套</li></ul></li></ol>')}\n${block('<ul id="u1"><li>甲</li>文字<li>乙</li></ul>')}\n${block('<ol id="o2"><li></li></ol>')}` },
  { name: '顶层文字与注释', html: '前置文字<!-- 注释 --><p id="p1">正文<!-- 内部注释 --></p>结尾文字' },
  { name: 'CRLF、实体与全角空格', html: '<!-- app:block -->\r\n<p id="p1">a&amp;b&nbsp;c　d</p>\r\n<!-- app:block -->\r\n<p id="p2">e</p>\r\n' },
  { name: '大写标签与 div', html: '<DIV ID="D1"><P ID="p1">甲</P><span id="s1">乙</span></DIV><H3 id="h">标题</H3>' },
  { name: '只有 template 的块', html: '<p id="p1"><template>只在模板中</template></p><p id="p2">有字</p>' },
  { name: '空', html: '' },
];

// ---- 模型替身 ----
// 回复按“日志标题#第几次”或日志标题给出；ai-error 为服务端请求失败。
function scripted(replies) {
  const counts = new Map();
  return (logTitle) => {
    const attempt = (counts.get(logTitle) ?? 0) + 1;
    counts.set(logTitle, attempt);
    const reply = replies[`${logTitle}#${attempt}`] ?? replies[logTitle] ?? { issues: [], facts: [] };
    return { attempt, reply };
  };
}

function createAi(replies, calls) {
  const next = scripted(replies);
  return {
    async chat({ logTitle, messages }) {
      calls.push({ kind: 'warmup', logTitle, messages: messages.map((message) => ({ ...message })) });
      return '';
    },
    async requestJson(request) {
      const { attempt, reply } = next(request.logTitle);
      const call = {
        kind: 'json', logTitle: request.logTitle, attempt, progressLabel: request.progressLabel, failureMessage: request.failureMessage,
        messages: request.messages.map((message) => ({ ...message })), reply,
      };
      calls.push(call);
      if (reply === 'ai-error') {
        const error = new Error('模型服务暂时不可用');
        error.isAiRequestError = true;
        throw error;
      }
      try {
        const normalized = request.normalizer(reply);
        request.validator(normalized);
        return normalized;
      } catch (error) {
        call.error = error.message;
        throw error;
      }
    },
  };
}

async function withWorkspace(input, run) {
  const workspace = mkdtempSync(join(tmpdir(), 'content-consistency-'));
  const write = (path, content) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content, 'utf8');
  };
  try {
    write('正文编排决策.json', JSON.stringify({ targets: input.targets, completed_sections: input.completed ?? [] }));
    if (input.outline) write('正文完整目录.json', JSON.stringify({ outline: input.outline }));
    write('全局事实设定.md', input.facts ?? '## 项目\n服务期一年，项目经理 1 名。');
    for (const [path, content] of Object.entries(input.files)) write(path, content);
    if (input.ledger) write(consistency.LEDGER_JSON, JSON.stringify(input.ledger, null, 2));
    if (input.task) write('任务/一致性修复.json', JSON.stringify(input.task));
    if (input.list) write('程序清单/一致性修复结果.json', JSON.stringify(input.list, null, 2));
    return await run(workspace, write);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

const readIf = (workspace, path) => (existsSync(join(workspace, path)) ? readFileSync(join(workspace, path), 'utf8') : null);
const readJsonIf = (workspace, path) => {
  const text = readIf(workspace, path);
  return text === null ? null : JSON.parse(text);
};
const Type = { Object: () => ({}), Array: () => ({}), String: () => ({}), Optional: () => ({}) };
const errorOf = async (run) => {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: error.message };
  }
};
const createTools = (options, workspace) => consistency.createContentGenerationConsistencyTools(options, { Type, workspaceDir: workspace });
const tool = (tools, name) => tools.find((entry) => entry.name === name);
const store = (initial) => {
  let state = initial;
  const saves = [];
  return { saves, get: () => state, save(next) { state = next; saves.push(next); } };
};
const hashOf = (html) => require('node:crypto').createHash('sha256').update(html).digest('hex');

// ---- extract ----
const facts1 = { category: '日期与期限', subject: '服务期', value: '一年', block_id: 'B1', quote: '服务期一年' };
const extract = [
  {
    name: '首次核对：目录顺序、段落编号换回与多余字段',
    targets: [target(2), target(1), target(3)],
    outline: outlineOf(['sec-1', 'sec-2', 'sec-3']),
    files: {
      '正文/sec-1.html': `${para('s1_p1', '服务期一年。')}\n${para('s1_p2', '项目经理 2 名。')}\n${block('<figure id="s1_f1"><img alt="组织"><figcaption>组织架构</figcaption></figure>')}`,
      '正文/sec-2.html': `${para('s2_p1', '每月巡检 2 次。')}\n<!-- app:block -->\n<p>没有 id 的段落<span id="s2_inner">内部</span></p>`,
      '正文/sec-3.html': para('s3_p1', '合同金额 100 万元。'),
    },
    replies: {
      '一致性核对-1.1-第 1 节': {
        issues: [
          { block_id: 'B2', type: '与全局事实冲突', problem: '项目经理人数不一致', evidence: '全局事实：1 名', suggestion: '统一为 1 名', extra: '保留' },
          { block_id: '[s1_p1]', type: '小节内部矛盾', problem: '矛盾', evidence: '', suggestion: '' },
        ],
        facts: [
          { ...facts1, block_id: 'B1' },
          { category: '人数与数量', subject: '项目经理', value: '2 名', block_id: ' [B2] ', quote: '' },
          { category: '人数与数量', subject: '安全员', value: '3 名', block_id: 'B9', quote: '安全员 3 名' },
          { category: '其他', subject: '架构图', value: '有', block_id: 's1_f1', quote: '图' },
        ],
      },
      '一致性核对-1.2-第 2 节': {
        issues: [{ type: '小节内部矛盾', problem: '频次', evidence: '原文', suggestion: '统一' }],
        facts: [
          { category: '频次与时限', subject: '巡检', value: '每月 2 次', block_id: 'B1', quote: '每月巡检 2 次' },
          { category: '编号与名称', subject: '内部', value: '内部', block_id: 's2_inner', quote: '内部' },
          { category: '编号与名称', subject: '块序号', value: '第2块', block_id: '第2块', quote: '' },
          { category: '人数与数量', subject: '巡检员', value: '2 名', block_id: 7, quote: '' },
        ],
      },
      '一致性核对-1.3-第 3 节': { facts: [{ category: '金额', subject: '合同金额', value: '100 万元', block_id: 'B1', quote: '合同金额 100 万元' }] },
    },
  },
  {
    name: '新增小节：参考小节只抽取事实，文件不存在的不列入',
    targets: [target(1)],
    completed: [done(1), done(2), done(3)],
    outline: outlineOf(['ref-2', 'sec-1', 'ref-1']),
    files: {
      '正文/sec-1.html': para('s1_p1', '服务期两年。'),
      '正文/ref-1.html': para('r1_p1', '服务期一年。'),
      '正文/ref-2.html': para('r2_p1', '项目经理 1 名。'),
    },
    replies: {
      '一致性核对-1.1-第 1 节': { issues: [{ block_id: 'B1', type: '与全局事实冲突', problem: '服务期', evidence: '一年', suggestion: '一年' }], facts: [{ ...facts1, value: '两年' }] },
      '一致性核对-2.1-已完成 1': { issues: [{ block_id: 'B1', type: '不合法', problem: '' }], facts: [facts1] },
      '一致性核对-2.2-已完成 2': { issues: 'not-a-list', facts: [{ category: '人数与数量', subject: '项目经理', value: '1 名', block_id: 'B1', quote: '项目经理 1 名' }] },
    },
  },
  {
    name: '复用：哈希、版本与参考与否',
    targets: [target(1), target(2), target(3), target(4)],
    completed: [done(1), done(2)],
    files: {
      '正文/sec-1.html': para('s1_p1', '未变化。'),
      '正文/sec-2.html': para('s2_p1', '已变化。'),
      '正文/sec-3.html': para('s3_p1', '旧版本。'),
      '正文/sec-4.html': para('s4_p1', '曾是参考小节。'),
      '正文/ref-1.html': para('r1_p1', '曾是目标。'),
      '正文/ref-2.html': para('r2_p1', '参考。'),
    },
    ledger: {
      version: 2,
      sections: {
        'sec-1': { version: 2, hash: hashOf(para('s1_p1', '未变化。')), issues: [], facts: [{ ...facts1, block_id: 's1_p1' }] },
        'sec-2': { version: 2, hash: 'old', issues: [], facts: [] },
        'sec-3': { version: 1, hash: hashOf(para('s3_p1', '旧版本。')), issues: [], facts: [] },
        'sec-4': { version: 2, hash: hashOf(para('s4_p1', '曾是参考小节。')), reference: true, issues: [], facts: [] },
        'ref-1': { version: 2, hash: hashOf(para('r1_p1', '曾是目标。')), issues: [{ block_id: '', type: '小节内部矛盾', problem: '旧问题', evidence: '', suggestion: '' }], facts: [] },
        'ref-2': { version: 2, hash: 'changed', reference: true, issues: [], facts: [] },
        'gone': { version: 2, hash: 'x', issues: [], facts: [] },
      },
      failures: { 'sec-2': '上次失败' },
    },
  },
  {
    name: '比对修复中续跑：没有缺失的小节时沿用台账，不重写文件',
    targets: [target(1)],
    files: { '正文/sec-1.html': para('s1_p1', '修复后已变化。') },
    ledger: { version: 2, sections: { 'sec-1': { version: 2, hash: 'before-repair', issues: [], facts: [facts1] } }, failures: {} },
    checkChanges: false,
  },
  {
    name: '比对修复中续跑：只补缺失的小节',
    targets: [target(1), target(2)],
    files: { '正文/sec-1.html': para('s1_p1', '修复后已变化。'), '正文/sec-2.html': para('s2_p1', '缺失。') },
    ledger: { version: 2, sections: { 'sec-1': { version: 2, hash: 'before-repair', issues: [], facts: [facts1] } }, failures: { 'sec-2': '上次失败' } },
    checkChanges: false,
  },
  {
    name: '核对失败：结果不合法与服务端失败',
    targets: [target(1), target(2), target(3), target(4), target(5), target(6)],
    files: Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`正文/sec-${n}.html`, para(`s${n}_p1`, `第 ${n} 节正文。`)])),
    replies: {
      '一致性核对-1.1-第 1 节': { issues: [{ block_id: 'B1', type: '其他问题', problem: 'x', evidence: '', suggestion: '' }], facts: [] },
      '一致性核对-1.2-第 2 节': { issues: [], facts: [{ category: '金额', subject: '  ', value: '1', quote: '' }] },
      '一致性核对-1.3-第 3 节': { issues: [], facts: [{ category: '金额', subject: '合同', value: '1' }] },
      '一致性核对-1.4-第 4 节': { issues: [], facts: [null] },
      '一致性核对-1.5-第 5 节': 'ai-error',
      '一致性核对-1.6-第 6 节': { issues: [{ block_id: 'B1', type: '小节内部矛盾', problem: '有', evidence: 1, suggestion: '' }] },
    },
  },
  {
    name: '一节时不预热，事实按类别与主体排列',
    targets: [target(1)],
    files: { '正文/sec-1.html': `${para('s1_p1', '甲乙丙。')}\n${para('s1_p2', '人员。')}` },
    replies: {
      '一致性核对-1.1-第 1 节': {
        issues: [],
        facts: [
          { category: '其他', subject: '乙', value: '2', block_id: '', quote: '' },
          { category: '人数与数量', subject: '质检员', value: '2 名', block_id: 'B2', quote: '质检员' },
          { category: '人数与数量', subject: '安全员', value: '3 名', block_id: 'B2', quote: '安全员' },
          { category: '人数与数量', subject: 'Zeta', value: '1', block_id: 'B2', quote: '' },
          { category: '人数与数量', subject: 'alpha', value: '1', block_id: 'B2', quote: '' },
          { category: '责任归属', subject: '验收', value: '甲方', block_id: 'B1', quote: '验收由甲方' },
          { category: '其他', subject: '甲', value: '1', block_id: 'B1', quote: '' },
        ],
      },
    },
  },
];

// ---- search ----
const longText = `${'前置文字'.repeat(80)}关键词ABC${'后续文字'.repeat(80)}`;
const search = {
  targets: [target(1), target(2)],
  completed: [done(1)],
  outline: outlineOf(['ref-1', 'sec-1', 'sec-2']),
  files: {
    '正文/sec-1.html': `${para('s1_p1', '服务期一年，Service Term。')}\n${para('s1_p2', longText)}\n${block('<table id="t1"><tr><td>服务期</td><td>12 个月</td></tr></table>')}\n<p><template>服务期 模板</template></p>`,
    '正文/sec-2.html': [...Array(85)].map((_, index) => para(`s2_p${index + 1}`, `重复 第 ${index + 1} 段 服务期`)).join('\n'),
    '正文/ref-1.html': `${para('r1_p1', '服务期两年。')}\n${para('r1_p2', `${'甲'.repeat(395)}关键词ABC`)}\n${para('r1_p3', `关键词ABC${'乙'.repeat(450)}`)}`,
  },
  cases: [
    { name: '不区分大小写、任一关键词', params: { keywords: ['service TERM', '关键词abc'] } },
    { name: '限定小节', params: { keywords: ['服务期'], section_ids: ['sec-1', 'ref-1'] } },
    { name: '超过 80 条', params: { keywords: ['服务期'] } },
    { name: '没有命中', params: { keywords: ['不存在'] } },
    { name: '空的 section_ids 检索全部', params: { keywords: ['两年'], section_ids: [] } },
  ],
};

// ---- recheck ----
const recheck = [
  {
    name: '未执行、成功与仍失败',
    targets: [target(1), target(2), target(3)],
    completed: [done(1)],
    files: { '正文/sec-1.html': para('s1_p1', '一。'), '正文/sec-2.html': para('s2_p1', '二。'), '正文/sec-3.html': para('s3_p1', '三。'), '正文/ref-1.html': para('r1_p1', '参考。') },
    ledger: { version: 2, sections: { 'sec-1': { version: 2, hash: 'h', issues: [], facts: [facts1] } }, failures: { 'sec-2': '上次失败', 'sec-3': '上次失败', 'ref-1': '参考失败' } },
    state: { status: 'running' },
    params: { section_ids: ['sec-1', 'sec-9', 'sec-2', 'sec-3', 'ref-1'] },
    replies: {
      '一致性核对-1.2-第 2 节': { issues: [], facts: [{ category: '金额', subject: '金额', value: '2', block_id: 'B1', quote: '二' }] },
      '一致性核对-1.3-第 3 节': { issues: [], facts: [{ category: '金额', subject: '', value: '3', block_id: 'B1', quote: '' }] },
      '一致性核对-2.1-已完成 1': { issues: [{ block_id: 'B1', type: '小节内部矛盾', problem: '参考', evidence: '', suggestion: '' }], facts: [] },
    },
  },
  {
    name: '全部未执行时不核对',
    targets: [target(1)],
    files: { '正文/sec-1.html': para('s1_p1', '一。') },
    ledger: { version: 2, sections: { 'sec-1': { version: 2, hash: 'h', issues: [], facts: [] } }, failures: {} },
    state: { status: 'running' },
    params: { section_ids: ['sec-1', 'x'] },
  },
  {
    name: '不在比对修复中',
    targets: [target(1)],
    files: { '正文/sec-1.html': para('s1_p1', '一。') },
    state: { status: 'extracting' },
    params: { section_ids: ['sec-1'] },
  },
];

// ---- repair ----
const repairTargets = [target(1), target(2), target(3), target(4), target(5), { id: 'sec-1a', number: '1.10', title: '第 10 节', file: '正文/sec-1a.html' }];
const repairFiles = Object.fromEntries([...repairTargets.map((section) => section.file), '正文/ref-1.html'].map((file, index) => [file, `${para(`b${index}_p1`, `服务期两年，第 ${index} 份。`)}\n${para(`b${index}_p2`, '其他内容。')}`]));
const repair = [
  {
    name: '合并要求、未执行的各种原因、成功与失败',
    targets: repairTargets,
    completed: [done(1)],
    files: repairFiles,
    editing: ['sec-4'],
    state: { status: 'running', failed_sections: ['sec-3'], remaining_issues: [], summary: '' },
    task: {
      rules: '  服务期统一为一年  ',
      sections: [
        { section_id: ' sec-1 ', instructions: ' b0_p1 改为一年 ' },
        { section_id: 'sec-2', instructions: '' },
        { section_id: 'sec-1', instructions: '另一处' },
        { section_id: 'ref-1', instructions: '参考' },
        { section_id: 'sec-1x', instructions: '抄错' },
        { section_id: 'sec-zzzzzzzzzz', instructions: '完全不同' },
        { section_id: 'sec-4', instructions: '编辑中' },
        { section_id: 'sec-3', instructions: '' },
      ],
    },
    edits: {
      'sec-1': { html: `${para('b0_p1', '服务期一年，第 0 份。')}\n${para('b0_new', '新增段落。')}`, status: 'success', facts: { has_data_tables: false } },
      'sec-2': { status: 'error', error: '子任务失败' },
      'sec-3': { html: repairFiles['正文/sec-3.html'], status: 'success' },
    },
    restored: ['正文/sec-5.html'],
  },
  {
    name: '没有规则时空要求的项未执行，与已有清单合并',
    targets: repairTargets,
    files: repairFiles,
    state: { status: 'running', failed_sections: [], repaired_section_ids: ['sec-5'], remaining_issues: [], summary: '' },
    task: { sections: [{ section_id: 'sec-1', instructions: '改' }, { section_id: 'sec-2', instructions: '   ' }, { section_id: 'sec-5', instructions: '再改' }] },
    list: {
      summary: { repaired: 1, failed: 1 },
      results: [
        { section_id: 'sec-5', status: 'success', changes: [{ block_id: 'b4_p2', before: '旧', after: '新' }] },
        { section_id: 'sec-1', status: 'error', error: '上次失败' },
      ],
    },
    edits: {
      'sec-1': { html: para('b0_p1', '服务期一年。'), status: 'success' },
      'sec-5': { html: `${para('b4_p1', '服务期一年，第 4 份。')}\n${para('b4_p2', '其他内容。')}`, status: 'success' },
    },
  },
  {
    name: '全部未执行时不派发',
    targets: repairTargets,
    files: repairFiles,
    state: { status: 'running', failed_sections: [], remaining_issues: [], summary: '' },
    task: { sections: [{ section_id: 'nope', instructions: 'x' }] },
    edits: {},
  },
  {
    name: '不在比对修复中',
    targets: repairTargets,
    files: repairFiles,
    state: { status: 'completed', failed_sections: [], remaining_issues: [], summary: '' },
    task: { sections: [{ section_id: 'sec-1', instructions: 'x' }] },
    edits: {},
  },
];

// ---- submission ----
const submission = [
  { name: '没有提交结论', targets: [target(1)], files: { '正文/sec-1.html': para('a', 'b') }, state: { failed_sections: ['sec-1'], submission: null } },
  {
    name: '修复未成功与尚无核对结果',
    targets: [target(1), target(2), target(3)],
    completed: [done(1), done(2)],
    files: { '正文/sec-1.html': para('a', 'b'), '正文/sec-2.html': para('a', 'b'), '正文/sec-3.html': para('a', 'b'), '正文/ref-1.html': para('a', 'b') },
    outline: outlineOf(['sec-3', 'ref-1', 'sec-1', 'sec-2']),
    ledger: { version: 2, sections: { 'sec-1': { version: 2, hash: 'h', issues: [], facts: [] } }, failures: { 'sec-2': '失败' } },
    state: { failed_sections: ['sec-2', 'sec-1'], submission: { summary: '完成', remaining_issues: ['遗留'], manually_checked_section_ids: ['sec-3'] } },
  },
  { name: '没有台账', targets: [target(1)], files: { '正文/sec-1.html': para('a', 'b') }, state: { failed_sections: [], submission: { summary: '', remaining_issues: [] } } },
];

const data = { tools: null, auditText: [], extract: [], prompt: [], search: { ...search, cases: [] }, recheck: [], repair: [], submission: [], completedLog: [] };

for (const item of auditText) data.auditText.push({ ...item, expected: consistency.sectionAuditText(item.html) });

for (const item of extract) {
  const { replies = {}, checkChanges = true, ...input } = item;
  const expected = await withWorkspace(input, async (workspace) => {
    const calls = [];
    const outcome = await errorOf(() => consistency.extractConsistencyLedger({ aiService: createAi(replies, calls), workspaceDir: workspace, signal: new AbortController().signal, checkChanges }));
    return {
      calls,
      ...(outcome.error ? { error: outcome.error } : { ledger: outcome.value }),
      ledgerJson: readJsonIf(workspace, consistency.LEDGER_JSON),
      ledgerMarkdown: readIf(workspace, consistency.LEDGER_FILE),
    };
  });
  data.extract.push({ ...input, replies, checkChanges, expected });
}

const facts = '## 项目\n服务期一年，项目经理 1 名。';
for (const [name, state, options] of [
  ['completed', { status: 'completed' }, { hasKnowledgeBase: false, completed: [] }],
  ['running', { status: 'running' }, { hasKnowledgeBase: false, completed: [] }],
  ['knowledge base', { status: 'extracting' }, { hasKnowledgeBase: true, completed: [] }],
  ['incremental', { status: 'running' }, { hasKnowledgeBase: true, completed: [done(1)] }],
  ['incremental without files', { status: 'running' }, { hasKnowledgeBase: false, completed: [done(2)] }],
]) {
  const input = { targets: [target(1)], completed: options.completed, files: { '正文/sec-1.html': para('a', 'b'), '正文/ref-1.html': para('a', 'b') }, facts };
  const expected = await withWorkspace(input, (workspace) => consistency.buildConsistencyPrompt(state, { hasKnowledgeBase: options.hasKnowledgeBase, workspaceDir: workspace }));
  data.prompt.push({ name, state, hasKnowledgeBase: options.hasKnowledgeBase, completed: options.completed, expected });
}

data.search.cases = await withWorkspace(search, async (workspace) => {
  const searchTool = tool(createTools({ consistency: store(null) }, workspace), 'search-sections');
  const results = [];
  for (const item of search.cases) results.push({ ...item, expected: (await searchTool.execute('call', item.params)).details });
  return results;
});

for (const item of recheck) {
  const { replies = {}, state, params, ...input } = item;
  const expected = await withWorkspace(input, async (workspace) => {
    const calls = [];
    const states = store(state);
    let protectedCount = 0;
    const recheckTool = tool(createTools({ aiService: createAi(replies, calls), signal: new AbortController().signal, consistency: states, protectLedger: () => { protectedCount += 1; } }, workspace), 'recheck-sections');
    const outcome = await errorOf(async () => (await recheckTool.execute('call', params, undefined)).details);
    return {
      calls,
      ...(outcome.error ? { error: outcome.error } : { result: outcome.value }),
      protectedCount,
      ledgerJson: readJsonIf(workspace, consistency.LEDGER_JSON),
      ledgerMarkdown: readIf(workspace, consistency.LEDGER_FILE),
    };
  });
  data.recheck.push({ ...input, state, params, replies, expected });
}

for (const item of repair) {
  const { edits, editing = [], restored = [], state, ...input } = item;
  const expected = await withWorkspace(input, async (workspace) => {
    const states = store(state);
    const received = [];
    editSections = async (options) => {
      received.push({
        jobs: options.jobs,
        targets: [...options.targets.keys()],
        title: options.title,
        preloadInput: options.preloadInput,
        instructions: options.instructions,
        failedBefore: states.get().failed_sections,
      });
      const results = options.jobs.map((job) => {
        const edit = edits[job.section_id];
        if (edit.html !== undefined) writeFileSync(join(workspace, options.targets.get(job.section_id).file), edit.html, 'utf8');
        const { html: _html, ...result } = edit;
        return { section_id: job.section_id, ...result };
      });
      return { results, restored };
    };
    const activity = { editing: new Set(editing) };
    const repairTool = tool(createTools({ consistency: states, activity }, workspace), 'repair-sections');
    const outcome = await errorOf(async () => {
      const result = await repairTool.execute('call', {}, undefined, undefined);
      return { response: JSON.parse(result.content[0].text), details: result.details };
    });
    return {
      received,
      saves: states.saves,
      ...(outcome.error ? { error: outcome.error } : outcome.value),
      list: readJsonIf(workspace, '程序清单/一致性修复结果.json'),
      files: Object.fromEntries(input.targets.map((section) => [section.file, readIf(workspace, section.file)])),
    };
  });
  data.repair.push({ ...input, edits, editing, restored, state, expected });
}

for (const item of submission) {
  const { state, ...input } = item;
  const expected = await withWorkspace(input, (workspace) => consistency.collectConsistencySubmissionIssues(workspace, state));
  data.submission.push({ ...input, state, expected });
}

const completeTool = await withWorkspace({ targets: [target(1)], files: {} }, async (workspace) => {
  const running = store({ status: 'running', failed_sections: [], remaining_issues: [], summary: '' });
  const pendingActivity = { pending: 1 };
  const tools = createTools({ consistency: running, activity: {} }, workspace);
  const params = { summary: '完成', remaining_issues: ['遗留 1'], manually_checked_section_ids: ['sec-1'] };
  const submitted = await tool(tools, 'complete-consistency-round').execute('call', params);
  const pending = await errorOf(() => tool(createTools({ consistency: running, activity: pendingActivity }, workspace), 'complete-consistency-round').execute('call', params));
  const notRunning = await errorOf(() => tool(createTools({ consistency: store({ status: 'extracting' }), activity: {} }, workspace), 'complete-consistency-round').execute('call', params));
  return { params, result: submitted.details, state: running.get(), pendingError: pending.error, notRunningError: notRunning.error, entries: tools };
});

data.tools = {
  stage_tools: consistency.CONSISTENCY_TOOLS,
  ledger_json: consistency.LEDGER_JSON,
  ledger_file: consistency.LEDGER_FILE,
  entries: completeTool.entries.map((entry) => ({ name: entry.name, label: entry.label, description: entry.description, executionMode: entry.executionMode ?? null })),
};
delete completeTool.entries;
data.complete = completeTool;

const completedLog = (state) => state.remaining_issues.length
  ? `一致性审计结束，保留 ${state.remaining_issues.length} 项未解决问题：${state.remaining_issues.join('；')}`
  : '本次目标小节一致性审计及修复完成，未发现尚未解决的矛盾。';
for (const remaining of [[], ['1.1 服务期（证据：…）'], ['甲', '乙']]) data.completedLog.push({ remaining_issues: remaining, expected: completedLog({ remaining_issues: remaining }) });

writeFileSync(casesFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
