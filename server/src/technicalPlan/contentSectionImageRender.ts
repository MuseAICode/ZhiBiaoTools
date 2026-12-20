// 业务工具 render-html-image、render-mermaid-image（路线图第 8 步 8.10d3a；docs/SERVER_DESIGN.md 第 7.54 节），取代桌面版
// contentGenerationImageTools.cjs 中这两个工具的 execute 与 runImageBatch、renderImage。纯逻辑（任务文件、跳过规则、按原文位置回填、交给
// 模型的结果）在 contentSectionImages.ts（8.10d1），读写工作区的方式与 contentSectionImageTools.ts（8.10d2）相同；一批的执行
// （runSectionImageBatch）由 8.10d3b 的 generate-section-images（contentSectionImageGeneration.ts）共用：AI 生图已经 JobAi.generateImages
// 入库，交给一批的执行时带上图片产物（SectionImageOutput.stored），不再入库，只写入工作区、记下对应关系并逐张回填。
//
// - 内部入口一侧（renderHtmlImageTool、renderMermaidImageTool）：长时工具（src/agent/toolRequests.ts），参数为空对象，由执行者执行。
// - 执行者一侧（createRenderSectionImagesExecutor，写作阶段的提示词经 AgentPromptInput.longTools 给出，8.10d5 接入）：
//   1. 图片保护期间（contentImageProtection.ts）交回 Agent（桌面版 runImageBatch 开头的 beforeApply）；
//   2. 经 run.readFiles 读取任务文件（`任务/HTML转图.json` / `任务/Mermaid转图.json`）与涉及的小节，planSectionImageBatch 确认各图在最新
//      正文中的位置；已有有效图片的跳过，找不到的图片、原方案图片缺失等逐项失败；
//   3. 读取各项的源码（Agent 写在工作区的不可信内容），在 render-html / render-mermaid 沙箱中转成 PNG（8.8a1、8.8b：断网、禁用页面脚本、
//      输出按不可信输入校验），一批放进一个沙箱（不超过沙箱的张数与合计上限，超出的分成几批）；
//   4. 转出的 PNG 与生图结果一样经 render-html 沙箱缩到 1920 × 2880 之内、按上传图片的规则校验后写成本任务项目的图片产物
//      （src/render/generatedImages.ts 的 storeImagesAsPng），再经 run.writeFiles 写入工作区 `图片/<随机 id>.png`；工作区路径与图片产物
//      id 的对应关系记在 ContentImageAssets 中（随 checkpoint 保存，8.10d5 入库时换成产物 id、作废本次生成而最终未被引用的图片）；
//   5. 每张成功后立即按原文位置回填正文引用（重新读取该节，applySectionImageReferences，与桌面版相同为逐张回填；回填失败的给出
//      previous_asset_ref 与 apply_error，可用 apply-section-images 重试）；HTML 配图在“HTML 配图版式优化”开启时有布局问题的为
//      needs_repair、不回填（桌面版相同）。
//
// 与桌面版的差异：
// 1. 源码文件：不存在、路径不符合工作区命名规则（Web 版的工作区中不能有这样的文件）时为“源码文件不存在：路径”（桌面版为读取文件的系统
//    错误，含本机绝对路径）；超过转图沙箱的单项上限（HTML 1 MiB、Mermaid 64 KiB）时为“源码文件过大”；Mermaid 源码为空白时为
//    “Mermaid 源码为空”（桌面版交给渲染器报错）；
// 2. 转图失败的说明是固定文字（超时、失败、图片过大）；Mermaid 无法解析时带出沙箱给出的解析说明（已按不可信纯文本校验长度与字符）。
//    转图沙箱整批失败（沙箱繁忙、不可用、超时、输出被拒绝）时这一批各项按该错误的说明失败，交回 Agent 稍后重试（桌面版的本地渲染队列
//    逐张报错）；
// 3. 压缩：桌面版把转图结果缩到 1920 × 2880 之内并转成 JPEG（.jpg）；Web 版同样缩到这一上限（render-html 沙箱），保存为 PNG（.png），
//    宽高为缩小后的；
// 4. 一次提交至多 CONTENT_IMAGE_BATCH_MAX_ITEMS 项（桌面版不限），每个任务记下的图片至多 CONTENT_IMAGE_ASSETS_MAX 张；超过时交回 Agent；
// 5. 进度（onActivity）不移植（8.10d1 差异第 2 项）；暂停、取消时本批中止（任务随之暂停或结束），已回填的图片保留，不返回 cancelled
//    结果；
// 6. 结果超过长时工具的结果上限时精简 unresolved（与 8.10d2 相同）。
//
// 任务文件、源码与正文都是 Agent 写出的不可信内容，只按固定规则解析；结果中的文字（路径、说明、布局问题）只作为纯文本交回同一个 Agent。
// 本模块不写日志（转图与入库的日志由 src/render/ 记下，不含源码与图片）。
import { randomUUID } from 'node:crypto';
import { AGENT_READ_MAX_FILES, AGENT_READ_TOTAL_MAX_BYTES, isAgentReadablePath, type AgentRun } from '../agent/execution.ts';
import {
  AgentToolRequestRejection,
  createAgentLongTool,
  type AgentLongToolExecutor,
  type AgentLongToolOptions,
  type AgentToolRequestExecution,
} from '../agent/toolRequests.ts';
import { AppError } from '../errors.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError } from '../jobs/definitions.ts';
import { findArtifact } from '../artifacts/store.ts';
import { IMAGE_MAX_BYTES } from '../files/policy.ts';
import { storeImagesAsPng, type GeneratedImageStoreContext } from '../render/generatedImages.ts';
import {
  RENDER_HTML_MAX_HTML_BYTES,
  RENDER_HTML_MAX_TOTAL_HTML_BYTES,
  RENDER_IMAGE_MAX_TOTAL_BYTES,
  renderHtmlImages,
  type HtmlFrameSize,
} from '../render/htmlImages.ts';
import { renderMermaidImages } from '../render/mermaidImages.ts';
import { RENDER_HTML_MAX_ITEMS, RENDER_MERMAID_MAX_CODE_BYTES, RENDER_MERMAID_MAX_ITEMS, RENDER_MERMAID_MAX_TOTAL_CODE_BYTES } from '../sandbox/templates.ts';
import type { ContentImageProtection } from './contentImageProtection.ts';
import { boundContentImageToolResult, CONTENT_IMAGE_TASK_MAX_BYTES, itemSections, sectionTexts, writeInBatches } from './contentSectionImageTools.ts';
import {
  applySectionImageReferences,
  ContentImageError,
  planSectionImageBatch,
  readContentImageTask,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL,
  resolveImageWorkspacePath,
  sectionImageBatchOutput,
  type ContentImageSection,
  type SectionImage,
  type SectionImageJob,
  type SectionImageJobResult,
} from './contentSectionImages.ts';
import { readContentSectionFiles } from './contentWordCount.ts';
import { CONTENT_IMAGE_TASK_DIRS, taskFilePath, type ContentImageTaskDirs } from './contentWriting.ts';
import { isOriginalImageAssetPath } from './originalMaterial.ts';

export { RENDER_HTML_IMAGE_TOOL, RENDER_MERMAID_IMAGE_TOOL };

/** 次数与频率上限与其他长时工具相同。 */
const CALL_LIMITS = { maxCallsPerJob: 2_000, maxCallsPerMinute: 20 } as const;
const EMPTY_ARGUMENTS = { type: 'object', properties: {}, additionalProperties: false } as const;

/** 两个转图工具的参数为空对象（与桌面版相同），转图项在任务文件中。 */
export const RENDER_HTML_IMAGE_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({ name: RENDER_HTML_IMAGE_TOOL, argumentsSchema: EMPTY_ARGUMENTS, maxArgumentBytes: 1024, ...CALL_LIMITS });
export const renderHtmlImageTool = createAgentLongTool(RENDER_HTML_IMAGE_TOOL_OPTIONS);
export const RENDER_MERMAID_IMAGE_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({ name: RENDER_MERMAID_IMAGE_TOOL, argumentsSchema: EMPTY_ARGUMENTS, maxArgumentBytes: 1024, ...CALL_LIMITS });
export const renderMermaidImageTool = createAgentLongTool(RENDER_MERMAID_IMAGE_TOOL_OPTIONS);

/** 一次提交至多这么多项（见文件头差异第 4 项）。 */
export const CONTENT_IMAGE_BATCH_MAX_ITEMS = 200;
/** 每个任务记下的图片（工作区路径 → 图片产物 id）至多这么多张。 */
export const CONTENT_IMAGE_ASSETS_MAX = 10_000;
/** 源码的读取上限（与转图沙箱的单项上限相同）。 */
export const CONTENT_IMAGE_SOURCE_MAX_BYTES: Readonly<Record<'html' | 'mermaid', number>> = Object.freeze({ html: RENDER_HTML_MAX_HTML_BYTES, mermaid: RENDER_MERMAID_MAX_CODE_BYTES });

// ---- 工作区中的图片与图片产物的对应 ----

/** 程序写入工作区的图片：`图片/<UUID>.png`。 */
const ASSET_PATH = /^图片\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 程序写入工作区的图片路径（`图片/<UUID>.png`）：只有这样的路径能记入对应关系。 */
export function isContentImageAssetPath(path: string): boolean {
  return ASSET_PATH.test(path);
}

/** 能记入对应关系的路径：程序写入的配图（`图片/<UUID>.png`）与复制进工作区的原图（`原图/<sha256><扩展名>`，8.11b2）。 */
function recordablePath(path: string): boolean {
  return ASSET_PATH.test(path) || isOriginalImageAssetPath(path);
}

/** 随 checkpoint 保存的对应关系（工作区路径 → 图片产物 id）。 */
export interface ContentImageAssetsState {
  readonly assets: Readonly<Record<string, string>>;
}

export interface ContentImageAssets {
  /** 程序写入工作区的图片对应的图片产物 id（不是程序写入的为 undefined）。 */
  artifactId(path: string): string | undefined;
  /** 还能记下几张。 */
  remaining(): number;
  record(path: string, artifactId: string): void;
  state(): ContentImageAssetsState;
}

/** 解析 checkpoint 中的对应关系（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseContentImageAssetsState(raw: unknown): ContentImageAssetsState {
  if (raw === null || raw === undefined) return { assets: {} };
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1) throw new TypeError('配图产物的对应关系不合法');
  const assets = (raw as Record<string, unknown>).assets;
  if (typeof assets !== 'object' || assets === null || Array.isArray(assets)) throw new TypeError('配图产物的对应关系不合法');
  const entries = Object.entries(assets as Record<string, unknown>);
  if (entries.length > CONTENT_IMAGE_ASSETS_MAX || !entries.every(([path, id]) => recordablePath(path) && typeof id === 'string' && UUID.test(id))) {
    throw new TypeError('配图产物的对应关系不合法');
  }
  return { assets: Object.fromEntries(entries) as Record<string, string> };
}

export function createContentImageAssets(state?: ContentImageAssetsState): ContentImageAssets {
  const assets = new Map(Object.entries(parseContentImageAssetsState(state ?? null).assets));
  return {
    artifactId: (path) => assets.get(path),
    remaining: () => CONTENT_IMAGE_ASSETS_MAX - assets.size,
    record(path, artifactId) {
      if (!recordablePath(path) || !UUID.test(artifactId) || assets.has(path)) throw new TypeError('配图产物的对应关系不合法');
      if (assets.size >= CONTENT_IMAGE_ASSETS_MAX) throw new TypeError('配图产物的对应关系过多');
      assets.set(path, artifactId);
    },
    state: () => ({ assets: Object.fromEntries(assets) }),
  };
}

// ---- 转图与入库（替身可替换） ----

/** 一项转图的结果：成功为 PNG（HTML 配图带布局问题），失败为交给 Agent 的说明。 */
export type RenderedSource = { status: 'rendered'; png: Buffer; layoutIssues?: readonly string[] } | { status: 'failed'; error: string };
/** 一张图片入库的结果：成功为图片产物与缩到上限之内的 PNG。 */
export type StoredContentImage = { status: 'stored'; artifactId: string; png: Buffer; width: number; height: number } | { status: 'failed'; error: string };

export interface RenderSourceInput {
  readonly source: string;
  /** HTML 配图的画框（Mermaid 没有）。 */
  readonly frameSize?: HtmlFrameSize;
}

/**
 * 转图与入库（默认实现见 createContentImageServices；测试用替身）。一次调用的项数与合计不超过对应沙箱的上限（调用方分批）。
 * 整批失败抛 JobError（这一批各项按其说明失败）；任务中断抛 JobInterruptedError；其他错误按致命错误处理。
 */
export interface ContentImageServices {
  render(kind: 'html' | 'mermaid', items: readonly RenderSourceInput[]): Promise<RenderedSource[]>;
  store(pngs: readonly Buffer[]): Promise<StoredContentImage[]>;
  /**
   * 读回已入库的图片产物（8.10d3b：AI 生图经 JobAi.generateImages 入库，读回 PNG 写入工作区）：只接受本任务项目中可访问的 PNG 图片产物，
   * 不可用（不存在、已被替换、不属于本项目、不是 PNG、超过上传图片的上限、对象已不在存储中）时为 null。
   */
  load(artifactId: string): Promise<Buffer | null>;
}

const RENDER_FAILURES: Readonly<Record<'html' | 'mermaid', Readonly<Record<string, string>>>> = Object.freeze({
  html: { render_timeout: 'HTML 配图转图超时，请简化源码后重试', render_failed: 'HTML 配图转图失败，请检查源码后重试', output_too_large: 'HTML 配图转出的图片过大，请简化源码后重试', image_invalid: 'HTML 配图转图失败，请检查源码后重试' },
  mermaid: { render_timeout: 'Mermaid 转图超时，请简化源码后重试', render_failed: 'Mermaid 转图失败，请检查源码后重试', output_too_large: 'Mermaid 转出的图片过大，请简化源码后重试' },
});
const STORE_FAILED = '图片入库失败，请重新转图';

/** 默认的转图与入库：render-html / render-mermaid 沙箱，入库经 storeImagesAsPng（与生图结果相同）。 */
export function createContentImageServices(context: GeneratedImageStoreContext, options: { htmlImageOptimization: boolean }): ContentImageServices {
  return {
    async render(kind, items) {
      if (kind === 'html') {
        const results = await renderHtmlImages(context, items.map((item) => ({ html: item.source, frameSize: item.frameSize!, checkLayout: options.htmlImageOptimization })));
        return results.map((result) => (result.status === 'rendered' ? { status: 'rendered', png: result.png, layoutIssues: result.layoutIssues } : { status: 'failed', error: RENDER_FAILURES.html[result.error]! }));
      }
      const results = await renderMermaidImages(context, items.map((item) => item.source));
      return results.map((result) => {
        if (result.status === 'rendered') return { status: 'rendered', png: result.png };
        return { status: 'failed', error: result.error === 'diagram_invalid' ? result.message : RENDER_FAILURES.mermaid[result.error]! };
      });
    },
    async store(pngs) {
      const results = await storeImagesAsPng(context, pngs.map((data, index) => ({ format: 'png', data, name: `content-image-${String(index + 1).padStart(3, '0')}.png` })));
      return results.map((result) => (result.status === 'stored' ? result : { status: 'failed', error: STORE_FAILED }));
    },
    async load(artifactId) {
      if (!context.objectStore || !context.projectId || !UUID.test(artifactId)) return null;
      const artifact = await findArtifact(context.db, context.tenant, artifactId);
      if (!artifact || artifact.projectId !== context.projectId || artifact.kind !== 'image' || artifact.mime !== 'image/png' || artifact.size > IMAGE_MAX_BYTES) return null;
      const object = await context.objectStore.get(artifact.storageKey);
      if (!object) return null;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of object.body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buffer.length;
        if (size > IMAGE_MAX_BYTES) {
          object.body.destroy();
          return null;
        }
        chunks.push(buffer);
      }
      const png = Buffer.concat(chunks);
      return size === artifact.size ? png : null;
    },
  };
}

/** 按项数与合计字节分批（每批至少一项）。 */
export function chunkBy<T>(items: readonly T[], size: (item: T) => number, maxItems: number, maxBytes: number): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let total = 0;
  for (const item of items) {
    const bytes = size(item);
    if (current.length && (current.length >= maxItems || total + bytes > maxBytes)) {
      chunks.push(current);
      current = [];
      total = 0;
    }
    current.push(item);
    total += bytes;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

const RENDER_LIMITS = Object.freeze({
  html: { items: RENDER_HTML_MAX_ITEMS, bytes: RENDER_HTML_MAX_TOTAL_HTML_BYTES },
  mermaid: { items: RENDER_MERMAID_MAX_ITEMS, bytes: RENDER_MERMAID_MAX_TOTAL_CODE_BYTES },
});

// ---- 一批的执行（8.10d3b 共用） ----

/** 一批中的一项（可变：处理过程中逐步填入结果，字段顺序与桌面版 runImageBatch 的 result 相同）。 */
export type SectionImageJobState = { -readonly [K in keyof SectionImageJobResult]: SectionImageJobResult[K] };

/** 一项转图或生成成功后交给 runSectionImageBatch 的 PNG（HTML 配图带布局问题）。 */
export interface SectionImageOutput {
  readonly png: Buffer;
  readonly layoutIssues?: readonly string[];
  /** 已入库的图片产物（8.10d3b：AI 生图经 JobAi.generateImages 入库）：不再经 services.store，png 为读回的产物内容。 */
  readonly stored?: { readonly artifactId: string; readonly width: number; readonly height: number };
}

export interface SectionImageBatchOptions {
  readonly run: Pick<AgentRun, 'readFiles' | 'writeFiles'>;
  /** 本轮目标小节（服务端生成的材料，目录顺序）。 */
  readonly targets: readonly ContentImageSection[];
  /** 本任务的图片保护：进入保护后配图工具都交回 Agent。 */
  readonly protection: Pick<ContentImageProtection, 'assertToolAllowed'>;
  /** 本任务的配图产物对应关系（与生成工具共用，随 checkpoint 保存）。 */
  readonly assets: ContentImageAssets;
  readonly services: ContentImageServices;
  /** 任务文件与清单的目录（省略为正文生成的；章节重写为 单节修改 子目录，8.11d1）。 */
  readonly dirs?: ContentImageTaskDirs;
}

/** 本批的处理：给出需要处理的各项（已跳过与已失败的不在其中），成功的项调用 accept 交回 PNG。 */
export type SectionImageProcessor = (pending: readonly { job: SectionImageJob; result: SectionImageJobState }[], accept: (result: SectionImageJobState, output: SectionImageOutput) => void) => Promise<void>;

function rejectionFrom(error: unknown): never {
  // 桌面版在这些情形整个工具调用失败（URIError：image_id 中的百分号编码不能解码，说明是 V8 的固定文字）。
  if (error instanceof ContentImageError || error instanceof URIError) throw new AgentToolRequestRejection(error.message);
  throw error;
}

/** 任务中断：本批中止（暂停、取消、租约丢失时执行者随后结束本条提示词）。 */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new JobInterruptedError();
}

/**
 * 一批的执行（与桌面版 runImageBatch 相同，见文件头）：确认位置与跳过 → process 处理各项 → 成功的项入库、写入工作区、逐张回填 →
 * 交给模型的结果。图片保护由调用方在读取任务文件之前检查（与 8.10d2 相同）。
 */
export async function runSectionImageBatch(
  options: SectionImageBatchOptions,
  jobs: readonly SectionImageJob[],
  request: AgentToolRequestExecution,
  process: SectionImageProcessor,
): Promise<Record<string, unknown>> {
  const { run, targets, assets, services } = options;
  if (jobs.length > CONTENT_IMAGE_BATCH_MAX_ITEMS) throw new AgentToolRequestRejection(`一次至多提交 ${CONTENT_IMAGE_BATCH_MAX_ITEMS} 项，请分批写入任务文件后再提交`);
  const byId = new Map(targets.map((target) => [target.id, target]));
  let batch: ReturnType<typeof planSectionImageBatch>;
  try {
    if (new Set(jobs.map((job) => job.image_id)).size !== jobs.length) throw new ContentImageError('同一任务文件中图片的 image_id 不能重复');
    const sections = itemSections(jobs, byId);
    const { files, existingImages } = await readContentSectionFiles(run, sections);
    const { texts, tooLarge } = sectionTexts(sections, files);
    batch = planSectionImageBatch(jobs, byId, texts, existingImages, tooLarge);
  } catch (error) {
    rejectionFrom(error);
  }

  const results: SectionImageJobState[] = [];
  const pending: { job: SectionImageJob; result: SectionImageJobState; current: SectionImage }[] = [];
  for (const job of jobs) {
    const result: SectionImageJobState = {
      image_id: job.image_id,
      kind: job.kind,
      ...(job.source_file !== undefined ? { source_file: job.source_file } : {}),
      ...(job.kind === 'html' ? { frame_size: job.frame_size } : {}),
      stage: job.source_file !== undefined ? 'render' : 'generate',
    } as SectionImageJobState;
    results.push(result);
    try {
      const current = batch.current(job);
      if (batch.completed(job)) Object.assign(result, { status: 'skipped', stage: 'complete', asset_ref: current.asset_ref });
      else pending.push({ job, result, current });
    } catch (error) {
      if (!(error instanceof ContentImageError)) throw error;
      Object.assign(result, { status: 'error', error: error.message });
    }
  }
  if (pending.length > assets.remaining()) throw new AgentToolRequestRejection('本任务生成的图片已达上限，无法继续生成或转图');

  const outputs: { result: SectionImageJobState; output: SectionImageOutput }[] = [];
  if (pending.length) await process(pending, (result, output) => outputs.push({ result, output }));
  throwIfAborted(request.signal);

  // 成功的项入库并写入工作区（每批不超过 render-html 的张数与合计上限），再逐张回填。已入库的（AI 生图）不再入库。
  const currents = new Map(pending.map((item) => [item.result, item.current]));
  for (const chunk of chunkBy(outputs, (item) => item.output.png.length, RENDER_HTML_MAX_ITEMS, RENDER_IMAGE_MAX_TOTAL_BYTES)) {
    const unstored = chunk.filter((item) => !item.output.stored);
    let newlyStored: StoredContentImage[] = [];
    try {
      if (unstored.length) newlyStored = await services.store(unstored.map((item) => item.output.png));
    } catch (error) {
      if (error instanceof AppError && error.code === 'STORAGE_QUOTA_EXCEEDED') throw new JobStorageQuotaError({ cause: error });
      if (!(error instanceof JobError) || request.signal.aborted) throw error;
      // 入库用的转图沙箱整批失败：这一批各项按其说明失败（见文件头差异第 2 项）。
      newlyStored = unstored.map(() => ({ status: 'failed', error: error.message }));
    }
    throwIfAborted(request.signal);
    const byItem = new Map(unstored.map((item, index) => [item, newlyStored[index]!]));
    const stored = chunk.map((item): StoredContentImage => (item.output.stored ? { status: 'stored', ...item.output.stored, png: item.output.png } : byItem.get(item)!));
    const writes: { path: string; data: Buffer }[] = [];
    const saved: { result: SectionImageJobState; output: SectionImageOutput; image: Extract<StoredContentImage, { status: 'stored' }>; path: string }[] = [];
    for (const [index, item] of chunk.entries()) {
      const image = stored[index]!;
      if (image.status === 'failed') {
        Object.assign(item.result, { status: 'error', error: image.error });
        continue;
      }
      const path = `图片/${randomUUID()}.png`;
      writes.push({ path, data: image.png });
      saved.push({ ...item, image, path });
    }
    if (writes.length) await run.writeFiles(writes);
    for (const { result, output, image, path } of saved) {
      assets.record(path, image.artifactId);
      Object.assign(result, {
        asset_ref: path,
        width: image.width,
        height: image.height,
        ...(result.kind === 'html' ? { layout_issues: [...(output.layoutIssues ?? [])] } : {}),
        status: result.kind === 'html' && output.layoutIssues?.length ? 'needs_repair' : 'success',
      });
      if (result.status !== 'success') continue;
      result.stage = 'complete';
      const current = currents.get(result)!;
      const apply = await applyOne(options, byId, { image_id: result.image_id, asset_ref: path, previous_asset_ref: current.asset_ref });
      Object.assign(result, apply === null ? { applied: true } : { applied: false, previous_asset_ref: current.asset_ref, apply_error: apply });
      throwIfAborted(request.signal);
    }
  }
  return boundContentImageToolResult(sectionImageBatchOutput(results, false).text, 'unresolved', 'omitted_unresolved');
}

/** 逐张回填（重新读取该节，与桌面版相同）：成功为 null，失败为说明。 */
async function applyOne(
  options: Pick<SectionImageBatchOptions, 'run'>,
  byId: ReadonlyMap<string, ContentImageSection>,
  item: { image_id: string; asset_ref: string; previous_asset_ref: string },
): Promise<string | null> {
  const sections = itemSections([item], byId);
  const { files, existingImages } = await readContentSectionFiles(options.run, sections, [item.asset_ref]);
  const { texts, tooLarge } = sectionTexts(sections, files);
  const output = applySectionImageReferences([item], byId, texts, existingImages, tooLarge);
  const [result] = output.results;
  if (result!.status !== 'success') return result!.error;
  const writes = [...output.writes].map(([path, content]) => ({ path, data: Buffer.from(content, 'utf8') }));
  try {
    if (writes.length) await writeInBatches(options.run, writes, '回填后的小节 HTML 文件过大，请精简该节后用 apply-section-images 重试');
  } catch (error) {
    if (error instanceof AgentToolRequestRejection) return error.message;
    throw error;
  }
  return null;
}

// ---- 两个转图工具 ----

/** 读取转图与生成的任务文件（与桌面版 readTaskFile 相同的校验；过大与不是 JSON 时为固定说明，同 8.10d2）。 */
export async function readSectionImageTask(
  run: Pick<AgentRun, 'readFiles'>,
  key: 'images' | 'renderHtml' | 'renderMermaid',
  taskDir: string = CONTENT_IMAGE_TASK_DIRS.taskDir,
): Promise<SectionImageJob[]> {
  const path = taskFilePath(key, taskDir);
  const file = (await run.readFiles([path], { maxFileBytes: CONTENT_IMAGE_TASK_MAX_BYTES, maxTotalBytes: CONTENT_IMAGE_TASK_MAX_BYTES })).get(path);
  if (file && file.data === null) throw new AgentToolRequestRejection(`${path} 过大，请分批写入${key === 'images' ? '图片' : '转图'}任务后再次提交`);
  try {
    return readContentImageTask(key, file ? file.data!.toString('utf8') : null, taskDir);
  } catch (error) {
    if (!(error instanceof ContentImageError)) throw error;
    if (error.message.startsWith(`${path} 不是有效 JSON`)) throw new AgentToolRequestRejection(`${path} 不是有效 JSON，请修正后再次提交`);
    throw new AgentToolRequestRejection(error.message);
  }
}

/** 读取各项的源码：路径 → 内容；不可读的、不存在的与过大的逐项给出说明（见文件头差异第 1 项）。 */
export async function readImageSources(run: Pick<AgentRun, 'readFiles'>, files: readonly string[], maxFileBytes: number): Promise<Map<string, { source: string } | { error: string }>> {
  // 任务文件中的写法 → 规范化的工作区路径（与正文中的图片引用相同的规则）；结果按任务文件中的写法给出。
  const byPath = new Map<string, string[]>();
  const output = new Map<string, { source: string } | { error: string }>();
  for (const file of new Set(files)) {
    let path: string;
    try {
      path = resolveImageWorkspacePath(file);
    } catch (error) {
      if (!(error instanceof ContentImageError)) throw error;
      output.set(file, { error: error.message });
      continue;
    }
    if (!isAgentReadablePath(path)) output.set(file, { error: `源码文件不存在：${file}` });
    else byPath.set(path, [...(byPath.get(path) ?? []), file]);
  }
  const set = (path: string, value: (file: string) => { source: string } | { error: string }) => {
    for (const file of byPath.get(path)!) output.set(file, value(file));
  };
  let pending = [...byPath.keys()];
  while (pending.length) {
    const batch = pending.slice(0, AGENT_READ_MAX_FILES);
    const read = await run.readFiles(batch, { maxFileBytes, maxTotalBytes: AGENT_READ_TOTAL_MAX_BYTES });
    const retry: string[] = [];
    for (const path of batch) {
      const file = read.get(path);
      if (!file) set(path, (name) => ({ error: `源码文件不存在：${name}` }));
      else if (file.data !== null) {
        const source = file.data.toString('utf8');
        set(path, () => ({ source }));
      }
      // 合计上限之外的（自身不超过单个上限）下一轮再读。
      else if (file.size <= maxFileBytes) retry.push(path);
      else set(path, (name) => ({ error: `源码文件过大（上限 ${Math.floor(maxFileBytes / 1024)} KiB）：${name}` }));
    }
    if (retry.length === batch.length) throw new TypeError('读取源码文件没有进展');
    pending = [...retry, ...pending.slice(batch.length)];
  }
  return output;
}

/**
 * 转图：读取源码、按沙箱上限分批转图（8.10d3b 的 generate-section-images 在源码生成后同样经它转图）。整批的 JobError 使这一批各项失败，
 * 任务中断与其他错误照常抛出。
 */
export async function renderSectionImageSources(
  services: ContentImageServices,
  kind: 'html' | 'mermaid',
  items: readonly { result: SectionImageJobState; source: string; frameSize?: HtmlFrameSize }[],
  signal: AbortSignal,
  accept: (result: SectionImageJobState, output: SectionImageOutput) => void,
): Promise<void> {
  const limits = RENDER_LIMITS[kind];
  for (const chunk of chunkBy(items, (item) => Buffer.byteLength(item.source, 'utf8'), limits.items, limits.bytes)) {
    throwIfAborted(signal);
    let rendered: RenderedSource[];
    try {
      rendered = await services.render(kind, chunk.map((item) => ({ source: item.source, ...(item.frameSize ? { frameSize: item.frameSize } : {}) })));
    } catch (error) {
      if (!(error instanceof JobError) || signal.aborted) throw error;
      rendered = chunk.map(() => ({ status: 'failed', error: error.message }));
    }
    for (const [index, item] of chunk.entries()) {
      const output = rendered[index]!;
      if (output.status === 'failed') Object.assign(item.result, { status: 'error', error: output.error });
      else accept(item.result, { png: output.png, ...(output.layoutIssues ? { layoutIssues: output.layoutIssues } : {}) });
    }
  }
}

/** render-html-image / render-mermaid-image 的执行函数（见文件头）。 */
export function createRenderSectionImagesExecutor(options: SectionImageBatchOptions & { readonly kind: 'html' | 'mermaid' }): AgentLongToolExecutor {
  const { run, kind, services } = options;
  const tool = kind === 'html' ? RENDER_HTML_IMAGE_TOOL : RENDER_MERMAID_IMAGE_TOOL;
  return async (request) => {
    options.protection.assertToolAllowed(tool);
    const jobs = await readSectionImageTask(run, kind === 'html' ? 'renderHtml' : 'renderMermaid', (options.dirs ?? CONTENT_IMAGE_TASK_DIRS).taskDir);
    return runSectionImageBatch(options, jobs, request, async (pending, accept) => {
      const maxBytes = CONTENT_IMAGE_SOURCE_MAX_BYTES[kind];
      const sources = await readImageSources(run, pending.map((item) => item.job.source_file!), maxBytes);
      const ready: { result: SectionImageJobState; source: string; frameSize?: HtmlFrameSize }[] = [];
      for (const { job, result } of pending) {
        const read = sources.get(job.source_file!) ?? { error: `源码文件不存在：${job.source_file}` };
        if ('error' in read) Object.assign(result, { status: 'error', error: read.error });
        else if (kind === 'mermaid' && read.source.trim() === '') Object.assign(result, { status: 'error', error: 'Mermaid 源码为空' });
        else ready.push({ result, source: read.source, ...(kind === 'html' ? { frameSize: job.frame_size! } : {}) });
      }
      await renderSectionImageSources(services, kind, ready, request.signal, accept);
    });
  };
}
