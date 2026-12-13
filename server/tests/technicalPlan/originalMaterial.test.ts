// 原方案还原结果的存放与写作材料的纯逻辑（路线图第 8 步 8.11b1，src/technicalPlan/originalMaterial.ts）。桌面版的对应函数是
// contentGenerationTask.cjs 中 runContentGenerationTask 的内部闭包（getOriginalMaterialRuntimeState、restoreOriginalMaterialsIfNeeded
// 中的保存、updateOriginalRestorationStats、existingTotalWords），没有导出，所以按桌面版的代码逐条写出期望；写作材料与写作请求中的底稿
// 与桌面版的逐字对照见 contentWriting.test.ts 与 contentSectionWriting.test.ts。
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ContentPlan, LeafContext } from '../../src/technicalPlan/contentPlanning.ts';
import {
  existingContentWords,
  originalImageAssetRef,
  originalMaterialState,
  originalPlanSourceHash,
  originalRestorationStats,
  restoredContentFile,
  restoredImageRefs,
  restoredSectionMaterial,
} from '../../src/technicalPlan/originalMaterial.ts';
import { calculateOriginalRestoration, createOriginalSource } from '../../src/technicalPlan/originalPlanRestoration.ts';
import { countReadableWords } from '../../src/technicalPlan/readableWords.ts';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const IMAGE_1 = '/api/artifacts/00000000-0000-4000-8000-00000000c001/content';
const IMAGE_2 = '/api/artifacts/00000000-0000-4000-8000-00000000c002/content';

function plan(material: Record<string, unknown> | undefined): ContentPlan {
  return {
    writing_focus: '重点',
    target_words: 1000,
    image_suitability_score: 0,
    image_needed: false,
    knowledge: { item_ids: [] },
    table: { needed: false, purpose: '' },
    original_material: material as unknown as ContentPlan['original_material'],
  };
}

describe('来源哈希', () => {
  it('与桌面版 textHash(originalPlanMarkdown.trim()) 相同：去掉首尾空白后的 sha256', () => {
    expect(originalPlanSourceHash('  # 原方案\n\n正文\n\n')).toBe(sha256('# 原方案\n\n正文'));
    expect(originalPlanSourceHash('')).toBe(sha256(''));
  });
});

describe('有效底稿的判断（与桌面版 getOriginalMaterialRuntimeState 相同）', () => {
  const HASH = sha256('原方案');
  const restored = { restored: true, optimized: false, source_hash: HASH, source_ranges: [{ start_line: 1, end_line: 3 }], restored_words: 10 };

  it('已还原、来源哈希相同、有原文范围、底稿不为空：有效，需要整理扩写；已整理的不需要', () => {
    expect(originalMaterialState({ sourceHash: HASH, plan: plan(restored), content: '底稿' })).toMatchObject({
      validRestored: true,
      needsRestoreRepair: false,
      needsOptimization: true,
      content: '底稿',
    });
    expect(originalMaterialState({ sourceHash: HASH, plan: plan({ ...restored, optimized: true }), content: '底稿' })).toMatchObject({
      validRestored: true,
      needsOptimization: false,
    });
  });

  it('原方案变化、没有原文范围、底稿只有空白：失效，需要重新还原', () => {
    for (const [material, content] of [
      [{ ...restored, source_hash: sha256('旧原方案') }, '底稿'],
      [{ ...restored, source_ranges: [] }, '底稿'],
      [restored, ' \n\t'],
      [restored, ''],
    ] as const) {
      expect(originalMaterialState({ sourceHash: HASH, plan: plan(material), content })).toMatchObject({ validRestored: false, needsRestoreRepair: true, needsOptimization: false });
    }
  });

  it('没有标为已还原、没有编排、编排的 original_material 不是对象：无效，也不需要处理', () => {
    for (const value of [plan({ ...restored, restored: false }), plan(undefined), plan('x' as never), null, undefined]) {
      expect(originalMaterialState({ sourceHash: HASH, plan: value, content: '底稿' })).toMatchObject({ validRestored: false, needsRestoreRepair: false, needsOptimization: false });
    }
  });

  it('没有原方案：都不需要处理（桌面版直接返回）', () => {
    expect(originalMaterialState({ sourceHash: null, plan: plan(restored), content: '底稿' })).toMatchObject({ validRestored: false, needsRestoreRepair: false, needsOptimization: false });
  });

  it('original_material 按桌面版 normalizeOriginalMaterial 规范化（范围只留行号，字数非负）', () => {
    const state = originalMaterialState({
      sourceHash: HASH,
      plan: plan({ ...restored, source_ranges: [{ start_line: 2, end_line: 4, node_id: 'x' }], restored_words: -5, restored_at: '2026-12-13T00:00:00.000Z', extra: 1 }),
      content: '底稿',
    });
    expect(state.originalMaterial).toEqual({
      restored: true,
      optimized: false,
      source_hash: HASH,
      source_ranges: [{ start_line: 2, end_line: 4 }],
      restored_words: 0,
      restored_at: '2026-12-13T00:00:00.000Z',
    });
  });
});

describe('一节还原结果的保存内容（与桌面版 restoreOriginalMaterialsIfNeeded 相同）', () => {
  const HASH = sha256('原方案');

  it('分配给本节：底稿统一换行、去掉首尾空白，original_material 记下来源哈希、原文范围、字数与时间，未整理', () => {
    const content = '\r\n### 标题\r\n\r\n正文一行\r第二行  \n';
    const result = restoredSectionMaterial({
      assignment: { node_id: 'n1', source_ranges: [{ start_line: 3, end_line: 9 }], heading_edits: [{ line: 3, content: '标题' }], content },
      sourceHash: HASH,
      restoredAt: '2026-12-13T01:02:03.000Z',
    });
    expect(result.content).toBe('### 标题\n\n正文一行\n第二行');
    expect(result.originalMaterial).toEqual({
      restored: true,
      optimized: false,
      source_hash: HASH,
      source_ranges: [{ start_line: 3, end_line: 9 }],
      restored_words: countReadableWords('### 标题\n\n正文一行\n第二行'),
      restored_at: '2026-12-13T01:02:03.000Z',
    });
  });

  it('没有分配给本节：底稿为空，标为未还原（之后不是有效底稿）', () => {
    const result = restoredSectionMaterial({ assignment: undefined, sourceHash: HASH, restoredAt: '2026-12-13T01:02:03.000Z' });
    expect(result).toEqual({
      content: '',
      originalMaterial: { restored: false, optimized: false, source_hash: HASH, source_ranges: [], restored_words: 0, restored_at: '2026-12-13T01:02:03.000Z' },
    });
    expect(originalMaterialState({ sourceHash: HASH, plan: plan(result.originalMaterial as never), content: result.content }).validRestored).toBe(false);
  });
});

describe('还原率（与桌面版 updateOriginalRestorationStats 相同）', () => {
  it('只统计有效底稿的原文范围，重复引用同一原文段只计一次', () => {
    const markdown = `第一段内容\n第二段内容\n![图](${IMAGE_1})\n第四段内容\n第五段内容`;
    const source = createOriginalSource(markdown);
    const hash = originalPlanSourceHash(markdown);
    const state = (ranges: { start_line: number; end_line: number }[], sourceHash = hash, content = '底稿') =>
      originalMaterialState({ sourceHash: hash, plan: plan({ restored: true, source_hash: sourceHash, source_ranges: ranges }), content });
    const states = [state([{ start_line: 1, end_line: 3 }]), state([{ start_line: 2, end_line: 2 }]), state([{ start_line: 4, end_line: 5 }], sha256('旧')), state([{ start_line: 5, end_line: 5 }], hash, '')];
    expect(originalRestorationStats(source, states, hash)).toEqual(calculateOriginalRestoration(source, [{ start_line: 1, end_line: 3 }, { start_line: 2, end_line: 2 }], hash));
    expect(originalRestorationStats(source, states, hash)).toMatchObject({ total_images: 1, restored_images: 1 });
  });
});

describe('写作材料中的底稿', () => {
  it('底稿文件按小节 id 编码（与桌面版相同）', () => {
    expect(restoredContentFile('00000000-0000-4000-8000-000000000001')).toBe('已还原内容/00000000-0000-4000-8000-000000000001.md');
    expect(restoredContentFile('a/b c')).toBe('已还原内容/a%2Fb%20c.md');
  });

  it('原图的工作区副本：原图/<原图引用的 sha256><图片产物名称的扩展名>；Markdown 与表格中的 img 都识别，去重且保持首次出现的顺序', () => {
    expect(originalImageAssetRef(IMAGE_1, 'image-0001.png')).toBe(`原图/${sha256(IMAGE_1)}.png`);
    expect(originalImageAssetRef(IMAGE_1, 'image-0001')).toBe(`原图/${sha256(IMAGE_1)}`);
    const names = new Map([
      [IMAGE_1, 'image-0001.png'],
      [IMAGE_2, 'image-0002.jpg'],
    ]);
    const content = `<table><tr><td><img src="${IMAGE_2}"></td></tr></table>\n\n![a](${IMAGE_1})\n\n![b](${IMAGE_2})\n\n![远程](https://example.com/a.png)`;
    expect(restoredImageRefs(content, (ref) => names.get(ref)!)).toEqual([
      { source_ref: IMAGE_2, asset_ref: `原图/${sha256(IMAGE_2)}.jpg` },
      { source_ref: IMAGE_1, asset_ref: `原图/${sha256(IMAGE_1)}.png` },
    ]);
    expect(restoredImageRefs('没有原图', () => {
      throw new Error('unexpected');
    })).toEqual([]);
  });

  it('全文已有字数（与桌面版 existingTotalWords 相同）：有保存字数的用保存的字数，否则统计底稿或目录中的正文', () => {
    const leaves = [{ item: { id: 'a', content: '目录正文甲' } }, { item: { id: 'b' } }, { item: { id: 'c', content: '目录正文丙' } }, { item: { id: 'd' } }] as unknown as LeafContext[];
    const contents: Record<string, string> = { b: '底稿乙乙', c: '' };
    expect(existingContentWords(leaves, { a: 100, d: 0 }, (id) => contents[id] ?? '')).toBe(100 + countReadableWords('底稿乙乙') + countReadableWords('目录正文丙') + 0);
    expect(existingContentWords(leaves, { a: '100' }, (id) => contents[id] ?? '')).toBe(
      countReadableWords('目录正文甲') + countReadableWords('底稿乙乙') + countReadableWords('目录正文丙'),
    );
  });
});
