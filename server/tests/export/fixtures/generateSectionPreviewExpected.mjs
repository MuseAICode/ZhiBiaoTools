// 生成 sectionPreviewCases.json：用桌面版（cheerio 1.2.0，版本见 client/package-lock.json）client/electron/services/contentGenerationOutput.cjs
// 的 previewContentSection 对每个输入取得交给 Word 助手的 HTML（助手换成替身）。available 中的图片在临时工作区里建出文件，其余视为尚未生成。
// 输入为本文件的用例与 htmlStructureRepairCases.json、htmlStructureCases.json 的全部用例（后两者的图片一半可用、一半不可用）。
// server/ 的测试不安装 cheerio，所以预先生成、随仓库提交（tests/export/sectionPreview.test.ts 逐条核对）。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/export/fixtures/generateSectionPreviewExpected.mjs。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { previewContentSection } = require('../../../../client/electron/services/contentGenerationOutput.cjs');
const shared = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../technicalPlan/fixtures/${name}`, import.meta.url)), 'utf8')).cases;

const IMG = (ref) => `<img alt="图" data-app-asset-ref="${ref}">`;
const figure = (inner, caption = '<figcaption>图注</figcaption>') => `<figure id="f" data-app-size="wide" data-app-fit="contain">${inner}${caption}</figure>`;
const cases = [
  { name: '预览：图片齐全时原样使用', html: `<p id="p">正文 &amp; 符号</p>${figure(IMG('a'))}`, available: ['a'] },
  { name: '预览：没有引用', html: `<p id="p">前文</p>${figure('<img alt="图">')}<p id="q">后文</p>`, available: [] },
  { name: '预览：引用为空', html: figure('<img alt="图" data-app-asset-ref="">'), available: [] },
  { name: '预览：引用的图片不可用', html: `${figure(IMG('a'))}${figure(IMG('b'))}`, available: ['b'] },
  { name: '预览：没有图片的 figure', html: `<p>前文</p>${figure('')}`, available: [] },
  { name: '预览：没有图注', html: figure(IMG('a'), ''), available: [] },
  { name: '预览：图注含标签、实体与空白', html: figure(IMG('a'), '<figcaption>  图 1 <strong>总体</strong> &lt;进度&gt; &amp; 安排\n </figcaption>'), available: [] },
  { name: '预览：多个图注', html: figure(IMG('a'), '<figcaption>甲</figcaption><figcaption>乙</figcaption>'), available: [] },
  { name: '预览：提示词未结束且图片可用', html: '<figure id="f" data-app-size="wide"><template>提示词' + IMG('a') + '<figcaption>图注</figcaption></figure><p>后文</p>', available: ['a'] },
  { name: '预览：提示词未结束且图片不可用', html: '<figure id="f" data-app-size="wide"><template>提示词' + IMG('a') + '<figcaption>图注</figcaption></figure><p>后文</p>', available: [] },
  { name: '预览：被加粗包裹的图片可用', html: figure(`<strong>${IMG('a')}</strong>`), available: ['a'] },
  { name: '预览：被加粗包裹的图片不可用', html: figure(`<strong>${IMG('a')}</strong>`), available: [] },
  { name: '预览：表格中的配图', html: `<table data-app-preset="imageText"><tbody><tr><td>${figure(IMG('a'))}</td><td>说明</td></tr></tbody></table>`, available: [] },
  { name: '预览：嵌套 figure 外层不可用', html: `<figure id="o" data-app-size="wide">${IMG('a')}${figure(IMG('b'))}</figure>`, available: ['b'] },
  { name: '预览：嵌套 figure 内层不可用', html: `<figure id="o" data-app-size="wide">${IMG('a')}${figure(IMG('b'))}</figure>`, available: ['a'] },
  { name: '预览：缺图与结构修复同时存在', html: `<p id="p">文字${IMG('a')}尾部</p>${figure('<img alt="图">')}<figure>${IMG('a')}</figure>`, available: ['a'] },
  { name: '预览：正文模板的分块注释', html: `<!-- app:block -->\n<p id="p">一</p>\n<!-- app:block -->\r\n${figure(IMG('a'))}`, available: [] },
  { name: '预览：图注写有转换器标记与脚本文字', html: figure(IMG('a'), '<figcaption>APPMARKHEADING:1 &lt;script&gt;alert(1)&lt;/script&gt;</figcaption>'), available: [] },
];
const inputs = [...cases];
for (const [index, item] of [...shared('htmlStructureRepairCases.json'), ...shared('htmlStructureCases.json')].entries()) {
  const refs = [...new Set([...item.html.matchAll(/data-app-asset-ref="([^"]*)"/g)].map((match) => match[1]))].filter((ref) => /^[A-Za-z0-9._/-]+$/.test(ref) && !ref.includes('..'));
  inputs.push({ name: item.name, html: item.html, available: refs.filter((_ref, position) => (position + index) % 2 === 0) });
}

async function preview({ html, available }) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'section-preview-'));
  try {
    mkdirSync(join(workspaceDir, '正文'));
    writeFileSync(join(workspaceDir, '正文', 's.html'), html, 'utf8');
    writeFileSync(join(workspaceDir, '所选模板配置.json'), JSON.stringify({ config: {} }), 'utf8');
    for (const ref of available) {
      const target = join(workspaceDir, ref);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, 'x');
    }
    let received = null;
    await previewContentSection({
      sectionId: 's',
      agentService: { loadPersistentTask: () => ({ paths: { workspaceDir } }) },
      openXmlHelperService: {
        async createRestrictedHtmlDocx(body) {
          received = body;
          return { bytes: Buffer.from('docx'), imageWarnings: [] };
        },
      },
    });
    return received;
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

const output = [];
for (const input of inputs) output.push({ ...input, expected: await preview(input) });
writeFileSync(fileURLToPath(new URL('./sectionPreviewCases.json', import.meta.url)), `${JSON.stringify({ cases: output }, null, 2)}\n`, 'utf8');
