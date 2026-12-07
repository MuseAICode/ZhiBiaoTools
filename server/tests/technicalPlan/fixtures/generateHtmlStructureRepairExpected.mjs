// 生成 htmlStructureRepairCases.json 的 expected：用桌面版（cheerio 1.2.0，版本见 client/package-lock.json）对每个输入计算
// - repair：client/electron/utils/htmlStructure.cjs 的 repairHtmlStructure；
// - convert：client/electron/services/contentGenerationOutput.cjs 的 convertContentSections（convertibleHtml 未导出，经它取得）：在临时
//   工作区写入 所选模板配置.json 与本节 HTML，Word 助手换成替身，记下交给助手的 HTML（转换副本）与写进任务日志的结构修复、图片跳过
//   两类消息（onStructureRepaired / onImagesSkipped，按调用顺序）。替身返回用例给出的 imageWarnings。
// 输入为本文件的用例与 htmlStructureCases.json 的全部用例（含 正文模板.html）。server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、
// 随仓库提交（tests/technicalPlan/htmlStructureRepair.test.ts 逐条核对）。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateHtmlStructureRepairExpected.mjs。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { repairHtmlStructure } = require('../../../../client/electron/utils/htmlStructure.cjs');
const { convertContentSections } = require('../../../../client/electron/services/contentGenerationOutput.cjs');
const template = readFileSync(fileURLToPath(new URL('../../../../client/electron/resources/content-generation/正文模板.html', import.meta.url)), 'utf8');
const casesFile = fileURLToPath(new URL('./htmlStructureRepairCases.json', import.meta.url));
const structureCases = JSON.parse(readFileSync(fileURLToPath(new URL('./htmlStructureCases.json', import.meta.url)), 'utf8')).cases;

const IMG = (ref) => `<img src="${ref}" alt="${ref}" data-app-asset-ref="${ref}">`;
const cases = [
  { name: '修复：合格的正文不改动', html: `<h3 id="h">标题</h3>\n<p id="p1">正文 &amp; 符号</p>\n<figure id="f1" data-app-size="wide">${IMG('a')}<figcaption>图注</figcaption></figure>` },
  { name: '修复：figure 没有图片被移除', html: '<p id="p1">前文</p><figure id="f1" data-app-size="wide"><figcaption>图注</figcaption><template>提示词</template></figure><p id="p2">后文</p>' },
  { name: '修复：没有 id 的 figure 没有图片', html: '<figure data-app-size="wide"></figure><p>后文</p>' },
  { name: '修复：图片被包裹移为直接子元素', html: `<figure id="f1" data-app-size="wide"><p><strong><a href="#x">${IMG('a')}</a></strong></p><figcaption>图注</figcaption></figure>` },
  { name: '修复：画框比例缺失或不合法', html: `<figure id="f1">${IMG('a')}</figure><figure id="f2" data-app-size="huge">${IMG('b')}</figure><figure id="f3" data-app-size=" tall ">${IMG('c')}</figure>` },
  { name: '修复：多张图片拆成同比例的 figure', html: `<figure id="f1" data-app-size="square" data-app-fit="cover" class="k">${IMG('a')}${IMG('b')}${IMG('c')}<figcaption>图注</figcaption></figure>` },
  { name: '修复：拆分时没有 data-app-fit', html: `<figure data-app-size="panorama" data-app-fit="">${IMG('a')}${IMG('b')}</figure>` },
  { name: '修复：figure 内的文字与段落移到图片之后', html: `<figure id="f1" data-app-size="wide">  说明 a &lt; b &amp; c  ${IMG('a')}<p id="p9">误入的段落</p>\n  <figcaption>图注</figcaption> 尾部文字 </figure><p id="p2">后文</p>` },
  { name: '修复：figure 内的注释之后的内容', html: `<figure id="f1" data-app-size="wide">${IMG('a')}<!-- 注释 --><p id="p9">注释后的段落</p>剩余文字${IMG('b')}</figure><p>后文</p>` },
  { name: '修复：figure 内注释之后没有图片的 figure', html: '<figure id="f1" data-app-size="wide"><!-- 注释 --><p id="p9">段落</p>文字</figure>' },
  { name: '修复：figure 内的 script 与 style', html: `<figure id="f1" data-app-size="wide">${IMG('a')}<script>var a = 1 < 2;</script><style>p { color: red }</style></figure>` },
  { name: '修复：嵌套 figure', html: `<figure id="outer" data-app-size="wide">${IMG('a')}<figure id="inner" data-app-size="tall">${IMG('b')}</figure><figcaption>外图注</figcaption></figure>` },
  { name: '修复：嵌套 figure 而外层没有图片', html: `<figure id="outer"><figure id="inner">${IMG('b')}<p>内层文字</p></figure>外层文字</figure>` },
  { name: '修复：模板中的 figure 随外层 figure 移除', html: `<figure id="outer"><template>提示词<figure id="t1">${IMG('t')}<p>模板中的段落</p></figure></template></figure><p>后文</p>` },
  { name: '修复：模板中的游离图片', html: `<template>提示词 ${IMG('t')} 尾部</template><p>后文</p>` },
  { name: '修复：段落中的游离图片', html: `<p id="p1" class="c" style="text-indent:2em">前文${IMG('a')}后文</p>` },
  { name: '修复：段落开头与结尾的游离图片', html: `<p id="p1">${IMG('a')}正文</p><p id="p2">正文${IMG('b')}</p><p id="p3">${IMG('c')}</p><p id="p4">  ${IMG('d')}  </p>` },
  { name: '修复：同一段落中的多张游离图片', html: `<p id="p1">一${IMG('a')}二${IMG('b')}三</p>` },
  { name: '修复：多层行内包裹中的游离图片', html: `<h2 id="h1" class="t">标题<strong class="s">加粗<a href="#x" id="link">链接${IMG('a')}链接尾</a>加粗尾</strong>标题尾</h2>` },
  { name: '修复：只含图片的行内包裹', html: `<p id="p1"><a href="#x"><em>${IMG('a')}</em></a></p><p id="p2">后文</p>` },
  { name: '修复：包裹中只剩空白与表格', html: `<div id="d"><p id="p1">  ${IMG('a')}<table><tr><td>1</td></tr></table></p></div>` },
  { name: '修复：容器中的游离图片', html: `<ul><li id="l1">${IMG('a')}</li><li id="l2">文字${IMG('b')}</li></ul><table><tbody><tr><td>${IMG('c')}</td><th>${IMG('d')}</th></tr></tbody></table><blockquote>${IMG('e')}</blockquote><div>${IMG('f')}</div><section>${IMG('g')}</section><dl><dd>${IMG('h')}</dd><dt>${IMG('i')}</dt></dl>` },
  { name: '修复：顶层的游离图片', html: `<p>前文</p>${IMG('a')}<p>后文</p>` },
  { name: '修复：figure 外的 figcaption 中的图片', html: `<figcaption id="c1">图注${IMG('a')}</figcaption>` },
  { name: '修复：pre 与 span 中的游离图片', html: `<pre id="p1">\n代码${IMG('a')}\n尾部</pre><span>甲${IMG('b')}乙</span>` },
  { name: '修复：svg foreignObject 中的游离图片', html: `<svg viewBox="0 0 10 10"><foreignObject width="10" height="10"><p>文字${IMG('a')}尾部</p></foreignObject></svg>` },
  { name: '修复：未结束的提示词与异常标记', html: `<figure id="f1" data-app-size="wide"><template>提示词<|DSML|></template_x>${IMG('a')}<figcaption>图注</figcaption></figure><p>正文</p></ invalid>` },
  { name: '修复：两个模板都未结束且图片在段落中', html: `<figure id="f1"><template>一</|x|>${IMG('a')}</figure><p>文字<template>二</ |y|>${IMG('b')}</p>` },
  { name: '修复：缺少结束标签的段落中的图片', html: `<div id="d1"><p id="p1">文字<span>未结束${IMG('a')}` },
  { name: '修复：属性重复与大写', html: `<P ID="p1" CLASS="a" class="b">文字<IMG SRC="x" ALT="y" data-app-asset-ref="x">尾</P><FIGURE DATA-APP-SIZE="wide" data-app-size="bad"><IMG SRC="z"></FIGURE>` },
  { name: '修复：CRLF 与重复修复去重', html: `<figure id="f1">\r\n${IMG('a')}\r\n</figure>\r\n<figure id="f1">\r\n${IMG('b')}\r\n</figure>\r\n<p>${IMG('c')}</p>\r\n<p>${IMG('d')}</p>` },
  { name: '修复：图片无法写入 Word', html: `<figure id="f1" data-app-size="wide">${IMG('a')}</figure><figure id="f2" data-app-size="wide">${IMG('b')}</figure>`,
    imageWarnings: [{ assetRef: 'a', reason: '图片内容无法识别或已损坏' }, { assetRef: 'b', reason: '图片不属于本项目或已被删除，无法读取' }, { assetRef: 'a', reason: '图片内容无法识别或已损坏' }] },
  { name: '修复：结构修复与图片无法写入 Word', html: `<p>文字${IMG('a')}</p>`, imageWarnings: [{ assetRef: 'a', reason: '图片内容无法识别或已损坏' }] },
];

const inputs = [...cases, ...structureCases, { name: '正文模板.html', html: template }];
const SECTION = { section_id: '1.2.3', number: '1.2.3', title: '施工 <方案> & 措施' };

async function convert({ html, imageWarnings = [] }) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'html-repair-'));
  try {
    writeFileSync(join(workspaceDir, '所选模板配置.json'), JSON.stringify({ config: {} }), 'utf8');
    writeFileSync(join(workspaceDir, 'section.html'), html, 'utf8');
    const logs = [];
    const converted = [];
    await convertContentSections({
      result: { workspaceDir, sections: [{ ...SECTION, file: 'section.html' }] },
      outputDir: join(workspaceDir, 'out'),
      openXmlHelperService: {
        async createRestrictedHtmlDocx(body) {
          converted.push(body);
          return { bytes: Buffer.from('docx'), imageWarnings };
        },
      },
      signal: new AbortController().signal,
      onStructureRepaired: (message) => logs.push(message),
      onImagesSkipped: (message) => logs.push(message),
    });
    if (converted.length !== 1) throw new Error(`expected one conversion, got ${converted.length}`);
    return { html: converted[0], logs };
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

const expected = {};
for (const input of inputs) {
  if (expected[input.name]) throw new Error(`duplicate case name: ${input.name}`);
  expected[input.name] = { repair: repairHtmlStructure(input.html), convert: await convert(input) };
}
writeFileSync(casesFile, `${JSON.stringify({ section: SECTION, cases, expected }, null, 2)}\n`, 'utf8');
