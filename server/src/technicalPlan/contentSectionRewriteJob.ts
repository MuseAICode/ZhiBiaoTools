// 技术方案的章节重写任务（路线图第 8 步 8.11d1；docs/SERVER_DESIGN.md 第 7.79 节），取代桌面版 contentSectionRegenerationTask.cjs 的
// runContentSectionRegenerationTask（页面上的“修改小节”，接口与重试见 8.11d2）：
// - 任务形态（#168 决定 3）：单独的任务类型 content-section-rewrite，agent 队列、agent-content 沙箱，上限按 AGENT_TASK_LIMITS.sectionRewrite；
//   快照类别与正文生成相同，首次执行接着正文会话（正文生成或上一次章节重写写下的、与当前快照同一对的现场，store.ts 的
//   contentGenerationSessionTarget），完成后它的快照成为正文会话的当前快照（之后的正文生成与章节重写接着它）。正文会话不存在时失败
//   （“原正文 Agent 会话不存在，无法修改小节”，与桌面版相同）。与本项目的正文生成互斥：技术方案的任务共用同一个互斥键
//   （technicalPlanLockKey，入队见 8.11d2 的 startSectionRewrite）；
// - 目标：参数中的小节须是当前目录中的 AI 生成叶子（“未找到要修改的 AI 正文小节”），工作区中须有它的正文 HTML（“小节 编号 标题 的正文
//   HTML 不存在，无法修改”），文案与桌面版相同；
// - 阶段 section-modification（与桌面版相同）：提示词与桌面版 modificationPrompt 逐字相同（修改要求为空时用桌面版的默认要求），工具为
//   原生工具、json-validation、ask-user、report-failure（顶层任务的 request-termination）与五个配图工具；配图的任务文件与清单在
//   任务/单节修改、程序清单/单节修改 子目录（与桌面版 TASK_SUBDIR 相同；入口的请求带上 sectionModification，桩的说明随之写子目录），
//   预置 Schema 只登记四个配图任务文件；首次执行清空上一次章节重写的任务文件与清单（桌面版 clearTaskArtifacts(单节修改)）；
// - 受保护文件：接着正文会话时登记随会话带过来（写作材料、原图副本等）；首次执行把本节以外工作区中已有的 AI 小节正文整组登记为受保护
//   文件（桌面版 baseline.setGroup(sections, 本节以外)），被改动的在提交校验前还原；续跑沿用已保存的登记；
// - 提交校验（本节，按桌面版 validateSectionOutput 的顺序）：受限 HTML 正文（checkSectionHtml）、元素闭合与图片结构、图片引用；另按入库的同一
//   规则检查（restricted-html，同 8.10c3a）、引用的工作区图片须有对应的产物（同 8.10d5b）、原图与本节有效底稿逐一相同（同 8.11b2）；
// - 入库：提交校验读到的同一份正文，配图引用换成产物 id，经 8.10a 的白名单只替换本节正文（saveContentWritingResult：带输入签名，同一事务中
//   写入运行进度中的本节字数）；对应关系中的产物与本任务创建的图片中没有被任何小节引用的同时作废；
// - 对应关系：接着正文会话时取来源任务 checkpoint 中的（正文生成的 writing.images，或上一次章节重写的 images），再按已保存的正文恢复本节
//   引用的配图（同 8.10d5c）；续跑用本任务自己的；
// - Word 转换：正文入库后关闭沙箱，只转换本节（只检查能否转换、不保存 docx，同 8.10g3），成功后带签名写入本节成功状态与运行进度；
// - 运行进度（与桌面版相同的字段）：开始时 generation_started、target_item_id、regenerate_requirement、阶段 generating，Word 输出去掉本节；
//   正文入库后本节字数与阶段 sections-completed，转换中 word-converting，转换后 Word 输出加上本节、阶段 word-completed；
// - 可续跑：每条提示词之后保存检查点（签名、小节、对应关系、生成次数；正文入库后另有 saved），暂停或 worker 失联后续接本任务的会话，修改
//   要求已发出时只发“继续之前的任务”；正文已入库后续跑不再打开沙箱，直接转换 Word。
// - 失败后重试（8.11d2，docs/SERVER_DESIGN.md 第 7.80 节；桌面版 retryFailedSections 的“继续修改小节”）：参数带 retryOf 的新任务
//   首次执行时核对失败任务仍是正文会话当前的现场、签名不变（sectionRewriteRetrySource；否则 RETRY_UNAVAILABLE 失败、不打开沙箱），
//   沿用它的小节、修改要求与任务状态：修改要求已发出时接着它的会话（retainStages，保留阶段与受保护文件的登记），只发“继续之前的任务”；
//   正文已入库的（Word 转换失败）不打开沙箱，检查点带上失败任务的 Agent 现场后只转换本节。
//
// 与桌面版的差异：
// 1. 失败时本节的生成状态不改为失败（与 Web 版正文生成相同，失败记在任务上）；桌面版把本节写为 error；
// 2. 输入（招标文件、解析结果、原方案、目录、生成配置、全局事实）在任务进行中变化时失败（带输入签名入库，同正文生成）；桌面版不检查；
// 3. 本节正文文件不存在时提交校验的说明为“小节 HTML 文件不存在”（同 8.10c3a），桌面版按空正文报告；
// 4. 桌面版不再检查原图；Web 版核对本节正文中的原图与有效底稿逐一相同（入库前再核对一次，同 8.11b2），并另加上面两项入库检查；
// 5. 没有开发者模式的阶段闸门（developer_stage_gate，开发者模式不迁移）与 30 分钟的单次时限（沙箱墙钟与任务上限另有限制）。
//
// 修改要求是用户写的、正文与工作区文件是 Agent 写出的不可信内容：只作为提示词与固定规则校验的输入，日志不写修改要求、正文与模型输出。
import type { AgentPromptTool } from '../agent/entry.ts';
import { AGENT_TASK_LIMITS } from '../agent/budget.ts';
import { findContinuableAgentSession } from '../agent/continuation.ts';
import { withAgentRun, type AgentRun, type AgentRunState } from '../agent/execution.ts';
import { jobModelUnavailableError } from '../agent/modelRejections.ts';
import { AppError } from '../errors.ts';
import { resolveDefaultImageModel, resolveJobModel } from '../jobs/chat.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError, type JobContext, type JobTypeDefinition } from '../jobs/definitions.ts';
import { findJob } from '../jobs/store.ts';
import { bindContentImageArtifacts, contentImageArtifactIssues, restoreContentImageAssets } from './contentImageArtifacts.ts';
import { createContentImageProtection } from './contentImageProtection.ts';
import { collectAiLeaves, type LeafContext } from './contentPlanning.ts';
import {
  createGenerateSectionImagesExecutor,
  GENERATE_SECTION_IMAGES_TOOL,
  parseGenerateSectionImagesState,
  type GenerateSectionImagesState,
} from './contentSectionImageGeneration.ts';
import {
  createContentImageAssets,
  createContentImageServices,
  createRenderSectionImagesExecutor,
  parseContentImageAssetsState,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL,
  type ContentImageAssets,
  type ContentImageAssetsState,
  type ContentImageServices,
} from './contentSectionImageRender.ts';
import { contentImagesListFile } from './contentSectionImages.ts';
import { APPLY_SECTION_IMAGES_TOOL, createApplySectionImagesExecutor, createListSectionImagesExecutor, LIST_SECTION_IMAGES_TOOL } from './contentSectionImageTools.ts';
import { inspectContentSection, type ContentSectionIssue, type ContentSubmissionFile, type ContentSubmissionTarget } from './contentSubmission.ts';
import { readContentSectionFiles } from './contentWordCount.ts';
import { convertContentSection } from './contentWordConversionStage.ts';
import {
  CONTENT_TEMPLATE_REQUIRED_CODE,
  CONTENT_TEMPLATE_REQUIRED_MESSAGE,
  contentSectionFile,
  contentTaskFileSchemas,
  SECTION_MODIFICATION_IMAGE_TASK_DIRS,
  TASK_FILE_WRITING,
  taskFilePath,
  type ContentTaskFileKey,
} from './contentWriting.ts';
import { CONTINUE_PROMPT, prepareOriginalMaterials, protectOtherSections, readForJob } from './contentWritingStage.ts';
import { assertOriginalImages, originalImageIssues } from './originalImageCopies.ts';
import { SectionBodyRejectedError } from './sectionBodies.ts';
import {
  CONTENT_GENERATION_TASK_KIND,
  contentGenerationInputSignature,
  contentGenerationSessionTarget,
  GLOBAL_FACTS_ADJUSTMENT_REQUIREMENT_MAX,
  listSavedSectionImages,
  loadTechnicalPlan,
  readContentExportFormat,
  saveContentGenerationRuntime,
  saveContentWordConversion,
  saveContentWritingResult,
  SECTION_REWRITE_JOB_TYPE,
  sectionRewriteRetrySource,
  type TechnicalPlanState,
} from './store.ts';

/** 章节重写的阶段（与桌面版相同）。 */
export const SECTION_REWRITE_STAGE = 'section-modification';
/** 修改要求的长度上限（与目录、全局事实调整的要求相同；接口随 8.11d2 按它检查）。 */
export const SECTION_REWRITE_REQUIREMENT_MAX = GLOBAL_FACTS_ADJUSTMENT_REQUIREMENT_MAX;
/** 修改要求为空时的默认要求（与桌面版相同）。 */
export const SECTION_REWRITE_DEFAULT_REQUIREMENT = '保留本节实质信息、事实参数、承诺及现有图片，整理段落顺序、合并重复表述，并修正含糊或不连贯的表达。';
/** 章节重写只登记四个配图任务文件（与桌面版 IMAGE_TASK_KEYS 相同）。 */
const IMAGE_TASK_KEYS: readonly ContentTaskFileKey[] = ['images', 'renderHtml', 'renderMermaid', 'applyImages'];
const TASK_DIR = SECTION_MODIFICATION_IMAGE_TASK_DIRS.taskDir;
/** 首次执行清空的上一次章节重写的任务文件与清单（桌面版 clearTaskArtifacts(单节修改)；Web 版的 removeFiles 只删文件，逐个删除）。 */
export const SECTION_REWRITE_TASK_ARTIFACT_FILES: readonly string[] = Object.freeze([
  ...IMAGE_TASK_KEYS.map((key) => taskFilePath(key, TASK_DIR)),
  contentImagesListFile(SECTION_MODIFICATION_IMAGE_TASK_DIRS),
]);
/** 与桌面版 NATIVE_AGENT_TOOLS + ask-user、report-failure 与五个配图工具相同（预置 Schema 须启用 json-validation，同写作阶段）。 */
export const SECTION_REWRITE_TOOLS: readonly AgentPromptTool[] = [
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'json-validation',
  'ask-user',
  'request-termination',
  LIST_SECTION_IMAGES_TOOL,
  APPLY_SECTION_IMAGES_TOOL,
  GENERATE_SECTION_IMAGES_TOOL,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL,
];
const SECTION_REWRITE_BUSINESS_TOOLS = [
  'ask-user',
  'request-termination',
  LIST_SECTION_IMAGES_TOOL,
  APPLY_SECTION_IMAGES_TOOL,
  GENERATE_SECTION_IMAGES_TOOL,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL,
] as const;

export const SECTION_REWRITE_TARGET_MISSING = { code: 'TECHNICAL_PLAN_SECTION_REWRITE_TARGET_MISSING', message: '未找到要修改的 AI 正文小节' } as const;
export const SECTION_REWRITE_SESSION_MISSING = { code: 'TECHNICAL_PLAN_SECTION_REWRITE_SESSION_MISSING', message: '原正文 Agent 会话不存在，无法修改小节' } as const;
export const SECTION_REWRITE_HTML_MISSING_CODE = 'TECHNICAL_PLAN_SECTION_REWRITE_HTML_MISSING';
export const SECTION_REWRITE_RETRY_UNAVAILABLE = {
  code: 'TECHNICAL_PLAN_SECTION_REWRITE_RETRY_UNAVAILABLE',
  message: '没有可以重试的小节修改任务（原正文会话不存在或输入已变化），请重新修改小节',
} as const;
const INPUT_CHANGED_MESSAGE = '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始';
const CHECKPOINT_INVALID_MESSAGE = '章节重写的检查点不可用，请重新开始';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ContentSectionRewriteParams {
  /** 要修改的小节（目录节点 id）。 */
  nodeId: string;
  /** 用户的修改要求（纯文本，可以为空：用默认要求）。 */
  requirement: string;
  /** 失败后重试（8.11d2）：要重试的失败任务；小节与修改要求沿用它的。 */
  retryOf?: string;
}

export function parseContentSectionRewriteParams(raw: unknown): ContentSectionRewriteParams {
  if (!isPlainRecord(raw)) throw new TypeError('章节重写任务参数不合法');
  const { nodeId, requirement, retryOf, ...rest } = raw;
  if (Object.keys(rest).length > 0 || typeof nodeId !== 'string' || !UUID_PATTERN.test(nodeId)) throw new TypeError('章节重写任务参数不合法');
  // 长度按字符（码点）计，与接口相同。
  if (typeof requirement !== 'string' || [...requirement].length > SECTION_REWRITE_REQUIREMENT_MAX) throw new TypeError('章节重写任务参数不合法');
  if (retryOf !== undefined && (typeof retryOf !== 'string' || !UUID_PATTERN.test(retryOf))) throw new TypeError('章节重写任务参数不合法');
  return { nodeId, requirement, ...(retryOf !== undefined ? { retryOf } : {}) };
}

/** 章节重写的提示词（与桌面版 modificationPrompt 逐字相同）。 */
export function createSectionRewritePrompt(section: { readonly id: string; readonly number: string; readonly title: string }, file: string, requirement: string): string {
  return `本次任务是修改小节 ${section.number} ${section.title}，稳定 ID：${section.id}，文件：${file}。
先读取该文件，再按用户要求优先使用原生 edit 修改，可按需使用 bash 处理工作区文件，只修改这个小节的正文；其他小节和输入资料由程序维护，被改动的会在提交时还原。遵守原有受限 HTML 规范和全局事实设定；未要求调整的内容和图片保持不变，原方案表格和图片继续保留。本次新增或改写的正文禁止使用 LaTeX 语法，包括 $...$、$$...$$、\\(...\\)、\\[...\\] 及 \\frac、\\text、\\circ 等命令。公式、参数和单位使用普通文字、Unicode 数学符号及受限 HTML 的 <sup>、<sub> 表达，例如 22 ℃ ± 2 ℃、40%～65%、≥30 m<sup>3</sup>/(h·人)。参考材料中的 LaTeX 在写入正文时也须转换为上述表达，保持数值、单位和含义不变。需要配图时先保存 figure 布局，再调用 list-section-images 读取本小节最新图片清单，可传本节 section_ids 直接取得明细；image_id 沿用清单标识，不自行重编，原图和未要求调整的有效图片直接复用。需要修正结构或提示词时可 read/edit 后重新提取。完成本次要求的配图生成、失败项修复和正文图片引用更新，保留有效的已有成果。清单和源码的读取、任务整理及处理批次由你自主决定，可分批读取、分批保存和提交，无需一次掌握全部图片明细。将本次待生成的 AI、HTML、Mermaid 图片写入 ${taskFilePath('images', TASK_DIR)}，格式为 {"images":[{"image_id":"清单标识","kind":"ai/html/mermaid","prompt":"…"}]}，再调用 generate-section-images 提交。每项提供清单 image_id、kind 和准确的内容与数据 prompt；AI 另填与画框比例一致的具体 size 及与 template 画面形式一致的 style，prompt 正向描述画面且与已有图片在主体或视角景别上区分，HTML 另填与正文画框一致的 frame_size。已有有效图片的项自动跳过；用户要求替换已有图片时，对应项加 "regenerate": true，原方案图片不重新生成。${TASK_FILE_WRITING}程序向现有生图及文本队列同时提交，源码逐张完成后立即本地转图，超限自动排队。每张成功图片由程序立即回填正文；按返回的 unresolved 逐项检查 status、stage 和 error，按工具说明处理未成功项。有 source_file 的失败或未完成项直接读取、必要时修改源码后写入 ${taskFilePath('renderHtml', TASK_DIR)} 或 ${taskFilePath('renderMermaid', TASK_DIR)}（每项 image_id、source_file，HTML 另填 frame_size），再调用对应 render 工具。无源码的失败项才重试生成。render 工具成功后同样自动回填，无须再调用 apply-section-images。仅对返回 applied=false 的项，按 apply_error 刷新清单后写入 ${taskFilePath('applyImages', TASK_DIR)}（每项 image_id、图片工具返回的 asset_ref 和 previous_asset_ref），再调用 apply-section-images 重试；程序只更新对应 img 的引用。状态非 success 的项不回填。仅重试失败或需要修正的项，不覆盖已有图片文件。暂停恢复时核对最新清单（成功图片已回填）与会话中的未完成项，复用已保存源码；已完成的图片再次提交时自动跳过，无源码的剩余项提交生成工具，已有源码的剩余项使用对应 render 工具。
本次不重新编排、还原，不执行全文字数调整或一致性审计，也不修改正文生成结果.json。完成正文及所需图片后，在最后一次成功的 edit、bash、图片生成、转图或 apply-section-images 操作上标记 task_complete=true，程序负责转换 Word。
用户修改要求：
${requirement || SECTION_REWRITE_DEFAULT_REQUIREMENT}`;
}

/** checkpoint 中任务自己的状态（见文件头）。 */
export interface SectionRewriteTaskState {
  readonly signature: string;
  readonly nodeId: string;
  /** 工作区图片与图片产物的对应关系。 */
  readonly images: ContentImageAssetsState;
  /** generate-section-images 的生成次数。 */
  readonly imageGeneration: GenerateSectionImagesState;
  /** 本节正文已入库（之后只转换 Word）。 */
  readonly saved?: true;
}

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', CHECKPOINT_INVALID_MESSAGE);
}

function retryUnavailable(): JobError {
  return new JobError(SECTION_REWRITE_RETRY_UNAVAILABLE.code, SECTION_REWRITE_RETRY_UNAVAILABLE.message);
}

function inputChanged(): JobError {
  return new JobError('TECHNICAL_PLAN_INPUT_CHANGED', INPUT_CHANGED_MESSAGE);
}

/** 解析 checkpoint 中任务自己的状态（没有时为 null；形状不对时任务失败）。 */
export function parseSectionRewriteTaskState(raw: unknown): SectionRewriteTaskState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw)) throw invalidCheckpoint();
  const { signature, nodeId, images, imageGeneration, saved, ...rest } = raw;
  if (Object.keys(rest).length > 0 || typeof signature !== 'string' || signature === '' || typeof nodeId !== 'string' || !UUID_PATTERN.test(nodeId)) throw invalidCheckpoint();
  if (saved !== undefined && saved !== true) throw invalidCheckpoint();
  try {
    return {
      signature,
      nodeId,
      images: parseContentImageAssetsState(images),
      imageGeneration: parseGenerateSectionImagesState(imageGeneration),
      ...(saved === true ? { saved: true as const } : {}),
    };
  } catch (error) {
    if (error instanceof TypeError) throw invalidCheckpoint();
    throw error;
  }
}

/**
 * 来源任务（正文生成或上一次章节重写）checkpoint 中的对应关系：正文生成在 writing.images，章节重写在 images；没有或不合法时为空（之后按
 * 已保存的正文恢复）。
 */
export function inheritedImageAssets(task: Record<string, unknown> | null): ContentImageAssetsState {
  const raw = task === null ? undefined : isPlainRecord(task.writing) ? task.writing.images : task.images;
  try {
    return parseContentImageAssetsState(raw ?? null);
  } catch (error) {
    if (error instanceof TypeError) return parseContentImageAssetsState(null);
    throw error;
  }
}

/** 运行进度（见文件头，与桌面版相同的字段）。 */
export function sectionRewriteRuntime(
  previous: Record<string, unknown> | null,
  input:
    | { readonly step: 'start'; readonly nodeId: string; readonly requirement: string; readonly now: Date }
    | { readonly step: 'saved'; readonly nodeId: string; readonly words: number; readonly now: Date }
    | { readonly step: 'converting'; readonly now: Date }
    | { readonly step: 'converted'; readonly nodeId: string; readonly now: Date },
): Record<string, unknown> {
  const source = previous ?? {};
  const output = isPlainRecord(source.html_output) ? source.html_output : {};
  const sections = (Array.isArray(output.word_sections) ? output.word_sections : []).filter(isPlainRecord);
  const words = isPlainRecord(source.section_words) ? source.section_words : {};
  const updated = input.now.toISOString();
  switch (input.step) {
    case 'start':
      return {
        ...source,
        generation_started: true,
        target_item_id: input.nodeId,
        section_words: { ...words },
        regenerate_requirement: input.requirement.trim(),
        phase: 'generating',
        html_output: { ...output, word_sections: sections.filter((section) => section.section_id !== input.nodeId) },
        updated_at: updated,
      };
    case 'saved':
      return { ...source, section_words: { ...words, [input.nodeId]: input.words }, phase: 'sections-completed', updated_at: updated };
    case 'converting':
      return { ...source, phase: 'word-converting', updated_at: updated };
    case 'converted':
      return {
        ...source,
        html_output: { ...output, word_sections: [...sections.filter((section) => section.section_id !== input.nodeId), { section_id: input.nodeId }] },
        phase: 'word-completed',
        updated_at: updated,
      };
  }
}

/** 本节问题的顺序（与桌面版 validateSectionOutput 相同：正文、结构、图片引用；Web 版另加的在后）。 */
const ISSUE_ORDER: readonly ContentSectionIssue['type'][] = ['missing', 'too-large', 'content', 'structure', 'image-ref', 'image-block', 'restricted-html'];

/**
 * 章节重写的提交校验（见文件头）：返回各项问题与本节字数（读到的同一份内容随结果返回，入库用它）。expectedOriginalImages 为本节正文中
 * 期望的原图（项目没有原方案时为空，不核对）。
 */
export async function inspectSectionRewrite(
  run: Pick<AgentRun, 'readFiles'>,
  target: ContentSubmissionTarget,
  assets: Pick<ContentImageAssets, 'artifactId'>,
  expectedOriginalImages: ReadonlyMap<string, readonly string[]>,
): Promise<{ issues: readonly ContentSectionIssue[]; words: number; file: ContentSubmissionFile | undefined }> {
  const { files, existingImages } = await readContentSectionFiles(run, [target]);
  const file = files.get(target.file);
  const inspected = inspectContentSection(target, file, existingImages, null);
  const own = [...inspected.issues].sort((a, b) => ISSUE_ORDER.indexOf(a.type) - ISSUE_ORDER.indexOf(b.type));
  const all = new Map<string, ContentSubmissionFile>(files);
  return {
    issues: [...own, ...contentImageArtifactIssues([target], all, existingImages, (path) => assets.artifactId(path)), ...originalImageIssues([target], all, expectedOriginalImages)],
    words: inspected.section.words,
    file,
  };
}

/**
 * 章节重写（见文件头）。参数为小节与修改要求（接口随 8.11d2）；生成配置（HTML 配图版式优化等）取已保存的。
 */
export function createContentSectionRewriteJob(options: { readonly imageServices?: ContentImageServices } = {}): JobTypeDefinition<ContentSectionRewriteParams> {
  return {
    type: SECTION_REWRITE_JOB_TYPE,
    queue: 'agent',
    resumable: true,
    billable: true,
    agentLimits: AGENT_TASK_LIMITS.sectionRewrite,
    agentTools: SECTION_REWRITE_BUSINESS_TOOLS,
    agentWorkspace: { taskKind: CONTENT_GENERATION_TASK_KIND, keepAfterSuccess: true },
    // 配图与正文会话同正文生成，用墙钟 2 小时的 agent-content 沙箱。
    agentSandboxTemplate: 'agent-content',
    parseParams: parseContentSectionRewriteParams,
    async run(context) {
      const { db, tenant, params } = context;
      const projectId = context.projectId;
      if (!projectId) throw new JobError('TECHNICAL_PLAN_FAILED', '小节修改失败');
      // 先取签名再读状态：读取期间输入变化时签名已过期，写入被拒绝。
      const current = await readForJob(() => contentGenerationInputSignature(db, tenant, projectId));
      const state = await readForJob(() => loadTechnicalPlan(db, tenant, projectId));
      const own = parseSectionRewriteTaskState(context.checkpoint?.task);
      // 失败后重试的首次执行（8.11d2）：接着失败任务的会话（保留阶段与受保护文件的登记）与它的状态；之后的续跑用本任务自己的 checkpoint。
      let retryFrom: AgentRunState | undefined;
      let inherited: SectionRewriteTaskState | null = null;
      if (params.retryOf !== undefined && !own && !context.agent?.resuming) {
        // 入队后到执行之前情况可能已变化（快照被替换、输入变化、又有任务结束）：再核对一次。
        const source = await readForJob(() => sectionRewriteRetrySource(db, tenant, projectId, context.jobId));
        if (!source || source.jobId !== params.retryOf || source.nodeId !== params.nodeId || source.requirement !== params.requirement) throw retryUnavailable();
        try {
          inherited = parseSectionRewriteTaskState(source.task);
        } catch (error) {
          if (error instanceof JobError) throw retryUnavailable();
          throw error;
        }
        retryFrom = source.state;
      }
      const saved = own ?? inherited;
      if (saved && saved.nodeId !== params.nodeId) throw invalidCheckpoint();
      if (saved && saved.signature !== current) throw inputChanged();
      const signature = saved?.signature ?? current;
      const leaf = collectAiLeaves(state.outlineData?.outline ?? []).find(({ item }) => item.id === params.nodeId);
      if (!leaf) throw new JobError(SECTION_REWRITE_TARGET_MISSING.code, SECTION_REWRITE_TARGET_MISSING.message);
      const section = { id: leaf.item.id, number: leaf.item.number, title: leaf.item.title };
      const file = contentSectionFile(section.id);

      if (!saved?.saved) {
        // 首次执行：接着正文会话（正文生成或上一次章节重写）；失败后重试：接着失败任务的会话、保留阶段；续跑：本任务自己的现场。
        let continueFrom: AgentRunState | undefined = retryFrom;
        let inheritedAssets: ContentImageAssetsState | null = null;
        if (context.agent && !context.agent.resuming && !retryFrom) {
          const source = await readForJob(() => findContinuableAgentSession(db, tenant, contentGenerationSessionTarget(projectId)));
          if (!source) throw new JobError(SECTION_REWRITE_SESSION_MISSING.code, SECTION_REWRITE_SESSION_MISSING.message);
          continueFrom = source.state;
          inheritedAssets = inheritedImageAssets(source.task);
        }
        // 与桌面版相同：续跑与失败后重试（resume）记为“继续修改”。
        await context.log(`${saved || context.agent?.resuming ? '继续修改' : '开始修改'}小节：${section.number} ${section.title}。`);
        await context.setProgress(10);
        await withAgentRun(
          context.agent,
          (run) => rewriteSection({ context, run, projectId, signature, state, leaf, section, file, own: saved, inherited: inheritedAssets, imageServices: options.imageServices }),
          continueFrom ? { continueFrom, ...(retryFrom ? { retainStages: true } : {}) } : undefined,
        );
      } else if (!own) {
        // Word 转换中失败后的重试：不打开沙箱，检查点带上失败任务的 Agent 现场（之后的正文生成与章节重写据此续用会话）。
        await context.log(`继续修改小节：${section.number} ${section.title}。`);
        await context.saveCheckpoint({ agent: retryFrom, task: { ...saved } }, 80);
      }
      // Word 转换：沙箱已关闭（正文已入库后的续跑不再打开）。
      if (context.signal.aborted) throw new JobInterruptedError();
      await convertRewrittenSection(context, projectId, signature, section);
    },
  };
}

interface RewriteInput {
  readonly context: JobContext<ContentSectionRewriteParams>;
  readonly run: AgentRun;
  readonly projectId: string;
  readonly signature: string;
  readonly state: TechnicalPlanState;
  readonly leaf: LeafContext;
  readonly section: { readonly id: string; readonly number: string; readonly title: string };
  readonly file: string;
  /** 本任务上次的 checkpoint 中的状态，失败后重试时为失败任务的（首次执行为 null）。 */
  readonly own: SectionRewriteTaskState | null;
  /** 首次执行时来源任务的对应关系。 */
  readonly inherited: ContentImageAssetsState | null;
  readonly imageServices: ContentImageServices | undefined;
}

/** 在正文会话中修改本节并入库（见文件头）。 */
async function rewriteSection(input: RewriteInput): Promise<void> {
  const { context, run, projectId, signature, state, leaf, section, file } = input;
  const { db, tenant, params } = context;
  const leaves = collectAiLeaves(state.outlineData!.outline);
  const target: ContentSubmissionTarget = { id: section.id, number: section.number, title: section.title, file };
  // 本节期望的原图与交给配图工具的原图副本（项目有原方案时，按本节的有效底稿，同写作阶段）。
  const original = await prepareOriginalMaterials({ context: context as JobContext<unknown>, projectId, state, leaves, targets: [leaf], existingTotalWords: 0 });
  const expectedOriginalImages: ReadonlyMap<string, readonly string[]> = original?.expectedImages ?? new Map();
  const restoredImageRefs = (original?.restoredContents[section.id]?.images ?? []).map((image) => image.asset_ref);
  const assets = createContentImageAssets(input.own?.images ?? input.inherited ?? undefined);

  if (!input.own) {
    if (!run.resumed) {
      // 与桌面版相同：工作区中须有本节的正文 HTML。
      const existing = (await run.readFiles([file], { maxFileBytes: 0, maxTotalBytes: 0 })).get(file);
      if (!existing) throw new JobError(SECTION_REWRITE_HTML_MISSING_CODE, `小节 ${section.number} ${section.title} 的正文 HTML 不存在，无法修改`);
      await run.removeFiles(SECTION_REWRITE_TASK_ARTIFACT_FILES);
      await protectOtherSections(run, leaves, new Set([section.id]), context.signal);
    }
    // 按已保存的正文恢复本节引用的配图（同 8.10d5c）。
    const saved = await readForJob(() => listSavedSectionImages(db, tenant, projectId));
    await restoreContentImageAssets(run, [target], saved, assets);
    await saveContentGenerationRuntime(db, tenant, projectId, sectionRewriteRuntime(state.contentGenerationRuntime, { step: 'start', nodeId: section.id, requirement: params.requirement, now: new Date() }));
  }

  let model;
  try {
    model = await resolveJobModel(db, tenant);
  } catch (error) {
    throw jobModelUnavailableError(error) ?? error;
  }
  const imageModel = await resolveDefaultImageModel(db, tenant);
  const options = state.contentGenerationOptions;
  // 图片保护（8.10d4）只在正文生成的 check-word-count 进入，章节重写不进入。
  const protection = createContentImageProtection({ active: false });
  const dirs = SECTION_MODIFICATION_IMAGE_TASK_DIRS;
  const imageTargets = [{ id: section.id, file, restoredImageRefs }];
  const imageServices = input.imageServices ?? createContentImageServices({ ...context, projectId }, { htmlImageOptimization: options.htmlImageOptimization });
  const imageBatch = { run, targets: imageTargets, protection, assets, services: imageServices, dirs };
  const imageGenerator = createGenerateSectionImagesExecutor({
    ...imageBatch,
    ai: context.ai,
    model,
    imageModel,
    state: input.own?.imageGeneration ?? { attempts: {} },
    log: (message, data) => context.log(message, data),
  });
  const taskState = (): SectionRewriteTaskState => ({ signature, nodeId: section.id, images: assets.state(), imageGeneration: imageGenerator.state() });
  if (!input.own) await run.checkpoint({ ...taskState() }, 15);

  const checked: { last: Awaited<ReturnType<typeof inspectSectionRewrite>> | null } = { last: null };
  const stage = await run.runStage<{ words: number }>({
    stage: SECTION_REWRITE_STAGE,
    prompt: run.wasPrompted(SECTION_REWRITE_STAGE) ? CONTINUE_PROMPT : createSectionRewritePrompt(section, file, params.requirement.trim()),
    tools: SECTION_REWRITE_TOOLS,
    htmlImageOptimization: options.htmlImageOptimization,
    sectionModification: true,
    jsonSchemas: contentTaskFileSchemas(TASK_DIR, IMAGE_TASK_KEYS),
    outputFile: file,
    // 与桌面版 max_retries 1 相同（执行失败按默认说明续接一次）。
    maxExecutionRetries: 1,
    longTools: {
      [LIST_SECTION_IMAGES_TOOL]: createListSectionImagesExecutor({ run, targets: imageTargets, protection, dirs }),
      [GENERATE_SECTION_IMAGES_TOOL]: imageGenerator.execute,
      [RENDER_HTML_IMAGE_TOOL]: createRenderSectionImagesExecutor({ ...imageBatch, kind: 'html' }),
      [RENDER_MERMAID_IMAGE_TOOL]: createRenderSectionImagesExecutor({ ...imageBatch, kind: 'mermaid' }),
      [APPLY_SECTION_IMAGES_TOOL]: createApplySectionImagesExecutor({ run, targets: imageTargets, protection, dirs }),
    },
    checkpointAfterPrompt: () => ({ ...taskState() }),
    validate: async () => {
      const inspected = await inspectSectionRewrite(run, target, assets, expectedOriginalImages);
      checked.last = inspected;
      const blocking = inspected.issues.length > 0;
      return { value: blocking ? null : { words: inspected.words }, issues: inspected.issues.map((issue) => ({ severity: issue.severity, message: issue.message })) };
    },
  });
  const accepted = checked.last;
  if (!stage.value || !accepted?.file?.data) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '小节修改结果不可用');
  if (context.signal.aborted) throw new JobInterruptedError();

  // 入库：提交校验读到的同一份内容，配图引用换成产物 id；没有被引用的配图在同一事务中作废（见文件头）。
  const html = accepted.file.data.toString('utf8');
  assertOriginalImages([{ nodeId: section.id, html }], expectedOriginalImages);
  const finished = taskState();
  let written: Awaited<ReturnType<typeof saveContentWritingResult>>;
  try {
    written = await saveContentWritingResult(
      db,
      tenant,
      projectId,
      {
        bodies: [{ nodeId: section.id, html: bindContentImageArtifacts(html, (path) => assets.artifactId(path)) }],
        runtime: sectionRewriteRuntime(await currentRuntime(context, projectId), { step: 'saved', nodeId: section.id, words: stage.value.words, now: new Date() }),
        images: { artifactIds: [...new Set(Object.values(finished.images.assets))], jobIds: [context.jobId] },
      },
      signature,
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'STORAGE_QUOTA_EXCEEDED') throw new JobStorageQuotaError({ cause: error });
    if (error instanceof SectionBodyRejectedError || error instanceof AppError) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '小节正文未能保存，请重新修改', { cause: error });
    throw error;
  }
  if (!written) throw inputChanged();
  await context.log('小节 HTML 修改完成，准备转换 Word。');
  if (written.supersededImages > 0) await context.log(`本次生成、未被正文引用的 ${written.supersededImages} 张配图已作废。`);
  await run.checkpoint({ ...finished, saved: true }, 80);
}

/** 运行进度取最新的（本任务之前写过）。 */
async function currentRuntime(context: JobContext<ContentSectionRewriteParams>, projectId: string): Promise<Record<string, unknown> | null> {
  return (await readForJob(() => loadTechnicalPlan(context.db, context.tenant, projectId))).contentGenerationRuntime;
}

/** 本节的 Word 转换（见文件头；与桌面版相同的日志）。 */
async function convertRewrittenSection(
  context: JobContext<ContentSectionRewriteParams>,
  projectId: string,
  signature: string,
  section: { readonly id: string; readonly number: string; readonly title: string },
): Promise<void> {
  const { db, tenant } = context;
  // 正文入库时的检查点（从任务记录读出）须已标记 saved。
  const latest = parseSectionRewriteTaskState((await readForJob(() => findJob(db, tenant, context.jobId)))?.checkpoint?.task);
  if (!latest?.saved) throw invalidCheckpoint();
  // 先取签名再读进度，读取期间输入变化时写入被拒绝。
  if ((await readForJob(() => contentGenerationInputSignature(db, tenant, projectId))) !== signature) throw inputChanged();
  const save = async (runtime: Record<string, unknown>, successIds: readonly string[]) => {
    if (!(await saveContentWordConversion(db, tenant, projectId, { successIds, runtime }, signature))) throw inputChanged();
  };
  await save(sectionRewriteRuntime(await currentRuntime(context, projectId), { step: 'converting', now: new Date() }), []);
  await context.setProgress(85);
  const exportFormat = await readForJob(() => readContentExportFormat(db, tenant, projectId));
  if (!exportFormat) throw new JobError(CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE);
  const logs = await convertContentSection({ context: context as JobContext<unknown>, projectId, exportFormat, nodeId: section.id, section });
  if (context.signal.aborted) throw new JobInterruptedError();
  for (const line of logs) await context.log(line);
  await save(sectionRewriteRuntime(await currentRuntime(context, projectId), { step: 'converted', nodeId: section.id, now: new Date() }), [section.id]);
  await context.log('小节 Word 已更新。');
  await context.setProgress(95);
}
