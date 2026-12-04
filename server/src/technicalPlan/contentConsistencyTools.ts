// 一致性审计的业务工具 search-sections、repair-sections、complete-consistency-round 的执行（路线图第 8 步 8.10f3；docs/SERVER_DESIGN.md
// 第 7.67 节），取代桌面版 contentGenerationConsistencyTools.cjs 中这三个工具的 execute，以及它们用到的 readTaskFile、readListFile、
// writeListFile 与 editContentSections 的图片记录（captureImages）。纯逻辑（检索、修复的派发计划与按小节累积的结果、结论登记）在
// contentConsistency.ts（8.10f1），这里按桌面版的顺序把它们组合起来；三个工具都是长时工具（src/agent/toolRequests.ts），执行方式同
// recheck-sections（8.10f2），阶段接入任务随 8.10f4：
//
// - search-sections（createSearchSectionsExecutor）：按完整目录排出审计范围（本轮目标与文件存在的已完成小节），只读出要检索的小节
//   （searchScopeSections），经 searchConsistencySections 检索。与桌面版相同，不检查审计状态。
// - repair-sections（createRepairSectionsExecutor）：审计状态不在 running 时交回 Agent → 读 任务/一致性修复.json（预置 Schema 校验）→
//   planConsistencyRepair → 读出各派发小节修复前的 HTML → registerConsistencyRepair 并保存 → editContentSections（同一沙箱内的并发子会话，
//   标题“一致性修复”，预读本节输入；子会话结束后按提交校验的规则复查本节，图片块与派发前的当前文件比对，#138 登记）→ 读出成功小节修复后的
//   HTML → settleConsistencyRepair 并保存 → consistencyRepairResults → mergeConsistencyRepairResults 写进 程序清单/一致性修复结果.json →
//   consistencyRepairResponse。
// - complete-consistency-round（createCompleteConsistencyRoundExecutor）：审计状态不在 running 时交回 Agent；还有编辑批次未结束时交回
//   CONSISTENCY_PENDING_MESSAGE；否则 submitConsistencyRound 并保存，返回 { submitted: true }。提交校验与结束审计随 8.10f4。
//
// 与桌面版的差异：
// 1. 材料：目标、已完成小节、完整目录、受限 HTML 生成规范与事实处理要求取服务端生成的材料（8.10f4 给出），不读工作区中可能被 Agent 改动的
//    副本；哪些已完成小节的文件存在经 run.readFiles 确认（桌面版 fs.existsSync）。
// 2. 文件不存在或过大：桌面版读不到小节文件时把 fs 的错误交给 Agent；这里交回固定说明（“<文件> 不存在，无法进行一致性检索 / 修复”，
//    过大为“<文件> 过大，无法读取”）。修复前的读取在登记待完成项之前（与桌面版相同，读不到时不登记）；修复后成功小节读不到时按空正文
//    比对（桌面版抛出，此时状态已保存、清单未写）。
// 3. 任务文件：读取上限 CONSISTENCY_REPAIR_TASK_MAX_BYTES；不是 JSON 时交回固定说明（不带出文件内容的片段，同 generate-sections）；Web 版
//    另限定 sections 至多 TECHNICAL_PLAN_OUTLINE_NODES_MAX 项、section_id 至多 SECTION_ID_MAX_LENGTH 个字符（结果中原样带出 id）。
// 4. 程序清单：上次的清单经 run.readFiles 读取（≤ CONSISTENCY_REPAIR_LIST_MAX_BYTES）；不存在、过大、不是 JSON 或没有 results 数组时
//    按没有上次的清单累积（桌面版不存在时同样如此，其余情况抛出 JSON 的解析错误）。合并后超过上限时只写本批（清单在工作区中，Agent 可以
//    改写，只作参考）。
// 5. 结果：各节的 facts（桌面版 inspectSectionArtifact 的 has_data_tables）不给出，一致性审计在去表格之前（同 fix-submission-issues 差异
//    第 3 项）；复查另含 Web 版的受限 HTML 与过大小节检查（同 8.10c3b3）；交给模型的结果超过上限时按 fix-submission-issues 的方式精简
//    （boundSubmissionFixResponse）；search-sections 的结果超过上限时从末尾去掉命中、truncated 为 true（total 不变）。
// 6. 参数：长时工具的参数 schema 必须封闭、有长度与项数上限（tools.ts）。search-sections 的 keywords 至多 CONSISTENCY_SEARCH_KEYWORDS_MAX
//    项、每项至多 CONSISTENCY_SEARCH_KEYWORD_MAX_LENGTH 个字符，section_ids 同 recheck-sections；complete-consistency-round 不接受多余的键
//    （桌面版接受并原样存入状态），summary、remaining_issues 与 manually_checked_section_ids 另有上限。
// 7. 并发任务：桌面版 complete-consistency-round 在任何并发批次（含生成、字数等）未结束时拒绝；Web 版每个任务同时至多一个未关闭的长时工具
//    请求（迁移 0047），这里只检查编辑批次（activity）是否都已结束，保留共用的机制。
// 8. 状态的保存：桌面版派发前后立即写盘；这里经调用方给出的 save（8.10f4 决定写入方式：随提示词之后的检查点或立即保存），保存失败按错误抛出。
// 9. 进度（onActivity / onUpdate）不移植，随第 9 步。
//
// 检索与修复的结果来自 Agent 写出的正文、任务文件与子会话，只作为纯文本交回同一个主 Agent。本模块不写日志。
import { AGENT_READ_MAX_FILES, type AgentRun } from '../agent/execution.ts';
import {
  AGENT_TOOL_REQUEST_ARGS_MAX_BYTES,
  AGENT_TOOL_REQUEST_RESULT_MAX_BYTES,
  AgentToolRequestRejection,
  createAgentLongTool,
  type AgentLongToolExecutor,
  type AgentLongToolOptions,
} from '../agent/toolRequests.ts';
import { Ajv } from 'ajv';
import {
  COMPLETE_CONSISTENCY_ROUND_TOOL,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  CONSISTENCY_PENDING_MESSAGE,
  CONSISTENCY_REPAIR_LIST_FILE,
  CONSISTENCY_REPAIR_TITLE,
  consistencyAuditScope,
  consistencyRepairResponse,
  consistencyRepairResults,
  mergeConsistencyRepairResults,
  planConsistencyRepair,
  registerConsistencyRepair,
  REPAIR_SECTIONS_TOOL,
  SEARCH_SECTIONS_TOOL,
  searchConsistencySections,
  searchScopeSections,
  settleConsistencyRepair,
  submitConsistencyRound,
  type ConsistencyAuditScope,
  type ConsistencyOutlineItem,
  type ConsistencyRepairResult,
  type ConsistencyRepairTask,
  type ConsistencySearchMatch,
  type ConsistencyState,
  type ConsistencySubmission,
} from './contentConsistency.ts';
import { captureContentImageRecords } from './contentImageProtection.ts';
import { editContentSections, type ContentSectionEditActivity } from './contentSectionEditing.ts';
import { SECTION_ID_MAX_LENGTH } from './contentSectionImageTools.ts';
import type { ContentWritingTarget } from './contentSectionWriting.ts';
import { inspectContentSection } from './contentSubmission.ts';
import { boundSubmissionFixResponse } from './contentSubmissionFix.ts';
import { readContentSectionFiles } from './contentWordCount.ts';
import { readSectionHtml } from './contentWordAdjustTool.ts';
import { CONTENT_TASK_FILE_SCHEMAS, taskFilePath } from './contentWriting.ts';
import { TECHNICAL_PLAN_OUTLINE_NODES_MAX } from './outline.ts';

/** 一致性修复的任务文件（与桌面版 taskFilePath('repair') 相同）。 */
export const CONSISTENCY_REPAIR_TASK_FILE = taskFilePath('repair');
/** 任务文件的读取上限（与 generate-sections 的任务文件相同）。 */
export const CONSISTENCY_REPAIR_TASK_MAX_BYTES = 4 * 1024 * 1024;
/** 程序清单 一致性修复结果.json 的读取与写入上限（见文件头差异第 4 项）。 */
export const CONSISTENCY_REPAIR_LIST_MAX_BYTES = 32 * 1024 * 1024;
/** search-sections 的 keywords 至多这么多项、每项至多这么多个字符（见文件头差异第 6 项）。 */
export const CONSISTENCY_SEARCH_KEYWORDS_MAX = 100;
export const CONSISTENCY_SEARCH_KEYWORD_MAX_LENGTH = 1000;
/** complete-consistency-round 的 summary 与每条 remaining_issues 至多这么多个字符、remaining_issues 至多这么多项。 */
export const CONSISTENCY_SUMMARY_MAX_LENGTH = 20_000;
export const CONSISTENCY_REMAINING_ISSUE_MAX_LENGTH = 4_000;
export const CONSISTENCY_REMAINING_ISSUES_MAX = 500;
/** 交给 Agent 的检索结果至多这么多字节（长时工具结果的上限之内留出余量）。 */
export const CONSISTENCY_SEARCH_RESULT_MAX_BYTES = AGENT_TOOL_REQUEST_RESULT_MAX_BYTES - 16 * 1024;

// ---- 工具登记（内部入口一侧，登记在 src/agent/toolRegistry.ts；次数与频率上限与 recheck-sections 相同） ----

/** search-sections：参数与桌面版相同（keywords 至少一项、每项非空；section_ids 可选），另有上限（见文件头差异第 6 项）。 */
export const SEARCH_SECTIONS_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: SEARCH_SECTIONS_TOOL,
  argumentsSchema: {
    type: 'object',
    properties: {
      keywords: { type: 'array', items: { type: 'string', minLength: 1, maxLength: CONSISTENCY_SEARCH_KEYWORD_MAX_LENGTH }, minItems: 1, maxItems: CONSISTENCY_SEARCH_KEYWORDS_MAX },
      section_ids: { type: 'array', items: { type: 'string', maxLength: SECTION_ID_MAX_LENGTH }, maxItems: TECHNICAL_PLAN_OUTLINE_NODES_MAX },
    },
    required: ['keywords'],
    additionalProperties: false,
  },
  maxArgumentBytes: AGENT_TOOL_REQUEST_ARGS_MAX_BYTES,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const searchSectionsTool = createAgentLongTool(SEARCH_SECTIONS_TOOL_OPTIONS);

/** repair-sections：参数为空对象（与桌面版相同），任务在任务文件中。 */
export const REPAIR_SECTIONS_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: REPAIR_SECTIONS_TOOL,
  argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxArgumentBytes: 1024,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const repairSectionsTool = createAgentLongTool(REPAIR_SECTIONS_TOOL_OPTIONS);

/** complete-consistency-round：参数与桌面版相同（summary、remaining_issues 必填，manually_checked_section_ids 可选），封闭且另有上限。 */
export const COMPLETE_CONSISTENCY_ROUND_TOOL_OPTIONS: AgentLongToolOptions = Object.freeze({
  name: COMPLETE_CONSISTENCY_ROUND_TOOL,
  argumentsSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', maxLength: CONSISTENCY_SUMMARY_MAX_LENGTH },
      remaining_issues: { type: 'array', items: { type: 'string', maxLength: CONSISTENCY_REMAINING_ISSUE_MAX_LENGTH }, maxItems: CONSISTENCY_REMAINING_ISSUES_MAX },
      manually_checked_section_ids: { type: 'array', items: { type: 'string', maxLength: SECTION_ID_MAX_LENGTH }, maxItems: TECHNICAL_PLAN_OUTLINE_NODES_MAX },
    },
    required: ['summary', 'remaining_issues'],
    additionalProperties: false,
  },
  maxArgumentBytes: AGENT_TOOL_REQUEST_ARGS_MAX_BYTES,
  maxCallsPerJob: 2_000,
  maxCallsPerMinute: 20,
});
export const completeConsistencyRoundTool = createAgentLongTool(COMPLETE_CONSISTENCY_ROUND_TOOL_OPTIONS);

// ---- 共用 ----

/** 审计范围的输入（8.10f4 取服务端生成的材料，与台账提取相同）。 */
export interface ConsistencyScopeMaterials {
  readonly targets: readonly ContentWritingTarget[];
  /** 已完成的其他小节（正文编排决策.json 的 completed_sections）。 */
  readonly completedSections: readonly ContentWritingTarget[];
  /** 完整目录（正文完整目录.json）。 */
  readonly outline: readonly ConsistencyOutlineItem[];
}

/** 一致性审计的状态（8.10f4：取当前状态与保存）。 */
export interface ConsistencyStateAccess {
  get(): ConsistencyState | null;
  /** 保存新的状态（见文件头差异第 8 项）。 */
  save(state: ConsistencyState): void | Promise<void>;
}

function requireRunning(consistency: ConsistencyStateAccess): ConsistencyState {
  const state = consistency.get();
  if (!state || state.status !== 'running') throw new AgentToolRequestRejection(CONSISTENCY_NOT_RUNNING_MESSAGE);
  return state;
}

/** 审计范围（与桌面版 auditScope 相同）：已完成小节中文件存在的才是参考小节，经 run.readFiles 确认（不读内容）。 */
export async function readConsistencyScope(run: Pick<AgentRun, 'readFiles'>, materials: ConsistencyScopeMaterials): Promise<ConsistencyAuditScope> {
  const files = [...new Set(materials.completedSections.map((section) => section.file))];
  const existingFiles = new Set<string>();
  for (let index = 0; index < files.length; index += AGENT_READ_MAX_FILES) {
    const read = await run.readFiles(files.slice(index, index + AGENT_READ_MAX_FILES), { maxFileBytes: 0, maxTotalBytes: 0 });
    for (const path of read.keys()) existingFiles.add(path);
  }
  return consistencyAuditScope({ targets: materials.targets, completedSections: materials.completedSections, outline: materials.outline, existingFiles });
}

/** 读出若干小节的当前 HTML：不存在时交回 Agent（action 为“检索”“修复”），过大时由 readSectionHtml 交回。 */
async function readSections(run: Pick<AgentRun, 'readFiles'>, sections: readonly { readonly file: string }[], action: string): Promise<Map<string, string>> {
  const files = await readSectionHtml(run, sections.map((section) => section.file));
  const html = new Map<string, string>();
  for (const [file, content] of files) {
    if (content === null) throw new AgentToolRequestRejection(`${file} 不存在，无法进行一致性${action}`);
    html.set(file, content);
  }
  return html;
}

// ---- search-sections ----

const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** 检索结果超过上限时从末尾去掉命中（见文件头差异第 5 项）。 */
export function boundSearchResult(
  result: { total: number; truncated: boolean; matches: ConsistencySearchMatch[] },
  maxBytes = CONSISTENCY_SEARCH_RESULT_MAX_BYTES,
): { total: number; truncated: boolean; matches: ConsistencySearchMatch[] } {
  if (byteLength(result) <= maxBytes) return result;
  const matches = [...result.matches];
  while (matches.length && byteLength({ ...result, truncated: true, matches }) > maxBytes) matches.pop();
  return { ...result, truncated: true, matches };
}

export interface SearchSectionsOptions {
  readonly run: Pick<AgentRun, 'readFiles'>;
  readonly materials: ConsistencyScopeMaterials;
}

/** search-sections 的执行函数（8.10f4 经阶段提示词的 longTools 给出）。 */
export function createSearchSectionsExecutor(options: SearchSectionsOptions): AgentLongToolExecutor {
  const { run, materials } = options;
  return async (request) => {
    const params = request.args as { keywords: string[]; section_ids?: string[] };
    const scope = await readConsistencyScope(run, materials);
    const sections = searchScopeSections(scope.sections, params.section_ids);
    const html = await readSections(run, sections, '检索');
    return boundSearchResult(searchConsistencySections(sections.map((section) => ({ section, html: html.get(section.file)! })), params));
  };
}

// ---- repair-sections ----

const ajv = new Ajv({ allErrors: true, strict: true });
const validateRepairTask = ajv.compile(CONTENT_TASK_FILE_SCHEMAS.repair);

/** 解析任务文件（与桌面版 readTaskFile 相同的说明；见文件头差异第 3 项）。content 为文件内容，不存在时为 null。 */
export function parseConsistencyRepairTask(content: string | null): ConsistencyRepairTask {
  const file = CONSISTENCY_REPAIR_TASK_FILE;
  if (content === null) throw new AgentToolRequestRejection(`请先将任务写入 ${file}，再调用本工具提交`);
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^﻿/, ''));
  } catch {
    throw new AgentToolRequestRejection(`${file} 不是有效 JSON，请修正后再次提交`);
  }
  if (!validateRepairTask(value)) throw new AgentToolRequestRejection(`${file} 格式错误：${ajv.errorsText(validateRepairTask.errors, { dataVar: file })}`);
  const task = value as unknown as ConsistencyRepairTask;
  if (task.sections.length > TECHNICAL_PLAN_OUTLINE_NODES_MAX) throw new AgentToolRequestRejection(`${file} 格式错误：sections 至多 ${TECHNICAL_PLAN_OUTLINE_NODES_MAX} 项`);
  if (task.sections.some((item) => Array.from(item.section_id.trim()).length > SECTION_ID_MAX_LENGTH)) {
    throw new AgentToolRequestRejection(`${file} 格式错误：section_id 至多 ${SECTION_ID_MAX_LENGTH} 个字符，请从台账“小节目录”原样复制小节 ID`);
  }
  return task;
}

async function readRepairTask(run: Pick<AgentRun, 'readFiles'>): Promise<ConsistencyRepairTask> {
  const file = (await run.readFiles([CONSISTENCY_REPAIR_TASK_FILE], { maxFileBytes: CONSISTENCY_REPAIR_TASK_MAX_BYTES, maxTotalBytes: CONSISTENCY_REPAIR_TASK_MAX_BYTES })).get(
    CONSISTENCY_REPAIR_TASK_FILE,
  );
  if (file && file.data === null) throw new AgentToolRequestRejection(`${CONSISTENCY_REPAIR_TASK_FILE} 过大，请精简修复要求后再次提交`);
  return parseConsistencyRepairTask(file ? file.data!.toString('utf8') : null);
}

type RepairList = { readonly results?: readonly ConsistencyRepairResult[] };

/** 上次的程序清单（见文件头差异第 4 项）：不可用时为 null。 */
export function parseConsistencyRepairList(content: Buffer | null): RepairList | null {
  if (content === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(content.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const results = (value as { results?: unknown }).results;
  if (results === undefined) return {};
  const valid =
    Array.isArray(results) &&
    results.every((item) => typeof item === 'object' && item !== null && !Array.isArray(item) && typeof (item as { section_id?: unknown }).section_id === 'string' && typeof (item as { status?: unknown }).status === 'string');
  return valid ? { results: results as ConsistencyRepairResult[] } : null;
}

/** 合并后的程序清单的内容（超过上限时只写本批；仍超过时不带改动，见文件头差异第 4 项）。 */
export function consistencyRepairListContent(previous: RepairList | null, batch: readonly ConsistencyRepairResult[], maxBytes = CONSISTENCY_REPAIR_LIST_MAX_BYTES): Buffer {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2), 'utf8');
  const merged = encode(mergeConsistencyRepairResults(previous, batch));
  if (merged.length <= maxBytes) return merged;
  const own = encode(mergeConsistencyRepairResults(null, batch));
  if (own.length <= maxBytes) return own;
  return encode(mergeConsistencyRepairResults(null, batch.map(({ changes: _changes, issues: _issues, ...rest }) => rest as ConsistencyRepairResult)));
}

export interface RepairSectionsOptions {
  readonly run: Pick<AgentRun, 'readFiles' | 'writeFiles' | 'removeFiles' | 'childPrompt'>;
  /** 服务端生成的材料：审计范围的输入、受限 HTML 生成规范与事实处理要求（不读工作区的副本）。 */
  readonly materials: ConsistencyScopeMaterials & {
    readonly rules: string;
    /** 正文编排决策.json 的 global_facts_requirements。 */
    readonly factsRequirements: string;
  };
  /** 本任务的编辑状态（与 fix-submission-issues 共用，createContentSectionEditActivity）。 */
  readonly activity: ContentSectionEditActivity;
  readonly consistency: ConsistencyStateAccess;
}

/** repair-sections 的执行函数（8.10f4 经阶段提示词的 longTools 给出）。 */
export function createRepairSectionsExecutor(options: RepairSectionsOptions): AgentLongToolExecutor {
  const { run, materials, activity, consistency } = options;
  return async ({ signal }) => {
    requireRunning(consistency);
    const task = await readRepairTask(run);
    // 参考小节只读；ID 错误、参考小节、编辑中和缺少要求的项逐项返回，不拖累同批其他小节（planConsistencyRepair）。
    const scope = await readConsistencyScope(run, materials);
    const plan = planConsistencyRepair({ task, targets: scope.targets, references: scope.references, editing: activity.editing });
    const targets = new Map(scope.targets.map((section) => [section.id, section]));
    const ids = plan.jobs.map((job) => job.section_id);
    const beforeByFile = await readSections(run, ids.map((id) => targets.get(id)!), '修复');
    const before = new Map(ids.map((id) => [id, beforeByFile.get(targets.get(id)!.file)!]));
    // 子会话没有 expectedImages：图片块与派发前的当前文件比对（桌面版 captureImages，#138 登记）。
    const records = captureContentImageRecords(beforeByFile);
    // 先登记待完成项，取消或中断恢复后仍需处理；基于最新状态，只增删本批小节。
    await consistency.save(registerConsistencyRepair(requireRunning(consistency), ids));
    const { results: edited, restored } = plan.jobs.length
      ? await editContentSections({
          run,
          jobs: plan.jobs,
          targets,
          activity,
          factsRequirements: materials.factsRequirements,
          rules: materials.rules,
          title: CONSISTENCY_REPAIR_TITLE,
          instructions: plan.instructions,
          preloadInput: true,
          inspect: async (section) => {
            const { files, existingImages } = await readContentSectionFiles(run, [section]);
            return { issues: inspectContentSection(section, files.get(section.file), existingImages, records[section.file] ?? null).issues };
          },
          signal,
        })
      : { results: [], restored: [] };
    const succeeded = edited.filter((item) => item.status === 'success').map((item) => item.section_id);
    // 已修复小节随持久状态保存，暂停、失败或重启后仍可知道本轮修复进度。
    const latest = consistency.get();
    if (!latest) throw new TypeError('一致性审计状态不可用');
    await consistency.save(settleConsistencyRepair(latest, succeeded));
    const afterByFile = await readSectionHtml(run, succeeded.map((id) => targets.get(id)!.file));
    const after = new Map(succeeded.map((id) => [id, afterByFile.get(targets.get(id)!.file) ?? '']));
    const results = consistencyRepairResults({ order: plan.order, edited: edited.map((item) => ({ ...item })), skipped: plan.skipped, before, after });
    // 改动对比随修复小节数增长，按小节累积写入程序清单；模型只接收本批统计和未成功项。
    const list = (await run.readFiles([CONSISTENCY_REPAIR_LIST_FILE], { maxFileBytes: CONSISTENCY_REPAIR_LIST_MAX_BYTES, maxTotalBytes: CONSISTENCY_REPAIR_LIST_MAX_BYTES })).get(
      CONSISTENCY_REPAIR_LIST_FILE,
    );
    await run.writeFiles([{ path: CONSISTENCY_REPAIR_LIST_FILE, data: consistencyRepairListContent(parseConsistencyRepairList(list?.data ?? null), results) }]);
    return boundSubmissionFixResponse(consistencyRepairResponse(results, restored));
  };
}

// ---- complete-consistency-round ----

export interface CompleteConsistencyRoundOptions {
  /** 本任务的编辑状态（判断并发批次是否都已结束，见文件头差异第 7 项）。 */
  readonly activity: ContentSectionEditActivity;
  readonly consistency: ConsistencyStateAccess;
}

/** complete-consistency-round 的执行函数（8.10f4 经阶段提示词的 longTools 给出）：只登记结论，统一提交检查接受后再结束审计。 */
export function createCompleteConsistencyRoundExecutor(options: CompleteConsistencyRoundOptions): AgentLongToolExecutor {
  const { activity, consistency } = options;
  return async (request) => {
    const state = requireRunning(consistency);
    if (activity.editing.size || activity.running.size) throw new AgentToolRequestRejection(CONSISTENCY_PENDING_MESSAGE);
    const args = request.args as { summary: string; remaining_issues: string[]; manually_checked_section_ids?: string[] };
    const submission: ConsistencySubmission = {
      summary: args.summary,
      remaining_issues: [...args.remaining_issues],
      ...(args.manually_checked_section_ids !== undefined ? { manually_checked_section_ids: [...args.manually_checked_section_ids] } : {}),
    };
    await consistency.save(submitConsistencyRound(state, submission));
    return { submitted: true };
  };
}
