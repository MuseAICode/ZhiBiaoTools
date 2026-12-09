// 生成 documentLayoutCheckCases.json：格式自检的整本组装（桌面版 client/electron/services/technicalPlanExport.cjs 的
// build({ layoutCheck: true })，cheerio 1.2.0，版本见 client/package-lock.json）交给 OpenXmlHelper 的 HTML 与定位标记的来源
// （layoutSources），或失败时的错误。server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、随仓库提交
// （tests/export/documentLayoutCheck.test.ts 逐条核对）。
//
// 约定：每条用例在临时工作区中写入 files（正文 HTML）与 images（图片文件，内容不参与组装）；桌面版 AI 小节读工作区的
// 正文/<encodeURIComponent(id)>.html，图片引用为工作区路径（图片/<名称>.png），记录的 HTML 原样保留这一路径；服务端的测试把
// 存在的图片映射为产物 id、比较前换回工作区路径。OpenXmlHelper 换成只记下 HTML 的替身。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/export/fixtures/generateDocumentLayoutCheckExpected.mjs。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  if (request === './contentGenerationAgent.cjs') return { CONTENT_GENERATION_AGENT_TASK_KEY: 'content-generation' };
  return original.call(this, request, parent, isMain);
};
const { createTechnicalPlanExport } = require('../../../../client/electron/services/technicalPlanExport.cjs');
Module._load = original;

const casesFile = fileURLToPath(new URL('./documentLayoutCheckCases.json', import.meta.url));
const file = (id) => `正文/${encodeURIComponent(id)}.html`;
const ai = (id, title, extra = {}) => ({ id, title, content_mode: 'ai-generate', ...extra });
const block = (html) => `<!-- app:block -->\n${html}`;
const figure = (id, name, caption = '图') => `<figure${id ? ` id="${id}"` : ''} data-app-size="wide"><img alt="${caption}" data-app-asset-ref="图片/${name}.png"><figcaption>${caption}</figcaption></figure>`;
const LONG = '长'.repeat(150) + '😀尾部文字超出一百六十个字符之后被截断';

const cases = [
  {
    name: '整本：AI 小节逐块标记，标题与人工正文',
    snapshot: {
      project_name: '某 <项目> & "名称"', export_template_scope: 'document',
      outline: [{ id: 'c1', title: '第一章 <总体>', children: [
        ai('s1', '架构设计'),
        { id: 'm1', title: '人工小节', content_mode: 'manual-fill', content: '人工正文 **加粗**\n\n- 列表' },
        { id: 'p1', title: '待填写', content_mode: 'template-fill' },
        { id: 'o1', title: '其他', content_mode: 'other', content_mode_note: '另行提供' },
      ] }, ai('s2', '实施计划')],
    },
    files: {
      s1: `${block('<p id="p1">第一段正文。</p>')}\n${block('<p id="p2">第二段 &amp; <strong>粗体</strong>。</p>')}\n${block(figure('fig-1', 'a', '总体架构图'))}\n${block('<p id="p3">图后的段落。</p>')}\n`,
      s2: `${block('<h3 id="h1">小标题</h3>')}\n${block('<ul id="u1"><li>一</li><li>二</li></ul>')}\n${block(figure('fig-2', 'b', '进度图'))}`,
    },
    images: ['a', 'b'],
  },
  {
    name: '仅 AI 范围：混合目录的父标题不套用模板',
    snapshot: { export_template_scope: 'ai-only', outline: [
      { id: 'c1', title: '混合', children: [ai('s1', '甲'), { id: 'm1', title: '乙', content_mode: 'manual-fill', content: '人工' }] },
      { id: 'c2', title: '全 AI', content_mode: 'ai-generate', children: [ai('s2', '丙'), ai('s3', '丁')] },
    ] },
    files: { s1: '<p id="a">甲正文</p>', s2: '<p id="b">丙正文</p>', s3: `<p id="c">丁正文</p>${figure('fig-3', 'c')}` },
    images: ['c'],
  },
  {
    name: '顶层文字、注释与空白不单独标记',
    snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] },
    files: { s1: '开头的文字\n<!-- app:block -->\n<p id="a">段落</p>\n  中间文字  \n<!-- 说明 --><p id="b">第二段</p>结尾' },
    images: [],
  },
  {
    name: '图片块的判断与图片标识',
    snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] },
    files: { s1: [
      `<div id="d1">${figure('fig-in-div', 'a')}</div>`,
      `<table id="t1" data-app-preset="imageText"><tbody><tr><td>${figure('fig-t1', 'b', '左图')}</td><td>右侧说明</td></tr></tbody></table>`,
      `<table id="t2" data-app-preset="threeImages"><tbody><tr><td>${figure('fig-x', 'a')}</td><td>${figure('', 'b')}</td><td>${figure('fig-y', 'c')}</td></tr></tbody></table>`,
      figure('', 'a', '没有标识'),
      `<section id="sec-wrap"><p>包装</p>${figure('fig-deep', 'c', '深层')}</section>`,
      '<p id="p-text">普通段落</p>',
    ].join('\n') },
    images: ['a', 'b', 'c'],
  },
  {
    name: '块文字：截取前 160 个字符、实体与 template 中的文字',
    snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] },
    files: { s1: [
      `<p id="long">${LONG}</p>`,
      '<p id="ent">a &lt;b&gt; &amp; c&nbsp;d <em>强调</em><!-- 注释 --></p>',
      '<p id="tpl">外<template><span>模板中的文字</span></template>后</p>',
      `<div id="tfig"><template>${figure('fig-tpl', 'a', '模板图')}</template></div>`,
    ].join('\n') },
    images: ['a'],
  },
  {
    name: '序列化：属性、大小写与自闭合',
    snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] },
    files: { s1: '<P ID=a CLASS=\'x y\'>行一<BR/>行二<br>&copy; &#169; &unknown;</P>\r\n<p id="b" data-x="a&quot;b" hidden>属性</p>\r\n<table id="t"><tr><td>无 tbody</td></tr></table><hr>' },
    images: [],
  },
  {
    name: '小节 id 需要编码',
    snapshot: { export_template_scope: 'document', outline: [ai('节 一/2', '甲')] },
    files: { '节 一/2': '<p id="a">编码后的文件名</p>' },
    images: [],
  },
  {
    name: '同一图片在两个小节中引用',
    snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲'), ai('s2', '乙')] },
    files: { s1: figure('f1', 'a'), s2: figure('f2', 'a') },
    images: ['a'],
  },
  { name: '正文文件不存在', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲'), ai('s2', '乙')] }, files: { s1: '<p>有</p>' }, images: [] },
  { name: '正文文件为空', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] }, files: { s1: ' \n\t ' }, images: [] },
  { name: '图片缺少引用', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] }, files: { s1: '<figure id="f"><img alt="x"></figure>' }, images: [] },
  { name: '图片文件不存在', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] }, files: { s1: `${figure('f1', 'a')}${figure('f2', 'zz')}` }, images: ['a'] },
  { name: 'template 中的图片缺少引用', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] }, files: { s1: '<p id="a">x<template><img alt="y"></template></p>' }, images: [] },
  { name: '结构不完整', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] }, files: { s1: '<p id="a">未闭合<strong>粗体</p>' }, images: [] },
  { name: '结构问题超过三处只列前三处', snapshot: { export_template_scope: 'document', outline: [ai('s1', '甲')] }, files: { s1: '<p>一<strong>二</p><p>三<em>四</p><p>五<b>六</p><p>七<i>八</p>' }, images: [] },
  {
    name: '标题超过六级',
    snapshot: { export_template_scope: 'document', outline: [{ id: 'l1', title: '1', children: [{ id: 'l2', title: '2', children: [{ id: 'l3', title: '3', children: [{ id: 'l4', title: '4', children: [{ id: 'l5', title: '5', children: [{ id: 'l6', title: '6', children: [ai('l7', '7')] }] }] }] }] }] }] },
    files: { l7: '<p>x</p>' }, images: [],
  },
  {
    name: '父节点标记为 AI 生成时只读叶子',
    snapshot: { export_template_scope: 'document', outline: [ai('c1', '父', { children: [ai('s1', '子')] })] },
    files: { s1: '<p id="a">子正文</p>' }, images: [],
  },
];

async function run(item) {
  const workspace = mkdtempSync(join(tmpdir(), 'layout-document-'));
  try {
    for (const [id, content] of Object.entries(item.files)) {
      const path = join(workspace, file(id));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    for (const name of item.images) {
      mkdirSync(join(workspace, '图片'), { recursive: true });
      writeFileSync(join(workspace, '图片', `${name}.png`), `image-${name}`);
    }
    let html = null;
    const helper = { async createRestrictedHtmlDocx(source) { html = source; return { bytes: new Uint8Array(), imageWarnings: [] }; } };
    const service = createTechnicalPlanExport({ technicalPlanStore: {}, templateStore: {}, agentService: {}, openXmlHelperService: helper });
    try {
      const result = await service.build({
        project_name: item.snapshot.project_name, outline: item.snapshot.outline, export_format: {},
        export_template_scope: item.snapshot.export_template_scope, workspaceDir: workspace,
      }, { stats: {}, layoutCheck: true });
      return { html, layoutSources: result.layoutSources };
    } catch (error) {
      return { error: error.message };
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

const output = [];
for (const item of cases) output.push({ ...item, expected: await run(item) });
writeFileSync(casesFile, `${JSON.stringify(output, null, 2)}\n`);
console.log(`wrote ${output.length} cases`);
