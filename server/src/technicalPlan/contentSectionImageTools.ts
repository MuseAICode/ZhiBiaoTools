// 业务工具 list-section-images、apply-section-images（路线图第 8 步 8.10d2；docs/SERVER_DESIGN.md 第 7.53 节），取代桌面版
// contentGenerationImageTools.cjs 中这两个工具的 execute。逻辑（清单、统计、按原文位置回填）在 contentSectionImages.ts（8.10d1），
// 这里只做读写工作区与长时工具的交接：
//
// - 内部入口一侧（listSectionImagesTool、applySectionImagesTool）：长时工具（src/agent/toolRequests.ts），由执行者执行；执行很快，
//   通常在第一次等待内取回。
// - 执行者一侧（createListSectionImagesExecutor、createApplySectionImagesExecutor，写作阶段的提示词经 AgentPromptInput.longTools
//   给出，8.10d5 接入）：经 run.readFiles 读取正文与任务文件、确认图片文件是否存在，经 run.writeFiles 写回清单与回填后的小节。
//   目标小节取服务端生成的材料，不读工作区的副本。
// - 图片保护期间（check-word-count 进入，contentImageProtection.ts）两个工具都交回 Agent：桌面版进入保护后从可用工具中去掉全部配图
//   工具（WORD_ADJUSTMENT_TOOLS），回填另在 beforeApply 中拒绝；说明与桌面版 beforeToolCall 的相同。
//
// 与桌面版的差异（#135 说明）：
// 1. section_ids 的上限：桌面版不限；Web 版至多 TECHNICAL_PLAN_OUTLINE_NODES_MAX 项、每项至多 64 个字符（目录项 id 是 UUID），按工具
//    参数的规则必须给出；
// 2. 读取上限：正文每节至多 CONTENT_SECTION_READ_MAX_BYTES（超过的小节按“小节 HTML 文件过大，无法读取”报告），回填任务文件至多
//    CONTENT_IMAGE_TASK_MAX_BYTES；任务文件不是 JSON 时给出固定说明（桌面版带出 JSON 解析错误，其中可能有文件片段）；
// 3. 结果的上限：长时工具的结果至多 AGENT_TOOL_REQUEST_RESULT_MAX_BYTES（迁移 0047）。完整清单的模式只交回统计与读取失败的小节，超过
//    CONTENT_IMAGE_TOOL_RESULT_MAX_BYTES 时读取失败的说明各截到 500 字、仍超过时从末尾省略并给出省略数；回填的 unresolved 相同；
//    传 section_ids 的明细超过时交回 Agent，请减少 section_ids 或改读完整清单；
// 4. 写入：桌面版逐节写临时文件再改名；Web 版经 run.writeFiles 按其上限分批写入有修改的小节（放入失败时本次执行的沙箱不可用，见
//    AgentRun.writeFiles），回填后有小节超过单个文件的写入上限时整批不写、交回 Agent；清单超过上限时同样交回 Agent；
// 5. 进度（onActivity）不移植，页面的分步进度随第 9 步（8.10d1 差异第 2 项）；
// 6. 文件名：Web 版的工作区只能有符合命名规则的文件（不含空格、控制字符与 & " < > 等，见 src/sandbox/archive.ts，否则取回工作区时
//    整体被拒绝，src/agent/workspaceJob.ts），正文中的引用与回填项中不符合规则的图片路径不交给 run.readFiles（它会按程序错误抛出），
//    按文件不存在处理（桌面版可以读取这样的文件）。
//
// 正文、清单与任务文件都是 Agent 写出的不可信内容，只按固定规则解析；结果中的文字（图注、提示词、路径、说明）只作为纯文本交回同一个
// Agent。本模块不写日志。
import {
  AGENT_WRITE_FILE_MAX_BYTES,
  AGENT_WRITE_MAX_FILES,
  AGENT_WRITE_TOTAL_MAX_BYTES,
  isAgentReadablePath,
  type AgentRun,
  type AgentWorkspaceFile,
} from '../agent/execution.ts';
import {
  AGENT_TOOL_REQUEST_ARGS_MAX_BYTES,
  AGENT_TOOL_REQUEST_RESULT_MAX_BYTES,
  AgentToolRequestRejection,
  createAgentLongTool,
  type AgentLongToolExecutor,
  type AgentLongToolOptions,
} from '../agent/toolRequests.ts';
import type { ContentImageProtection } from './contentImageProtection.ts';
import {
  APPLY_SECTION_IMAGES_TOOL,
  applySectionImagesTask,
  ContentImageError,
  imageReferenceItemPaths,
  LIST_SECTION_IMAGES_TOOL,
  listSectionImages,
  readContentImageTask,
  type ContentImageSection,
  type ImageReferenceItem,
} from './contentSectionImages.ts';
import { CONTENT_SECTION_READ_MAX_BYTES, readContentSectionFiles } from './contentWordCount.ts';
import { CONTENT_IMAGE_TASK_DIRS, taskFilePath, type ContentImageTaskDirs } from './contentWriting.ts';
import { TECHNICAL_PLAN_OUTLINE_NODES_MAX } from './outline.ts';

export { APPLY_SECTION_IMAGES_TOOL, LIST_SECTION_IMAGES_TOOL };

/** section_ids 每项的长度上限（目录项 id 是 UUID；更长的不会是目标小节）。 */
export const SECTION_ID_MAX_LENGTH = 64;
/** 次数与频率上限与 generate-sections、check-word-count 相同。 */
const CALL_LIMITS = { maxCallsPerJob: 2_000, maxCallsPerMinute: 20 } as const;

/** list-section-images 的参数（桌面版 { section_ids?: string[]（不重复） }，上限见文件头差异第 1 项）。 */
export const LIST_SECTION_IMAGES_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: LIST_SECTION_IMAGES_TOOL,
  argumentsSchema: {
    type: 'object',
    properties: {
      section_ids: { type: 'array', items: { type: 'string', maxLength: SECTION_ID_MAX_LENGTH }, maxItems: TECHNICAL_PLAN_OUTLINE_NODES_MAX, uniqueItems: true },
    },
    additionalProperties: false,
  },
  maxArgumentBytes: AGENT_TOOL_REQUEST_ARGS_MAX_BYTES,
  ...CALL_LIMITS,
});
export const listSectionImagesTool = createAgentLongTool(LIST_SECTION_IMAGES_TOOL_OPTIONS);

/** apply-section-images 的参数为空对象（与桌面版相同 additionalProperties: false），回填项在任务文件中。 */
export const APPLY_SECTION_IMAGES_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: APPLY_SECTION_IMAGES_TOOL,
  argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxArgumentBytes: 1024,
  ...CALL_LIMITS,
});
export const applySectionImagesTool = createAgentLongTool(APPLY_SECTION_IMAGES_TOOL_OPTIONS);

/** 回填任务文件的读取上限（与 generate-sections 的任务文件相同）。 */
export const CONTENT_IMAGE_TASK_MAX_BYTES = 4 * 1024 * 1024;
/** 交给 Agent 的结果至多这么多字节（长时工具结果的上限之内留出余量，见文件头差异第 3 项）。 */
export const CONTENT_IMAGE_TOOL_RESULT_MAX_BYTES = AGENT_TOOL_REQUEST_RESULT_MAX_BYTES - 16 * 1024;
/** 精简结果中每项说明的长度上限。 */
export const CONTENT_IMAGE_TOOL_COMPACT_ERROR_CHARS = 500;

const LIST_DETAIL_TOO_LARGE = '所选小节的图片明细过大，请减少 section_ids 分批读取，或不传 section_ids 后按需读取完整清单文件';

const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
const truncateChars = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
};

/**
 * 结果超过上限时精简 key 所指的列表（见文件头差异第 3 项）：每项的 error 截短，仍超过时从末尾省略、给出 omittedKey；不超过时原样返回。
 */
export function boundContentImageToolResult(
  result: Record<string, unknown>,
  key: string,
  omittedKey: string,
  maxBytes = CONTENT_IMAGE_TOOL_RESULT_MAX_BYTES,
): Record<string, unknown> {
  if (byteLength(result) <= maxBytes) return result;
  const list = ((result[key] as readonly Record<string, unknown>[] | undefined) ?? []).map((item) =>
    typeof item.error === 'string' ? { ...item, error: truncateChars(item.error, CONTENT_IMAGE_TOOL_COMPACT_ERROR_CHARS) } : item,
  );
  if (byteLength({ ...result, [key]: list }) <= maxBytes) return { ...result, [key]: list };
  // 一次累加各项的字节数（不逐项重新序列化整个结果）：外层按省略数最大时计算，保留的部分不会超过上限。
  let size = byteLength({ ...result, [key]: [], [omittedKey]: list.length });
  let kept = 0;
  for (const item of list) {
    const itemBytes = byteLength(item) + (kept ? 1 : 0);
    if (size + itemBytes > maxBytes) break;
    size += itemBytes;
    kept += 1;
  }
  return { ...result, [key]: list.slice(0, kept), [omittedKey]: list.length - kept };
}

/** 分批写入（每批不超过 writeFiles 的文件数与合计上限）；单个文件超过上限时什么都不写、交回 Agent（8.10d3a 的转图工具共用）。 */
export async function writeInBatches(run: Pick<AgentRun, 'writeFiles'>, files: readonly { path: string; data: Buffer }[], tooLarge: string): Promise<void> {
  if (files.some((file) => file.data.length > AGENT_WRITE_FILE_MAX_BYTES)) throw new AgentToolRequestRejection(tooLarge);
  let batch: { path: string; data: Buffer }[] = [];
  let total = 0;
  for (const file of files) {
    if (batch.length && (batch.length >= AGENT_WRITE_MAX_FILES || total + file.data.length > AGENT_WRITE_TOTAL_MAX_BYTES)) {
      await run.writeFiles(batch);
      batch = [];
      total = 0;
    }
    batch.push(file);
    total += file.data.length;
  }
  if (batch.length) await run.writeFiles(batch);
}

/** 读出的正文：路径 → 内容（不存在为 null）与超过读取上限的路径（contentSectionImages.ts 的 files / tooLarge）。 */
export function sectionTexts(sections: readonly ContentImageSection[], files: ReadonlyMap<string, AgentWorkspaceFile>): { texts: Map<string, string | null>; tooLarge: Set<string> } {
  const texts = new Map<string, string | null>();
  const tooLarge = new Set<string>();
  for (const { file } of sections) {
    const read = files.get(file);
    if (read && read.data === null) tooLarge.add(file);
    texts.set(file, read?.data ? read.data.toString('utf8') : null);
  }
  return { texts, tooLarge };
}

export interface ContentSectionImageToolOptions {
  readonly run: Pick<AgentRun, 'readFiles' | 'writeFiles'>;
  /** 本轮目标小节（服务端生成的材料，目录顺序）。 */
  readonly targets: readonly ContentImageSection[];
  /** 本任务的图片保护（与 check-word-count、generate-sections 共用）：进入保护后两个工具都交回 Agent。 */
  readonly protection: Pick<ContentImageProtection, 'assertToolAllowed'>;
  /** 任务文件与清单的目录（省略为正文生成的；章节重写为 单节修改 子目录，8.11d1）。 */
  readonly dirs?: ContentImageTaskDirs;
}

/** list-section-images 的执行函数（见文件头）。 */
export function createListSectionImagesExecutor(options: ContentSectionImageToolOptions): AgentLongToolExecutor {
  const { run, targets, protection, dirs = CONTENT_IMAGE_TASK_DIRS } = options;
  const byId = new Map(targets.map((target) => [target.id, target]));
  return async ({ args }) => {
    protection.assertToolAllowed(LIST_SECTION_IMAGES_TOOL);
    const sectionIds = args.section_ids as readonly string[] | undefined;
    const wanted = (sectionIds ?? [...byId.keys()]).map((id) => byId.get(id)).filter((target): target is ContentImageSection => target !== undefined);
    const { files, existingImages } = await readContentSectionFiles(run, wanted);
    const { texts, tooLarge } = sectionTexts(wanted, files);
    const output = listSectionImages(byId, sectionIds, texts, existingImages, tooLarge, dirs);
    if (output.listFile) {
      const data = Buffer.from(output.listFile.content, 'utf8');
      await writeInBatches(run, [{ path: output.listFile.path, data }], `${output.listFile.path} 过大，请传 section_ids 分批读取图片明细`);
      return boundContentImageToolResult(output.text, 'errors', 'omitted_errors');
    }
    if (byteLength(output.text) > CONTENT_IMAGE_TOOL_RESULT_MAX_BYTES) throw new AgentToolRequestRejection(LIST_DETAIL_TOO_LARGE);
    return output.text;
  };
}

/** 读取回填任务文件（与桌面版 readTaskFile 相同的校验；过大与不是 JSON 时为固定说明，见文件头差异第 2 项）。 */
async function readApplyTask(run: Pick<AgentRun, 'readFiles'>, taskDir: string): Promise<ImageReferenceItem[]> {
  const path = taskFilePath('applyImages', taskDir);
  const file = (await run.readFiles([path], { maxFileBytes: CONTENT_IMAGE_TASK_MAX_BYTES, maxTotalBytes: CONTENT_IMAGE_TASK_MAX_BYTES })).get(path);
  if (file && file.data === null) throw new AgentToolRequestRejection(`${path} 过大，请分批写入回填项后再次提交`);
  try {
    return readContentImageTask('applyImages', file ? file.data!.toString('utf8') : null, taskDir);
  } catch (error) {
    if (!(error instanceof ContentImageError)) throw error;
    if (error.message.startsWith(`${path} 不是有效 JSON`)) throw new AgentToolRequestRejection(`${path} 不是有效 JSON，请修正后再次提交`);
    throw new AgentToolRequestRejection(error.message);
  }
}

/** 回填项所属的目标小节（与 applySectionImageReferences 的分组相同；不合格的标识由它逐项报告）。8.10d3a 的转图工具共用。 */
export function itemSections(items: readonly Pick<ImageReferenceItem, 'image_id'>[], byId: ReadonlyMap<string, ContentImageSection>): ContentImageSection[] {
  const sections = new Map<string, ContentImageSection>();
  for (const item of items) {
    const parts = item.image_id.split('/');
    if (parts.length !== 2) continue;
    let id: string;
    try {
      id = decodeURIComponent(parts[0]!);
    } catch {
      continue;
    }
    const target = byId.get(id);
    if (target) sections.set(target.id, target);
  }
  return [...sections.values()];
}

/** apply-section-images 的执行函数（见文件头）。 */
export function createApplySectionImagesExecutor(options: ContentSectionImageToolOptions): AgentLongToolExecutor {
  const { run, targets, protection, dirs = CONTENT_IMAGE_TASK_DIRS } = options;
  const byId = new Map(targets.map((target) => [target.id, target]));
  return async () => {
    protection.assertToolAllowed(APPLY_SECTION_IMAGES_TOOL);
    const items = await readApplyTask(run, dirs.taskDir);
    if (new Set(items.map((item) => item.image_id)).size !== items.length) throw new AgentToolRequestRejection('同一任务文件中回填的 image_id 不能重复');
    const sections = itemSections(items, byId);
    const { files, existingImages } = await readContentSectionFiles(run, sections, imageReferenceItemPaths(items).filter(isAgentReadablePath));
    const { texts, tooLarge } = sectionTexts(sections, files);
    const output = applySectionImagesTask(items, byId, texts, existingImages, tooLarge);
    // 有修改的小节按回填项中首次出现的顺序写入；单节过大时整批不写（见文件头差异第 4 项）。
    const writes = [...output.writes].map(([path, content]) => ({ path, data: Buffer.from(content, 'utf8') }));
    if (writes.length) await writeInBatches(run, writes, '回填后的小节 HTML 文件过大，请减少回填项后再次提交');
    return boundContentImageToolResult(output.text, 'unresolved', 'omitted_unresolved');
  };
}
