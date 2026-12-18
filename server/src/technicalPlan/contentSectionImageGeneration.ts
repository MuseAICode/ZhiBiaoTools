// 业务工具 generate-section-images（路线图第 8 步 8.10d3b；docs/SERVER_DESIGN.md 第 7.55 节），取代桌面版
// contentGenerationImageTools.cjs 中这个工具的 execute。纯逻辑（任务文件、跳过规则、提示词、交给模型的结果）在 contentSectionImages.ts
// （8.10d1），一批的执行（确认位置与跳过、入库、写入工作区、记下对应关系、逐张回填）与转图在 contentSectionImageRender.ts（8.10d3a）。
//
// - 内部入口一侧（generateSectionImagesTool）：长时工具（src/agent/toolRequests.ts），参数为空对象，由执行者执行。
// - 执行者一侧（createGenerateSectionImagesExecutor，写作阶段的提示词经 AgentPromptInput.longTools 给出，8.10d5 接入）：
//   1. 图片保护期间交回 Agent；读取 `任务/配图生成.json`（≤ 4 MiB，一次至多 200 项），按最新正文确认各图位置、已有有效图片的跳过
//      （runSectionImageBatch，与两个转图工具相同）；
//   2. 需要处理的各项同时提交（由 AI 网关按“组织 + 服务商”的并发排队，与桌面版同时提交到生图与文本队列相同）：
//      - AI 项：经 JobAi.generateImages 生成一张（平台的默认生图模型，提示词为 contentAiImageRequest：去掉首尾空白后追加风格说明与统一
//        限制，size 原样交给网关检查）；服务商返回的图片已由网关经 render-html 沙箱重新编码为 PNG、写成本任务项目的图片产物（8.9），
//        这里经 services.load 读回该产物，交给一批的执行写入工作区 `图片/<UUID>.png`（不再入库，同一个产物 id 记入 ContentImageAssets）；
//      - HTML / Mermaid 项：经 JobAi.chat 用组织选用的文本模型生成源码（系统提示词 buildImageSourcePrompt，用户消息为 prompt），
//        extractAiSource 取出源码后经 run.writeFiles 写入工作区 `图片/<UUID>.html` / `.mmd`（各项依次写入），记下 source_file、
//        stage 改为 render，再经 renderSectionImageSources 在转图沙箱中转图（与 render 工具相同）；
//   3. 成功的项由一批的执行写入工作区并逐张回填，交给模型的结果与桌面版相同。
// - 计费：生图按入库的张数计费（8.9），源码按 token 计费，都计入本任务的费用上限；步骤键在续跑时可重算：
//   `content-image:<k>:<n>`（AI 生图）与 `content-image-source:<k>:<n>`（源码），k 为 image_id 的 SHA-256 前 32 位十六进制（image_id 是
//   Agent 写的、可含步骤键不接受的字符），n 为本任务中这张图的第几次生成（从 1 开始，生图与源码共用）。计数随写作阶段的 checkpoint 保存
//   （state()，8.10d5 写入）：worker 崩溃后从上次的 checkpoint 续跑，同一张图、同一请求内容的调用取回已保存的结果、不再扣费；regenerate
//   与失败后的再次提交换用新的 n。
// - 失败（与 generate-sections 相同的分类，8.10c2b2）：
//   · 本项失败、交回 Agent：服务商一侧的失败（计入连续失败守卫）；源码不是纯源码或唯一完整代码块、生图提示词为空、请求不合法（如尺寸
//     不被接受）、生图服务没有返回可用的图片、读回的产物不可用、生图模型没有指定或不可用（见下面差异第 1 项，任务日志写明是平台配置原因）、入库沙箱整批失败；
//   · 连续 10 个请求本身失败且其间没有成功（createAiBatchGuard）：不再派发剩余各项（按 cancelled），已完成的照常转图、写入并回填，
//     之后按 AI_UPSTREAM_UNAVAILABLE 结束任务（桌面版 failTask）；
//   · 致命错误（余额不足、达到任务上限、文本模型没有选择或不可用〔暂停，#124 用户决定同 #98〕、存储配额已满、任务中断、写入工作区失败、
//     程序错误）：中止剩余各项，等进行中的调用结束后抛出（执行者中止入口、按该错误暂停或结束）。已入库的 AI 图片随续跑时取回已保存的
//     步骤结果，不重复扣费；没有被引用的由 8.10d5 作废。
//
// 与桌面版的差异：
// 1. 生图模型：桌面版用用户设置的生图模型，没有配置时该项失败。Web 版用平台的默认生图模型（imageModel，由调用方给出；#137 用户决定：
//    第一版由平台管理员在模型白名单中指定一个已登记、启用、有价格的默认生图模型，组织级选择以后再做，8.10d5 开启工具前完成），没有默认
//    生图模型、默认生图模型未登记 / 已停用 / 未定价、生图服务未配置时**该项失败**、交回 Agent（与桌面版相同，Agent 可以改用其他已开启的
//    生成方式），不暂停任务（#137 用户同意）——任务的“模型不可用”暂停说明的是文本模型；文本模型的同类问题照常暂停。这类失败是平台配置
//    原因，每批在任务日志中写一条说明（张数与原因，不含提示词；#137 用户要求），前端的显示登记给第 9 步；
// 2. 转图时机：桌面版每张源码完成后立即进入本地渲染队列；Web 版在本批的模型调用都结束后，按转图沙箱的张数与合计上限分批转图（一批一个
//    沙箱，同 8.10d3a），结果与回填相同；
// 3. 源码文件：写入工作区 `图片/<UUID>.html` / `.mmd`（桌面版相同的命名）；超过转图沙箱的单项上限（HTML 1 MiB、Mermaid 64 KiB）时写入后
//    该项失败（“源码文件过大”，可修改后经 render 工具转图）；空白的输出由 extractAiSource 拒绝（“AI 源码不能为空”，与桌面版相同）；
// 4. 生图的压缩、上限、暂停与取消、进度、结果的精简同 8.10d3a 差异第 3～6 项；生图结果只取一张（count = 1，与桌面版相同）；
// 5. 连续失败守卫触发后各项的说明为“已取消”（桌面版带出中止的原因），任务随后失败，结果不交给 Agent。
//
// 任务文件、提示词与模型输出都是不可信内容：提示词只转给模型服务，源码只写入工作区并在断网、禁用页面脚本的转图沙箱中转图；结果中的
// 文字只作为纯文本交回同一个 Agent。本模块不写日志（模型调用的日志由 AI 网关记下，不含提示词与输出）。
import { createHash, randomUUID } from 'node:crypto';
import { AGENT_WRITE_FILE_MAX_BYTES } from '../agent/execution.ts';
import { agentModelRejectionReason, jobModelUnavailableError } from '../agent/modelRejections.ts';
import {
  AgentToolRequestRejection,
  createAgentLongTool,
  type AgentLongToolExecutor,
  type AgentLongToolOptions,
  type AgentToolRequestExecution,
} from '../agent/toolRequests.ts';
import { createAiBatchGuard } from '../jobs/aiBatchGuard.ts';
import type { JobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError, type JobAi } from '../jobs/definitions.ts';
import type { HtmlFrameSize } from '../render/htmlImages.ts';
import {
  CONTENT_IMAGE_ASSETS_MAX,
  CONTENT_IMAGE_SOURCE_MAX_BYTES,
  readSectionImageTask,
  renderSectionImageSources,
  runSectionImageBatch,
  type SectionImageBatchOptions,
  type SectionImageJobState,
  type SectionImageOutput,
} from './contentSectionImageRender.ts';
import {
  buildImageSourcePrompt,
  ContentImageError,
  contentAiImageRequest,
  GENERATE_SECTION_IMAGES_TOOL,
  type SectionImageJob,
} from './contentSectionImages.ts';
import { ContentSectionOutputError, extractAiSource } from './contentSectionWriting.ts';
import { CONTENT_IMAGE_TASK_DIRS } from './contentWriting.ts';

export { GENERATE_SECTION_IMAGES_TOOL };

/** 参数为空对象（与桌面版相同，图片任务在任务文件中）；次数与频率上限与其他长时工具相同。 */
export const GENERATE_SECTION_IMAGES_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: GENERATE_SECTION_IMAGES_TOOL,
  argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxArgumentBytes: 1024,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const generateSectionImagesTool = createAgentLongTool(GENERATE_SECTION_IMAGES_TOOL_OPTIONS);

/** 没有默认生图模型时该项的说明（见文件头差异第 1 项）。 */
export const IMAGE_MODEL_NOT_CONFIGURED_MESSAGE = '平台尚未配置生图模型，AI 图片暂不能生成';

/** 平台配置原因导致的生图失败（没有默认生图模型、生图模型不可用、生图服务未配置）：本项失败，并在任务日志中写明。 */
export type ImagePlatformConfigReason = 'image_model_not_configured' | 'image_model_unavailable' | 'image_service_unavailable';

/** 任务日志中这类失败的原因说明（#137 用户要求写明是平台配置原因）。 */
export const IMAGE_PLATFORM_CONFIG_REASONS: Readonly<Record<ImagePlatformConfigReason, string>> = Object.freeze({
  image_model_not_configured: '平台尚未指定默认生图模型',
  image_model_unavailable: '默认生图模型暂不可用（未登记、已停用或未定价）',
  image_service_unavailable: '生图服务未配置或暂不可用',
});

class ImagePlatformConfigError extends ContentImageError {
  readonly reason: ImagePlatformConfigReason;
  constructor(reason: ImagePlatformConfigReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** 网关对生图模型的拒绝中属平台配置的（与文本模型的 jobModelUnavailableError 同一套代码）；其他为 null。 */
function imagePlatformConfigReason(error: unknown): ImagePlatformConfigReason | null {
  if (error instanceof JobError && error.code === 'AI_UNAVAILABLE') return 'image_service_unavailable';
  const reason = agentModelRejectionReason(error);
  if (reason === 'model_not_configured') return 'image_model_not_configured';
  if (reason === 'model_unavailable') return error instanceof JobError && error.code === 'AI_PROVIDER_NOT_CONFIGURED' ? 'image_service_unavailable' : 'image_model_unavailable';
  return null;
}
/** 读回的图片产物不可用时该项的说明。 */
export const GENERATED_IMAGE_UNAVAILABLE_MESSAGE = '生成的图片已不可用，请重新生成';
/** 连续失败守卫触发或致命错误之后未派发、被中止的项。 */
const CANCELLED = '已取消';

// ---- 生成次数的计数（随 checkpoint 保存） ----

/** 生成次数的计数：image_id 的摘要 → 已发出的生成次数。 */
export interface GenerateSectionImagesState {
  readonly attempts: Readonly<Record<string, number>>;
}

const IMAGE_KEY = /^[0-9a-f]{32}$/;
const MAX_COUNTER = 1_000_000;
const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_COUNTER;

/** 计数中的图片至多这么多张（与每个任务记下的图片上限相同）。 */
export const CONTENT_IMAGE_ATTEMPT_KEYS_MAX = CONTENT_IMAGE_ASSETS_MAX;

/** 步骤键中代表这张图的部分：image_id 的 SHA-256 前 32 位十六进制。 */
export function contentImageStepKey(imageId: string): string {
  return createHash('sha256').update(imageId, 'utf8').digest('hex').slice(0, 32);
}

/** 解析 checkpoint 中的计数（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseGenerateSectionImagesState(raw: unknown): GenerateSectionImagesState {
  if (raw === null || raw === undefined) return { attempts: {} };
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1) throw new TypeError('generate-section-images 的计数不合法');
  const attempts = (raw as Record<string, unknown>).attempts;
  if (typeof attempts !== 'object' || attempts === null || Array.isArray(attempts)) throw new TypeError('generate-section-images 的计数不合法');
  const entries = Object.entries(attempts as Record<string, unknown>);
  if (entries.length > CONTENT_IMAGE_ATTEMPT_KEYS_MAX || !entries.every(([key, value]) => IMAGE_KEY.test(key) && isCounter(value))) {
    throw new TypeError('generate-section-images 的计数不合法');
  }
  return { attempts: Object.fromEntries(entries) as Record<string, number> };
}

// ---- 执行函数 ----

export interface GenerateSectionImagesOptions extends SectionImageBatchOptions {
  readonly ai: JobAi;
  /** 组织选用的文本模型（resolveJobModel）：HTML / Mermaid 源码。 */
  readonly model: JobModel;
  /** 平台的默认生图模型；没有指定时为 null（AI 项逐项失败，见文件头差异第 1 项）。 */
  readonly imageModel: JobModel | null;
  /** 上次 checkpoint 中的计数（首次执行省略）。 */
  readonly state?: GenerateSectionImagesState;
  /** 任务日志（JobContext.log）：平台配置原因导致的生图失败每批写一条。抛出的错误按致命错误处理。 */
  log?(message: string, data?: Record<string, unknown>): void | Promise<void>;
}

export interface GenerateSectionImagesExecutor {
  readonly execute: AgentLongToolExecutor;
  /** 当前的计数（保存 checkpoint 时写入）。 */
  state(): GenerateSectionImagesState;
}

/** 一项的失败交回 Agent（null 表示致命错误）。说明都是固定文字或网关给出的固定文字。 */
function itemFailure(error: unknown): string | null {
  if (error instanceof ContentImageError || error instanceof ContentSectionOutputError) return error.message;
  if (error instanceof JobError) return error.code === 'STORAGE_QUOTA_EXCEEDED' ? null : error.message;
  return null;
}

export function createGenerateSectionImagesExecutor(options: GenerateSectionImagesOptions): GenerateSectionImagesExecutor {
  const { run, ai, model, imageModel, services } = options;
  const attempts = new Map(Object.entries(parseGenerateSectionImagesState(options.state ?? null).attempts));

  /** 这张图的下一次生成（步骤键中的 n）。 */
  const nextAttempt = (key: string): number => {
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    return attempt;
  };

  /** AI 生图（一张）：入库的图片产物读回为 PNG。生图模型的配置问题按本项失败（见文件头差异第 1 项）。 */
  async function generateAiImage(job: SectionImageJob, key: string, signal: AbortSignal): Promise<SectionImageOutput> {
    const request = contentAiImageRequest(job);
    if (!imageModel) throw new ImagePlatformConfigError('image_model_not_configured', IMAGE_MODEL_NOT_CONFIGURED_MESSAGE);
    if (!ai.generateImages) throw new ImagePlatformConfigError('image_service_unavailable', '生图服务暂不可用，请稍后再试');
    const attempt = nextAttempt(key);
    let result;
    try {
      result = await ai.generateImages(
        { provider: imageModel.provider, model: imageModel.model, prompt: request.prompt, count: 1, ...(request.size !== undefined ? { size: request.size } : {}), stepKey: `content-image:${key}:${attempt}` },
        { signal },
      );
    } catch (error) {
      const reason = imagePlatformConfigReason(error);
      if (reason) throw new ImagePlatformConfigError(reason, (error as Error).message);
      throw error;
    }
    const image = result.images[0];
    if (!image) throw new ContentImageError(GENERATED_IMAGE_UNAVAILABLE_MESSAGE);
    const png = await services.load(image.artifactId);
    if (!png) throw new ContentImageError(GENERATED_IMAGE_UNAVAILABLE_MESSAGE);
    return { png, stored: { artifactId: image.artifactId, width: image.width, height: image.height } };
  }

  /** HTML / Mermaid 源码（与桌面版相同的请求）；文本模型的配置问题转成暂停（#124 用户决定同 #98）。 */
  async function generateSource(job: SectionImageJob, kind: 'html' | 'mermaid', key: string, signal: AbortSignal): Promise<string> {
    const system = buildImageSourcePrompt(kind, job.frame_size);
    const attempt = nextAttempt(key);
    let result;
    try {
      result = await ai.chat(
        {
          provider: model.provider,
          model: model.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: job.prompt! },
          ],
          stepKey: `content-image-source:${key}:${attempt}`,
        },
        { signal },
      );
    } catch (error) {
      throw jobModelUnavailableError(error) ?? error;
    }
    if (result.aborted) throw new JobInterruptedError();
    return extractAiSource(result.content, kind);
  }

  async function execute(request: AgentToolRequestExecution): Promise<unknown> {
    options.protection.assertToolAllowed(GENERATE_SECTION_IMAGES_TOOL);
    const jobs = await readSectionImageTask(run, 'images', (options.dirs ?? CONTENT_IMAGE_TASK_DIRS).taskDir);
    const tripped: { error: JobError | null } = { error: null };
    const output = await runSectionImageBatch(options, jobs, request, async (pending, accept) => {
      const keys = new Map(pending.map(({ job }) => [job, contentImageStepKey(job.image_id)]));
      const added = new Set([...keys.values()].filter((key) => !attempts.has(key)));
      if (attempts.size + added.size > CONTENT_IMAGE_ATTEMPT_KEYS_MAX) throw new AgentToolRequestRejection('本任务生成的图片已达上限，无法继续生成或转图');

      // 致命错误中止本批剩余各项；守卫在连续失败时中止。
      const fatalController = new AbortController();
      const guard = createAiBatchGuard({ signal: AbortSignal.any([request.signal, fatalController.signal]) });
      let fatal: { error: unknown } | null = null;
      const recordFatal = (error: unknown) => {
        fatal ??= { error: error instanceof JobError && error.code === 'STORAGE_QUOTA_EXCEEDED' ? new JobStorageQuotaError({ cause: error }) : error };
        fatalController.abort();
      };
      // 源码依次写入工作区（sandbox-runner 的放入不并发）。
      let writes: Promise<void> = Promise.resolve();
      const writeSource = (path: string, source: string): Promise<void> => {
        const next = writes.then(async () => {
          guard.signal.throwIfAborted();
          await run.writeFiles([{ path, data: Buffer.from(source, 'utf8') }]);
        });
        writes = next.catch(() => {});
        return next;
      };
      // 平台配置原因失败的 AI 项（原因 → 张数），本批结束后写一条任务日志。
      const configFailures = new Map<ImagePlatformConfigReason, number>();
      const sources: Record<'html' | 'mermaid', { result: SectionImageJobState; source: string; frameSize?: HtmlFrameSize }[]> = { html: [], mermaid: [] };

      await Promise.all(
        pending.map(async ({ job, result }) => {
          const key = keys.get(job)!;
          try {
            guard.signal.throwIfAborted();
            if (job.kind === 'ai') {
              const image = await generateAiImage(job, key, guard.signal);
              guard.signal.throwIfAborted();
              guard.success();
              accept(result, image);
              return;
            }
            const kind = job.kind;
            const source = await generateSource(job, kind, key, guard.signal);
            guard.signal.throwIfAborted();
            guard.success();
            const bytes = Buffer.byteLength(source, 'utf8');
            if (bytes > AGENT_WRITE_FILE_MAX_BYTES) throw new ContentImageError('生成的源码过大，请简化该图的要求后重新生成');
            const path = `图片/${randomUUID()}.${kind === 'html' ? 'html' : 'mmd'}`;
            try {
              await writeSource(path, source);
            } catch (error) {
              // 写入工作区失败是致命错误（本批已中止时按取消处理）。
              if (!guard.signal.aborted) recordFatal(error);
              Object.assign(result, { status: 'cancelled', error: CANCELLED });
              return;
            }
            Object.assign(result, { source_file: path, stage: 'render' });
            const limit = CONTENT_IMAGE_SOURCE_MAX_BYTES[kind];
            if (bytes > limit) Object.assign(result, { status: 'error', error: `源码文件过大（上限 ${Math.floor(limit / 1024)} KiB）：${path}` });
            else sources[kind].push({ result, source, ...(kind === 'html' ? { frameSize: job.frame_size! } : {}) });
          } catch (error) {
            // 本批已中止（守卫触发、致命错误、请求中止）之后的结果按取消处理。
            if (guard.signal.aborted) {
              Object.assign(result, { status: 'cancelled', error: CANCELLED });
              return;
            }
            const message = itemFailure(error);
            if (message === null) {
              recordFatal(error);
              Object.assign(result, { status: 'cancelled', error: CANCELLED });
              return;
            }
            // 本项失败、交回 Agent：服务商一侧的失败计入守卫，其他失败清零计数（与桌面版 guard.failure 相同）。
            if (error instanceof ImagePlatformConfigError) configFailures.set(error.reason, (configFailures.get(error.reason) ?? 0) + 1);
            guard.failure(error);
            Object.assign(result, { status: 'error', error: message });
          }
        }),
      );
      await writes;
      if (configFailures.size && options.log) {
        const count = [...configFailures.values()].reduce((sum, value) => sum + value, 0);
        const reasons = [...configFailures.keys()];
        await options.log(
          `AI 配图有 ${count} 张未能生成：${reasons.map((reason) => IMAGE_PLATFORM_CONFIG_REASONS[reason]).join('；')}。这是平台配置原因，不是本任务的问题，已交回 Agent 处理（可改用其他已开启的配图方式）；请联系平台管理员配置可用的生图模型。`,
          { failedImages: count, reasons },
        );
      }
      if (fatal !== null) throw (fatal as { error: unknown }).error;
      if (request.signal.aborted) throw new JobInterruptedError();
      tripped.error = guard.error;
      // 生成的源码转图（守卫触发时已完成的照常转图，见文件头）。
      for (const kind of ['html', 'mermaid'] as const) {
        if (sources[kind].length) await renderSectionImageSources(services, kind, sources[kind], request.signal, accept);
      }
    });
    // 连续失败：已完成的结果已写入并回填，任务按 AI_UPSTREAM_UNAVAILABLE 结束（桌面版 failTask）。
    if (tripped.error) throw tripped.error;
    return output;
  }

  return {
    execute,
    state: () => ({ attempts: Object.fromEntries(attempts) }),
  };
}
