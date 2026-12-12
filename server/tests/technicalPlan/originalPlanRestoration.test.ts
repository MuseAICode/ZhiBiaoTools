// 原方案还原的纯逻辑（路线图第 8 步 8.11a，src/technicalPlan/originalPlanRestoration.ts）与桌面版逐条对照：
// fixtures/originalPlanRestorationCases.json 的 expected 由 generateOriginalPlanRestorationExpected.mjs 执行桌面版
// originalPlanRestoration.cjs 生成（原图引用换成桌面版的写法交给它，输出再换回来），这里逐条核对原文索引、输入文件、目标小节、
// 提示词、结果校验（通过的结果与每条错误说明、Schema 的逐项问题）、还原率与原图检查。另有服务端独有的原图写法的用例。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ORIGINAL_PLAN_HEADING_INSTRUCTION,
  ORIGINAL_RESTORATION_JSON_SCHEMA,
  ORIGINAL_RESTORATION_OUTPUT_FILE,
  OriginalRestorationError,
  assertOriginalRestorationSchema,
  buildOriginalRestorationFiles,
  buildOriginalRestorationPrompt,
  calculateOriginalRestoration,
  createOriginalSource,
  formatRestoreTargetsForPrompt,
  originalImageReferences,
  readOriginalRange,
  validateOriginalImages,
  validateOriginalRestoration,
  type OriginalCoveredRange,
  type OriginalLineRange,
  type OriginalRestorationResult,
  type RestoreTarget,
} from '../../src/technicalPlan/originalPlanRestoration.ts';

interface Failure {
  error: string;
  issues: string[] | null;
}
interface Fixture {
  sources: Record<string, string>;
  targets: RestoreTarget[];
  files: { source: string; targetsText: string; contextText: string; coveredRanges: OriginalCoveredRange[] }[];
  validations: { name: string; source: string; value: OriginalRestorationResult; allowed: string[]; covered: OriginalLineRange[] }[];
  schemas: unknown[];
  stats: { source: string; ranges: [number, number][]; hash: string }[];
  images: { expected: string[]; content: string; source: string[] | null }[];
  prompts: { resume: boolean; parts: string[] }[];
  expected: {
    sources: Record<string, { content_sha256: string; line_count: number; tables: OriginalLineRange[]; images: string[] }>;
    files: { path: string; length: number; sha256: string; content?: string }[][];
    targets: string;
    prompts: string[];
    validations: Record<string, { result: unknown } | Failure>;
    schemas: ({ ok: true } | Failure)[];
    stats: unknown[];
    images: ({ ok: true } | Failure)[];
    heading_instruction: string;
    schema: unknown;
  };
}

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/originalPlanRestorationCases.json', import.meta.url), 'utf8')) as Fixture;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** 与 generateOriginalPlanRestorationExpected.mjs 的同名函数相同（大文档不写进用例文件）。 */
function bigSource(): string {
  return ['# 大文档', ...Array.from({ length: 399 }, (_, i) => `${i + 1}. 第 ${i + 1} 段：${'内容'.repeat(60)}`), '丙'.repeat(45000), '收尾'].join('\n');
}
const SOURCES: Record<string, string> = { ...FIXTURE.sources, big: bigSource() };
const source = (name: string) => createOriginalSource(SOURCES[name]);

/** 捕获校验的错误：说明与逐项问题（不是 OriginalRestorationError 的错误原样抛出）。 */
function failureOf(run: () => unknown): Failure | null {
  try {
    run();
    return null;
  } catch (error) {
    if (!(error instanceof OriginalRestorationError)) throw error;
    return { error: error.message, issues: error.issues as string[] };
  }
}
/** 桌面版普通错误没有 issues（null），服务端统一为 [说明]。 */
const sameFailure = (actual: Failure | null, expected: Failure) => {
  expect(actual).not.toBeNull();
  expect(actual!.error).toBe(expected.error);
  expect(actual!.issues).toEqual(expected.issues ?? [expected.error]);
};

describe('原方案还原的纯逻辑与桌面版对照（8.11a）', () => {
  it('常量：标题处理说明、结果 Schema 与桌面版相同', () => {
    expect(ORIGINAL_PLAN_HEADING_INSTRUCTION).toBe(FIXTURE.expected.heading_instruction);
    expect(ORIGINAL_RESTORATION_JSON_SCHEMA).toEqual(FIXTURE.expected.schema);
    expect(ORIGINAL_RESTORATION_OUTPUT_FILE).toBe('original-restore-result.json');
  });

  it('原文：统一换行、行数、表格范围（Markdown 表格、嵌套与未闭合的 HTML 表格）与原图引用与桌面版相同', () => {
    for (const [name, expected] of Object.entries(FIXTURE.expected.sources)) {
      const actual = source(name);
      expect({ name, content_sha256: sha256(actual.content), line_count: actual.lines.length, tables: actual.tables, images: actual.images }).toEqual({ name, ...expected });
    }
    // 读取范围按真实行号，首尾都包含。
    expect(readOriginalRange(source('main'), { start_line: 3, end_line: 4 })).toBe('**1.1 总体安排**\n本工程计划工期 180 天，项目经理 1 名。');
  });

  it('输入文件：导航索引逐字相同，行号视图分片（含超长行切成的分片）、完整视图、原文与其余输入的内容相同', async () => {
    expect(FIXTURE.files).toHaveLength(FIXTURE.expected.files.length);
    for (const [index, input] of FIXTURE.files.entries()) {
      const files = await buildOriginalRestorationFiles({ ...input, source: source(input.source) });
      expect(
        files.map((file) => ({ path: file.path, length: file.content.length, sha256: sha256(file.content), ...(file.path === 'original-plan-index.md' ? { content: file.content } : {}) })),
      ).toEqual(FIXTURE.expected.files[index]);
    }
    // 大文档确实分成多片，超长行（45,000 字）在行号视图中切成同一行号的多个分片。
    const big = await buildOriginalRestorationFiles({ source: source('big'), targetsText: '', contextText: '', coveredRanges: [] });
    const parts = big.filter((file) => file.path.startsWith('original-plan-numbered-part-'));
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.some((part) => /^L000401\[1\/\d+\] \| /m.test(part.content))).toBe(true);
  });

  it('目标小节与提示词（首次、续接、有无分片）与桌面版逐字相同', () => {
    expect(formatRestoreTargetsForPrompt(FIXTURE.targets)).toBe(FIXTURE.expected.targets);
    expect(FIXTURE.prompts.map((prompt) => buildOriginalRestorationPrompt({ resume: prompt.resume, numberedPartPaths: prompt.parts }))).toEqual(FIXTURE.expected.prompts);
  });

  it('结果校验：通过时的结果（逐字重建的底稿）与每种错误的说明与桌面版相同', () => {
    expect(Object.keys(FIXTURE.expected.validations)).toHaveLength(FIXTURE.validations.length);
    for (const item of FIXTURE.validations) {
      const expected = FIXTURE.expected.validations[item.name]!;
      const run = () => validateOriginalRestoration(item.value, { source: source(item.source), allowedNodeIds: new Set(item.allowed), coveredRanges: item.covered });
      if ('result' in expected) expect({ name: item.name, result: run() }).toEqual({ name: item.name, result: expected.result });
      else sameFailure(failureOf(run), expected);
    }
  });

  it('Schema：通过与每个不合格的值（逐项问题）与桌面版相同', () => {
    for (const [index, value] of FIXTURE.schemas.entries()) {
      const expected = FIXTURE.expected.schemas[index]!;
      if ('ok' in expected) expect(assertOriginalRestorationSchema(value)).toBe(value);
      else sameFailure(failureOf(() => assertOriginalRestorationSchema(value)), expected);
    }
  });

  it('还原率（字数按服务端的原图写法统计，见生成脚本的说明）与原图检查与桌面版相同', () => {
    expect(
      FIXTURE.stats.map((item) =>
        calculateOriginalRestoration(source(item.source), item.ranges.map(([start_line, end_line]) => ({ start_line, end_line })), item.hash),
      ),
    ).toEqual(FIXTURE.expected.stats);
    for (const [index, item] of FIXTURE.images.entries()) {
      const expected = FIXTURE.expected.images[index]!;
      const run = () => validateOriginalImages(item.expected, item.content, item.source ?? undefined);
      if ('ok' in expected) expect(run).not.toThrow();
      else sameFailure(failureOf(run), expected);
    }
  });
});

describe('原图的引用写法（服务端，见模块文件头差异第 1 项）', () => {
  const ID = '0000000a-0000-4000-8000-00000000000a';
  const URL_OF = `/api/artifacts/${ID}/content`;

  it('只识别解析任务写入的图片产物地址（Markdown 图片、带标题的 Markdown 图片、HTML 中单双引号的 img）', () => {
    const markdown = [`![a](${URL_OF})`, `![b](<${URL_OF}> "标题")`, `<img alt="x" src="${URL_OF}">`, `<img src='${URL_OF}' />`].join('\n');
    expect(originalImageReferences(markdown)).toEqual([URL_OF, URL_OF, URL_OF, URL_OF]);
  });

  it('其他写法不是原图：桌面版的本机地址、远程地址、data:、产物 id 不是 uuid、带查询或其他路径', () => {
    const others = [
      `![a](app-asset://imported-images/${ID}/content)`,
      '![a](https://example.com/a.png)',
      '![a](data:image/png;base64,AAAA)',
      '![a](/api/artifacts/not-a-uuid/content)',
      `![a](/api/artifacts/${ID}/content?download=1)`,
      `![a](/api/artifacts/${ID}/other)`,
      `<img src="/api/files/${ID}/content">`,
      `[链接](${URL_OF})`,
    ];
    for (const text of others) expect({ text, refs: originalImageReferences(text) }).toEqual({ text, refs: [] });
  });

  it('未还原的范围中有其他写法的图片不算遗漏原图；有原图时拒绝', () => {
    const plan = createOriginalSource(['正文', '![远程](https://example.com/a.png)', `![原图](${URL_OF})`].join('\n'));
    const value = (unassigned: [number, number]) => ({
      assignments: [{ node_id: 'n1', source_ranges: [{ start_line: 1, end_line: unassigned[0] - 1 }], heading_edits: [] }],
      unassigned: [{ start_line: unassigned[0], end_line: unassigned[1], reason: '无关' }],
    });
    expect(() => validateOriginalRestoration(value([2, 2]), { source: { ...plan, lines: plan.lines.slice(0, 2) }, allowedNodeIds: new Set(['n1']) })).not.toThrow();
    expect(failureOf(() => validateOriginalRestoration(value([2, 3]), { source: plan, allowedNodeIds: new Set(['n1']) }))?.error).toBe('原方案图片不得遗漏，请将图片还原到对应小节');
  });
});
