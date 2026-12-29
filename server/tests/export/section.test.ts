// AI 小节单独转换 Word 在 export-section 沙箱中的流程（src/export/section.ts，路线图 8.10g1），用记录调用的假 SandboxDriver 验证：
// 使用 export-section 模板，放入 request.json（小节 HTML、规范化的配置、配图的 MIME）与按需读取的配图（assets/<产物 id>）；
// 新建沙箱之前按模板的输入规则拒绝；不更新任务进度；失败只按错误代码给出原因；不论成败都销毁沙箱；无法写入的配图按服务端的事实给出原因。
// 真实沙箱中的端到端测试见 tests/sandbox/docker/exportSection.test.ts。
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { DocumentExportContext } from '../../src/export/document.ts';
import {
  renderContentSectionDocx,
  sectionImageWarnings,
  SECTION_IMAGE_NOT_AVAILABLE_REASON,
  SECTION_IMAGE_NOT_EMBEDDABLE_REASON,
  SECTION_WEBP_CONVERT_FAILED_REASON,
} from '../../src/export/section.ts';
import type { StoredObject } from '../../src/files/objectStore.ts';
import { JobError, JobInterruptedError } from '../../src/jobs/definitions.ts';
import { createArchiveStream, readArchive, type SandboxFile, type SandboxInputFile } from '../../src/sandbox/archive.ts';
import { SandboxError, type SandboxDriver, type SandboxExecResult, type SandboxRef } from '../../src/sandbox/driver.ts';
import { SANDBOX_TEMPLATES } from '../../src/sandbox/templates.ts';
import { normalizeExportFormat } from '../../src/templates/exportFormat.ts';
import { buildZip } from '../sandbox/zipFixtures.ts';

const MIB = 1024 * 1024;
const LIMITS = SANDBOX_TEMPLATES['export-section'].input;
const DOCX = buildZip([
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
  { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
]);
const ID_A = '0b6f1f8e-3c1a-4d0e-9a51-0e2f7f9d1a01';
const ID_B = '0b6f1f8e-3c1a-4d0e-9a51-0e2f7f9d1a02';
const HTML = `<p>小节正文。</p>\n<!-- app:block -->\n<figure data-app-size="wide" data-app-fit="contain"><img data-app-asset-ref="${ID_A}"><figcaption>图 1</figcaption></figure>`;
const FORMAT = normalizeExportFormat({ template_name: '小节' });

function resultJson(imageWarnings: Array<{ assetRef: string; reason: string }> = []) {
  return Buffer.from(JSON.stringify({ version: 1, blockCount: 2, imageWarnings }));
}

function execResult(exitCode: number | null, stdout = '', timedOut = false): SandboxExecResult {
  return { exitCode, timedOut, stdout, stderr: '助手的错误文字', stdoutTruncated: false, stderrTruncated: false };
}

function fakeStore(objects: Record<string, Buffer>) {
  const gets: string[] = [];
  return {
    gets,
    async get(key: string): Promise<StoredObject | null> {
      gets.push(key);
      const data = objects[key];
      return data ? { body: Readable.from([data]), size: data.length } : null;
    },
  };
}

interface FakeOptions {
  exec?: SandboxExecResult | (() => never);
  output?: SandboxFile[];
}

function fakeDriver(options: FakeOptions = {}) {
  const calls: string[] = [];
  let copied: SandboxFile[] = [];
  const ref: SandboxRef = { id: 'sbx', template: 'export-section', jobId: 'job-1', expiresAt: new Date(Date.now() + 60_000) };
  const driver: SandboxDriver = {
    async create(templateName, { jobId }) {
      calls.push(`create:${templateName}:${jobId}`);
      return ref;
    },
    async copyIn(_sandbox, files: readonly SandboxInputFile[]) {
      calls.push('copyIn');
      const stream = createArchiveStream(files, LIMITS);
      try {
        copied = await readArchive(stream.chunks, LIMITS);
      } catch (error) {
        if (stream.failure && !(stream.failure instanceof SandboxError)) throw new SandboxError('SANDBOX_INPUT_FAILED', 'input failed', { cause: stream.failure });
        throw error;
      }
    },
    async exec(_sandbox, command, args) {
      calls.push(`exec:${command}:${args.length}`);
      const result = options.exec ?? execResult(0);
      return typeof result === 'function' ? result() : result;
    },
    async copyOut() {
      calls.push('copyOut');
      return options.output ?? [{ path: 'document.docx', data: DOCX }, { path: 'result.json', data: resultJson() }];
    },
    async destroy() {
      calls.push('destroy');
    },
  };
  return { driver, calls, copied: () => copied };
}

function contextOf(driver: SandboxDriver | null) {
  const progress: number[] = [];
  const context: DocumentExportContext = {
    jobId: 'job-1',
    signal: new AbortController().signal,
    sandbox: driver,
    async log() {},
    async setProgress(value) {
      progress.push(value);
    },
  };
  return { context, progress };
}

const asset = (id: string, data: Buffer, mime = 'image/png') => ({ id, mime, size: data.length, storageKey: `org/x/artifacts/${id}` });

describe('renderContentSectionDocx', () => {
  it('puts request.json and the images into a new export-section sandbox, runs export, destroys it and leaves the progress alone', async () => {
    const png = Buffer.from('png bytes');
    const store = fakeStore({ [`org/x/artifacts/${ID_A}`]: png });
    const output = [{ path: 'document.docx', data: DOCX }, { path: 'result.json', data: resultJson([{ assetRef: ID_B, reason: '助手的原因' }]) }];
    const { driver, calls, copied } = fakeDriver({ output });
    const { context, progress } = contextOf(driver);
    const result = await renderContentSectionDocx(context, store, { html: HTML, exportFormat: FORMAT, assets: [asset(ID_A, png)] });
    expect(calls).toEqual(['create:export-section:job-1', 'copyIn', 'exec:export:0', 'copyOut', 'destroy']);
    expect(copied().map((file) => file.path)).toEqual(['request.json', `assets/${ID_A}`]);
    expect(copied()[1]!.data.equals(png)).toBe(true);
    expect(JSON.parse(copied()[0]!.data.toString('utf8'))).toEqual({ html: HTML, export_format: FORMAT, asset_types: { [ID_A]: 'image/png' } });
    expect(result).toEqual({ docx: DOCX, blockCount: 2, imageWarnings: [ID_B] });
    expect(progress).toEqual([]);
  });

  it('rejects inputs over the template limits before creating a sandbox or reading any image', async () => {
    const { driver, calls } = fakeDriver();
    const store = fakeStore({});
    const big = { id: ID_A, mime: 'image/png', size: 100 * MIB, storageKey: 'a' };
    const big2 = { id: ID_B, mime: 'image/png', size: 30 * MIB, storageKey: 'b' };
    const error = await renderContentSectionDocx(contextOf(driver).context, store, { html: HTML, exportFormat: FORMAT, assets: [big, big2] }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'EXPORT_IMAGES_TOO_LARGE' });
    expect(calls).toEqual([]);
    expect(store.gets).toEqual([]);
  });

  it('maps entry errors, timeouts, rejected output and aborts like the whole-document export, and always destroys the sandbox', async () => {
    const run = async (options: FakeOptions) => {
      const fake = fakeDriver(options);
      const error = await renderContentSectionDocx(contextOf(fake.driver).context, fakeStore({}), { html: HTML, exportFormat: FORMAT, assets: [] }).catch((caught: unknown) => caught);
      expect(fake.calls.at(-1)).toBe('destroy');
      return error;
    };
    const helper = await run({ exec: execResult(65, `日志\n${JSON.stringify({ error: 'helper_failed' })}\n`) });
    expect(helper).toBeInstanceOf(JobError);
    expect(helper).toMatchObject({ code: 'EXPORT_WORD_FAILED' });
    expect((helper as Error).message).not.toContain('助手');
    expect(await run({ exec: execResult(65, '{"error":"helper_timeout"}') })).toMatchObject({ code: 'EXPORT_TIMEOUT' });
    expect(await run({ exec: execResult(null, '', true) })).toMatchObject({ code: 'EXPORT_TIMEOUT' });
    expect(await run({ output: [{ path: 'document.docx', data: Buffer.from('not a zip') }, { path: 'result.json', data: resultJson() }] })).toMatchObject({ code: 'EXPORT_OUTPUT_REJECTED' });
    expect(await run({ exec: () => { throw new SandboxError('SANDBOX_ABORTED', 'x'); } })).toBeInstanceOf(JobInterruptedError);
  });

  it('without a sandbox driver: EXPORT_UNAVAILABLE', async () => {
    const error = await renderContentSectionDocx(contextOf(null).context, fakeStore({}), { html: HTML, exportFormat: FORMAT, assets: [] }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'EXPORT_UNAVAILABLE' });
  });
});

describe('sectionImageWarnings', () => {
  it('explains each reported image by the server-side facts, in order, ignoring the helper text', () => {
    expect(sectionImageWarnings([ID_A, ID_B, ID_A], [{ id: ID_A, mime: 'image/png' }])).toEqual([
      { assetRef: ID_A, reason: SECTION_IMAGE_NOT_EMBEDDABLE_REASON },
      { assetRef: ID_B, reason: SECTION_IMAGE_NOT_AVAILABLE_REASON },
      { assetRef: ID_A, reason: SECTION_IMAGE_NOT_EMBEDDABLE_REASON },
    ]);
    expect(sectionImageWarnings([ID_A], [{ id: ID_A, mime: 'image/webp' }])).toEqual([{ assetRef: ID_A, reason: SECTION_WEBP_CONVERT_FAILED_REASON }]);
    expect(sectionImageWarnings([], [])).toEqual([]);
  });
});
