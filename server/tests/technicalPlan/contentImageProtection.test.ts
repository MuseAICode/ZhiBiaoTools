// 图片保护的图片块（src/technicalPlan/contentImageProtection.ts，路线图第 8 步 8.10d4）：
// - imageStructure、imageBlocks 与桌面版（cheerio 1.2.0）逐字相同（fixtures/contentImageProtectionCases.json 的 structure，由
//   generateContentImageProtectionExpected.mjs 预先生成）：template 中的图片、figure 内 template 中的 img（两种父链的差别）、嵌套表格、
//   svg 中 xlink:href 与 href 合并、属性顺序与转义、CRLF、未闭合的 figure；
// - 保护开始时记录、换成新文件后的提交校验结果与桌面版相同（compare：只改文字与表格说明文字不报，图注、增删、顺序、表格布局报
//   image-block 并附原始图片块；与结构问题同时出现时在其后）；
// - 进入保护：记录经 persist 保存后才进入、已进入时不再记录、超过上限时交回 Agent、保存失败时不进入；记录的序列化与解析。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AgentToolRequestRejection } from '../../src/agent/toolRequests.ts';
import {
  captureContentImageRecords,
  CONTENT_IMAGE_RECORD_MAX_BYTES,
  CONTENT_IMAGE_RECORD_TOO_LARGE_MESSAGE,
  createContentImageProtection,
  imageBlocks,
  imageStructure,
  matchesContentImageRecord,
  parseContentImageRecords,
  serializeContentImageRecords,
} from '../../src/technicalPlan/contentImageProtection.ts';
import {
  CONTENT_IMAGE_BLOCK_MESSAGE,
  contentSubmissionRepair,
  inspectContentSection,
  inspectContentSubmission,
  type ContentSubmissionFile,
  type ContentSubmissionTarget,
} from '../../src/technicalPlan/contentSubmission.ts';

interface CompareCase {
  name: string;
  targets: ContentSubmissionTarget[];
  before: Record<string, string>;
  after: Record<string, string>;
  images: string[];
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/contentImageProtectionCases.json', import.meta.url), 'utf8')) as {
  structure: { name: string; html: string }[];
  compare: CompareCase[];
  expected: {
    structure: Record<string, { structure: string; blocks: string[] }>;
    compare: Record<string, { sections: unknown[]; issues: unknown[] }>;
  };
};

const fileOf = (content: string): ContentSubmissionFile => {
  const data = Buffer.from(content, 'utf8');
  return { size: data.length, data };
};

/**
 * 与桌面版的已知差异：parse5 8.1.1（GHSA-wp8c-jm64-5g84 的修复版本）起序列化把属性值中的 < 与 > 转义为 &lt; / &gt;，桌面版的
 * cheerio 1.2.0（parse5 7）不转义；解析后相同。只有“属性顺序与特殊字符”一例的属性值含 <：桌面版的原文与现在的输出。
 */
const PARSE5_ATTRIBUTE_ESCAPE: Record<string, readonly [string, string]> = {
  属性顺序与特殊字符: ['data-a="&quot;x&amp;y<"', 'data-a="&quot;x&amp;y&lt;"'],
};
/** 期望值按已知差异换成现在的输出：结构是 JSON 字符串（引号带反斜杠），图片块是 HTML。 */
function currentOutput(name: string, expected: { structure: string; blocks: string[] }) {
  const escape = PARSE5_ATTRIBUTE_ESCAPE[name];
  if (!escape) return expected;
  const json = (text: string) => JSON.stringify(text).slice(1, -1);
  return { structure: expected.structure.replace(json(escape[0]), json(escape[1])), blocks: expected.blocks.map((block) => block.replace(escape[0], escape[1])) };
}
/** 桌面版结构与图片块中属性值含 < 或 > 的情形（按 HTML 解析后取属性值）。 */
function desktopAttributeAngles(expected: { structure: string; blocks: string[] }): boolean {
  const htmls = [...(JSON.parse(expected.structure) as { images: { html: string }[] }).images.map((image) => image.html), ...expected.blocks];
  return htmls.some((html) => /\s[\w:-]+="[^"]*[<>][^"]*"/.test(html));
}

describe('图片结构与原始图片块与桌面版逐字相同', () => {
  it('属性值转义的已知差异只涉及登记的一例，登记的原文确实出现在桌面版的输出中', () => {
    const angled = Object.entries(FIXTURE.expected.structure).filter(([, expected]) => desktopAttributeAngles(expected)).map(([name]) => name);
    expect(angled).toEqual(Object.keys(PARSE5_ATTRIBUTE_ESCAPE));
    for (const [name, [desktop]] of Object.entries(PARSE5_ATTRIBUTE_ESCAPE)) {
      const expected = FIXTURE.expected.structure[name]!;
      expect(expected.blocks.join('')).toContain(desktop);
      expect(currentOutput(name, expected).structure).not.toBe(expected.structure);
    }
  });

  it.each(FIXTURE.structure.map((item) => [item.name, item] as const))('%s', (name, item) => {
    const expected = currentOutput(name, FIXTURE.expected.structure[name]!);
    expect(imageStructure(item.html)).toBe(expected.structure);
    expect(imageBlocks(item.html)).toEqual(expected.blocks);
  });

  it('覆盖了两种父链不同的情形', () => {
    // figure 内 template 中的 img：结构中只有 figure（真实父链有 figure），图片块中 img 另成一块（cheerio 的 parents 到 template 即停止）。
    const expected = FIXTURE.expected.structure['figure 内 template 中的 img']!;
    expect((JSON.parse(expected.structure) as { images: unknown[] }).images).toHaveLength(1);
    expect(expected.blocks).toHaveLength(2);
    expect(FIXTURE.expected.structure['figure 中的 svg']!.blocks[0]).toContain('<use href="#b"></use>');
  });
});

describe('保护开始后的提交校验与桌面版相同', () => {
  it.each(FIXTURE.compare.map((item) => [item.name, item] as const))('%s', (name, item) => {
    const records = captureContentImageRecords(new Map(Object.entries(item.before)));
    const files = new Map(Object.entries(item.after).map(([path, content]) => [path, fileOf(content)]));
    const inspection = inspectContentSubmission({
      targets: item.targets,
      files,
      existingImages: new Set(item.images),
      recordedImages: (file) => records[file] ?? null,
    });
    // Web 版另加的受限 HTML 问题（入库规则，桌面版没有）排在每节桌面版的问题之后；去掉后与桌面版相同。
    expect({ ...inspection, issues: inspection.issues.filter((issue) => issue.type !== 'restricted-html') }).toEqual(FIXTURE.expected.compare[name]);
    for (const [index, issue] of inspection.issues.entries()) {
      if (issue.type !== 'restricted-html') continue;
      const later = inspection.issues.slice(index + 1);
      expect(later.every((other) => other.type === 'restricted-html' || ('section_id' in other && 'section_id' in issue && other.section_id !== issue.section_id))).toBe(true);
    }
  });

  it('覆盖了报与不报的情形；问题附原始图片块，可由子任务修复', () => {
    const issues = Object.values(FIXTURE.expected.compare).flatMap((value) => value.issues as { type: string; original_image_blocks?: string[]; fixable: boolean; message: string }[]);
    const blocks = issues.filter((issue) => issue.type === 'image-block');
    expect(blocks).toHaveLength(7);
    for (const issue of blocks) {
      expect(issue.message).toBe(CONTENT_IMAGE_BLOCK_MESSAGE);
      expect(issue.fixable).toBe(true);
      expect(Array.isArray(issue.original_image_blocks)).toBe(true);
    }
    expect(FIXTURE.expected.compare['只改文字']!.issues).toEqual([]);
    expect(FIXTURE.expected.compare['图文表格中的说明文字可改']!.issues).toEqual([]);
  });

  it('未进入保护（没有记录）时不比对', () => {
    const item = FIXTURE.compare.find((value) => value.name === '图注被改')!;
    const target = item.targets[0]!;
    expect(inspectContentSection(target, fileOf(item.after[target.file]!), new Set(item.images)).issues).toEqual([]);
  });

  it('image-block 在结构问题之后、Web 版另加的受限 HTML 问题之前；修复提示词的问题清单附原始图片块', () => {
    const target: ContentSubmissionTarget = { id: 'n-1', number: '1.1', title: '施工组织', file: '正文/n-1.html' };
    const before = '<!-- app:block -->\n<p id="s_p001">正文。</p>\n<!-- app:block -->\n<figure data-app-size="wide" id="s_f001"><img alt="a" data-app-asset-ref="图片/a.png"><figcaption>图 1</figcaption></figure>';
    const after = '<!-- app:block -->\n<p id="s_p001">正文。</p>\n<!-- app:block -->\n<figure id="s_f001"><img alt="a" data-app-asset-ref="图片/a.png"><figcaption>图 2</figcaption></figure>\n<!-- app:block -->\n<script>x</script>';
    const record = captureContentImageRecords(new Map([[target.file, before]]))[target.file]!;
    const { issues } = inspectContentSection(target, fileOf(after), new Set(['图片/a.png']), record);
    expect(issues.map((issue) => issue.type).slice(0, 2)).toEqual(['structure', 'image-block']);
    expect(issues.slice(2).map((issue) => issue.type)).toEqual(Array(issues.length - 2).fill('restricted-html'));
    expect(issues.length).toBeGreaterThan(2);
    expect(issues[1]!.original_image_blocks).toEqual(imageBlocks(before));
    const repair = contentSubmissionRepair(issues, { mode: 'normal', protectionActive: true });
    const listed = JSON.parse(repair.issuesFile!.content) as { issues: { type: string; original_image_blocks?: string[] }[] };
    expect(listed.issues.find((issue) => issue.type === 'image-block')!.original_image_blocks).toEqual(imageBlocks(before));
  });
});

describe('进入保护与记录', () => {
  const html = '<!-- app:block -->\n<figure id="s_f001"><img alt="a" data-app-asset-ref="图片/a.png"><figcaption>图 1</figcaption></figure>';
  const sections = new Map([['正文/n-1.html', html]]);

  it('记录经 persist 保存后才进入；已进入时不再记录；未进入时 recorded 为 null', async () => {
    const saved: Buffer[] = [];
    const protection = createContentImageProtection(undefined, { persist: async (content) => void saved.push(content) });
    expect(protection.recorded('正文/n-1.html')).toBeNull();
    await protection.enter(sections);
    expect(protection.active).toBe(true);
    expect(saved).toHaveLength(1);
    const records = parseContentImageRecords(saved[0]!);
    expect(records).toEqual(captureContentImageRecords(sections));
    expect(protection.recorded('正文/n-1.html')).toEqual(records['正文/n-1.html']);
    expect(protection.recorded('正文/n-2.html')).toBeNull();
    expect(protection.recorded('__proto__')).toBeNull();
    await protection.enter(new Map([['正文/n-1.html', '<p>改了</p>']]));
    expect(saved).toHaveLength(1);
    expect(protection.recorded('正文/n-1.html')).toEqual(records['正文/n-1.html']);
    expect(matchesContentImageRecord(html, records['正文/n-1.html']!)).toBe(true);
    expect(matchesContentImageRecord(html.replace('图 1', '图 2'), records['正文/n-1.html']!)).toBe(false);
  });

  it('保存失败时不进入；记录超过上限时交回 Agent、不保存', async () => {
    const failing = createContentImageProtection(undefined, { persist: async () => { throw new Error('沙箱不可用'); } });
    await expect(failing.enter(sections)).rejects.toThrow('沙箱不可用');
    expect(failing.active).toBe(false);

    let persisted = false;
    const large = createContentImageProtection(undefined, { persist: async () => { persisted = true; } });
    const caption = 'x'.repeat(CONTENT_IMAGE_RECORD_MAX_BYTES);
    await expect(large.enter(new Map([['正文/n-1.html', html.replace('图 1', caption)]]))).rejects.toEqual(new AgentToolRequestRejection(CONTENT_IMAGE_RECORD_TOO_LARGE_MESSAGE));
    expect(large.active).toBe(false);
    expect(persisted).toBe(false);
  });

  it('续跑：已进入时用传入的记录；未进入时忽略传入的记录', () => {
    const records = captureContentImageRecords(sections);
    expect(createContentImageProtection({ active: true }, { records }).recorded('正文/n-1.html')).toEqual(records['正文/n-1.html']);
    expect(createContentImageProtection({ active: true }).recorded('正文/n-1.html')).toBeNull();
    expect(createContentImageProtection({ active: false }, { records }).recorded('正文/n-1.html')).toBeNull();
  });

  it('记录的序列化与解析：结构只存 SHA-256；不合法的记录是程序错误', () => {
    const records = captureContentImageRecords(sections);
    expect(records['正文/n-1.html']!.structureSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parseContentImageRecords(serializeContentImageRecords(records)!)).toEqual(records);
    expect(serializeContentImageRecords({ a: { structureSha256: '0'.repeat(64), blocks: ['x'.repeat(CONTENT_IMAGE_RECORD_MAX_BYTES)] } })).toBeNull();
    for (const bad of [
      '[]',
      '{"version":2,"sections":{}}',
      '{"version":1,"sections":[]}',
      '{"version":1,"sections":{"a":{"structureSha256":"x","blocks":[]}}}',
      `{"version":1,"sections":{"a":{"structureSha256":"${'0'.repeat(64)}","blocks":[1]}}}`,
    ]) {
      expect(() => parseContentImageRecords(Buffer.from(bad))).toThrow(TypeError);
    }
  });
});
