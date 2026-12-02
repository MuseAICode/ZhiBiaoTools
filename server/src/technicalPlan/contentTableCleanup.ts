// 去表格的纯逻辑（路线图第 8 步 8.10e3；docs/SERVER_DESIGN.md 第 7.61 节），取代桌面版 contentGenerationTableTools.cjs 中
// remove-section-tables 不读写文件、不调用模型的部分（及 contentGenerationAiBatch.cjs 中它用到的 topLevelNodes、spliceHtml、collectIds、
// uniqueId 与 contentGenerationAgent.cjs 的 collectTableSubmissionIssues），与桌面版逐项相同（测试按桌面版 cheerio 1.2.0 预先生成的
// 对照数据逐条核对，含完整执行的重放）：
// - 数据表格的查找（hasDataTables、scanTables）：图片表格（data-app-preset 为 imageText / threeImages / fourImages）属于配图布局，
//   不参与；顶层的数据表格逐表转换，单元格内含图片或不在顶层的数据表格不转换，记下原因；
// - 数值核对（numbersOf）：逐个文本节点取数值（全角数字与千分位先规范化），转换结果须包含原表的全部数值；
// - 转换请求与结果检查（tableConversionRequest）：system 与本表内容（文字与桌面版逐字相同），结果须是结构完整、顶层只有 p / ul / ol、
//   不含表格与图片的受限 HTML，缺少原表数值时追问一次（同一对话至多两次请求，与字数校正共用 requestWithFollowUp）；
// - 写回位置与新块 id（applyTableConversion）：按原表源码在当前 HTML 中定位、整块替换，其余内容逐字节不变；新块的 id 按原表 id
//   （没有时按小节编号）续编、不与本节已有 id 重复；
// - 持久状态（createTableCleanupState 与各次转换）与结果、阶段提示词、完成时的任务日志；
// - 提交校验的残留数据表格（collectTableSubmissionIssues）：未被接受保留表格的小节仍有数据表格时为 quality 问题。
//
// **材料取服务端的输入**（与字数校正相同）：本轮目标小节取服务端生成的写作材料，不读工作区中的 正文编排决策.json；各节 HTML 由
// 调用方经 run.readFiles 读出后传入。
//
// 本模块不调用模型、不读写数据库与工作区；工具的执行（模型调用、并发、计费、步骤键、写回工作区、长时调用）随 8.10e4，阶段接入任务
// 与提交校验随 8.10e5。进度报告（桌面版 onActivity）不移植，页面的分步进度随第 9 步。
import { createHash } from 'node:crypto';
import { parseFragment, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';
import type { ChatMessage } from '../ai/gateway.ts';
import { parseSection } from './contentImageProtection.ts';
import { extractAiSource, sharedPrefixMessages, type ContentWritingTarget } from './contentSectionWriting.ts';
import type { ContentSectionSummary } from './contentSubmission.ts';
import type { FollowUpEvaluation } from './contentWordAdjust.ts';
import { attribute, childrenOf, descendants, findHtmlStructureIssues, isElement } from './htmlStructure.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;

/** 与桌面版 TABLE_CLEANUP_TOOL 相同。 */
export const REMOVE_SECTION_TABLES_TOOL = 'remove-section-tables';
/** 去表格阶段主 Agent 只调用去表格工具（与桌面版 TABLE_CLEANUP_TOOLS 相同）。 */
export const TABLE_CLEANUP_TOOLS: readonly string[] = Object.freeze([REMOVE_SECTION_TABLES_TOOL, 'report-failure']);
export const REMOVE_SECTION_TABLES_TOOL_LABEL = '去除数据表格';
export const REMOVE_SECTION_TABLES_TOOL_DESCRIPTION =
  '仅在去表格阶段调用：程序找出本轮目标小节中的全部数据表格，逐表转换为段落或列表并核对数值后写回，图片表格保留；返回处理结果和保留表格的小节原因。本阶段只调用本工具，并在本次调用上设置 task_complete=true。';

/** 图片表格的版式（与桌面版 IMAGE_TABLE_PRESETS 相同）：属于配图布局，不参与数据表格清理。 */
export const IMAGE_TABLE_PRESETS: readonly string[] = Object.freeze(['imageText', 'threeImages', 'fourImages']);
const NUMBER_PATTERN = /\d+(?:\.\d+)?%?/g;
/** 表格前文供模型参考的长度上限（与桌面版相同，取末尾）。 */
const PRECEDING_CHARS = 300;
/** 转换后写回时原表已不在当前 HTML 中（与桌面版的说明相同）。 */
export const TABLE_CHANGED_MESSAGE = '原表格在转换期间已变化，未写回';

const isDataTable = (node: Element): boolean => !IMAGE_TABLE_PRESETS.includes(attribute(node, 'data-app-preset') as string);

// ---- 数据表格的查找 ----

/** 是否含数据表格（进入 <template> 的内容，与桌面版 hasDataTables 相同）。 */
export function hasDataTables(html: string): boolean {
  return descendants(parseSection(html)).some((node) => node.tagName === 'table' && isDataTable(node));
}

// 逐个文本节点取文字（与桌面版 textNodes 相同）：cheerio 的 text() 会把相邻单元格、列表项、段落及上下标直接拼接，如 10、20 变成 1020。
function textNodes(nodes: readonly (ChildNode | ParentNode)[]): string[] {
  const texts: string[] = [];
  const visit = (node: ChildNode | ParentNode) => {
    if (node.nodeName === '#text') texts.push((node as TextNode).value);
    else if (isElement(node) || node.nodeName === '#document-fragment') for (const child of childrenOf(node as ParentNode)) visit(child);
  };
  nodes.forEach(visit);
  return texts;
}

/** 全角数字、全角小数点与百分号换成半角，去掉千分位（与桌面版 normalizeNumbers 相同）。 */
function normalizeNumbers(text: string): string {
  return text.replace(/[０-９．％]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
}

/** 原表与转换结果使用同一口径：逐个文本节点提取数值后合并去重，按首次出现的顺序（与桌面版 numbersOf 相同）。 */
export function numbersOf(html: string): string[] {
  return [...new Set(textNodes(parseSection(html).childNodes).flatMap((text) => normalizeNumbers(text).match(NUMBER_PATTERN) ?? []))];
}

// 供模型参考的上下文文字，节点之间用空格分隔，避免文字粘连。
const readableText = (node: Element): string => textNodes([node]).join(' ').replace(/\s+/g, ' ').trim();

interface TopLevelElement {
  readonly node: Element;
  readonly start: number;
  readonly end: number;
}

/**
 * 顶层元素及其源码偏移（与桌面版 topLevelNodes 中的元素相同：cheerio 按 parse5 解析原文，偏移对应原文，按位置拼接时不重新序列化）。
 * 桌面版同时给出 app:block 分隔注释，去表格只用元素。
 */
function topLevelElements(html: string): TopLevelElement[] {
  const root = parseFragment(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
  return root.childNodes.flatMap((node) => {
    const location = node.sourceCodeLocation;
    if (!location || !isElement(node)) return [];
    return [{ node, start: location.startOffset, end: location.endOffset }];
  });
}

/** 本节要转换的一个顶层数据表格。 */
export interface ScannedTable {
  /** 原表的 id（没有时为空字符串）。 */
  readonly id: string;
  /** 原表在本节 HTML 中的源码（写回时按它定位）。 */
  readonly source: string;
  /** 表格前一个顶层元素的文字（末尾至多 300 字符，第一个元素时为空字符串）。 */
  readonly preceding: string;
}

export interface TableScan {
  readonly tables: ScannedTable[];
  /** 不能安全转换的原因（每个这样的表格一条）。 */
  readonly skipped: string[];
}

/** 本节要转换的顶层数据表格及不能安全转换的原因；含图片或不在顶层的数据表格不转换（与桌面版 scanTables 相同）。 */
export function scanTables(html: string): TableScan {
  const elements = topLevelElements(html);
  const tables: ScannedTable[] = [];
  const skipped: string[] = [];
  elements.forEach((item, index) => {
    if (item.node.tagName === 'table' && isDataTable(item.node)) {
      const source = html.slice(item.start, item.end);
      if (descendants(item.node).some((node) => node.tagName === 'figure' || node.tagName === 'img')) skipped.push('表格单元格内含图片');
      else tables.push({ id: attribute(item.node, 'id') || '', source, preceding: index > 0 ? readableText(elements[index - 1]!.node).slice(-PRECEDING_CHARS) : '' });
    } else if (descendants(item.node).some((node) => node.tagName === 'table' && isDataTable(node))) {
      skipped.push('表格不在顶层');
    }
  });
  return { tables, skipped };
}

/** 表格在状态中的键：小节 id + 原表 id，没有 id 时为原表源码 SHA-256 的前 16 位（与桌面版 tableKey 相同）。 */
export function tableKey(sectionId: string, table: Pick<ScannedTable, 'id' | 'source'>): string {
  return `${sectionId}:${table.id || createHash('sha256').update(table.source).digest('hex').slice(0, 16)}`;
}

// ---- 转换请求与结果检查 ----

/** 全轮相同的转换规则放在 system，便于并发请求复用前缀缓存（与桌面版 CONVERT_SYSTEM 逐字相同）。 */
export const TABLE_CONVERT_SYSTEM = `你负责把投标正文中的一个数据表格转换为受限 HTML 段落或列表，用于“不要表格”的成稿要求。
转换要求：写清原表各项数据与行、列表头的对应关系；保留表题含义、全部数值、单位、条件、备注及承诺，数值保持阿拉伯数字原样；只改变表达形式，不增删信息，不作无关改写。
格式要求：顶层只使用 p、ul、ol，可使用 strong、em、sup、sub 等行内标签；不使用表格、图片、标题、Markdown、代码围栏或 LaTeX；不需要写 id 和 <!-- app:block --> 分隔注释；除空元素外每个元素都写出结束标签。
只输出转换后的 HTML。`;

/** 转换结果不可用：说明交回模型修正（同一对话追问一次）。 */
export class TableConversionOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TableConversionOutputError';
  }
}

/** 校验转换结果并给出可直接拼回的顶层块；结构不符或缺少原表数值时说明原因（与桌面版 parseConversion 相同）。 */
function parseConversion(reply: string, numbers: readonly string[]): FollowUpEvaluation<string[]> {
  const source = extractAiSource(reply, 'html').trim();
  const issues = findHtmlStructureIssues(source);
  if (issues.length) throw new TableConversionOutputError(`HTML 结构不完整：${issues.slice(0, 3).join('；')}`);
  const root = parseSection(source);
  const elements = root.childNodes.filter(isElement);
  if (!elements.length) throw new TableConversionOutputError('没有输出段落或列表');
  if (elements.some((element) => !['p', 'ul', 'ol'].includes(element.tagName))) throw new TableConversionOutputError('顶层只能使用 p、ul 或 ol');
  if (descendants(root).some((node) => node.tagName === 'table' || node.tagName === 'figure' || node.tagName === 'img')) {
    throw new TableConversionOutputError('转换结果不能包含表格或图片');
  }
  if (root.childNodes.some((node) => node.nodeName === '#text' && (node as TextNode).value.trim())) throw new TableConversionOutputError('段落和列表之外不能有文字');
  const present = new Set(numbersOf(source));
  const missing = numbers.filter((value) => !present.has(value));
  if (missing.length) {
    return {
      feedback: `转换结果缺少原表中的数值：${missing.join('、')}。请保留原表全部数值、单位和条件，重新输出完整转换结果。`,
      reason: `转换后缺少原表数值 ${missing.join('、')}`,
    };
  }
  return { accept: true, value: elements.map((element) => serializeOuter(element)) };
}

export interface TableConversionRequest {
  readonly logTitle: string;
  readonly messages: ChatMessage[];
  /** 检查一次回复；不可用时抛出（说明交回模型，见 requestWithFollowUp）。通过时为转换后的顶层块。 */
  evaluate(reply: string): FollowUpEvaluation<string[]>;
}

/** 一个表格的转换请求与结果检查（与桌面版 removeDataTables 中每个表格的部分相同；没有公共材料，不预热）。 */
export function tableConversionRequest(section: Pick<ContentWritingTarget, 'number' | 'title'>, table: ScannedTable): TableConversionRequest {
  const numbers = numbersOf(table.source);
  return {
    logTitle: `去表格-${section.number}-${section.title}`,
    messages: sharedPrefixMessages(TABLE_CONVERT_SYSTEM, '', `本节：${section.number} ${section.title}\n表格前文：${table.preceding || '无'}\n\n待转换的表格：\n${table.source}`),
    evaluate: (reply) => parseConversion(reply, numbers),
  };
}

// ---- 写回 ----

/** 转换期间原表已变化（写回时按原表源码找不到），本表失败、不写回。 */
export class TableChangedError extends Error {
  constructor() {
    super(TABLE_CHANGED_MESSAGE);
    this.name = 'TableChangedError';
  }
}

/** 本节已有的元素 id（进入 <template> 的内容，与桌面版 collectIds 相同）。 */
function collectIds(root: ParentNode): Set<string> {
  return new Set(descendants(root).flatMap((node) => {
    const id = attribute(node, 'id');
    return id === undefined ? [] : [id];
  }));
}

/** 不与本节已有 id 重复的新 id，长度符合受限 HTML 要求（与桌面版 uniqueId 相同）。 */
function uniqueId(base: string, used: Set<string>): string {
  const prefix = /^[A-Za-z]/.test(base) ? base.slice(0, 56) : `b_${base}`.slice(0, 56);
  let id = prefix;
  for (let index = 2; used.has(id); index += 1) id = `${prefix}_${index}`;
  used.add(id);
  return id;
}

// 与 cheerio 的 $(block).attr('id', id) 再 $.html(...) 相同：按片段重新解析该块，为其中的顶层元素设置 id 后序列化。
function withId(block: string, id: string): string {
  return parseSection(block).childNodes.map((node) => {
    if (isElement(node)) {
      const existing = node.attrs.find((attr) => attr.name === 'id');
      if (existing) existing.value = id;
      else node.attrs.push({ name: 'id', value: id });
    }
    return serializeOuter(node);
  }).join('');
}

/**
 * 转换结果写回本节（与桌面版写回的部分相同）：按原表源码在当前 HTML（写回前重读，同节其他表格可能已先写回）中定位、整块替换，
 * 其余内容逐字节不变；新块之间用 app:block 分隔，id 按原表 id（没有时按小节编号）续编为 `<基础>_c<n>`，不与本节已有 id 重复。
 * 找不到原表时抛出 TableChangedError。
 */
export function applyTableConversion(input: {
  readonly html: string;
  readonly section: Pick<ContentWritingTarget, 'number'>;
  readonly table: ScannedTable;
  readonly blocks: readonly string[];
}): string {
  const { html, section, table, blocks } = input;
  const start = html.indexOf(table.source);
  if (start < 0) throw new TableChangedError();
  const used = collectIds(parseSection(html));
  const base = table.id || `${section.number.replace(/\W+/g, '_')}_tbl`;
  const text = blocks.map((block, index) => withId(block, uniqueId(`${base}_c${index + 1}`, used))).join('\n\n<!-- app:block -->\n');
  return html.slice(0, start) + text + html.slice(start + table.source.length);
}

// ---- 持久状态 ----

export interface TableCleanupFailure {
  readonly section_id: string;
  readonly reason: string;
  /** 服务端请求失败（桌面版 isAiRequestError）：继续时重试；结果不可用的不再重试。 */
  readonly retry: boolean;
}

export interface TableCleanupRemaining {
  readonly section_id: string;
  readonly number: string;
  readonly title: string;
  readonly reason: string;
}

/**
 * 去表格的持久状态（与桌面版相同，随任务的 checkpoint 保存）：section_ids 为有数据表格（含不能转换的）的小节，跨次调用汇总；
 * failures 按表格键记录失败；本轮结束按文件复查，completed_section_ids / remaining 为复查结果，submission 为 {} 表示已复查、待提交。
 */
export interface TableCleanupState {
  readonly status: 'running' | 'completed';
  readonly section_ids: readonly string[];
  readonly completed_section_ids: readonly string[];
  readonly remaining_section_ids: readonly string[];
  readonly remaining: readonly TableCleanupRemaining[];
  readonly failures: Readonly<Record<string, TableCleanupFailure>>;
  readonly submission: Readonly<Record<string, never>> | null;
}

/** 进入去表格时的状态（与桌面版进入 table-cleaning 时保存的相同）。 */
export function createTableCleanupState(): TableCleanupState {
  return { status: 'running', section_ids: [], completed_section_ids: [], remaining_section_ids: [], remaining: [], failures: {}, submission: null };
}

// checkpoint 是本任务自己写的，但按不可信数据校验形状（与其他阶段状态的解析相同），不合格时为程序错误。
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

function checkFailure(value: unknown): value is TableCleanupFailure {
  return isRecord(value) && isText(value.section_id) && isText(value.reason) && typeof value.retry === 'boolean';
}
function checkRemaining(value: unknown): value is TableCleanupRemaining {
  return isRecord(value) && isText(value.section_id) && isText(value.number) && isText(value.title) && isText(value.reason);
}

/** checkpoint 中的去表格状态（null 表示没有进入去表格）。 */
export function parseTableCleanupState(raw: unknown): TableCleanupState | null {
  if (raw === undefined || raw === null) return null;
  const valid =
    isRecord(raw) &&
    (raw.status === 'running' || raw.status === 'completed') &&
    isTextList(raw.section_ids) &&
    isTextList(raw.completed_section_ids) &&
    isTextList(raw.remaining_section_ids) &&
    Array.isArray(raw.remaining) &&
    raw.remaining.every(checkRemaining) &&
    isRecord(raw.failures) &&
    Object.values(raw.failures).every(checkFailure) &&
    (raw.submission === null || (isRecord(raw.submission) && Object.keys(raw.submission).length === 0));
  if (!valid) throw new TypeError('去表格状态不合法');
  return raw as unknown as TableCleanupState;
}

/** 一个要转换的表格。 */
export interface TableJob {
  readonly section: ContentWritingTarget;
  readonly table: ScannedTable;
  readonly key: string;
}

const sectionHtml = (sections: ReadonlyMap<string, string>, section: ContentWritingTarget): string => {
  const html = sections.get(section.file);
  // 文件不存在或过大由调用方在调用前处理（8.10e4），这里缺少是程序错误。
  if (html === undefined) throw new TypeError(`缺少小节 ${section.file} 的 HTML`);
  return html;
};

/**
 * 一次调用的开始（与桌面版 removeDataTables 的开头相同）：清除服务端请求失败的记录（继续时重试；结果不可用的不再重试），扫描全部
 * 目标小节，有数据表格的小节并入 section_ids；要转换的表格为扫描到的、且没有失败记录的。已转换的表格不在当前文件中，自然跳过。
 * sections 为小节文件 → 当前 HTML。
 */
export function startTableCleanup(
  state: TableCleanupState,
  targets: readonly ContentWritingTarget[],
  sections: ReadonlyMap<string, string>,
): { state: TableCleanupState; scans: Map<string, TableScan>; jobs: TableJob[] } {
  const failures = Object.fromEntries(Object.entries(state.failures).filter(([, failure]) => !failure.retry));
  const scans = new Map(targets.map((section) => [section.id, scanTables(sectionHtml(sections, section))]));
  const sectionIds = targets.filter((section) => scans.get(section.id)!.tables.length || scans.get(section.id)!.skipped.length).map((section) => section.id);
  const next: TableCleanupState = { ...state, section_ids: [...new Set([...state.section_ids, ...sectionIds])], failures };
  const jobs = targets.flatMap((section) => scans.get(section.id)!.tables
    .map((table) => ({ section, table, key: tableKey(section.id, table) }))
    .filter((job) => !next.failures[job.key]));
  return { state: next, scans, jobs };
}

/** 一个表格转换失败（已保留原表）：原因记入失败记录，retry 为服务端请求失败（继续时重试）。 */
export function recordTableFailure(state: TableCleanupState, job: TableJob, error: { readonly message: string; readonly retry: boolean }): TableCleanupState {
  return { ...state, failures: { ...state.failures, [job.key]: { section_id: job.section.id, reason: error.message, retry: error.retry } } };
}

/**
 * 各节的完成（与桌面版 settle 相同）：一节的表格全部处理完时，全部转换成功、且没有不能转换的表格的小节计入 completed_section_ids。
 * 本轮结束的复查（finishTableCleanup）按文件重新给出，这里只是本轮执行中的进度。
 */
export function createTableSettlement(jobs: readonly TableJob[], scans: ReadonlyMap<string, TableScan>): (state: TableCleanupState, job: TableJob, ok: boolean) => TableCleanupState {
  const pending = new Map<string, number>();
  for (const job of jobs) pending.set(job.section.id, (pending.get(job.section.id) ?? 0) + 1);
  const failed = new Set<string>();
  return (state, job, ok) => {
    if (!ok) failed.add(job.section.id);
    const left = pending.get(job.section.id)! - 1;
    pending.set(job.section.id, left);
    if (left || failed.has(job.section.id) || scans.get(job.section.id)!.skipped.length > 0) return state;
    return { ...state, completed_section_ids: [...new Set([...state.completed_section_ids, job.section.id])] };
  };
}

/**
 * 本轮结束按文件复查（与桌面版 removeDataTables 的结尾相同）：section_ids 中没有数据表格的小节完成，仍有的连同原因记为遗留
 * （不能转换的原因、失败原因，没有失败记录的为“转换未完成”，去重后用“；”连接）；submission 置为 {}。
 */
export function finishTableCleanup(state: TableCleanupState, targets: readonly ContentWritingTarget[], sections: ReadonlyMap<string, string>): TableCleanupState {
  const remaining: TableCleanupRemaining[] = [];
  const completed: string[] = [];
  for (const section of targets.filter((item) => state.section_ids.includes(item.id))) {
    const { tables, skipped } = scanTables(sectionHtml(sections, section));
    if (!tables.length && !skipped.length) {
      completed.push(section.id);
      continue;
    }
    const reasons = [...skipped, ...tables.map((table) => state.failures[tableKey(section.id, table)]?.reason || '转换未完成')];
    remaining.push({ section_id: section.id, number: section.number, title: section.title, reason: [...new Set(reasons)].join('；') });
  }
  return { ...state, completed_section_ids: completed, remaining, remaining_section_ids: remaining.map((item) => item.section_id), submission: {} };
}

/** 提交通过后去表格完成（与桌面版相同：清除 submission，状态为 completed）。 */
export function completeTableCleanup(state: TableCleanupState): TableCleanupState {
  return { ...state, submission: null, status: 'completed' };
}

// ---- 提示词、结果与日志 ----

/** 阶段提示词只交代调用工具；查找、转换、核对和写回都由工具完成（与桌面版 buildTableCleanupPrompt 逐字相同）。 */
export function buildTableCleanupPrompt(state: Pick<TableCleanupState, 'status' | 'submission'>): string {
  if (state.submission || state.status === 'completed') {
    return `去表格已经完成。调用 ${REMOVE_SECTION_TABLES_TOOL} 读取结果，并在该调用上设置 task_complete=true；不要读取或修改正文，也不要调用其他工具。`;
  }
  return `一致性审计已结束，用户选择“不要表格”，现在执行去表格。调用 ${REMOVE_SECTION_TABLES_TOOL}，并在该调用上设置 task_complete=true。工具由程序找出本轮目标小节中的全部数据表格，逐表转换为段落或列表并核对数值，图片表格保留；不要读取或修改正文，也不要调用其他工具。工具返回后本阶段结束，程序随后进入格式检测。工具报错时按错误说明重新调用。`;
}

/** 工具结果：处理小节数和保留表格的小节原因（与桌面版 tableCleanupResult 相同）。 */
export function tableCleanupResult(state: TableCleanupState): { sections: number; converted: number; remaining: { number: string; title: string; reason: string }[] } {
  return {
    sections: state.section_ids.length,
    converted: state.completed_section_ids.length,
    remaining: state.remaining.map(({ number, title, reason }) => ({ number, title, reason })),
  };
}

/** 去表格完成时的任务日志（与桌面版 onTableCleanupProgress 在 completed 时写的相同）。 */
export function tableCleanupCompletedLog(state: TableCleanupState): string {
  return state.remaining.length
    ? `去表格结束：转换 ${state.completed_section_ids.length} 节，${state.remaining.length} 节保留表格——${state.remaining.map((item) => `${item.number} ${item.title}（${item.reason}）`).join('；')}。`
    : `去表格完成，已处理 ${state.completed_section_ids.length} 个小节，图片表格保留。`;
}

// ---- 提交校验的残留数据表格 ----

/** 一节的事实（与桌面版 inspectSectionArtifact 的 facts 相同；文件不存在时没有数据表格）。 */
export function contentSectionFacts(html: string | null): { has_data_tables: boolean } {
  return { has_data_tables: html !== null && hasDataTables(html) };
}

export const CONTENT_TABLE_ISSUE_MESSAGE = '仍有数据表格，需要转换为段落或列表并保留全部信息';

export interface ContentTableIssue extends ContentSectionSummary {
  readonly type: 'table';
  readonly severity: 'quality';
  readonly message: string;
  readonly fixable: true;
}

/** 按当前阶段规则报告残留表格，已接受保留表格的小节只豁免这一项质量要求（与桌面版 collectTableSubmissionIssues 相同）。 */
export function collectTableSubmissionIssues(
  inspections: readonly { readonly section: ContentSectionSummary; readonly facts: { readonly has_data_tables: boolean } }[],
  acceptedSectionIds: readonly string[] = [],
): ContentTableIssue[] {
  const accepted = new Set(acceptedSectionIds);
  return inspections
    .filter((item) => item.facts.has_data_tables && !accepted.has(item.section.section_id))
    .map((item) => ({ ...item.section, type: 'table', severity: 'quality', message: CONTENT_TABLE_ISSUE_MESSAGE, fixable: true }));
}
