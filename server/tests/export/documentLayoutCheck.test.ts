// 格式自检的整本组装（src/export/documentHtml.ts 的 assembleDocumentHtml + layoutCheck，路线图第 8 步 8.10h2）：
// - 与桌面版的对照：fixtures/documentLayoutCheckCases.json 由 fixtures/generateDocumentLayoutCheckExpected.mjs 运行桌面版
//   technicalPlanExport.build({ layoutCheck: true }) 生成（交给 OpenXmlHelper 的 HTML 与 layoutSources，或错误）。服务端对每条用例必须
//   得到相同的 HTML（图片产物 id 换回工作区路径后）、相同的来源与相同的错误说明；
// - 服务端独有的规则：配图引用换成小写的产物 id 并记入 layoutAssetRefs、不合格的工作区路径与没有对应关系的配图按“图片文件不存在”、
//   错误代码、非自检的组装不受影响。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  aiSectionFile,
  assembleDocumentHtml,
  DocumentHtmlError,
  LAYOUT_SECTION_INVALID_CODE,
  type DocumentLayoutCheck,
  type DocumentSnapshot,
} from '../../src/export/documentHtml.ts';
import type { LayoutSource } from '../../src/technicalPlan/contentLayoutCheck.ts';
import { layoutImageArtifactResolver } from '../../src/technicalPlan/contentLayoutInspection.ts';
import { createContentImageAssets } from '../../src/technicalPlan/contentSectionImageRender.ts';
import { contentSectionFile } from '../../src/technicalPlan/contentWriting.ts';
import type { TechnicalPlanOutlineItem } from '../../src/technicalPlan/outline.ts';

interface FixtureItem {
  id: string;
  title: string;
  content_mode?: string;
  content_mode_note?: string;
  content?: string;
  children?: FixtureItem[];
}

interface LayoutCheckCase {
  name: string;
  snapshot: { project_name?: string; export_template_scope: 'ai-only' | 'document'; outline: FixtureItem[] };
  files: Record<string, string>;
  images: string[];
  expected: { html: string; layoutSources: LayoutSource[] } | { error: string };
}

const cases = JSON.parse(readFileSync(new URL('./fixtures/documentLayoutCheckCases.json', import.meta.url), 'utf8')) as LayoutCheckCase[];

/** 每张工作区图片对应一个固定的产物 id（大写，验证引用统一为小写）。 */
function artifactId(name: string): string {
  const hex = Buffer.from(name).toString('hex').padStart(12, '0').slice(-12);
  return `00000000-0000-4000-8000-${hex}`.toUpperCase();
}

function toServerOutline(items: FixtureItem[]): TechnicalPlanOutlineItem[] {
  return items.map((item) => ({
    ...(item as Omit<TechnicalPlanOutlineItem, 'number' | 'description' | 'children'>),
    description: '',
    number: '',
    ...(item.children ? { children: toServerOutline(item.children) } : {}),
  }));
}

function snapshotOf(item: Pick<LayoutCheckCase, 'snapshot'>): DocumentSnapshot {
  return {
    projectName: item.snapshot.project_name ?? null,
    exportTemplateScope: item.snapshot.export_template_scope,
    outline: toServerOutline(item.snapshot.outline),
  };
}

/** 工作区中存在的图片（图片/<名称>.png）经配图工具的对应关系换成产物 id（与任务的做法相同）。 */
function layoutCheckOf(files: Record<string, string>, images: readonly string[]): DocumentLayoutCheck {
  const assets = new Map(images.map((name) => [`图片/${name}.png`, artifactId(name).toLowerCase()]));
  return { sections: new Map(Object.entries(files)), imageArtifactId: layoutImageArtifactResolver({ artifactId: (path) => assets.get(path) }) };
}

function runServer(item: LayoutCheckCase): LayoutCheckCase['expected'] {
  const names = new Map(item.images.map((name) => [artifactId(name).toLowerCase(), name]));
  let document;
  try {
    document = assembleDocumentHtml(snapshotOf(item), { layoutCheck: layoutCheckOf(item.files, item.images) });
  } catch (error) {
    expect(error).toBeInstanceOf(DocumentHtmlError);
    return { error: (error as Error).message };
  }
  expect(document.layoutAssetRefs.every((ref) => names.has(ref))).toBe(true);
  return {
    html: document.html.replace(/data-app-asset-ref="([^"]+)"/g, (_m, ref: string) => `data-app-asset-ref="图片/${names.get(ref) ?? `?${ref}`}.png"`),
    layoutSources: document.layoutSources,
  };
}

describe('格式自检的整本组装：与桌面版的对照', () => {
  it('用例覆盖成功与各种失败', () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
    expect(new Set(cases.map((item) => item.name)).size).toBe(cases.length);
    expect(cases.filter((item) => 'html' in item.expected).length).toBeGreaterThanOrEqual(8);
    expect(cases.filter((item) => 'error' in item.expected).length).toBeGreaterThanOrEqual(7);
  });

  it.each(cases.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    expect(runServer(item)).toEqual(item.expected);
  });
});

const ai = (id: string, title: string): TechnicalPlanOutlineItem => ({ id, title, description: '', number: '', content_mode: 'ai-generate' });
const ID_A = '0123abcd-0000-4000-8000-00000000000a';
const MANUAL_IMAGE = '0123abcd-0000-4000-8000-0000000000bb';

describe('格式自检的整本组装：服务端的规则', () => {
  it('AI 小节的文件名与写作阶段相同', () => {
    for (const id of ['s1', '节 一/2', '0b6f1f8e-3c1a-4d0e-9a51-0e2f7f9d1a01']) expect(aiSectionFile(id)).toBe(contentSectionFile(id));
  });

  it('配图换成小写的产物 id，AI 小节的引用另记在 layoutAssetRefs 中，人工正文的图片照常收集', () => {
    const snapshot: DocumentSnapshot = {
      exportTemplateScope: 'document',
      outline: [ai('s1', '甲'), { id: 'm1', title: '人工', description: '', number: '', content_mode: 'manual-fill', content: `![图](/api/artifacts/${MANUAL_IMAGE}/content)` }, ai('s2', '乙')],
    };
    const figure = (id: string) => `<figure id="${id}" data-app-size="wide"><img alt="x" data-app-asset-ref="图片/a.png"><figcaption>图</figcaption></figure>`;
    const document = assembleDocumentHtml(snapshot, {
      layoutCheck: { sections: new Map([['s1', figure('f1')], ['s2', figure('f2')]]), imageArtifactId: () => ID_A.toUpperCase() },
    });
    expect(document.layoutAssetRefs).toEqual([ID_A]);
    expect(document.assetRefs).toEqual([ID_A, MANUAL_IMAGE]);
    expect(document.imageSections.get(ID_A)).toEqual(['1 甲', '3 乙']);
    expect(document.html).toContain(`data-app-asset-ref="${ID_A}"`);
    expect(document.html).not.toContain('图片/a.png');
    expect(document.skippedCount).toBe(0);
    expect(document.warnings).toEqual([]);
  });

  it('工作区外、绝对或带协议的路径与配图工具没有写入的图片都按“图片文件不存在”', () => {
    const path = `图片/${ID_A}.png`;
    const assets = createContentImageAssets();
    assets.record(path, ID_A);
    const resolve = layoutImageArtifactResolver(assets);
    expect(resolve(path)).toBe(ID_A);
    expect(resolve(`./${path}`)).toBe(ID_A);
    for (const reference of [`图片/../${path}`, `/${path}`, 'https://example.com/a.png', `图片\\${ID_A}.png`, '图片/b.png', '']) {
      expect(resolve(reference)).toBeUndefined();
    }
    const run = (reference: string) =>
      assembleDocumentHtml({ exportTemplateScope: 'document', outline: [ai('s1', '甲')] }, {
        layoutCheck: { sections: new Map([['s1', `<figure id="f" data-app-size="wide"><img alt="x" data-app-asset-ref="${reference}"></figure>`]]), imageArtifactId: resolve },
      });
    expect(() => run(`图片/../${path}`)).toThrow(`小节 1 甲 导出失败：图片文件不存在：图片/../${path}`);
    expect(() => run(path)).not.toThrow();
  });

  it('AI 小节的问题使用独立的错误代码，文件为 null 与没有这一项相同', () => {
    const error = (() => {
      try {
        assembleDocumentHtml({ exportTemplateScope: 'document', outline: [ai('s1', '甲')] }, { layoutCheck: { sections: new Map([['s1', null]]), imageArtifactId: () => undefined } });
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(DocumentHtmlError);
    expect(error).toMatchObject({ code: LAYOUT_SECTION_INVALID_CODE, message: '小节 1 甲 导出失败：正文文件不存在：正文/s1.html' });
  });

  it('不是格式自检时 AI 小节仍按“正文未生成”，没有定位标记与来源', () => {
    const document = assembleDocumentHtml({ exportTemplateScope: 'document', outline: [ai('s1', '甲')] });
    expect(document.html).not.toContain('APPMARKLAYOUT');
    expect(document.layoutSources).toEqual([]);
    expect(document.layoutAssetRefs).toEqual([]);
    expect(document.skippedCount).toBe(1);
  });

  it('定位标记的序号按写入顺序连续编号（2,000 个顶层块）', () => {
    const html = Array.from({ length: 2_000 }, (_, index) => `<p id="p${index}">段落 ${index}</p>`).join('\n');
    const document = assembleDocumentHtml({ exportTemplateScope: 'document', outline: [ai('s1', '甲')] }, {
      layoutCheck: { sections: new Map([['s1', html]]), imageArtifactId: () => undefined },
    });
    expect(document.layoutSources).toHaveLength(2_001);
    expect(document.layoutSources.every((source, index) => source.name === `app_layout_${index}`)).toBe(true);
    expect(document.layoutSources.at(-2)).toMatchObject({ block_index: 1_999, text: '段落 1999' });
    expect(document.layoutSources.at(-1)).toEqual({ name: 'app_layout_2000', section_id: 's1', heading: 1 });
  });
});
