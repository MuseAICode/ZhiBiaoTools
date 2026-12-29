// AI 小节单独转换 Word 在真实 export-section 沙箱中的流程（路线图 8.10g1；src/export/section.ts、server/sandbox/export/entry.mjs 的
// section 模式）：入库正文形态的受限 HTML（块分隔注释、figure、表格）与按需从对象存储读取的配图经真实的 Docker 驱动（CI 中为
// gVisor）完成整个流程——新建沙箱、流式放入、执行登记的命令、取回并校验输出、销毁沙箱。危险内容的清洗在入库时
// （sectionBodies.ts 的白名单），这里放入的是入库后的形态。
// - 非整本转换（与桌面版 createRestrictedHtmlDocx 相同）：正文进入 docx，PNG 配图原样嵌入，装饰在页眉页脚中；
// - 没有放入的引用（不可见的产物）由助手原位提示，不使本节转换失败，imageWarnings 中只有它；
// - 小节预览（8.12c）：入库的正文经预览副本转换，WebP（含动图）转成 PNG、内容损坏的原位提示，缺图处为“图片生成中”。
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { DocumentExportAsset, DocumentExportContext } from '../../../src/export/document.ts';
import { renderContentSectionDocx } from '../../../src/export/section.ts';
import { sectionPreviewHtml } from '../../../src/export/sectionPreview.ts';
import type { StoredObject } from '../../../src/files/objectStore.ts';
import type { SandboxDriver } from '../../../src/sandbox/driver.ts';
import { prepareSectionBody } from '../../../src/technicalPlan/sectionBodies.ts';
import { normalizeExportFormat } from '../../../src/templates/exportFormat.ts';
import { RESTRICTED_HTML_BLOCK_MARKER } from '../../../src/templates/restrictedHtml.ts';
import { sandboxEnv } from './env.ts';
import { grayPng, readZipEntries } from './exportFixtures.ts';
import { createIsolationHarness } from './isolationSuite.ts';

const harness = createIsolationHarness('export-section', sandboxEnv.exportImage ?? '');
const PNG = grayPng(64, 48);
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const DECORATED_PAGE = { header_footer_style: 'band', header_enabled: true, header_text: '小节页眉' };

function trackingDriver() {
  const created: string[] = [];
  const destroyed: string[] = [];
  const driver: SandboxDriver = {
    async create(name, options) {
      const ref = await harness.driver.create(name, options);
      created.push(ref.id);
      return ref;
    },
    copyIn: (ref, files, options) => harness.driver.copyIn(ref, files, options),
    exec: (ref, command, args, options) => harness.driver.exec(ref, command, args, options),
    copyOut: (ref, options) => harness.driver.copyOut(ref, options),
    async destroy(ref) {
      destroyed.push(ref.id);
      await harness.driver.destroy(ref);
    },
  };
  return { driver, created, destroyed };
}

function contextOf(driver: SandboxDriver): DocumentExportContext {
  return { jobId: randomUUID(), signal: new AbortController().signal, sandbox: driver, log: async () => {}, setProgress: async () => {} };
}

const figure = (id: string, caption: string) => `<figure data-app-size="wide" data-app-fit="contain"><img alt="${caption}" data-app-asset-ref="${id}"><figcaption>${caption}</figcaption></figure>`;

/** docx 中按文档顺序引用的图片部件（document.xml 中 r:embed 的顺序）。 */
function embeddedImages(docx: Map<string, Buffer>): Buffer[] {
  const rels = docx.get('word/_rels/document.xml.rels')!.toString('utf8');
  const targets = new Map([...rels.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="([^"]+)"/g)].map((match) => [match[1] ?? match[4]!, match[2] ?? match[3]!]));
  const xml = docx.get('word/document.xml')!.toString('utf8');
  return [...xml.matchAll(/r:embed="([^"]+)"/g)].map((match) => {
    const target = targets.get(match[1]!)!;
    return docx.get(target.startsWith('/') ? target.slice(1) : `word/${target}`)!;
  });
}

describe.runIf(sandboxEnv.exportImage)('AI section in the export-section sandbox', () => {
  it('converts the section body, embeds the PNG, reports the image that was not put in, and destroys the sandbox', async () => {
    const good = randomUUID();
    const hidden = randomUUID();
    const html = [
      '<p>小节正文的第一段。</p>',
      figure(good, '图 1 可用配图'),
      '<table data-app-preset="headerRow"><caption>工期安排</caption><thead><tr><th scope="col">项目</th><th scope="col">说明</th></tr></thead><tbody><tr><td>工期</td><td>90 天</td></tr></tbody></table>',
      figure(hidden, '图 2 不可见'),
      '<p>最后一段。</p>',
    ].join('\n<!-- app:block -->\n');
    const objects = new Map([[`org/x/artifacts/${good}`, PNG]]);
    const store = {
      async get(key: string): Promise<StoredObject | null> {
        const data = objects.get(key);
        return data ? { body: Readable.from([data]), size: data.length } : null;
      },
    };
    const assets: DocumentExportAsset[] = [
      { id: good, mime: 'image/png', size: PNG.length, storageKey: `org/x/artifacts/${good}` },
    ];
    const { driver, created, destroyed } = trackingDriver();
    const started = Date.now();
    const output = await renderContentSectionDocx(contextOf(driver), store, { html, exportFormat: normalizeExportFormat({ page: DECORATED_PAGE }), assets });
    const elapsedMs = Date.now() - started;

    expect(output.blockCount).toBeGreaterThan(0);
    expect(output.imageWarnings).toEqual([hidden]);
    const docx = readZipEntries(output.docx);
    const text = docx.get('word/document.xml')!.toString('utf8');
    for (const expected of ['小节正文的第一段', '图 1 可用配图', '工期', '90 天', '最后一段']) expect(text, expected).toContain(expected);
    expect(embeddedImages(docx).map(sha256)).toEqual([sha256(PNG)]);
    expect([...docx.keys()].some((name) => /^word\/header\d+\.xml$/.test(name))).toBe(true);
    expect(created).toHaveLength(1);
    expect(destroyed).toEqual(created);
    console.info(JSON.stringify({ runtime: sandboxEnv.runtime, template: 'export-section', elapsedMs }));
  }, 180_000);

  it('converts the preview copy of a stored body: WebP becomes PNG, a corrupt WebP is noted in place, a pending image reads 图片生成中', async () => {
    const sample = (name: string) => readFileSync(new URL(`../samples/webp/${name}.webp`, import.meta.url));
    const corrupt = Buffer.from(sample('opaque-lossy'));
    corrupt.fill(0xab, 30);
    const images = [sample('lossless-alpha'), sample('animated'), corrupt].map((data) => ({ id: randomUUID(), data }));
    const pending = randomUUID();
    const block = (id: string, ref: string, caption: string) =>
      `<figure id="${id}" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示词不显示</template><img alt="说明" data-app-asset-ref="${ref}"><figcaption>${caption}</figcaption></figure>`;
    const { html } = prepareSectionBody([
      '<p id="p1">预览正文。</p>', ...images.map((item, index) => block(`f${index}`, item.id, `配图 ${index}`)), block('f9', pending, '尚未生成的图'), '<p id="p2">结尾。</p>',
    ].map((part) => `${RESTRICTED_HTML_BLOCK_MARKER}\n${part}`).join('\n'));
    const copy = sectionPreviewHtml(html, (ref) => images.some((item) => item.id === ref));
    expect(copy.pendingImages).toBe(1);
    const assets = images.map((item): DocumentExportAsset => ({ id: item.id, mime: 'image/webp', size: item.data.length, storageKey: item.id }));
    const store = {
      async get(key: string): Promise<StoredObject | null> {
        const item = images.find((candidate) => candidate.id === key);
        return item ? { body: Readable.from([item.data]), size: item.data.length } : null;
      },
    };
    const { driver, created, destroyed } = trackingDriver();
    const started = Date.now();
    const output = await renderContentSectionDocx(contextOf(driver), store, { html: copy.html, exportFormat: normalizeExportFormat({ page: DECORATED_PAGE }), assets });
    console.info(JSON.stringify({ runtime: sandboxEnv.runtime, template: 'export-section', webpConversions: images.length, elapsedMs: Date.now() - started }));
    expect(output.imageWarnings).toEqual([images[2]!.id]);
    const docx = readZipEntries(output.docx);
    expect([...docx.keys()].filter((name) => name.toLowerCase().endsWith('.webp'))).toEqual([]);
    expect(docx.get('[Content_Types].xml')!.toString('utf8')).not.toContain('image/webp');
    const embedded = embeddedImages(docx);
    expect(embedded).toHaveLength(2);
    for (const data of embedded) expect(data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const text = docx.get('word/document.xml')!.toString('utf8').replace(/<[^>]+>/g, '');
    for (const expected of ['预览正文。', '图片生成中：尚未生成的图', '图片无法导出', '结尾。']) expect(text).toContain(expected);
    expect(text).not.toContain('提示词不显示');
    expect(destroyed).toEqual(created);
  }, 180_000);
});
