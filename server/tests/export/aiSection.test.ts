// 整本导出中 AI 小节的正文（src/export/aiSection.ts，路线图 8.12a）与缺失配图的小节清单：
// - 合规的已入库正文原样放进整本；不合规（不是规范化的结果、配图引用不是产物 id、含转换器内部标记）的不导出，其余照常；
// - 没有引用的配图原位改为文字提示并保留图注；
// - 清单：小节、第几张、图注与原因，覆盖人工与 AI 小节、组装阶段与转换器两种来源，与文字提示的归属一致。
import { describe, expect, it } from 'vitest';
import { prepareAiSection, prepareAiSections, type DocumentAiSection } from '../../src/export/aiSection.ts';
import {
  AI_IMAGE_PENDING_REASON,
  AI_SECTION_INVALID_REASON,
  assembleDocumentHtml,
  MISSING_IMAGE_DETAILS_MAX,
  summarizeDocumentExport,
  UNSUPPORTED_IMAGE_REASON,
} from '../../src/export/documentHtml.ts';
import type { TechnicalPlanOutlineItem } from '../../src/technicalPlan/outline.ts';
import { normalizeSectionHtml, prepareSectionBody } from '../../src/technicalPlan/sectionBodies.ts';
import { RESTRICTED_HTML_BLOCK_MARKER } from '../../src/templates/restrictedHtml.ts';

const ID_A = '0123abcd-0000-4000-8000-00000000000a';
const ID_B = '0123abcd-0000-4000-8000-00000000000b';

const figure = (ref: string | null, caption: string | null, alt = '说明') =>
  `<figure data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">示意</template><img alt="${alt}"${ref === null ? '' : ` data-app-asset-ref="${ref}"`}>${caption === null ? '' : `<figcaption>${caption}</figcaption>`}</figure>`;
/** 各块依次编 id、加分隔注释。 */
const source = (...blocks: string[]) => blocks.map((html, index) => `${RESTRICTED_HTML_BLOCK_MARKER}\n${html.replace(/^<(p|figure)/, `<$1 id="b${index + 1}"`)}`).join('\n');
const body = (...blocks: string[]) => prepareSectionBody(source(...blocks)).html;

function valid(section: DocumentAiSection) {
  if (!section.valid) throw new Error('应当合规');
  return section;
}

const item = (id: string, mode: 'ai-generate' | 'manual-fill', content?: string): TechnicalPlanOutlineItem =>
  ({ id, title: id, description: '', number: '', content_mode: mode, ...(content === undefined ? {} : { content }) });

const assemble = (outline: TechnicalPlanOutlineItem[], aiSections: ReadonlyMap<string, DocumentAiSection>) =>
  assembleDocumentHtml({ projectName: '项目', exportTemplateScope: 'document', outline }, { aiSections });

describe('核对已入库的 AI 正文', () => {
  it('合规的正文逐字原样使用，按文档顺序给出每一处配图（同一产物多次引用都在内）', () => {
    const html = body('<p>第一段<strong>重点</strong></p>', figure(ID_A, '图甲'), figure(ID_B, null, '乙的说明'), figure(ID_A, '图丙'));
    expect(valid(prepareAiSection(html))).toEqual({
      valid: true,
      html,
      images: [{ assetRef: ID_A, caption: '图甲' }, { assetRef: ID_B, caption: '乙的说明' }, { assetRef: ID_A, caption: '图丙' }],
    });
  });

  it('不是规范化结果的正文、配图引用不是产物 id 的正文不合规', () => {
    for (const html of [
      '',
      '<p onclick="x()">正文</p>',
      '<script>alert(1)</script>',
      '<p><img src="https://example.invalid/a.png"></p>',
      `${body('<p>正文</p>')}<p style="color:red">尾</p>`,
      normalizeSectionHtml(source(figure('assets/a.png', '图'))),
      body('<p>正文</p>', figure(ID_A, '图')).replace(ID_A, '../../etc/passwd'),
    ]) expect(prepareAiSection(html), html).toEqual({ valid: false });
  });

  it('含转换器内部标记的正文不合规，包括拆在多个行内标签与实体中的', () => {
    for (const text of ['APPMARKLAYOUT:app_layout_1', 'APPMARKHEADING1:伪造标题', 'APP<strong>MARK</strong>FIGURE', '&#65;PPMARKTABLECAPTION:']) {
      expect(prepareAiSection(body(`<p>${text}</p>`)), text).toEqual({ valid: false });
    }
    expect(prepareAiSection(body('<p>APP 标记 MARK</p>')).valid).toBe(true);
  });

  it('没有引用的配图原位改为文字提示并保留图注，文字经转义；其余内容不变', () => {
    const section = valid(prepareAiSection(body('<p>前</p>', figure(null, '图 &lt;1&gt;', 'a&lt;b'), '<p>后</p>', figure(ID_A, '图二'))));
    expect(section.images).toEqual([{ assetRef: null, caption: '图 <1>' }, { assetRef: ID_A, caption: '图二' }]);
    expect(section.html).toContain('<p><em>[图片无法导出：a&lt;b]</em></p><p>图 &lt;1&gt;</p>');
    expect(section.html.match(/<img/g)).toHaveLength(1);
    expect(section.html.indexOf('前')).toBeLessThan(section.html.indexOf('图片无法导出'));
    expect(section.html.indexOf('图片无法导出')).toBeLessThan(section.html.indexOf('后'));
  });

  it('逐节核对；中止后不再继续', async () => {
    const sources = new Map([['甲', body('<p>甲</p>')], ['乙', '<p onclick="x()">乙</p>']]);
    const prepared = await prepareAiSections(sources);
    expect([...prepared].map(([id, section]) => [id, section.valid])).toEqual([['甲', true], ['乙', false]]);
    expect((await prepareAiSections(sources, AbortSignal.abort())).size).toBe(0);
  });
});

describe('组装与缺失配图清单', () => {
  it('合规的导出，不合规与没有正文的只保留标题；节点上的 content（底稿）不导出', () => {
    const sections = new Map([['甲', prepareAiSection(body('<p>甲的正文</p>'))], ['乙', prepareAiSection('<p onclick="x()">乙的正文</p>')]]);
    const document = assemble([item('甲', 'ai-generate', '甲的底稿'), item('乙', 'ai-generate'), item('丙', 'ai-generate', '丙的底稿')], sections);
    expect(document.html).toContain('甲的正文');
    for (const absent of ['乙的正文', '底稿']) expect(document.html).not.toContain(absent);
    expect(document.skippedCount).toBe(2);
    expect(document.warnings).toEqual([`小节 2 乙 未导出正文：${AI_SECTION_INVALID_REASON}`, '小节 3 丙 未导出正文：正文未生成']);
  });

  it('清单按目录顺序给出小节与第几张图片：人工与 AI 小节、组装阶段与转换器的原因都在内，张数与文字提示一致', () => {
    const ai = prepareAiSection(body(figure(ID_A, '图一'), figure(null, '图二'), figure(ID_B, '图三')));
    const document = assemble([
      item('人工', 'manual-fill', `![甲](/api/artifacts/${ID_A}/content)\n\n![远程](https://example.invalid/x.png)`),
      item('AI', 'ai-generate'),
      item('完好', 'manual-fill', '没有图片'),
    ], new Map([['AI', ai]]));
    expect(document.assetRefs).toEqual([ID_A, ID_B]);
    // ID_A 的两处引用都有提示：第一处在人工小节，第二处在 AI 小节。
    const summary = summarizeDocumentExport(document, [{ assetRef: ID_A, reason: '不存在' }, { assetRef: ID_A, reason: '不存在' }]);
    expect(summary.missingImages).toEqual([
      { nodeId: '人工', number: '1', title: '人工', count: 2, images: [{ position: 1, caption: '甲', reason: '不存在' }, { position: 2, caption: '远程', reason: UNSUPPORTED_IMAGE_REASON }] },
      { nodeId: 'AI', number: '2', title: 'AI', count: 2, images: [{ position: 1, caption: '图一', reason: '不存在' }, { position: 2, caption: '图二', reason: AI_IMAGE_PENDING_REASON }] },
    ]);
    expect(summary.message).toContain('4 张图片无法导出');
  });

  it('明细条数、文字长度有上限，每节的张数仍然准确', () => {
    const count = MISSING_IMAGE_DETAILS_MAX + 5;
    const content = Array.from({ length: count }, () => `![${'长'.repeat(300)}\u0007](x.png)`).join('\n\n');
    const [section] = summarizeDocumentExport(assemble([item('甲', 'manual-fill', content)], new Map()), []).missingImages;
    expect(section!.count).toBe(count);
    expect(section!.images).toHaveLength(MISSING_IMAGE_DETAILS_MAX);
    expect([...section!.images[0]!.caption]).toHaveLength(200);
    expect(section!.images[0]!.caption.endsWith('…')).toBe(true);
  });
});
