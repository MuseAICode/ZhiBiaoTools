// 小节 Word 预览的预览副本（路线图第 8 步 8.12c，src/export/sectionPreview.ts）与桌面版 previewContentSection 交给 Word 助手的 HTML 对照：
// 桌面版的结果由 fixtures/generateSectionPreviewExpected.mjs 预先生成，每个输入都须逐字相同。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sectionPreviewHtml } from '../../src/export/sectionPreview.ts';

const { cases } = JSON.parse(readFileSync(new URL('./fixtures/sectionPreviewCases.json', import.meta.url), 'utf8')) as {
  cases: { name: string; html: string; available: string[]; expected: string | null }[];
};

describe('sectionPreviewHtml（与桌面版对照）', () => {
  it('样本覆盖占位、可用图片与没有正文', () => {
    expect(cases.length).toBeGreaterThan(50);
    expect(cases.filter((item) => item.expected?.includes('图片生成中：')).length).toBeGreaterThan(8);
    expect(cases.some((item) => item.expected?.includes('<p>图片生成中</p>'))).toBe(true);
    expect(cases.some((item) => item.expected && item.available.length > 0 && !item.expected.includes('图片生成中'))).toBe(true);
  });

  it.each(cases.filter((item) => item.expected !== null))('$name', ({ html, available, expected }) => {
    const copy = sectionPreviewHtml(html, (ref) => available.includes(ref));
    expect(copy.html).toBe(expected);
    if (copy.pendingImages === 0) expect(copy.html).not.toContain('图片生成中');
  });

  it('图注按文字放入占位，不产生标签', () => {
    const copy = sectionPreviewHtml('<figure data-app-size="wide"><img alt="x"><figcaption>&lt;img src=x onerror=alert(1)&gt;</figcaption></figure>', () => true);
    expect(copy).toEqual({ html: '<p>图片生成中：&lt;img src=x onerror=alert(1)&gt;</p>', pendingImages: 1 });
  });
});
