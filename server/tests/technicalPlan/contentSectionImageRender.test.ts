// 业务工具 render-html-image、render-mermaid-image 的执行函数（路线图第 8 步 8.10d3a，src/technicalPlan/contentSectionImageRender.ts）：
// - 与桌面版的对照：8.10d1 的对照数据中两个转图工具的用例（桌面版的渲染器换成抛出 STUB-RENDER 的桩）经执行函数在替身工作区中执行，
//   转图替身逐项返回同样的失败说明，交给模型的结果、交回 Agent 的说明与各节正文须相同；
// - 成功：转出的 PNG 入库（替身）后写入工作区 `图片/<UUID>.png`、记下图片产物 id、逐张回填；HTML 配图有布局问题时为 needs_repair、
//   不回填；regenerate 替换已有引用；
// - 源码：不存在、路径不合法或不符合工作区命名规则（不交给 readFiles）、过大、Mermaid 为空白；分批转图（沙箱上限）；
// - 失败：转图或入库整批的 JobError 使这一批各项失败；任务中断照常抛出；存储配额已满转成 JobStorageQuotaError；回填失败给出
//   previous_asset_ref 与 apply_error；
// - 图片保护、项数上限、图片数上限、对应关系的解析。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_WRITE_MAX_FILES, isAgentReadablePath, type AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { AgentToolRequestRejection, type AgentToolRequestExecution } from '../../src/agent/toolRequests.ts';
import { AppError } from '../../src/errors.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError } from '../../src/jobs/definitions.ts';
import { RENDER_HTML_MAX_ITEMS } from '../../src/sandbox/templates.ts';
import { createContentImageProtection } from '../../src/technicalPlan/contentImageProtection.ts';
import {
  chunkBy,
  CONTENT_IMAGE_ASSETS_MAX,
  CONTENT_IMAGE_BATCH_MAX_ITEMS,
  CONTENT_IMAGE_SOURCE_MAX_BYTES,
  createContentImageAssets,
  createContentImageServices,
  createRenderSectionImagesExecutor,
  parseContentImageAssetsState,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_HTML_IMAGE_TOOL_OPTIONS,
  RENDER_MERMAID_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL_OPTIONS,
  type ContentImageServices,
  type RenderedSource,
  type RenderSourceInput,
  type StoredContentImage,
} from '../../src/technicalPlan/contentSectionImageRender.ts';
import type { ContentImageSection } from '../../src/technicalPlan/contentSectionImages.ts';
import { taskFilePath } from '../../src/technicalPlan/contentWriting.ts';

interface Case {
  name: string;
  tool: 'list' | 'apply' | 'generate' | 'renderHtml' | 'renderMermaid';
  targets: { id: string; file: string; restored?: string[] }[];
  files: Record<string, string>;
  images: string[];
  task?: string | null;
}
interface Expected {
  result?: Record<string, unknown>;
  error?: string;
  files: Record<string, string>;
}
const raw = readFileSync(new URL('./fixtures/contentSectionImagesCases.json', import.meta.url), 'utf8');
const fixture = JSON.parse(raw.replace(/ENOENT: no such file or directory, open '<workspace>\/([^']+)'/g, '正文文件不存在：$1')) as { cases: Case[]; expected: Record<string, Expected> };

const HTML_TASK = taskFilePath('renderHtml');
const MERMAID_TASK = taskFilePath('renderMermaid');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ASSET_PATH = new RegExp(`^图片/${UUID}\\.png$`);

/** 替身工作区（与 contentSectionImageTools.test.ts 相同）：readFiles 与真实的一样拒绝不合法的路径。 */
function memoryRun(files: Record<string, string | Buffer>) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')]));
  const reads: string[][] = [];
  const writes: string[][] = [];
  return {
    store,
    reads,
    writes,
    async readFiles(paths: readonly string[], limits: { maxFileBytes?: number; maxTotalBytes?: number } = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      for (const path of paths) if (!isAgentReadablePath(path)) throw new TypeError(`工作区文件的路径不合法：${path}`);
      reads.push([...paths]);
      let total = 0;
      const result = new Map<string, AgentWorkspaceFile>();
      for (const path of paths) {
        const data = store.get(path);
        if (!data) continue;
        const keep = data.length <= (limits.maxFileBytes ?? Infinity) && total + data.length <= (limits.maxTotalBytes ?? Infinity);
        if (keep) total += data.length;
        result.set(path, { size: data.length, data: keep ? data : null });
      }
      return result;
    },
    async writeFiles(list: readonly { path: string; data: Buffer }[]): Promise<void> {
      if (list.length > AGENT_WRITE_MAX_FILES) throw new TypeError('一次写入的文件过多');
      writes.push(list.map((file) => file.path));
      for (const file of list) store.set(file.path, file.data);
    },
  };
}

const request = (signal = new AbortController().signal): AgentToolRequestExecution => ({ requestId: 'r', args: {}, signal });

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AgentToolRequestRejection);
  return (error as Error).message;
}

let artifactSeq = 0;
const artifactId = () => `00000000-0000-4000-8000-${String(++artifactSeq).padStart(12, '0')}`;

/** 转图与入库的替身：render 按 renderer 逐项给出结果，store 把 PNG 前加上 "small:" 作为缩小后的 PNG。 */
function fakeServices(renderer: (kind: 'html' | 'mermaid', item: RenderSourceInput, index: number) => RenderedSource, store?: (png: Buffer) => StoredContentImage) {
  const renders: { kind: string; items: RenderSourceInput[] }[] = [];
  const stores: Buffer[][] = [];
  const services: ContentImageServices = {
    async render(kind, items) {
      renders.push({ kind, items: [...items] });
      return items.map((item, index) => renderer(kind, item, index));
    },
    async store(pngs) {
      stores.push([...pngs]);
      return pngs.map((png) => store?.(png) ?? { status: 'stored', artifactId: artifactId(), png: Buffer.concat([Buffer.from('small:'), png]), width: 1920, height: 1210 });
    },
    load: async () => null,
  };
  return { services, renders, stores };
}

describe('与桌面版的对照（8.10d1 的对照数据中两个转图工具的用例）', () => {
  const cases = fixture.cases.filter((item) => item.tool === 'renderHtml' || item.tool === 'renderMermaid');

  it('覆盖两个工具，含结果与交回 Agent 的说明', () => {
    expect(cases.some((item) => item.tool === 'renderHtml')).toBe(true);
    expect(cases.some((item) => item.tool === 'renderMermaid')).toBe(true);
    expect(cases.some((item) => fixture.expected[item.name]!.error !== undefined)).toBe(true);
    expect(cases.some((item) => fixture.expected[item.name]!.result !== undefined)).toBe(true);
  });

  for (const item of cases) {
    it(item.name, async () => {
      const expected = fixture.expected[item.name]!;
      const kind = item.tool === 'renderHtml' ? 'html' : 'mermaid';
      const task = kind === 'html' ? HTML_TASK : MERMAID_TASK;
      const images = Object.fromEntries(item.images.filter((path) => isAgentReadablePath(path)).map((path) => [path, Buffer.from('png')]));
      const workspace = memoryRun({ ...item.files, ...images, ...(item.task ? { [task]: item.task } : {}) });
      const { services } = fakeServices(() => ({ status: 'failed', error: 'STUB-RENDER' }));
      const targets: ContentImageSection[] = item.targets.map((target) => ({ id: target.id, file: target.file, ...(target.restored ? { restoredImageRefs: target.restored } : {}) }));
      const execute = createRenderSectionImagesExecutor({ run: workspace, targets, protection: createContentImageProtection(), assets: createContentImageAssets(), services, kind });
      let actual: unknown;
      try {
        actual = { result: JSON.parse(JSON.stringify(await execute(request()))) };
      } catch (error) {
        actual = error instanceof AgentToolRequestRejection ? { error: error.message } : { thrown: String(error) };
      }
      expect(actual).toEqual(expected.error !== undefined ? { error: expected.error } : { result: expected.result });
      for (const [path, content] of Object.entries(expected.files)) expect(workspace.store.get(path)?.toString('utf8')).toBe(content);
    });
  }
});

const FIGURE = (id: string, generation: string, ref = '', size = 'wide') =>
  `<!-- app:block -->\n<figure id="${id}" data-app-generation="${generation}" data-app-size="${size}" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图"${ref ? ` data-app-asset-ref="${ref}"` : ''}><figcaption>图注</figcaption></figure>`;
const TARGETS: ContentImageSection[] = [
  { id: 'n-1', file: '正文/n-1.html' },
  { id: 'n-2', file: '正文/n-2.html' },
];
const htmlTask = (images: Record<string, unknown>[]) => JSON.stringify({ images: images.map((image) => ({ frame_size: 'wide', ...image })) });

function setup(files: Record<string, string | Buffer>, services: ContentImageServices, kind: 'html' | 'mermaid' = 'html', extra: { protection?: ReturnType<typeof createContentImageProtection>; assets?: ReturnType<typeof createContentImageAssets> } = {}) {
  const workspace = memoryRun(files);
  const assets = extra.assets ?? createContentImageAssets();
  const execute = createRenderSectionImagesExecutor({ run: workspace, targets: TARGETS, protection: extra.protection ?? createContentImageProtection(), assets, services, kind });
  return { workspace, assets, execute };
}

describe('执行函数', () => {
  it('参数为空对象，次数与频率上限与其他长时工具相同', () => {
    for (const [options, name] of [
      [RENDER_HTML_IMAGE_TOOL_OPTIONS, RENDER_HTML_IMAGE_TOOL],
      [RENDER_MERMAID_IMAGE_TOOL_OPTIONS, RENDER_MERMAID_IMAGE_TOOL],
    ] as const) {
      expect(options).toMatchObject({ name, argumentsSchema: { type: 'object', properties: {}, additionalProperties: false }, maxArgumentBytes: 1024, maxCallsPerJob: 2000, maxCallsPerMinute: 20 });
    }
  });

  it('成功：入库后写入工作区、记下图片产物 id、逐张回填；HTML 有布局问题为 needs_repair、不回填；已有图片跳过', async () => {
    const { services, renders, stores } = fakeServices((_kind, item) =>
      item.source === 'bad-layout' ? { status: 'rendered', png: Buffer.from('png-2'), layoutIssues: ['内容超出画布'] } : { status: 'rendered', png: Buffer.from('png-1'), layoutIssues: [] },
    );
    const { workspace, assets, execute } = setup(
      {
        '正文/n-1.html': [FIGURE('f1', 'htmlImage'), FIGURE('f2', 'htmlImage'), FIGURE('f3', 'htmlImage', '图片/old.png')].join('\n'),
        '图片/old.png': 'png',
        '图片/f1.html': 'good',
        '图片/f2.html': 'bad-layout',
        [HTML_TASK]: htmlTask([
          { image_id: 'n-1/f1', source_file: '图片/f1.html', frame_size: 'tall' },
          { image_id: 'n-1/f2', source_file: '图片/f2.html' },
          { image_id: 'n-1/f3', source_file: '图片/f1.html' },
        ]),
      },
      services,
    );
    const result = (await execute(request())) as Record<string, any>;
    expect(renders).toEqual([{ kind: 'html', items: [{ source: 'good', frameSize: 'tall' }, { source: 'bad-layout', frameSize: 'wide' }] }]);
    expect(stores).toEqual([[Buffer.from('png-1'), Buffer.from('png-2')]]);
    const paths = Object.keys(assets.state().assets);
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(path).toMatch(ASSET_PATH);
    const [applied, repair] = paths as [string, string];
    expect(workspace.store.get(applied)!.toString()).toBe('small:png-1');
    expect(workspace.store.get(repair)!.toString()).toBe('small:png-2');
    expect(workspace.store.get('正文/n-1.html')!.toString()).toBe([FIGURE('f1', 'htmlImage', applied), FIGURE('f2', 'htmlImage'), FIGURE('f3', 'htmlImage', '图片/old.png')].join('\n'));
    expect(result).toEqual({
      total: 3,
      applied: 1,
      skipped: 1,
      unresolved: [
        { image_id: 'n-1/f2', kind: 'html', source_file: '图片/f2.html', frame_size: 'wide', stage: 'render', asset_ref: repair, width: 1920, height: 1210, layout_issues: ['内容超出画布'], status: 'needs_repair' },
      ],
    });
    // 再次提交同一任务文件：成功的跳过，needs_repair 的重新转图。
    const again = (await execute(request())) as Record<string, any>;
    expect(again.skipped).toBe(2);
    expect(renders).toHaveLength(2);
  });

  it('regenerate 替换已有引用；Mermaid 不带画框与布局问题', async () => {
    const { services, renders } = fakeServices(() => ({ status: 'rendered', png: Buffer.from('m') }));
    const { workspace, assets, execute } = setup(
      { '正文/n-2.html': FIGURE('m1', 'mermaid', '图片/old.png'), '图片/old.png': 'png', '图片/m1.mmd': 'flowchart LR\nA-->B', [MERMAID_TASK]: JSON.stringify({ images: [{ image_id: 'n-2/m1', source_file: '图片/m1.mmd', regenerate: true }] }) },
      services,
      'mermaid',
    );
    expect(await execute(request())).toEqual({ total: 1, applied: 1, skipped: 0, unresolved: [] });
    expect(renders).toEqual([{ kind: 'mermaid', items: [{ source: 'flowchart LR\nA-->B' }] }]);
    const [path] = Object.keys(assets.state().assets);
    expect(workspace.store.get('正文/n-2.html')!.toString()).toBe(FIGURE('m1', 'mermaid', path));
  });

  it('源码：不存在、路径不合法、不符合命名规则（不交给 readFiles）、过大、Mermaid 为空白，逐项失败', async () => {
    const figures = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => FIGURE(id, 'mermaid')).join('\n');
    const { services, renders } = fakeServices(() => ({ status: 'rendered', png: Buffer.from('m') }));
    const { workspace, execute } = setup(
      {
        '正文/n-1.html': figures,
        '图片/big.mmd': Buffer.alloc(CONTENT_IMAGE_SOURCE_MAX_BYTES.mermaid + 1, 0x61),
        '图片/blank.mmd': ' \n',
        '图片/ok.mmd': 'flowchart LR\nA-->B',
        [MERMAID_TASK]: JSON.stringify({
          images: [
            { image_id: 'n-1/a', source_file: '图片/missing.mmd' },
            { image_id: 'n-1/b', source_file: '../x.mmd' },
            { image_id: 'n-1/c', source_file: '图片/a b.mmd' },
            { image_id: 'n-1/d', source_file: '图片/big.mmd' },
            { image_id: 'n-1/e', source_file: '图片/blank.mmd' },
            { image_id: 'n-1/f', source_file: '图片/ok.mmd' },
          ],
        }),
      },
      services,
      'mermaid',
    );
    const result = (await execute(request())) as { applied: number; unresolved: { image_id: string; error: string }[] };
    expect(result.applied).toBe(1);
    expect(result.unresolved.map((item) => [item.image_id, item.error])).toEqual([
      ['n-1/a', '源码文件不存在：图片/missing.mmd'],
      ['n-1/b', '图片或源码路径必须是当前工作区内使用正斜杠的相对路径'],
      ['n-1/c', '源码文件不存在：图片/a b.mmd'],
      ['n-1/d', '源码文件过大（上限 64 KiB）：图片/big.mmd'],
      ['n-1/e', 'Mermaid 源码为空'],
    ]);
    expect(renders).toEqual([{ kind: 'mermaid', items: [{ source: 'flowchart LR\nA-->B' }] }]);
    expect(workspace.reads.flat()).not.toContain('图片/a b.mmd');
  });

  it('按沙箱上限分批转图；转图整批的 JobError 使这一批各项按其说明失败，其他批照常', async () => {
    const count = RENDER_HTML_MAX_ITEMS + 2;
    const ids = Array.from({ length: count }, (_value, index) => `f${index}`);
    let call = 0;
    const services: ContentImageServices = {
      async render(_kind, items) {
        call += 1;
        if (call === 1) throw new JobError('RENDER_HTML_SANDBOX_BUSY', '转图服务繁忙，请稍后重试');
        return items.map(() => ({ status: 'rendered', png: Buffer.from('p'), layoutIssues: [] }));
      },
      async store(pngs) {
        return pngs.map(() => ({ status: 'stored', artifactId: artifactId(), png: Buffer.from('s'), width: 1, height: 1 }));
      },
      load: async () => null,
    };
    const { execute } = setup(
      { '正文/n-1.html': ids.map((id) => FIGURE(id, 'htmlImage')).join('\n'), '图片/s.html': 'x', [HTML_TASK]: htmlTask(ids.map((id) => ({ image_id: `n-1/${id}`, source_file: '图片/s.html' }))) },
      services,
    );
    const result = (await execute(request())) as { applied: number; unresolved: { error: string }[] };
    expect(call).toBe(2);
    expect(result.applied).toBe(2);
    expect(result.unresolved).toHaveLength(RENDER_HTML_MAX_ITEMS);
    expect(new Set(result.unresolved.map((item) => item.error))).toEqual(new Set(['转图服务繁忙，请稍后重试']));
  });

  it('入库：单张失败为固定说明；整批 JobError 使这一批失败；存储配额已满转成 JobStorageQuotaError；任务中断照常抛出', async () => {
    const files = () => ({ '正文/n-1.html': [FIGURE('f1', 'htmlImage'), FIGURE('f2', 'htmlImage')].join('\n'), '图片/s.html': 'x', [HTML_TASK]: htmlTask([{ image_id: 'n-1/f1', source_file: '图片/s.html' }, { image_id: 'n-1/f2', source_file: '图片/s.html' }]) });
    const render = () => ({ status: 'rendered', png: Buffer.from('p'), layoutIssues: [] }) as RenderedSource;
    let index = 0;
    const partial = fakeServices(render, () => (index++ === 0 ? { status: 'failed', error: '图片入库失败，请重新转图' } : { status: 'stored', artifactId: artifactId(), png: Buffer.from('s'), width: 1, height: 1 }));
    const first = setup(files(), partial.services);
    const result = (await first.execute(request())) as { applied: number; unresolved: { image_id: string; error: string }[] };
    expect(result.applied).toBe(1);
    expect(result.unresolved).toEqual([expect.objectContaining({ image_id: 'n-1/f1', status: 'error', error: '图片入库失败，请重新转图' })]);
    expect(Object.keys(first.assets.state().assets)).toHaveLength(1);

    const throwing = (error: Error): ContentImageServices => ({ render: async (_kind, items) => items.map(render), store: async () => Promise.reject(error), load: async () => null });
    const busy = setup(files(), throwing(new JobError('RENDER_HTML_UNAVAILABLE', '转图服务暂不可用，请稍后重试')));
    expect(((await busy.execute(request())) as { unresolved: { error: string }[] }).unresolved.map((item) => item.error)).toEqual(['转图服务暂不可用，请稍后重试', '转图服务暂不可用，请稍后重试']);
    expect(busy.workspace.writes).toEqual([]);

    await expect(setup(files(), throwing(new AppError(413, 'STORAGE_QUOTA_EXCEEDED', '组织存储空间已满'))).execute(request())).rejects.toBeInstanceOf(JobStorageQuotaError);
    await expect(setup(files(), throwing(new JobInterruptedError())).execute(request())).rejects.toBeInstanceOf(JobInterruptedError);
    await expect(setup(files(), { render: async () => Promise.reject(new JobInterruptedError()), store: async () => [], load: async () => null }).execute(request())).rejects.toBeInstanceOf(JobInterruptedError);
    await expect(setup(files(), { render: async () => Promise.reject(new TypeError('bug')), store: async () => [], load: async () => null }).execute(request())).rejects.toBeInstanceOf(TypeError);
    // 请求已中止：转图之后不再入库与回填。
    const controller = new AbortController();
    let storeCalls = 0;
    const aborted = setup(files(), { render: async (_kind, items) => (controller.abort(), items.map(render)), store: async () => (storeCalls++, []), load: async () => null });
    await expect(aborted.execute(request(controller.signal))).rejects.toBeInstanceOf(JobInterruptedError);
    expect(storeCalls).toBe(0);
    expect(aborted.workspace.writes).toEqual([]);
  });

  it('回填失败（转图期间引用已变化）：给出 previous_asset_ref 与 apply_error，图片仍写入工作区并记下', async () => {
    let workspace: ReturnType<typeof memoryRun>;
    const services: ContentImageServices = {
      async render(_kind, items) {
        // 转图期间正文中的引用被改成了另一张图。
        workspace.store.set('正文/n-1.html', Buffer.from(FIGURE('f1', 'htmlImage', '图片/other.png')));
        return items.map(() => ({ status: 'rendered', png: Buffer.from('p'), layoutIssues: [] }));
      },
      async store(pngs) {
        return pngs.map(() => ({ status: 'stored', artifactId: artifactId(), png: Buffer.from('s'), width: 1, height: 1 }));
      },
      load: async () => null,
    };
    const built = setup({ '正文/n-1.html': FIGURE('f1', 'htmlImage'), '图片/s.html': 'x', '图片/other.png': 'png', [HTML_TASK]: htmlTask([{ image_id: 'n-1/f1', source_file: '图片/s.html' }]) }, services);
    workspace = built.workspace;
    const result = (await built.execute(request())) as Record<string, any>;
    const [path] = Object.keys(built.assets.state().assets);
    expect(result.applied).toBe(0);
    expect(result.unresolved).toEqual([
      {
        image_id: 'n-1/f1',
        kind: 'html',
        source_file: '图片/s.html',
        frame_size: 'wide',
        stage: 'complete',
        asset_ref: path,
        width: 1,
        height: 1,
        layout_issues: [],
        status: 'success',
        applied: false,
        previous_asset_ref: '',
        apply_error: '图片引用已变化，请刷新清单：n-1/f1',
      },
    ]);
    expect(workspace.store.get(path!)!.toString()).toBe('s');
  });

  it('图片保护期间交回 Agent，不读写工作区；任务文件的问题交回 Agent', async () => {
    const { services } = fakeServices(() => ({ status: 'failed', error: 'x' }));
    for (const [kind, name] of [
      ['html', RENDER_HTML_IMAGE_TOOL],
      ['mermaid', RENDER_MERMAID_IMAGE_TOOL],
    ] as const) {
      const { workspace, execute } = setup({ [HTML_TASK]: '{}', [MERMAID_TASK]: '{}' }, services, kind, { protection: createContentImageProtection({ active: true }) });
      expect(await rejection(execute(request()))).toBe(`正文编辑期间不能调用 ${name}，请只调整文字并保留图片。`);
      expect(workspace.reads).toEqual([]);
    }
    expect(await rejection(setup({}, services).execute(request()))).toBe(`请先将任务写入 ${HTML_TASK}，再调用本工具提交`);
    expect(await rejection(setup({ [HTML_TASK]: '{"images": [' }, services).execute(request()))).toBe(`${HTML_TASK} 不是有效 JSON，请修正后再次提交`);
    expect(await rejection(setup({ [HTML_TASK]: Buffer.alloc(4 * 1024 * 1024 + 1, 0x20) }, services).execute(request()))).toBe(`${HTML_TASK} 过大，请分批写入转图任务后再次提交`);
    expect(await rejection(setup({ [HTML_TASK]: htmlTask([{ image_id: '%E0%A4%A/f1', source_file: 'a.html' }]) }, services).execute(request()))).toBe('URI malformed');
  });

  it('一次至多 CONTENT_IMAGE_BATCH_MAX_ITEMS 项；本任务的图片数达到上限时交回 Agent', async () => {
    const { services, renders } = fakeServices(() => ({ status: 'rendered', png: Buffer.from('p'), layoutIssues: [] }));
    const many = Array.from({ length: CONTENT_IMAGE_BATCH_MAX_ITEMS + 1 }, (_value, index) => ({ image_id: `n-1/f${index}`, source_file: '图片/s.html' }));
    expect(await rejection(setup({ [HTML_TASK]: htmlTask(many) }, services).execute(request()))).toBe(`一次至多提交 ${CONTENT_IMAGE_BATCH_MAX_ITEMS} 项，请分批写入任务文件后再提交`);

    const assets = createContentImageAssets();
    for (let index = 0; index < CONTENT_IMAGE_ASSETS_MAX; index += 1) assets.record(`图片/00000000-0000-4000-8000-${String(index).padStart(12, '0')}.png`, artifactId());
    const full = setup({ '正文/n-1.html': FIGURE('f1', 'htmlImage'), '图片/s.html': 'x', [HTML_TASK]: htmlTask([{ image_id: 'n-1/f1', source_file: '图片/s.html' }]) }, services, 'html', { assets });
    expect(await rejection(full.execute(request()))).toBe('本任务生成的图片已达上限，无法继续生成或转图');
    expect(renders).toEqual([]);
  });

  it('默认的转图服务：没有沙箱时为 JobError（这一批各项失败）', async () => {
    const services = createContentImageServices({ jobId: 'j', signal: new AbortController().signal, log: async () => {}, sandbox: null, db: null as never, tenant: null as never, objectStore: null, projectId: null }, { htmlImageOptimization: false });
    await expect(services.render('html', [{ source: 'x', frameSize: 'wide' }])).rejects.toBeInstanceOf(JobError);
    await expect(services.render('mermaid', [{ source: 'x' }])).rejects.toBeInstanceOf(JobError);
    await expect(services.store([Buffer.from('p')])).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  });
});

describe('配图产物的对应关系与分批', () => {
  it('解析 checkpoint 中的对应关系：只接受程序写入的路径与 UUID', () => {
    const path = '图片/00000000-0000-4000-8000-000000000001.png';
    const id = '00000000-0000-4000-8000-0000000000aa';
    expect(parseContentImageAssetsState(undefined)).toEqual({ assets: {} });
    expect(parseContentImageAssetsState({ assets: { [path]: id } })).toEqual({ assets: { [path]: id } });
    for (const bad of [[], { assets: [] }, { assets: {}, extra: 1 }, { assets: { '图片/a.png': id } }, { assets: { [path]: 'x' } }, { assets: { [`${path}/`]: id } }]) {
      expect(() => parseContentImageAssetsState(bad)).toThrow(TypeError);
    }
    const assets = createContentImageAssets({ assets: { [path]: id } });
    expect(assets.artifactId(path)).toBe(id);
    expect(assets.remaining()).toBe(CONTENT_IMAGE_ASSETS_MAX - 1);
    expect(() => assets.record(path, id)).toThrow(TypeError);
    expect(() => assets.record('图片/a.png', id)).toThrow(TypeError);
  });

  it('chunkBy：按项数与合计字节分批，单项超过合计时自成一批', () => {
    expect(chunkBy([1, 2, 3, 4, 5], () => 1, 2, 100)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkBy([5, 5, 20, 1], (value) => value, 10, 10)).toEqual([[5, 5], [20], [1]]);
    expect(chunkBy([], () => 1, 2, 2)).toEqual([]);
  });
});
