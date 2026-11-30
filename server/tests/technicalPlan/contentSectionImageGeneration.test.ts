// 业务工具 generate-section-images 的执行函数（路线图第 8 步 8.10d3b，src/technicalPlan/contentSectionImageGeneration.ts）：
// - 与桌面版的对照：8.10d1 的对照数据中生成工具的用例（桌面版的模型换成记录请求后抛出 STUB-MODEL 的桩）经执行函数在替身工作区中执行，
//   JobAi 替身同样记录请求后以 STUB-MODEL 失败，交给模型的结果、交回 Agent 的说明、各节正文与发出的请求（生图提示词与尺寸、源码的系统
//   提示词与用户消息）须相同（空白的生图提示词在 Web 版不发出请求，说明为“生图提示词为空”，与 8.10d1 相同）；
// - 成功：AI 图读回网关入库的图片产物、不再入库，同一个产物 id 记入对应关系；HTML / Mermaid 源码写入工作区后转图、入库；都逐张回填；
//   步骤键（image_id 的摘要与第几次生成）、regenerate 与再次提交换用新的 n、计数随 checkpoint 续跑；
// - 失败：生图模型没有选择或不可用逐项失败（不暂停），文本模型不可用暂停；服务商一侧的失败计入守卫，连续 10 次后不再派发、已完成的
//   照常写入并回填、按 AI_UPSTREAM_UNAVAILABLE 结束；余额不足、存储配额、写入失败等致命错误中止剩余各项；读回的产物不可用；源码的
//   问题（不合格的输出、过大、Mermaid 为空白）；
// - 图片保护、任务文件、计数的上限与解析、请求中止。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChatResult } from '../../src/ai/gateway.ts';
import type { ImageResult } from '../../src/ai/images.ts';
import { AGENT_WRITE_MAX_FILES, isAgentReadablePath, type AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { AgentToolRequestRejection, type AgentToolRequestExecution } from '../../src/agent/toolRequests.ts';
import { AI_UPSTREAM_UNAVAILABLE } from '../../src/jobs/aiBatchGuard.ts';
import {
  JobBalanceExhaustedError,
  JobError,
  JobInterruptedError,
  JobModelUnavailableError,
  JobStorageQuotaError,
  type JobAi,
  type JobChatRequest,
  type JobImageRequest,
} from '../../src/jobs/definitions.ts';
import { createContentImageProtection } from '../../src/technicalPlan/contentImageProtection.ts';
import {
  CONTENT_IMAGE_ATTEMPT_KEYS_MAX,
  contentImageStepKey,
  createGenerateSectionImagesExecutor,
  GENERATE_SECTION_IMAGES_TOOL,
  GENERATE_SECTION_IMAGES_TOOL_OPTIONS,
  GENERATED_IMAGE_UNAVAILABLE_MESSAGE,
  IMAGE_MODEL_NOT_CONFIGURED_MESSAGE,
  IMAGE_PLATFORM_CONFIG_REASONS,
  parseGenerateSectionImagesState,
  type GenerateSectionImagesOptions,
} from '../../src/technicalPlan/contentSectionImageGeneration.ts';
import {
  CONTENT_IMAGE_SOURCE_MAX_BYTES,
  createContentImageAssets,
  type ContentImageServices,
  type RenderedSource,
  type RenderSourceInput,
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
type DesktopRequest =
  | { type: 'image'; request: { prompt: string; size?: string; style?: string; title?: string }; prompt: string }
  | { type: 'chat'; logTitle: string; messages: { role: string; content: string }[] };
interface Expected {
  result?: Record<string, any>;
  error?: string;
  files: Record<string, string>;
  requests: DesktopRequest[];
}
const raw = readFileSync(new URL('./fixtures/contentSectionImagesCases.json', import.meta.url), 'utf8');
const fixture = JSON.parse(raw.replace(/ENOENT: no such file or directory, open '<workspace>\/([^']+)'/g, '正文文件不存在：$1')) as { cases: Case[]; expected: Record<string, Expected> };

const TASK = taskFilePath('images');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MODEL = { provider: 'deepseek', model: 'deepseek-chat' } as const;
const IMAGE_MODEL = { provider: 'qwen', model: 'wanx-v1' } as const;

/** 替身工作区（与 contentSectionImageRender.test.ts 相同）：readFiles 与真实的一样拒绝不合法的路径。 */
function memoryRun(files: Record<string, string | Buffer>, options: { failWrite?: (paths: string[]) => boolean } = {}) {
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
      if (options.failWrite?.(list.map((file) => file.path))) throw new Error('write failed');
      writes.push(list.map((file) => file.path));
      for (const file of list) store.set(file.path, file.data);
    },
  };
}

let artifactSeq = 0;
const artifactId = () => `00000000-0000-4000-8000-${String(++artifactSeq).padStart(12, '0')}`;

/** 转图、入库与读回的替身：render 按 renderer 逐项给出结果；store 在 PNG 前加 "small:"；load 读回 loaded 中的内容。 */
function fakeServices(renderer: (kind: 'html' | 'mermaid', item: RenderSourceInput) => RenderedSource = () => ({ status: 'rendered', png: Buffer.from('rendered'), layoutIssues: [] })) {
  const renders: { kind: string; items: RenderSourceInput[] }[] = [];
  const stores: Buffer[][] = [];
  const loaded = new Map<string, Buffer>();
  const services: ContentImageServices = {
    async render(kind, items) {
      renders.push({ kind, items: [...items] });
      return items.map((item) => renderer(kind, item));
    },
    async store(pngs) {
      stores.push([...pngs]);
      return pngs.map((png) => ({ status: 'stored', artifactId: artifactId(), png: Buffer.concat([Buffer.from('small:'), png]), width: 1920, height: 1280 }));
    },
    load: async (id) => loaded.get(id) ?? null,
  };
  return { services, renders, stores, loaded };
}

type Reply = { content: string } | Error | 'hang' | Promise<{ content: string } | Error | 'hang'>;
type ImageReply = { artifactId: string; width?: number; height?: number } | Error | 'hang' | Promise<{ artifactId: string } | Error | 'hang'>;

/** JobAi 的替身：chat / generateImages 按 reply 给出结果；'hang' 一直等到 signal 中止。 */
function fakeAi(options: { chat?: (request: JobChatRequest) => Reply; image?: (request: JobImageRequest) => ImageReply; noImages?: boolean } = {}) {
  const chats: { request: JobChatRequest; signal: AbortSignal | undefined }[] = [];
  const images: { request: JobImageRequest; signal: AbortSignal | undefined }[] = [];
  const hang = (signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      const fail = () => reject(new JobError('AI_REQUEST_ABORTED', '调用已取消'));
      if (signal?.aborted) return fail();
      signal?.addEventListener('abort', fail, { once: true });
    });
  const ai: JobAi = {
    async chat(request, chatOptions = {}) {
      chats.push({ request, signal: chatOptions.signal });
      const value = await (options.chat ?? (() => ({ content: '<html><body>图</body></html>' })))(request);
      if (value === 'hang') return hang(chatOptions.signal);
      if (value instanceof Error) throw value;
      return { requestId: 'r', content: value.content, reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {} as ChatResult['usage'], billing: { status: 'billed', amount: 0n } };
    },
    ...(options.noImages
      ? {}
      : {
          async generateImages(request: JobImageRequest, imageOptions: { signal?: AbortSignal } = {}): Promise<ImageResult> {
            images.push({ request, signal: imageOptions.signal });
            const value = await (options.image ?? (() => ({ artifactId: artifactId() })))(request);
            if (value === 'hang') return hang(imageOptions.signal);
            if (value instanceof Error) throw value;
            return { requestId: 'r', images: [{ artifactId: value.artifactId, width: (value as any).width ?? 1536, height: (value as any).height ?? 1024 }], failures: [], reused: false, billing: { status: 'billed', amount: 0n, images: 1 } };
          },
        }),
  };
  return { ai, chats, images };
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

describe('与桌面版的对照（8.10d1 的对照数据中生成工具的用例）', () => {
  const cases = fixture.cases.filter((item) => item.tool === 'generate');

  it('覆盖结果与交回 Agent 的说明，且有生图与源码请求', () => {
    expect(cases.some((item) => fixture.expected[item.name]!.error !== undefined)).toBe(true);
    expect(cases.some((item) => fixture.expected[item.name]!.result !== undefined)).toBe(true);
    const requests = cases.flatMap((item) => fixture.expected[item.name]!.requests);
    expect(requests.some((item) => item.type === 'image')).toBe(true);
    expect(requests.some((item) => item.type === 'chat')).toBe(true);
  });

  for (const item of cases) {
    it(item.name, async () => {
      const expected = structuredClone(fixture.expected[item.name]!);
      const images = Object.fromEntries(item.images.filter((path) => isAgentReadablePath(path)).map((path) => [path, Buffer.from('png')]));
      const workspace = memoryRun({ ...item.files, ...images, ...(item.task ? { [TASK]: item.task } : {}) });
      // 模型的替身与桌面版的桩相同：记录请求后以 STUB-MODEL 失败（不计入连续失败）。
      const { ai, chats, images: imageCalls } = fakeAi({ chat: () => new JobError('INVALID_AI_REQUEST', 'STUB-MODEL'), image: () => new JobError('INVALID_AI_REQUEST', 'STUB-MODEL') });
      const { services, renders, stores } = fakeServices();
      const targets: ContentImageSection[] = item.targets.map((target) => ({ id: target.id, file: target.file, ...(target.restored ? { restoredImageRefs: target.restored } : {}) }));
      const { execute } = createGenerateSectionImagesExecutor({ run: workspace, targets, protection: createContentImageProtection(), assets: createContentImageAssets(), services, ai, model: MODEL, imageModel: IMAGE_MODEL });
      let actual: unknown;
      try {
        actual = { result: JSON.parse(JSON.stringify(await execute(request()))) };
      } catch (error) {
        actual = error instanceof AgentToolRequestRejection ? { error: error.message } : { thrown: String(error) };
      }
      // 空白的生图提示词：桌面版在生图服务一侧拒绝（桩不检查），Web 版不发出请求，说明为“生图提示词为空”（8.10d1）。
      const blank = new Set<string>();
      if (item.task) {
        for (const job of (JSON.parse(item.task) as { images?: { image_id: string; kind: string; prompt?: string }[] }).images ?? []) {
          if (job.kind === 'ai' && !String(job.prompt ?? '').trim()) blank.add(job.image_id);
        }
      }
      if (expected.result) {
        for (const entry of expected.result.unresolved as { image_id: string; error: string }[]) if (blank.has(entry.image_id) && entry.error === 'STUB-MODEL') entry.error = '生图提示词为空';
      }
      const expectedRequests = expected.requests.filter((entry) => !(entry.type === 'image' && !entry.request.prompt.trim()));
      expect(actual).toEqual(expected.error !== undefined ? { error: expected.error } : { result: expected.result });
      for (const [path, content] of Object.entries(expected.files)) expect(workspace.store.get(path)?.toString('utf8')).toBe(content);
      // 发出的请求（按提交顺序）：生图的提示词与尺寸、源码的系统提示词与用户消息。
      const sent = [...imageCalls.map((call) => ({ at: call.request.stepKey, kind: 'image' })), ...chats.map((call) => ({ at: call.request.stepKey, kind: 'chat' }))];
      expect(sent).toHaveLength(expectedRequests.length);
      let imageIndex = 0;
      let chatIndex = 0;
      for (const entry of expectedRequests) {
        if (entry.type === 'image') {
          const call = imageCalls[imageIndex++]!.request;
          expect({ prompt: call.prompt, size: call.size, count: call.count, provider: call.provider, model: call.model }).toEqual({ prompt: entry.prompt, size: entry.request.size, count: 1, ...IMAGE_MODEL });
        } else {
          const call = chats[chatIndex++]!.request;
          expect({ messages: call.messages, provider: call.provider, model: call.model }).toEqual({ messages: entry.messages, ...MODEL });
        }
      }
      // 模型都失败了：不转图、不入库、不写入工作区。
      expect(renders).toEqual([]);
      expect(stores).toEqual([]);
      expect(workspace.writes).toEqual([]);
    });
  }
});

const FIGURE = (id: string, generation: string, ref = '', size = 'wide') =>
  `<!-- app:block -->\n<figure id="${id}" data-app-generation="${generation}" data-app-size="${size}" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图"${ref ? ` data-app-asset-ref="${ref}"` : ''}><figcaption>图注</figcaption></figure>`;
const TARGETS: ContentImageSection[] = [
  { id: 'n-1', file: '正文/n-1.html' },
  { id: 'n-2', file: '正文/n-2.html' },
];
const AI = (id: string, extra: Record<string, unknown> = {}) => ({ image_id: id, kind: 'ai', prompt: '现场', size: '1536x1024', style: 'realistic_photo', ...extra });
const HTML = (id: string, extra: Record<string, unknown> = {}) => ({ image_id: id, kind: 'html', prompt: '组织架构', frame_size: 'wide', ...extra });
const MERMAID = (id: string, extra: Record<string, unknown> = {}) => ({ image_id: id, kind: 'mermaid', prompt: '实施流程', ...extra });
const task = (images: Record<string, unknown>[]) => JSON.stringify({ images });

function setup(files: Record<string, string | Buffer>, ai: JobAi, services: ContentImageServices, extra: Partial<GenerateSectionImagesOptions> & { failWrite?: (paths: string[]) => boolean } = {}) {
  const { failWrite, ...rest } = extra;
  const workspace = memoryRun(files, failWrite ? { failWrite } : {});
  const assets = rest.assets ?? createContentImageAssets();
  const executor = createGenerateSectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection(), assets, services, ai, model: MODEL, imageModel: IMAGE_MODEL, ...rest });
  return { workspace, assets, executor, execute: (signal?: AbortSignal) => executor.execute(request(signal)) };
}

describe('执行函数：成功', () => {
  it('参数为空对象，次数与频率上限与其他长时工具相同', () => {
    expect(GENERATE_SECTION_IMAGES_TOOL_OPTIONS).toMatchObject({
      name: GENERATE_SECTION_IMAGES_TOOL,
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
      maxArgumentBytes: 1024,
      maxCallsPerJob: 2000,
      maxCallsPerMinute: 20,
    });
  });

  it('AI 图读回入库的产物（不再入库）；HTML / Mermaid 源码写入工作区后转图、入库；都记下产物 id 并逐张回填', async () => {
    const { services, renders, stores, loaded } = fakeServices((kind) => ({ status: 'rendered', png: Buffer.from(`${kind}-png`), ...(kind === 'html' ? { layoutIssues: [] } : {}) }));
    const aiArtifact = artifactId();
    loaded.set(aiArtifact, Buffer.from('ai-png'));
    const { ai, chats, images } = fakeAi({
      image: () => ({ artifactId: aiArtifact, width: 1536, height: 1024 }),
      chat: (call) => ({ content: (call.messages[0]!.content as string).includes('Mermaid') ? '```mermaid\nflowchart LR\nA-->B\n```' : '<html><body>架构</body></html>' }),
    });
    const { workspace, assets, executor, execute } = setup(
      {
        '正文/n-1.html': [FIGURE('a1', 'aiImage'), FIGURE('h1', 'htmlImage'), FIGURE('m1', 'mermaid')].join('\n'),
        [TASK]: task([AI('n-1/a1', { title: '现场' }), HTML('n-1/h1', { frame_size: 'tall' }), MERMAID('n-1/m1')]),
      },
      ai,
      services,
    );
    expect(await execute()).toEqual({ total: 3, applied: 3, skipped: 0, unresolved: [] });

    // 请求：生图一张（提示词追加风格与统一限制，尺寸原样），源码的系统提示词按画框；步骤键为 image_id 的摘要与第 1 次。
    expect(images.map((call) => call.request)).toEqual([
      { provider: 'qwen', model: 'wanx-v1', prompt: expect.stringMatching(/^现场\n\n/), count: 1, size: '1536x1024', stepKey: `content-image:${contentImageStepKey('n-1/a1')}:1` },
    ]);
    expect(chats.map((call) => [call.request.stepKey, call.request.messages[1]])).toEqual([
      [`content-image-source:${contentImageStepKey('n-1/h1')}:1`, { role: 'user', content: '组织架构' }],
      [`content-image-source:${contentImageStepKey('n-1/m1')}:1`, { role: 'user', content: '实施流程' }],
    ]);
    expect(chats[0]!.request.messages[0]!.content).toContain('1240×1653');

    // 源码写入 图片/<UUID>.html / .mmd，按源码转图（Mermaid 取出代码块中的源码）；只有转图结果入库。
    const sourcePaths = workspace.writes.flat().filter((path) => /\.(?:html|mmd)$/.test(path) && path.startsWith('图片/'));
    expect(sourcePaths).toEqual([expect.stringMatching(new RegExp(`^图片/${UUID}\\.html$`)), expect.stringMatching(new RegExp(`^图片/${UUID}\\.mmd$`))]);
    expect(workspace.store.get(sourcePaths[0]!)!.toString()).toBe('<html><body>架构</body></html>');
    expect(workspace.store.get(sourcePaths[1]!)!.toString()).toBe('flowchart LR\nA-->B');
    expect(renders).toEqual([
      { kind: 'html', items: [{ source: '<html><body>架构</body></html>', frameSize: 'tall' }] },
      { kind: 'mermaid', items: [{ source: 'flowchart LR\nA-->B' }] },
    ]);
    expect(stores).toEqual([[Buffer.from('html-png'), Buffer.from('mermaid-png')]]);

    // 三张图片写入工作区并记下产物 id（AI 图的产物 id 就是网关入库的那个），正文逐张回填。
    const recorded = assets.state().assets;
    expect(Object.keys(recorded)).toHaveLength(3);
    const aiPath = Object.keys(recorded).find((path) => recorded[path] === aiArtifact)!;
    expect(workspace.store.get(aiPath)!.toString()).toBe('ai-png');
    const others = Object.keys(recorded).filter((path) => path !== aiPath);
    expect(others.map((path) => workspace.store.get(path)!.toString()).sort()).toEqual(['small:html-png', 'small:mermaid-png']);
    const html = workspace.store.get('正文/n-1.html')!.toString();
    for (const path of Object.keys(recorded)) expect(html).toContain(`data-app-asset-ref="${path}"`);

    // 计数随 checkpoint 保存；再次提交同一任务文件：已有图片的跳过，不再调用模型。
    expect(executor.state()).toEqual({ attempts: { [contentImageStepKey('n-1/a1')]: 1, [contentImageStepKey('n-1/h1')]: 1, [contentImageStepKey('n-1/m1')]: 1 } });
    expect(await execute()).toEqual({ total: 3, applied: 0, skipped: 3, unresolved: [] });
    expect(images).toHaveLength(1);
    expect(chats).toHaveLength(2);
  });

  it('regenerate 与失败后的再次提交换用新的 n；从 checkpoint 的计数续跑时沿用（同一请求取回已保存的结果）', async () => {
    const { services, loaded } = fakeServices();
    let fail = true;
    const { ai, images } = fakeAi({
      image: () => {
        if (fail) return new JobError('AI_IMAGE_INVALID', '生图服务没有返回可用的图片，本次调用不收费');
        const id = artifactId();
        loaded.set(id, Buffer.from('png'));
        return { artifactId: id };
      },
    });
    const files = { '正文/n-1.html': FIGURE('a1', 'aiImage', '图片/old.png'), '图片/old.png': 'png', [TASK]: task([AI('n-1/a1', { regenerate: true })]) };
    const first = setup(files, ai, services);
    expect(((await first.execute()) as { unresolved: { error: string }[] }).unresolved.map((item) => item.error)).toEqual(['生图服务没有返回可用的图片，本次调用不收费']);
    fail = false;
    expect(await first.execute()).toMatchObject({ applied: 1 });
    const key = contentImageStepKey('n-1/a1');
    expect(images.map((call) => call.request.stepKey)).toEqual([`content-image:${key}:1`, `content-image:${key}:2`]);
    expect(first.executor.state()).toEqual({ attempts: { [key]: 2 } });

    // 续跑：上次 checkpoint 中的计数为 1，同一张图接着用 2（取回网关已保存的结果，不再扣费）。
    const resumed = setup(files, ai, services, { state: parseGenerateSectionImagesState({ attempts: { [key]: 1 } }) });
    await resumed.execute();
    expect(images.at(-1)!.request.stepKey).toBe(`content-image:${key}:2`);
  });
});

describe('执行函数：失败', () => {
  it('没有默认生图模型、生图模型或服务不可用：AI 项逐项失败、不暂停，其他项照常；每批在任务日志中写明是平台配置原因（#137）', async () => {
    const { services } = fakeServices();
    const files = { '正文/n-1.html': [FIGURE('a1', 'aiImage'), FIGURE('a2', 'aiImage'), FIGURE('h1', 'htmlImage')].join('\n'), [TASK]: task([AI('n-1/a1'), AI('n-1/a2'), HTML('n-1/h1')]) };
    const logged = () => {
      const entries: { message: string; data?: Record<string, unknown> }[] = [];
      return { entries, log: (message: string, data?: Record<string, unknown>) => void entries.push({ message, ...(data ? { data } : {}) }) };
    };
    const noneLog = logged();
    const none = setup(files, fakeAi().ai, services, { imageModel: null, log: noneLog.log });
    const result = (await none.execute()) as { applied: number; unresolved: { image_id: string; error: string }[] };
    expect(result.applied).toBe(1);
    expect(result.unresolved).toEqual([
      expect.objectContaining({ image_id: 'n-1/a1', status: 'error', stage: 'generate', error: IMAGE_MODEL_NOT_CONFIGURED_MESSAGE }),
      expect.objectContaining({ image_id: 'n-1/a2', status: 'error', stage: 'generate', error: IMAGE_MODEL_NOT_CONFIGURED_MESSAGE }),
    ]);
    // 一批一条，写明张数与平台配置原因，不含提示词。
    expect(noneLog.entries).toEqual([
      {
        message: `AI 配图有 2 张未能生成：${IMAGE_PLATFORM_CONFIG_REASONS.image_model_not_configured}。这是平台配置原因，不是本任务的问题，已交回 Agent 处理（可改用其他已开启的配图方式）；请联系平台管理员配置可用的生图模型。`,
        data: { failedImages: 2, reasons: ['image_model_not_configured'] },
      },
    ]);
    expect(noneLog.entries[0]!.message).not.toContain('现场');
    // 执行者没有提供生图：同样逐项失败，原因为生图服务。
    const noImagesLog = logged();
    const noImages = setup(files, fakeAi({ noImages: true }).ai, services, { log: noImagesLog.log });
    expect(((await noImages.execute()) as { unresolved: { error: string }[] }).unresolved.map((item) => item.error)).toEqual(['生图服务暂不可用，请稍后再试', '生图服务暂不可用，请稍后再试']);
    expect(noImagesLog.entries.map((entry) => entry.data)).toEqual([{ failedImages: 2, reasons: ['image_service_unavailable'] }]);
    // 网关拒绝生图模型（已停用 / 生图凭据未配置）：该项失败，说明是网关的固定文字。
    let call = 0;
    const disabledLog = logged();
    const disabled = setup(
      files,
      fakeAi({ image: () => (call++ === 0 ? new JobError('AI_MODEL_DISABLED', '所选模型已停用') : new JobError('AI_PROVIDER_NOT_CONFIGURED', '模型服务未配置')) }).ai,
      services,
      { log: disabledLog.log },
    );
    expect(((await disabled.execute()) as { unresolved: { error: string }[] }).unresolved.map((item) => item.error)).toEqual(['所选模型已停用', '模型服务未配置']);
    expect(disabledLog.entries.map((entry) => entry.data)).toEqual([{ failedImages: 2, reasons: ['image_model_unavailable', 'image_service_unavailable'] }]);
    expect(disabledLog.entries[0]!.message).toContain(`${IMAGE_PLATFORM_CONFIG_REASONS.image_model_unavailable}；${IMAGE_PLATFORM_CONFIG_REASONS.image_service_unavailable}`);
    // 其他原因的失败（服务商失败、请求不合法）不写这条日志。
    const otherLog = logged();
    const other = setup(files, fakeAi({ image: () => new JobError('AI_UPSTREAM_ERROR', '生图服务调用失败，本次调用不收费') }).ai, services, { log: otherLog.log });
    await other.execute();
    expect(otherLog.entries).toEqual([]);
  });

  it('文本模型没有选择或不可用：暂停（JobModelUnavailableError），不写入工作区', async () => {
    const { services } = fakeServices();
    const files = { '正文/n-1.html': FIGURE('h1', 'htmlImage'), [TASK]: task([HTML('n-1/h1')]) };
    for (const [code, reason] of [
      ['AI_MODEL_DISABLED', 'model_unavailable'],
      ['AI_MODEL_NOT_CONFIGURED', 'model_not_configured'],
    ] as const) {
      const { workspace, execute } = setup(files, fakeAi({ chat: () => new JobError(code, 'x') }).ai, services);
      const error = await execute().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(JobModelUnavailableError);
      expect((error as JobModelUnavailableError).reason).toBe(reason);
      expect(workspace.writes).toEqual([]);
    }
  });

  it('不合格的源码、读回的产物不可用、空白提示词、请求不合法：逐项失败，说明交回 Agent', async () => {
    const { services } = fakeServices();
    const { ai, images } = fakeAi({
      chat: () => ({ content: '```html\n<a>\n```\n```html\n<b>\n```' }),
      image: (call) => (call.size === '1x1' ? new JobError('INVALID_AI_REQUEST', '图片尺寸应为“宽x高”，每边 256～4096') : { artifactId: artifactId() }),
    });
    const { workspace, execute } = setup(
      {
        '正文/n-1.html': [FIGURE('a1', 'aiImage'), FIGURE('a2', 'aiImage'), FIGURE('a3', 'aiImage'), FIGURE('h1', 'htmlImage')].join('\n'),
        [TASK]: task([AI('n-1/a1'), AI('n-1/a2', { prompt: '  ' }), AI('n-1/a3', { size: '1x1' }), HTML('n-1/h1')]),
      },
      ai,
      services,
    );
    const result = (await execute()) as { unresolved: { image_id: string; stage: string; error: string; source_file?: string }[] };
    expect(result.unresolved.map((item) => [item.image_id, item.stage, item.error, item.source_file])).toEqual([
      ['n-1/a1', 'generate', GENERATED_IMAGE_UNAVAILABLE_MESSAGE, undefined],
      ['n-1/a2', 'generate', '生图提示词为空', undefined],
      ['n-1/a3', 'generate', '图片尺寸应为“宽x高”，每边 256～4096', undefined],
      ['n-1/h1', 'generate', 'AI 源码须为纯源码或唯一完整代码块，不能包含多个代码块或未闭合围栏', undefined],
    ]);
    // 空白提示词不发出请求。
    expect(images).toHaveLength(2);
    expect(workspace.writes).toEqual([]);
  });

  it('源码超过转图沙箱的单项上限：写入工作区后该项失败（可修改后经 render 工具转图）', async () => {
    const { services, renders } = fakeServices();
    const big = `flowchart LR\n${'A-->B\n'.repeat(CONTENT_IMAGE_SOURCE_MAX_BYTES.mermaid / 6 + 1)}`;
    const { workspace, execute } = setup({ '正文/n-1.html': FIGURE('m1', 'mermaid'), [TASK]: task([MERMAID('n-1/m1')]) }, fakeAi({ chat: () => ({ content: big }) }).ai, services);
    const result = (await execute()) as { unresolved: { stage: string; error: string; source_file: string }[] };
    const [item] = result.unresolved;
    expect(item!.stage).toBe('render');
    expect(item!.source_file).toMatch(new RegExp(`^图片/${UUID}\\.mmd$`));
    expect(item!.error).toBe(`源码文件过大（上限 64 KiB）：${item!.source_file}`);
    expect(workspace.store.get(item!.source_file)!.toString()).toBe(big.trim());
    expect(renders).toEqual([]);
  });

  it('转图失败：源码已写入，stage 为 render，说明交回 Agent', async () => {
    const { services } = fakeServices(() => ({ status: 'failed', error: 'Mermaid 转图失败，请检查源码后重试' }));
    const { execute } = setup({ '正文/n-1.html': FIGURE('m1', 'mermaid'), [TASK]: task([MERMAID('n-1/m1')]) }, fakeAi({ chat: () => ({ content: 'flowchart LR\nA-->B' }) }).ai, services);
    const result = (await execute()) as { unresolved: { stage: string; error: string; source_file: string }[] };
    expect(result.unresolved).toEqual([expect.objectContaining({ stage: 'render', status: 'error', error: 'Mermaid 转图失败，请检查源码后重试', source_file: expect.stringMatching(/\.mmd$/) })]);
  });

  it('服务商一侧连续失败 10 次：不再派发剩余各项、中止进行中的调用；已完成的照常写入并回填；之后按 AI_UPSTREAM_UNAVAILABLE 结束', async () => {
    const { services, loaded } = fakeServices();
    const done = artifactId();
    loaded.set(done, Buffer.from('ai-png'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let failures = 0;
    const ids = Array.from({ length: 10 }, (_value, index) => `f${index}`);
    const { ai, chats } = fakeAi({
      // 先完成一张 AI 图，再让 10 个源码请求依次失败；最后一个 HTML 一直不返回（被守卫中止）。
      image: () => ({ artifactId: done }),
      chat: async (call) => {
        if ((call.messages[1]!.content as string) === '慢') return 'hang';
        await gate;
        failures += 1;
        return new JobError('AI_UPSTREAM_ERROR', '模型服务调用失败');
      },
    });
    const { workspace, assets, execute } = setup(
      {
        '正文/n-1.html': [FIGURE('a1', 'aiImage'), ...ids.map((id) => FIGURE(id, 'htmlImage')), FIGURE('slow', 'htmlImage')].join('\n'),
        [TASK]: task([AI('n-1/a1'), ...ids.map((id) => HTML(`n-1/${id}`)), HTML('n-1/slow', { prompt: '慢' })]),
      },
      ai,
      services,
    );
    const running = execute();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const error = await running.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
    expect(failures).toBe(10);
    // 慢的那一项被守卫中止。
    expect(chats.find((call) => call.request.messages[1]!.content === '慢')!.signal!.aborted).toBe(true);
    // 已完成的 AI 图写入并回填。
    const [path] = Object.keys(assets.state().assets);
    expect(workspace.store.get(path!)!.toString()).toBe('ai-png');
    expect(workspace.store.get('正文/n-1.html')!.toString()).toContain(`data-app-asset-ref="${path}"`);
  });

  it('致命错误（余额不足、存储配额已满、写入工作区失败、程序错误）：中止剩余各项，进行中的调用结束后抛出，不写入图片', async () => {
    const { services, loaded } = fakeServices();
    const files = { '正文/n-1.html': [FIGURE('a1', 'aiImage'), FIGURE('h1', 'htmlImage')].join('\n'), [TASK]: task([AI('n-1/a1'), HTML('n-1/h1', { prompt: '慢' })]) };
    for (const [thrown, expected] of [
      [new JobBalanceExhaustedError(), JobBalanceExhaustedError],
      [new JobError('STORAGE_QUOTA_EXCEEDED', '组织存储空间已满'), JobStorageQuotaError],
      [new TypeError('bug'), TypeError],
    ] as const) {
      const { ai, chats } = fakeAi({ image: () => thrown, chat: () => 'hang' });
      const { workspace, assets, execute } = setup(files, ai, services);
      await expect(execute()).rejects.toBeInstanceOf(expected);
      expect(chats[0]!.signal!.aborted).toBe(true);
      expect(workspace.writes).toEqual([]);
      expect(assets.state().assets).toEqual({});
    }
    // 写入源码失败：同样中止，AI 图不写入工作区。
    const aiArtifact = artifactId();
    loaded.set(aiArtifact, Buffer.from('png'));
    const writeFailing = setup(files, fakeAi({ image: () => ({ artifactId: aiArtifact }), chat: () => ({ content: '<html></html>' }) }).ai, services, { failWrite: (paths) => paths.some((path) => path.endsWith('.html')) });
    await expect(writeFailing.execute()).rejects.toThrow('write failed');
    expect(writeFailing.assets.state().assets).toEqual({});
  });

  it('请求中止（暂停、取消）：进行中的调用随之中止，按 JobInterruptedError 结束', async () => {
    const { services } = fakeServices();
    const controller = new AbortController();
    const { ai, images } = fakeAi({ image: () => 'hang' });
    const { workspace, execute } = setup({ '正文/n-1.html': FIGURE('a1', 'aiImage'), [TASK]: task([AI('n-1/a1')]) }, ai, services);
    const running = execute(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(running).rejects.toBeInstanceOf(JobInterruptedError);
    expect(images[0]!.signal!.aborted).toBe(true);
    expect(workspace.writes).toEqual([]);
  });
});

describe('图片保护、任务文件与计数', () => {
  it('图片保护期间交回 Agent，不读写工作区；任务文件的问题交回 Agent', async () => {
    const { services } = fakeServices();
    const protectedRun = setup({ [TASK]: '{}' }, fakeAi().ai, services, { protection: createContentImageProtection({ active: true }) });
    expect(await rejection(protectedRun.execute())).toBe(`正文编辑期间不能调用 ${GENERATE_SECTION_IMAGES_TOOL}，请只调整文字并保留图片。`);
    expect(protectedRun.workspace.reads).toEqual([]);
    expect(await rejection(setup({}, fakeAi().ai, services).execute())).toBe(`请先将任务写入 ${TASK}，再调用本工具提交`);
    expect(await rejection(setup({ [TASK]: '{"images": [' }, fakeAi().ai, services).execute())).toBe(`${TASK} 不是有效 JSON，请修正后再次提交`);
    expect(await rejection(setup({ [TASK]: Buffer.alloc(4 * 1024 * 1024 + 1, 0x20) }, fakeAi().ai, services).execute())).toBe(`${TASK} 过大，请分批写入图片任务后再次提交`);
  });

  it('计数中的图片达到上限时交回 Agent，不调用模型', async () => {
    const { services } = fakeServices();
    const attempts = Object.fromEntries(Array.from({ length: CONTENT_IMAGE_ATTEMPT_KEYS_MAX }, (_value, index) => [contentImageStepKey(`x/${index}`), 1]));
    const { ai, images } = fakeAi();
    const full = setup({ '正文/n-1.html': FIGURE('a1', 'aiImage'), [TASK]: task([AI('n-1/a1')]) }, ai, services, { state: { attempts } });
    expect(await rejection(full.execute())).toBe('本任务生成的图片已达上限，无法继续生成或转图');
    expect(images).toEqual([]);
  });

  it('解析 checkpoint 中的计数：只接受摘要与正整数', () => {
    const key = contentImageStepKey('n-1/a1');
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(parseGenerateSectionImagesState(undefined)).toEqual({ attempts: {} });
    expect(parseGenerateSectionImagesState({ attempts: { [key]: 3 } })).toEqual({ attempts: { [key]: 3 } });
    for (const bad of [[], { attempts: [] }, { attempts: {}, extra: 1 }, { attempts: { 'n-1/a1': 1 } }, { attempts: { [key]: 0 } }, { attempts: { [key]: 1.5 } }, { attempts: { [key]: '1' } }]) {
      expect(() => parseGenerateSectionImagesState(bad)).toThrow(TypeError);
    }
  });
});
