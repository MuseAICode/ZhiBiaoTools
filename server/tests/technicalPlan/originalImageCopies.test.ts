// 正文中原图引用的核对（路线图第 8 步 8.11b2，src/technicalPlan/originalImageCopies.ts）与原图副本路径进入配图的对应关系。桌面版的
// validateOriginalImages（originalPlanRestoration.cjs）按本机地址比较，这里按 Web 版的工作区副本路径逐条写出与它相同的规则：原图逐一
// 相同（顺序与次数不变）、不能引入不属于本节的原图、不是原图的引用不参与。复制原图（读写存储与数据库）见
// tests/db/technicalPlanContentGeneration.test.ts。
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentRun } from '../../src/agent/execution.ts';
import { createContentImageAssets, parseContentImageAssetsState } from '../../src/technicalPlan/contentSectionImageRender.ts';
import { inspectWriting } from '../../src/technicalPlan/contentWritingStage.ts';
import {
  assertOriginalImages,
  ORIGINAL_IMAGES_MESSAGE,
  originalImageIssues,
  originalImageRefsIn,
  originalImagesMatch,
} from '../../src/technicalPlan/originalImageCopies.ts';
import { expectedOriginalImageAssetRefs, isOriginalImageAssetPath, originalImageAssetRef } from '../../src/technicalPlan/originalMaterial.ts';

const IMAGE_1 = '/api/artifacts/00000000-0000-4000-8000-00000000c001/content';
const IMAGE_2 = '/api/artifacts/00000000-0000-4000-8000-00000000c002/content';
const IMAGE_3 = '/api/artifacts/00000000-0000-4000-8000-00000000c003/content';
const NAMES: Record<string, string> = { [IMAGE_1]: 'image-0001.png', [IMAGE_2]: 'image-0002.jpg', [IMAGE_3]: 'image-0003.gif' };
const ref = (image: string) => originalImageAssetRef(image, NAMES[image]!);
const A = ref(IMAGE_1);
const B = ref(IMAGE_2);
const C = ref(IMAGE_3);

const figure = (reference: string, id = 'f1') =>
  `<figure id="${id}" data-app-generation="aiImage" data-app-size="wide"><template data-app-role="prompt">复用原方案图片，不重新生成</template><img alt="图" data-app-asset-ref="${reference}"><figcaption>图</figcaption></figure>`;

describe('原图的副本路径', () => {
  it('isOriginalImageAssetPath：只认 originalImageAssetRef 给出的形式（64 位小写十六进制与解析任务入库的五种扩展名）', () => {
    const hash = createHash('sha256').update(IMAGE_1, 'utf8').digest('hex');
    expect(A).toBe(`原图/${hash}.png`);
    for (const extension of ['png', 'jpg', 'gif', 'webp', 'bmp']) expect(isOriginalImageAssetPath(`原图/${hash}.${extension}`)).toBe(true);
    for (const path of [`原图/${hash}`, `原图/${hash}.jpeg`, `原图/${hash}.PNG`, `原图/${hash.toUpperCase()}.png`, `原图/${hash.slice(1)}.png`, `原图/x/${hash}.png`, `图片/${hash}.png`, `./原图/${hash}.png`]) {
      expect(isOriginalImageAssetPath(path)).toBe(false);
    }
  });

  it('expectedOriginalImageAssetRefs：底稿中的原图按出现顺序与次数（Markdown 与 HTML 表格中的都算），不去重', () => {
    const content = `![一](${IMAGE_1})\n\n<table><tr><td><img src="${IMAGE_2}"></td></tr></table>\n\n![再一次](${IMAGE_1})`;
    expect(expectedOriginalImageAssetRefs(content, (source) => NAMES[source]!)).toEqual([A, B, A]);
    expect(expectedOriginalImageAssetRefs('没有图片', () => 'x')).toEqual([]);
  });

  it('配图的对应关系接受原图副本路径（8.11b2），检查点中的也接受；其他形式仍拒绝', () => {
    const assets = createContentImageAssets();
    assets.record(A, '00000000-0000-4000-8000-0000000000a1');
    assets.record('图片/00000000-0000-4000-8000-0000000000b1.png', '00000000-0000-4000-8000-0000000000a2');
    expect(assets.artifactId(A)).toBe('00000000-0000-4000-8000-0000000000a1');
    expect(parseContentImageAssetsState(assets.state())).toEqual(assets.state());
    expect(() => assets.record('原图/abc.png', '00000000-0000-4000-8000-0000000000a3')).toThrow(TypeError);
    expect(() => parseContentImageAssetsState({ assets: { '原图/abc.png': '00000000-0000-4000-8000-0000000000a3' } })).toThrow(TypeError);
  });
});

describe('正文中的原图（与桌面版 validateOriginalImages 相同的规则）', () => {
  it('originalImageRefsIn：按文档顺序取原图引用（含 template 中的 img，路径规范化），其他引用不参与', () => {
    const html = `${figure(A)}<p>文字</p><img data-app-asset-ref="图片/00000000-0000-4000-8000-0000000000b1.png"><template><img data-app-asset-ref="${B}"></template>${figure(`./${A}`, 'f2')}<img data-app-asset-ref="/${C}"><img src="${C}">`;
    expect(originalImageRefsIn(html)).toEqual([A, B, A]);
  });

  it('originalImagesMatch：逐一相同时通过；遗漏、重复、顺序改变、引入其他原图都不通过；没有原图的小节不能出现原图', () => {
    const expected = [A, B];
    const generated = '<img data-app-asset-ref="图片/00000000-0000-4000-8000-0000000000b1.png">';
    expect(originalImagesMatch(`${figure(A)}${generated}${figure(B, 'f2')}`, expected)).toBe(true);
    expect(originalImagesMatch(figure(A), expected)).toBe(false);
    expect(originalImagesMatch(`${figure(A)}${figure(B, 'f2')}${figure(B, 'f3')}`, expected)).toBe(false);
    expect(originalImagesMatch(`${figure(B)}${figure(A, 'f2')}`, expected)).toBe(false);
    expect(originalImagesMatch(`${figure(A)}${figure(C, 'f2')}${figure(B, 'f3')}`, expected)).toBe(false);
    expect(originalImagesMatch(generated, [])).toBe(true);
    expect(originalImagesMatch(figure(C), [])).toBe(false);
    // 期望中有重复时，正文中的次数须相同。
    expect(originalImagesMatch(`${figure(A)}${figure(A, 'f2')}`, [A, A])).toBe(true);
    expect(originalImagesMatch(figure(A), [A, A])).toBe(false);
  });

  const targets = [
    { id: 's1', number: '1.1', title: '第一节', file: '正文/s1.html' },
    { id: 's2', title: '第二节', file: '正文/s2.html' },
    { id: 's3', title: '第三节', file: '正文/s3.html' },
  ];

  it('originalImageIssues：不符的小节为阻塞问题（image-ref，不交给修复子任务，说明与桌面版相同）；没有期望（项目没有原方案）与读不出的小节跳过', () => {
    const files = new Map([
      ['正文/s1.html', { size: 1, data: Buffer.from(figure(B)) }],
      ['正文/s2.html', { size: 1, data: Buffer.from(figure(C)) }],
      ['正文/s3.html', { size: 1, data: null }],
    ]);
    expect(originalImageIssues(targets, files, new Map([['s1', [A]], ['s2', [C]], ['s3', [A]]]))).toEqual([
      { section_id: 's1', number: '1.1', title: '第一节', file: '正文/s1.html', type: 'image-ref', severity: 'blocking', message: ORIGINAL_IMAGES_MESSAGE, fixable: false },
    ]);
    expect(ORIGINAL_IMAGES_MESSAGE).toBe('原方案图片遗漏、重复或顺序/归属改变，请原样保留本小节全部原图引用');
    expect(originalImageIssues(targets, files, new Map())).toEqual([]);
    expect(originalImageIssues(targets, files, new Map([['s2', []]]))).toHaveLength(1);
  });

  it('assertOriginalImages：入库前不符时按正文不可用失败；没有期望的小节不核对', () => {
    expect(() => assertOriginalImages([{ nodeId: 's1', html: figure(A) }, { nodeId: 's2', html: figure(C) }], new Map([['s1', [A]]]))).not.toThrow();
    expect(() => assertOriginalImages([{ nodeId: 's1', html: '<p>原图被删掉</p>' }], new Map([['s1', [A]]]))).toThrow(
      expect.objectContaining({ code: 'TECHNICAL_PLAN_CONTENT_INVALID', message: '正文结果不可用' }),
    );
  });

  it('inspectWriting：提交校验带上原图的问题（原图副本存在、已有对应的产物时只报原图不符）', async () => {
    const html = `<!-- app:block -->\n<p id="s_p001">正文说明。</p>\n<!-- app:block -->\n${figure(B, 's_f001').replace('<figure ', '<figure data-app-fit="contain" ')}`;
    const workspace = new Map<string, Buffer>([
      ['正文生成结果.json', Buffer.from(JSON.stringify({ sections: [{ section_id: 's1', file: '正文/s1.html', words: 5 }] }))],
      ['正文/s1.html', Buffer.from(html)],
      [B, Buffer.from('jpg')],
    ]);
    const run = {
      async readFiles(paths: readonly string[]) {
        return new Map(paths.filter((path) => workspace.has(path)).map((path) => [path, { size: workspace.get(path)!.length, data: workspace.get(path)! }]));
      },
    } as unknown as Pick<AgentRun, 'readFiles'>;
    const assets = createContentImageAssets();
    assets.record(B, '00000000-0000-4000-8000-0000000000a2');
    const protection = { recorded: () => null };
    const target = [targets[0]!];
    const passed = await inspectWriting(run, target, protection, assets, new Map([['s1', [B]]]));
    expect(passed.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    const failed = await inspectWriting(run, target, protection, assets, new Map([['s1', [A]]]));
    expect(failed.issues.filter((issue) => issue.severity === 'blocking')).toEqual([expect.objectContaining({ section_id: 's1', type: 'image-ref', message: ORIGINAL_IMAGES_MESSAGE })]);
  });
});
