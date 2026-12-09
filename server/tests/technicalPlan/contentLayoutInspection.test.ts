// 格式自检的自检 Word 与测量（src/technicalPlan/contentLayoutInspection.ts，路线图第 8 步 8.10h2），用记录调用的假 SandboxDriver 验证：
// 自检模式组装 → export-document 沙箱（request.json 中是带定位标记的 HTML 与产物 id，放入本项目可见的配图，不更新任务进度）→
// render-layout 沙箱（只放入导出的 docx）→ analyzeLayout 按组装给出的来源找留白；AI 小节的配图不可见、组装失败时不创建沙箱；
// export 与 render-layout 的失败按各自的错误代码；中止；runContentLayoutCheck 的状态变化（与桌面版 runContentLayoutCheck 相同）。
// 真实沙箱中的测量见 tests/sandbox/docker/renderLayout.test.ts。
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentSnapshot } from '../../src/export/documentHtml.ts';
import type { StoredObject } from '../../src/files/objectStore.ts';
import { JobError, JobInterruptedError } from '../../src/jobs/definitions.ts';
import type { LayoutBlock, LayoutParagraph, WordLayout } from '../../src/render/wordLayout.ts';
import { createArchiveStream, readArchive, type SandboxFile, type SandboxInputFile } from '../../src/sandbox/archive.ts';
import type { SandboxDriver, SandboxExecResult, SandboxRef } from '../../src/sandbox/driver.ts';
import { SANDBOX_TEMPLATES, type SandboxTemplateName } from '../../src/sandbox/templates.ts';
import { createLayoutCheckState, type LayoutCheckState, type LayoutGap } from '../../src/technicalPlan/contentLayoutCheck.ts';
import type { TechnicalPlanOutlineItem } from '../../src/technicalPlan/outline.ts';
import { normalizeExportFormat } from '../../src/templates/exportFormat.ts';
import { buildZip } from '../sandbox/zipFixtures.ts';

const listImages = vi.hoisted(() => vi.fn());
vi.mock('../../src/export/documentStore.ts', () => ({ listTechnicalPlanExportImages: listImages }));

const {
  inspectContentLayout,
  LAYOUT_IMAGE_UNAVAILABLE_CODE,
  layoutTwoColumn,
  runContentLayoutCheck,
} = await import('../../src/technicalPlan/contentLayoutInspection.ts');

const DOCX = buildZip([
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
  { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
]);
const IMG_1 = '0b6f1f8e-3c1a-4d0e-9a51-0e2f7f9d1a01';
const IMG_2 = '0b6f1f8e-3c1a-4d0e-9a51-0e2f7f9d1a02';
const FORMAT = normalizeExportFormat({ template_name: '自检' });
const PNG = Buffer.from('png bytes');
const asset = (id: string) => ({ id, mime: 'image/png', size: PNG.length, storageKey: `org/x/artifacts/${id}` });

const ai = (id: string, title: string): TechnicalPlanOutlineItem => ({ id, title, description: '', number: '', content_mode: 'ai-generate' });
const SNAPSHOT: DocumentSnapshot = { projectName: '项目', exportTemplateScope: 'document', outline: [ai('s1', '甲'), ai('s2', '乙')] };
const figure = (id: string, ref: string) => `<figure id="${id}" data-app-size="wide"><img alt="图" data-app-asset-ref="${ref}"><figcaption>图</figcaption></figure>`;
// 定位标记（正文块在标题之前编号）：s1 的段落 app_layout_0、图片 app_layout_1、标题 app_layout_2；s2 的图片 app_layout_3、标题 app_layout_4。
const SECTIONS = new Map([
  ['s1', `<!-- app:block -->\n<p id="a">前文</p>\n<!-- app:block -->\n${figure('fig-1', '图片/1.png')}`],
  ['s2', `<!-- app:block -->\n${figure('fig-2', '图片/2.png')}`],
]);
const ARTIFACTS: Record<string, string> = { '图片/1.png': IMG_1.toUpperCase(), '图片/2.png': IMG_2 };
const LAYOUT_CHECK = { sections: SECTIONS, imageArtifactId: (reference: string) => ARTIFACTS[reference] };

// ---- 版式：第 1 页正文到 y=480（留白约 7.8 厘米），第 2 页以 300 磅高的图片开始（映射到 marked 的定位标记），其后是下一节的标题。 ----
const TEXT = '项目实施过程中各环节衔接紧密保障质量与进度';
function paragraph(id: string, y: number, lines: { text: string; height?: number; image?: boolean }[], styleId: string | null = 'Normal'): LayoutParagraph {
  const items = lines.map((line) => ({ box: { height: line.height ?? 20 }, drawings: line.image ? [{}] : [], spans: [{ text: line.text }] as [{ text: string }] }));
  return {
    kind: 'paragraph', paragraphId: id, fragmentIndex: 0, box: { x: 0, y, width: 400, height: items.reduce((sum, line) => sum + line.box.height, 0) },
    styleId, outlineLevel: null, props: [], spacing: { before: 0, after: 0 }, lines: items,
  };
}
const body = (id: string, y: number) => paragraph(id, y, [{ text: TEXT }, { text: TEXT }, { text: TEXT }, { text: '尾行' }]);
function layoutWith(marked: string): WordLayout {
  const first: LayoutBlock[] = [0, 80, 160, 240, 320, 400].map((y, index) => body(`b${index}`, y));
  return {
    version: 1,
    pages: [
      { index: 0, contentBox: { width: 400, height: 700 }, fragments: first },
      { index: 1, contentBox: { width: 400, height: 700 }, fragments: [paragraph('img', 0, [{ text: '', height: 300, image: true }]), paragraph('next', 320, [{ text: '乙' }], 'Heading1')] },
    ],
    destinations: [{ anchor: { name: marked, paragraphId: 'img' } }, { anchor: { name: 'app_layout_4', paragraphId: 'next' } }],
  };
}

function execResult(exitCode: number | null, stdout = '', timedOut = false): SandboxExecResult {
  return { exitCode, timedOut, stdout, stderr: '', stdoutTruncated: false, stderrTruncated: false };
}

function fakeStore() {
  const gets: string[] = [];
  return {
    gets,
    async get(key: string): Promise<StoredObject | null> {
      gets.push(key);
      return { body: Readable.from([PNG]), size: PNG.length };
    },
  };
}

interface FakeOptions {
  layout?: WordLayout;
  exec?: Partial<Record<SandboxTemplateName, SandboxExecResult>>;
  onCopyOut?: (template: SandboxTemplateName) => void;
}

function fakeDriver(options: FakeOptions = {}) {
  const calls: string[] = [];
  const copied = new Map<string, SandboxFile[]>();
  const driver: SandboxDriver = {
    async create(template, { jobId }) {
      calls.push(`create:${template}:${jobId}`);
      return { id: `sbx-${template}`, template, jobId, expiresAt: new Date(Date.now() + 60_000) } satisfies SandboxRef;
    },
    async copyIn(sandbox, files: readonly SandboxInputFile[]) {
      calls.push(`copyIn:${sandbox.template}`);
      const limits = SANDBOX_TEMPLATES[sandbox.template].input;
      copied.set(sandbox.template, await readArchive(createArchiveStream(files, limits).chunks, limits));
    },
    async exec(sandbox, command) {
      calls.push(`exec:${sandbox.template}:${command}`);
      return options.exec?.[sandbox.template] ?? execResult(0);
    },
    async copyOut(sandbox) {
      calls.push(`copyOut:${sandbox.template}`);
      options.onCopyOut?.(sandbox.template);
      if (sandbox.template === 'render-layout') return [{ path: 'layout.json', data: Buffer.from(JSON.stringify(options.layout ?? layoutWith('app_layout_1'))) }];
      return [{ path: 'document.docx', data: DOCX }, { path: 'result.json', data: Buffer.from(JSON.stringify({ version: 1, blockCount: 9, imageWarnings: [] })) }];
    },
    async destroy(sandbox) {
      calls.push(`destroy:${sandbox.template}`);
    },
  };
  return { driver, calls, copied };
}

function contextOf(driver: SandboxDriver | null, controller = new AbortController()) {
  const progress: number[] = [];
  const context = {
    jobId: 'job-1',
    signal: controller.signal,
    sandbox: driver,
    db: {} as never,
    tenant: {} as never,
    objectStore: fakeStore(),
    async log() {},
    async setProgress(value: number) {
      progress.push(value);
    },
  };
  return { context, progress };
}

const input = (targets: string[] = ['s1', 's2']) => ({ projectId: 'project-1', snapshot: SNAPSHOT, exportFormat: FORMAT, layoutCheck: LAYOUT_CHECK, targetIds: new Set(targets) });
const NO_RETRY = { createRetryDelaysMs: [] };

beforeEach(() => {
  listImages.mockReset();
  listImages.mockImplementation(async (_db: unknown, _tenant: unknown, _projectId: string, ids: string[]) => ids.map(asset));
});

describe('inspectContentLayout', () => {
  it('exports the self-check Word, measures it in render-layout and maps the gap back to the target section’s image block', async () => {
    const fake = fakeDriver();
    const { context, progress } = contextOf(fake.driver);
    const gaps = await inspectContentLayout(context, input(), NO_RETRY);
    expect(fake.calls).toEqual([
      'create:export-document:job-1', 'copyIn:export-document', 'exec:export-document:export', 'copyOut:export-document', 'destroy:export-document',
      'create:render-layout:job-1', 'copyIn:render-layout', 'exec:render-layout:measure', 'copyOut:render-layout', 'destroy:render-layout',
    ]);
    expect(listImages).toHaveBeenCalledWith(context.db, context.tenant, 'project-1', [IMG_1, IMG_2]);
    const request = JSON.parse(fake.copied.get('export-document')![0]!.data.toString('utf8'));
    expect(request.export_format).toEqual(FORMAT);
    expect(request.asset_types).toEqual({ [IMG_1]: 'image/png', [IMG_2]: 'image/png' });
    expect(request.html).toContain('<p>APPMARKLAYOUT:app_layout_1</p>\n<figure id="fig-1" data-app-size="wide">');
    expect(request.html).toContain(`data-app-asset-ref="${IMG_1}"`);
    expect(request.html).not.toContain('图片/');
    expect(fake.copied.get('export-document')!.map((file) => file.path)).toEqual(['request.json', `assets/${IMG_1}`, `assets/${IMG_2}`]);
    expect(fake.copied.get('render-layout')!.map((file) => file.path)).toEqual(['document.docx']);
    expect(fake.copied.get('render-layout')![0]!.data.equals(DOCX)).toBe(true);
    expect(gaps).toEqual([{
      section_id: 's1', file: '正文/s1.html', block_index: 1, figure_ids: ['fig-1'], target_text: '图', page: 1, column: 1,
      gap_cm: 7.76, suggested_words: 210, preceding_text: `${TEXT.repeat(3)}尾行`,
    } satisfies LayoutGap]);
    expect(progress).toEqual([]);
  });

  it('only plans gaps for this round’s targets and ignores gaps before non-image blocks', async () => {
    expect(await inspectContentLayout(contextOf(fakeDriver().driver).context, input(['s2']), NO_RETRY)).toEqual([]);
    expect(await inspectContentLayout(contextOf(fakeDriver({ layout: layoutWith('app_layout_0') }).driver).context, input(), NO_RETRY)).toEqual([]);
    // s2 的图片块（app_layout_3）被挤到下一页时归到 s2。
    const gaps = await inspectContentLayout(contextOf(fakeDriver({ layout: layoutWith('app_layout_3') }).driver).context, input(), NO_RETRY);
    expect(gaps.map((gap) => [gap.section_id, gap.figure_ids])).toEqual([['s2', ['fig-2']]]);
  });

  it('fails without creating a sandbox when the assembly fails or an AI section image is no longer visible', async () => {
    const missing = fakeDriver();
    const error = await inspectContentLayout(contextOf(missing.driver).context, { ...input(), layoutCheck: { ...LAYOUT_CHECK, sections: new Map([['s1', '<p>x</p>']]) } }, NO_RETRY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobError);
    expect(error).toMatchObject({ code: 'EXPORT_LAYOUT_SECTION_INVALID', message: '小节 2 乙 导出失败：正文文件不存在：正文/s2.html' });
    expect(missing.calls).toEqual([]);

    listImages.mockImplementation(async () => [asset(IMG_2)]);
    const hidden = fakeDriver();
    const unavailable = await inspectContentLayout(contextOf(hidden.driver).context, input(), NO_RETRY).catch((caught: unknown) => caught);
    expect(unavailable).toMatchObject({ code: LAYOUT_IMAGE_UNAVAILABLE_CODE });
    expect(hidden.calls).toEqual([]);

    listImages.mockImplementation(async () => {
      throw new Error('db down');
    });
    expect(await inspectContentLayout(contextOf(fakeDriver().driver).context, input(), NO_RETRY).catch((caught: unknown) => caught)).toMatchObject({ code: 'TECHNICAL_PLAN_FAILED' });
  });

  it('keeps the export and render-layout failure codes and does not measure after a failed export', async () => {
    const exportFailed = fakeDriver({ exec: { 'export-document': execResult(1, '{"error":"helper_failed"}') } });
    expect(await inspectContentLayout(contextOf(exportFailed.driver).context, input(), NO_RETRY).catch((caught: unknown) => caught)).toMatchObject({ code: 'EXPORT_WORD_FAILED' });
    expect(exportFailed.calls.some((call) => call.includes('render-layout'))).toBe(false);
    expect(exportFailed.calls.at(-1)).toBe('destroy:export-document');

    const layoutFailed = fakeDriver({ exec: { 'render-layout': execResult(1, '{"error":"document_invalid"}') } });
    expect(await inspectContentLayout(contextOf(layoutFailed.driver).context, input(), NO_RETRY).catch((caught: unknown) => caught)).toMatchObject({ code: 'RENDER_LAYOUT_DOCUMENT_INVALID' });
    expect(layoutFailed.calls.at(-1)).toBe('destroy:render-layout');

    const rejected = fakeDriver({ layout: { version: 1, pages: [], destinations: [] } });
    expect(await inspectContentLayout(contextOf(rejected.driver).context, input(), NO_RETRY).catch((caught: unknown) => caught)).toMatchObject({ code: 'RENDER_LAYOUT_OUTPUT_REJECTED' });

    const noSandbox = contextOf(null).context;
    expect(await inspectContentLayout(noSandbox, input(), NO_RETRY).catch((caught: unknown) => caught)).toMatchObject({ code: 'EXPORT_UNAVAILABLE' });
    expect(await inspectContentLayout({ ...noSandbox, objectStore: null } as never, input(), NO_RETRY).catch((caught: unknown) => caught)).toMatchObject({ code: 'EXPORT_UNAVAILABLE' });
  });

  it('stops after the export when the job is aborted', async () => {
    const controller = new AbortController();
    const fake = fakeDriver({ onCopyOut: (template) => template === 'export-document' && controller.abort() });
    const error = await inspectContentLayout(contextOf(fake.driver, controller).context, input(), NO_RETRY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobInterruptedError);
    expect(fake.calls.some((call) => call.includes('render-layout'))).toBe(false);
  });
});

describe('layoutTwoColumn', () => {
  it('analyzes two columns only for landscape two-column templates (same as the desktop version)', () => {
    const page = (orientation: string, twoColumn: boolean) => normalizeExportFormat({ page: { orientation, two_column: twoColumn } });
    expect(layoutTwoColumn(page('landscape', true))).toBe(true);
    expect(layoutTwoColumn(page('landscape', false))).toBe(false);
    expect(layoutTwoColumn(page('portrait', true))).toBe(false);
    expect(layoutTwoColumn(FORMAT)).toBe(false);
  });
});

describe('runContentLayoutCheck', () => {
  const gap = (sectionId: string): LayoutGap => ({ section_id: sectionId, file: `正文/${sectionId}.html`, block_index: 1, figure_ids: ['f'], target_text: '图', page: 1, column: 1, gap_cm: 5, suggested_words: 80, preceding_text: '' });
  const sections = [{ section_id: 's2', file: '正文/s2.html', words: 300 }, { section_id: 's1', file: '正文/s1.html', words: 800 }];

  it('starts from checking, assigns the gaps to sections in result order and enters supplementing', async () => {
    const inspect = vi.fn(async () => [gap('s1'), gap('s9'), gap('s2')]);
    const state = await runContentLayoutCheck({ state: null, sections, inspect });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('supplementing');
    expect(state.jobs.map((job) => [job.section_id, job.original_words, job.gaps.length])).toEqual([['s2', 300, 1], ['s1', 800, 1]]);
  });

  it('completes without gaps, rechecks once after the submission, and leaves supplementing and completed states alone', async () => {
    expect((await runContentLayoutCheck({ state: createLayoutCheckState(), sections, inspect: async () => [] })).status).toBe('completed');
    const rechecking: LayoutCheckState = { ...createLayoutCheckState(), status: 'rechecking', jobs: [{ section_id: 's1', file: '正文/s1.html', original_words: 800, gaps: [gap('s1')] }] };
    const rechecked = await runContentLayoutCheck({ state: rechecking, sections, inspect: async () => [gap('s1')] });
    expect(rechecked).toEqual({ ...rechecking, status: 'completed', remaining_gaps: [gap('s1')] });
    const inspect = vi.fn(async () => [gap('s1')]);
    for (const status of ['supplementing', 'completed'] as const) {
      const state = { ...createLayoutCheckState(), status };
      expect(await runContentLayoutCheck({ state, sections, inspect })).toBe(state);
    }
    expect(inspect).not.toHaveBeenCalled();
  });
});
