// 正文生成的小节 Word 转换（路线图第 8 步 8.10g3；docs/SERVER_DESIGN.md 第 7.70 节），取代桌面版 contentGenerationTask.cjs 的
// runContentGeneration 中 Agent 完成之后的部分（sections-completed → word-converting → word-completed）与 contentGenerationOutput.cjs 的
// convertContentSections：
// - 进入：去表格结束之后（格式自检打开时由任务先停在格式自检之前，8.10h 接入后改为格式自检之后），不打开 agent 沙箱。首次进入写
//   “小节全部完成”，运行进度的 Word 输出只保留本轮目标之外的小节（与桌面版相同）；每次（含续跑）写“开始批量转换 Word”；
// - 逐节（本轮目标，按目录顺序）：读入库正文，经 convertibleHtml 得到转换副本（入库正文不回写），读取本项目可见的配图，在新建的
//   export-section 沙箱中单独转换（8.10g1 的 renderContentSectionDocx，每节一个沙箱）。#160 用户决定：**只转换、不保存** docx——转换是
//   可转换性检查，失败即任务失败（与桌面版“本节失败即任务失败”相同）；成功后写结构修复与图片跳过的日志（8.10g2）、带签名写入小节成功
//   状态与转换记录（saveContentWordConversion）、进度与日志，再保存检查点；
// - 续跑与失败后重试：已转换的小节跳过（检查点中的 converted，桌面版按已登记且仍存在的文件跳过）；
// - 完成：运行进度的阶段为 word-completed，写完成日志，本阶段结束（任务随之成功）。
//
// 状态（checkpoint 中任务状态的 wordConversion）：converted 为已转换的小节（按转换顺序），saved 表示本阶段已结束。检查点由任务保存
// （带上 Agent 的现场与其他阶段的状态，本阶段不打开沙箱、没有工作区快照）。
//
// 与桌面版的差异（见路线图 8.10g3 的说明）：
// 1. docx 不保存：转换记录（运行进度 html_output.word_sections）只有 section_id，没有 workspace_dir、word_output_dir 与 file；日志不写
//    文件名与输出目录（“Word 已转换：编号 标题（i/N）”“转换完成，共 N 个小节”）；
// 2. 转换的是入库正文（桌面版是工作区中的 HTML）：两者在去表格之后相同（各阶段结束时整体重新入库）；配图按产物 id 读取；
// 3. 失败的说明：桌面版为“小节 编号 标题 转 Word 失败：<助手的错误>”，Web 版沿用前缀，原因为服务端的固定文字（8.10g1，不采用沙箱输出）。
//
// 小节编号与标题来自目录（用户与模型写出的不可信文字），日志与错误按纯文本保存与显示。日志不写正文。
import { listTechnicalPlanExportImages } from '../export/documentStore.ts';
import { renderContentSectionDocx, sectionImageWarnings } from '../export/section.ts';
import { JobError, JobInterruptedError, type JobContext } from '../jobs/definitions.ts';
import type { LeafContext } from './contentPlanning.ts';
import { CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE } from './contentWriting.ts';
import { contentWordConversionLogs, convertibleHtml } from './contentWordConversion.ts';
import {
  contentGenerationInputSignature,
  getSectionBody,
  loadTechnicalPlan,
  readContentExportFormat,
  saveContentWordConversion,
} from './store.ts';

/** checkpoint 中小节 Word 转换的状态（见文件头）。 */
export interface ContentWordConversionState {
  /** 已转换的小节 id（按转换顺序）。 */
  readonly converted: readonly string[];
  /** 本阶段已结束（全部转换完成）。 */
  readonly saved?: true;
}

export type ContentWordConversionPhase = 'word-converting' | 'word-completed';

/** 转换开始时与各节转换之后的进度（去表格结束时为 92，完成时 99；任务成功后为 100）。 */
const CONVERSION_START_PROGRESS = 93;
const CONVERSION_DONE_PROGRESS = 99;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INPUT_CHANGED_MESSAGE = '招标文件、解析结果、原方案、目录、生成配置或全局事实已变化，本次结果已丢弃，请重新开始';

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function invalidCheckpoint(): JobError {
  return new JobError('TECHNICAL_PLAN_FAILED', '正文生成的检查点不可用，请重新开始');
}

function inputChanged(): JobError {
  return new JobError('TECHNICAL_PLAN_INPUT_CHANGED', INPUT_CHANGED_MESSAGE);
}

/** 解析 checkpoint 中小节 Word 转换的状态（没有时为 null；形状不对时任务失败）。 */
export function parseContentWordConversionState(raw: unknown): ContentWordConversionState | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw) || Object.keys(raw).some((key) => key !== 'converted' && key !== 'saved')) throw invalidCheckpoint();
  const { converted, saved } = raw;
  if (!Array.isArray(converted) || !converted.every((id) => typeof id === 'string' && UUID_PATTERN.test(id))) throw invalidCheckpoint();
  if (new Set(converted).size !== converted.length) throw invalidCheckpoint();
  if (saved !== undefined && saved !== true) throw invalidCheckpoint();
  return { converted: [...converted], ...(saved === true ? { saved: true as const } : {}) };
}

/**
 * 转换期间的运行进度（桌面版 sections-completed 时的 html_output 与 saveConvertedSections）：Word 输出中的小节为本轮目标之外原有的、
 * 加上本轮已转换的（按转换顺序）；待生成小节去掉已转换的；阶段为 word-converting / word-completed。
 */
export function contentRuntimeForWordConversion(
  previous: Record<string, unknown> | null,
  input: { readonly targetIds: readonly string[]; readonly convertedIds: readonly string[]; readonly phase: ContentWordConversionPhase; readonly now: Date },
): Record<string, unknown> {
  const source = previous ?? {};
  const targets = new Set(input.targetIds);
  const converted = new Set(input.convertedIds);
  const output = isPlainRecord(source.html_output) ? source.html_output : {};
  const others = (Array.isArray(output.word_sections) ? output.word_sections : []).filter(
    (section): section is Record<string, unknown> => isPlainRecord(section) && typeof section.section_id === 'string' && !targets.has(section.section_id),
  );
  const pending = Array.isArray(source.pending_item_ids) ? source.pending_item_ids.filter((id): id is string => typeof id === 'string') : [];
  return {
    ...source,
    html_output: { word_sections: [...others, ...input.convertedIds.map((id) => ({ section_id: id }))] },
    pending_item_ids: pending.filter((id) => !converted.has(id)),
    phase: input.phase,
    updated_at: input.now.toISOString(),
  };
}

export interface ContentWordConversionStageInput {
  readonly context: JobContext<unknown>;
  readonly projectId: string;
  readonly signature: string;
  /** 全部 AI 叶子（目录顺序）。 */
  readonly leaves: readonly LeafContext[];
  /** 本轮目标（编排保存时记下的）。 */
  readonly targetIds: readonly string[];
  /** 上次 checkpoint 中本阶段的状态（首次进入时为 null）。 */
  readonly conversion: ContentWordConversionState | null;
  /** 保存检查点（任务带上 Agent 的现场与其他阶段的状态）。 */
  checkpoint(conversion: ContentWordConversionState, progress: number): Promise<void>;
}

/** 小节 Word 转换（见文件头）。全部转换完成后返回本阶段的状态。 */
export async function runContentWordConversionStage(input: ContentWordConversionStageInput): Promise<ContentWordConversionState> {
  if (input.conversion?.saved) return input.conversion;
  const { context, projectId, signature } = input;
  const { db, tenant } = context;
  if (!context.objectStore) throw new JobError('EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试');
  const leafById = new Map(input.leaves.map((leaf) => [leaf.item.id, leaf]));
  // 本轮目标按目录顺序（与桌面版正文编排决策中的 targets 相同）。
  const targetSet = new Set(input.targetIds);
  const sections = input.leaves.filter(({ item }) => targetSet.has(item.id));
  if (sections.length !== targetSet.size) throw inputChanged();
  const targetIds = sections.map(({ item }) => item.id);
  let converted = [...(input.conversion?.converted ?? [])];
  if (converted.some((id) => !targetSet.has(id))) throw invalidCheckpoint();

  // 运行进度取最新的（之前的阶段写过）；先取签名再读状态，读取期间输入变化时写入被拒绝。
  if ((await readForJob(() => contentGenerationInputSignature(db, tenant, projectId))) !== signature) throw inputChanged();
  let runtime = (await readForJob(() => loadTechnicalPlan(db, tenant, projectId))).contentGenerationRuntime;
  const save = async (successIds: readonly string[], phase: ContentWordConversionPhase) => {
    runtime = contentRuntimeForWordConversion(runtime, { targetIds, convertedIds: converted, phase, now: new Date() });
    if (!(await saveContentWordConversion(db, tenant, projectId, { successIds, runtime }, signature))) throw inputChanged();
  };

  if (!input.conversion) await context.log(`小节全部完成，共 ${sections.length} 节。`);
  await save([], 'word-converting');
  await context.log('开始批量转换 Word，每个小节单独转换（只检查能否转换，不保存文件）。');
  if (!input.conversion) await input.checkpoint({ converted }, CONVERSION_START_PROGRESS);

  const exportFormat = await readForJob(() => readContentExportFormat(db, tenant, projectId));
  if (!exportFormat) throw new JobError(CONTENT_TEMPLATE_REQUIRED_CODE, CONTENT_TEMPLATE_REQUIRED_MESSAGE);
  const done = new Set(converted);
  for (const { item } of sections) {
    if (done.has(item.id)) continue;
    if (context.signal.aborted) throw new JobInterruptedError();
    const section = { number: item.number, title: item.title };
    const logs = await convertContentSection({ context, projectId, exportFormat, nodeId: item.id, section });
    if (context.signal.aborted) throw new JobInterruptedError();
    for (const line of logs) await context.log(line);
    converted = [...converted, item.id];
    await save([item.id], 'word-converting');
    await context.log(`Word 已转换：${section.number} ${section.title}（${converted.length}/${sections.length}）。`);
    await input.checkpoint(
      { converted },
      Math.min(CONVERSION_DONE_PROGRESS - 1, CONVERSION_START_PROGRESS + Math.floor(((CONVERSION_DONE_PROGRESS - CONVERSION_START_PROGRESS) * converted.length) / sections.length)),
    );
  }
  await save([], 'word-completed');
  await context.log(`转换完成，共 ${sections.length} 个小节。`);
  const finished: ContentWordConversionState = { converted, saved: true };
  await input.checkpoint(finished, CONVERSION_DONE_PROGRESS);
  return finished;
}

/**
 * 转换一节入库正文（只检查能否转换、不保存 docx；章节重写的 Word 转换共用，8.11d1）：返回结构修复与图片跳过的日志。失败时说明带上小节
 * （与桌面版相同），中止与暂停类错误原样抛出。
 */
export async function convertContentSection(input: {
  readonly context: JobContext<unknown>;
  readonly projectId: string;
  readonly exportFormat: NonNullable<Awaited<ReturnType<typeof readContentExportFormat>>>;
  readonly nodeId: string;
  readonly section: { readonly number: string; readonly title: string };
}): Promise<string[]> {
  const { context, projectId, exportFormat, section } = input;
  const { db, tenant } = context;
  const objectStore = context.objectStore;
  if (!objectStore) throw new JobError('EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试');
  try {
    const body = await readForJob(() => getSectionBody(db, tenant, projectId, input.nodeId));
    if (!body) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文不存在');
    const copy = convertibleHtml(body.html);
    const assets = await readForJob(() => listTechnicalPlanExportImages(db, tenant, projectId, body.imageArtifactIds));
    const output = await renderContentSectionDocx(context, objectStore, { html: copy.html, exportFormat, assets });
    return contentWordConversionLogs(section, copy, sectionImageWarnings(output.imageWarnings, assets));
  } catch (error) {
    // 与桌面版相同：本节失败即任务失败，说明带上小节；中止与暂停类错误原样抛出。
    if (error instanceof JobError) throw new JobError(error.code, `小节 ${section.number} ${section.title} 转 Word 失败：${error.message}`, { cause: error });
    throw error;
  }
}

/** 读取材料失败（项目被删除等）时按任务失败处理（与 contentGenerationJob.ts 的 readForJob 相同）。 */
async function readForJob<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('TECHNICAL_PLAN_FAILED', '读取技术方案材料失败', { cause: error });
  }
}
