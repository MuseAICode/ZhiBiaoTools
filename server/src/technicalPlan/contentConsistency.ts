// 全文一致性审计的纯逻辑（路线图第 8 步 8.10f1；docs/SERVER_DESIGN.md 第 7.65 节），取代桌面版 contentGenerationConsistencyTools.cjs 中
// 不读写文件、不调用模型的部分（及 contentGenerationAgent.cjs 中审计状态的建立与结束、contentGenerationTask.cjs 中审计完成时的任务日志），
// 与桌面版逐项相同（测试按桌面版 cheerio 1.2.0 预先生成的对照数据逐条核对，含台账提取与各工具执行的重放）：
// - 审计范围（consistencyAuditScope）：本轮目标需核对和修复；新增小节时，已完成且文件存在的其他小节只作只读参考，按完整目录顺序排列；
// - 审计用的段落（auditBlocks、sectionAuditText、blockChanges）：按顶层元素拆块，去掉标签、注释与图片提示词，保留段落 id、图注与表格数据，
//   上下标与换行按原意转成可读符号；修复前后按段落比对改动；
// - 事实台账（reuseConsistencyLedger、recordLedgerSuccess / recordLedgerFailure、buildLedgerMarkdown）：按正文哈希复用未变化小节的
//   核对结果，逐节记下问题与事实或失败原因，台账文件按类别与主体排列；
// - 单小节核对的请求与结果整理（consistencyExtractionRequest）：system 与全局事实公共段、本节正文（程序分配的段落编号），返回的段落编号
//   换回真实 id，问题类型与事实类别按固定清单校验；
// - 主 Agent 的阶段提示词（buildConsistencyPrompt）、持久状态（createConsistencyState 与各次转换）、完成时的任务日志；
// - 业务工具的纯逻辑：search-sections 的检索（searchConsistencySections）、recheck-sections 的范围与结果、repair-sections 的派发计划
//   （同节要求合并，ID 错误、参考小节、正在编辑与缺少要求的项逐项说明）与按小节累积的修复结果、complete-consistency-round 的结论；
// - 提交校验（collectConsistencySubmissionIssues）：修复尚未成功、尚无核对结果且未自行核对的小节为 quality 问题。
//
// **材料取服务端的输入**（与字数校正、去表格相同）：本轮目标与已完成小节取服务端生成的 正文编排决策.json，目录顺序取 正文完整目录.json，
// 不读工作区中可能被 Agent 改动的副本；各节 HTML、哪些已完成小节的文件存在、台账由调用方读出后传入。
//
// 本模块不调用模型、不读写数据库与工作区；台账提取的执行（模型调用、并发、计费、步骤键、写台账与受保护文件）与 recheck-sections 随 8.10f2，
// search-sections / repair-sections / complete-consistency-round 的执行随 8.10f3，阶段接入任务随 8.10f4。进度报告（桌面版 onActivity、
// onConsistencyProgress 的分步进度）不移植，页面的分步进度随第 9 步。
import { createHash } from 'node:crypto';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { ChatMessage } from '../ai/gateway.ts';
import { parseSection } from './contentImageProtection.ts';
import { compactResults, sharedPrefixMessages, type ContentWritingTarget } from './contentSectionWriting.ts';
import type { ContentSectionSummary } from './contentSubmission.ts';
import { SUBMISSION_FIX_TOOL, TASK_FILE_WRITING, taskFilePath } from './contentWriting.ts';
import { attribute, childrenOf, descendants, isElement } from './htmlStructure.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;

// ---- 常量 ----

export const SEARCH_SECTIONS_TOOL = 'search-sections';
export const RECHECK_SECTIONS_TOOL = 'recheck-sections';
export const REPAIR_SECTIONS_TOOL = 'repair-sections';
export const COMPLETE_CONSISTENCY_ROUND_TOOL = 'complete-consistency-round';
/** 一致性审计阶段的工具（与桌面版 CONSISTENCY_TOOLS 相同：原生工具、ask-user、四个审计工具、提交问题修复与 report-failure）。 */
export const CONSISTENCY_TOOLS: readonly string[] = Object.freeze([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'ask-user',
  SEARCH_SECTIONS_TOOL,
  RECHECK_SECTIONS_TOOL,
  REPAIR_SECTIONS_TOOL,
  COMPLETE_CONSISTENCY_ROUND_TOOL,
  SUBMISSION_FIX_TOOL,
  'report-failure',
]);
/** 程序写入的台账（与桌面版 LEDGER_JSON / LEDGER_FILE 相同），属受保护文件。 */
export const CONSISTENCY_LEDGER_JSON = '正文一致性事实台账.json';
export const CONSISTENCY_LEDGER_FILE = '正文一致性事实台账.md';
/** 核对口径或台账结构变化时递增，旧缓存整体失效（与桌面版 LEDGER_VERSION 相同）。 */
export const CONSISTENCY_LEDGER_VERSION = 2;
export const CONSISTENCY_ISSUE_TYPES: readonly string[] = Object.freeze(['与全局事实冲突', '小节内部矛盾']);
export const CONSISTENCY_FACT_CATEGORIES: readonly string[] = Object.freeze(['人数与数量', '日期与期限', '频次与时限', '地点与范围', '金额', '技术参数', '编号与名称', '责任归属', '其他']);
const SEARCH_LIMIT = 80;
const SNIPPET_LENGTH = 400;
/** repair-sections 按小节累积的修复结果（与桌面版 LIST_FILES.repair 相同）。 */
export const CONSISTENCY_REPAIR_LIST_FILE = '程序清单/一致性修复结果.json';
/** 一致性修复子会话的标题（桌面版 editContentSections 的 title）。 */
export const CONSISTENCY_REPAIR_TITLE = '一致性修复';
export const REPAIR_INSTRUCTIONS =
  '只修复主 Agent 指定的矛盾及本批统一修复规则涉及的内容，遵循其统一结论，只改与矛盾直接相关的数值或陈述，其他用词、称谓和表述保持原样，不检查或调整总字数。主 Agent 给出的段落 ID 只用于定位：问题文字不在该段时，在本节内按语义找到同一问题所在位置修改，不因段落 ID 不符而失败；指定问题在本节已不存在（例如已经修复）时不修改，简短说明后结束；本轮修改后提交真实结果，未完全消除的矛盾交由主 Agent 统一验收；只有无法继续执行的实际阻断才调用 report-failure。';
export const RULE_CHECK_INSTRUCTIONS = '本节无单独指定问题：按本批统一修复规则在本节全文按语义自查，发现相关表述即按规则修改；没有相关内容时不修改，直接简短回复“本节无需修改”结束。';

// ---- 审计范围 ----

/** 审计范围内的一节：本轮目标，或已完成的参考小节（reference 为 true，只读）。 */
export type ConsistencyAuditSection = ContentWritingTarget & { readonly reference?: true };

export interface ConsistencyAuditScope {
  readonly targets: readonly ContentWritingTarget[];
  readonly references: readonly ConsistencyAuditSection[];
  /** 目标与参考小节，按完整目录顺序（不在目录中的排在最后，原有先后不变）。 */
  readonly sections: readonly ConsistencyAuditSection[];
}

export interface ConsistencyOutlineItem {
  readonly id: string;
  readonly children?: readonly ConsistencyOutlineItem[];
}

/**
 * 审计范围（与桌面版 auditScope 相同）：本轮目标需核对和修复；已完成的其他小节（正文编排决策.json 的 completed_sections）中文件存在的
 * 只作只读参考。existingFiles 为调用方确认存在的小节文件。
 */
export function consistencyAuditScope(input: {
  readonly targets: readonly ContentWritingTarget[];
  readonly completedSections: readonly ContentWritingTarget[];
  readonly outline: readonly ConsistencyOutlineItem[];
  readonly existingFiles: ReadonlySet<string>;
}): ConsistencyAuditScope {
  const references: ConsistencyAuditSection[] = input.completedSections
    .filter((section) => input.existingFiles.has(section.file))
    .map((section) => ({ ...section, reference: true }));
  const order = new Map<string, number>();
  const visit = (items: readonly ConsistencyOutlineItem[]) => items.forEach((item) => {
    order.set(item.id, order.size);
    if (item.children) visit(item.children);
  });
  visit(input.outline);
  const sections = [...input.targets, ...references].sort((left, right) => (order.get(left.id) ?? Infinity) - (order.get(right.id) ?? Infinity));
  return { targets: input.targets, references, sections };
}

// ---- 审计用的段落 ----

export interface AuditBlock {
  /** 顶层元素的 id，没有时为 `第N块`（N 为第几个顶层元素）。 */
  readonly id: string;
  readonly text: string;
  /** 可引用的 id：本块 id 与块内各元素的 id。 */
  readonly ids: readonly string[];
}

// 与 domutils 的 textContent 相同：逐个文本节点拼接，不含注释（template 已先去掉）。
function textContent(node: ChildNode | ParentNode): string {
  if (node.nodeName === '#text') return (node as TextNode).value;
  if (isElement(node) || node.nodeName === '#document-fragment') return childrenOf(node as ParentNode).map(textContent).join('');
  return '';
}

function replaceNode(node: ChildNode, replacement: string | null): void {
  const parent = node.parentNode;
  if (!parent) return;
  const index = parent.childNodes.indexOf(node);
  if (index < 0) return;
  const nodes: ChildNode[] = replacement ? [{ nodeName: '#text', value: replacement, parentNode: parent } as TextNode] : [];
  parent.childNodes.splice(index, 1, ...nodes);
  node.parentNode = null;
}

const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();
const childElements = (node: ParentNode): Element[] => childrenOf(node).filter(isElement);

function figureText(node: Element): string {
  const captions = descendants(node).filter((item) => item.tagName === 'figcaption').map(textContent).join('');
  const image = descendants(node).find((item) => item.tagName === 'img');
  return `[图 ${attribute(node, 'id') || ''}：${collapse(captions) || (image && attribute(image, 'alt')) || '无图注'}]`;
}

// 与 cheerio 的 clone 后去掉 figure 再取文字相同：跳过 figure 子树。
function textWithoutFigures(node: ChildNode | ParentNode): string {
  if (isElement(node) && node.tagName === 'figure') return '';
  if (node.nodeName === '#text') return (node as TextNode).value;
  if (isElement(node) || node.nodeName === '#document-fragment') return childrenOf(node as ParentNode).map(textWithoutFigures).join('');
  return '';
}

function cellText(node: Element): string {
  const figures = descendants(node).filter((item) => item.tagName === 'figure').map(figureText);
  return [...figures, collapse(childrenOf(node).map(textWithoutFigures).join(''))].filter(Boolean).join(' ');
}

/**
 * 审计只看正文事实（与桌面版 auditBlocks 相同）：去掉 template（图片提示词），上下标写成 ^ / _（10<sup>3</sup> 为 10^3，非单个词时加括号），
 * 换行为空格；按顶层元素拆块：图片为 `[图 id：图注]`，表格为表题与逐行单元格（` | ` 分隔，单元格内的图片在前），列表逐项编号，其余取文字；
 * 没有文字的块不列出。
 */
export function auditBlocks(html: string): AuditBlock[] {
  const root = parseSection(html);
  for (const node of descendants(root).filter((item) => item.tagName === 'template')) replaceNode(node, null);
  for (const [tag, symbol] of [['sup', '^'], ['sub', '_']] as const) {
    for (const node of descendants(root).filter((item) => item.tagName === tag)) {
      const value = textContent(node).trim();
      replaceNode(node, !value ? null : /^-?[\p{L}\p{N}.]+$/u.test(value) ? `${symbol}${value}` : `${symbol}(${value})`);
    }
  }
  for (const node of descendants(root).filter((item) => item.tagName === 'br')) replaceNode(node, ' ');
  return childElements(root)
    .map((node, index) => {
      let body: string;
      if (node.tagName === 'figure') body = figureText(node);
      else if (node.tagName === 'table') {
        const caption = collapse(childElements(node).filter((item) => item.tagName === 'caption').map(textContent).join(''));
        const rows = descendants(node)
          .filter((item) => item.tagName === 'tr')
          .map((row) => childElements(row).filter((item) => item.tagName === 'th' || item.tagName === 'td').map(cellText).join(' | '));
        body = [caption && `表：${caption}`, ...rows].filter(Boolean).join('\n');
      } else if (node.tagName === 'ol' || node.tagName === 'ul') {
        body = childElements(node)
          .filter((item) => item.tagName === 'li')
          .map((item, itemIndex) => `${node.tagName === 'ol' ? `${itemIndex + 1}.` : '-'} ${collapse(textContent(item))}`)
          .join('\n');
      } else body = collapse(textContent(node));
      const id = attribute(node, 'id') || `第${index + 1}块`;
      const inner = descendants(node).flatMap((item) => {
        const value = attribute(item, 'id');
        return value === undefined ? [] : [value];
      });
      return { id, text: body, ids: [id, ...inner] };
    })
    .filter((block) => block.text);
}

/** 审计用的本节纯文本：每块一行 `[id] 文字`（与桌面版 sectionAuditText 相同）。 */
export function sectionAuditText(html: string): string {
  return auditBlocks(html).map((block) => `[${block.id}] ${block.text}`).join('\n');
}

export interface AuditBlockChange {
  readonly block_id: string;
  readonly before: string;
  readonly after: string;
}

/** 修复前后改动的段落（与桌面版 blockChanges 相同）：按修复后的顺序列出文字变化或新增的块，删去的块排在最后（after 为空）。 */
export function blockChanges(beforeHtml: string, afterHtml: string): AuditBlockChange[] {
  const before = new Map(auditBlocks(beforeHtml).map((block) => [block.id, block.text]));
  const after = auditBlocks(afterHtml);
  const changes = after
    .filter((block) => before.get(block.id) !== block.text)
    .map((block) => ({ block_id: block.id, before: before.get(block.id) ?? '', after: block.text }));
  const afterIds = new Set(after.map((block) => block.id));
  for (const [id, text] of before) if (!afterIds.has(id)) changes.push({ block_id: id, before: text, after: '' });
  return changes;
}

// ---- 事实台账 ----

/** 核对发现的问题（模型输出的其他字段原样保留，与桌面版相同）。 */
export interface ConsistencyIssue {
  readonly block_id: string;
  readonly type: string;
  readonly problem: string;
  readonly evidence: string;
  readonly suggestion: string;
  readonly [key: string]: unknown;
}

export interface ConsistencyFact {
  readonly block_id: string;
  readonly category: string;
  readonly subject: string;
  readonly value: string;
  readonly quote: string;
  readonly [key: string]: unknown;
}

export interface ConsistencyExtraction {
  readonly issues: readonly ConsistencyIssue[];
  readonly facts: readonly ConsistencyFact[];
}

export interface ConsistencyLedgerEntry extends ConsistencyExtraction {
  readonly version: number;
  /** 核对时本节 HTML 的 SHA-256。 */
  readonly hash: string;
  readonly reference?: true;
}

/** 台账（与桌面版 正文一致性事实台账.json 相同）：sections 为核对结果，failures 为核对失败的原因。 */
export interface ConsistencyLedger {
  readonly version: number;
  readonly sections: Readonly<Record<string, ConsistencyLedgerEntry>>;
  readonly failures: Readonly<Record<string, string>>;
}

/** 正文哈希（与桌面版 hashHtml 相同）。 */
export const consistencyHtmlHash = (html: string): string => createHash('sha256').update(html).digest('hex');

/** 台账文件的内容（与桌面版 writeLedgerJson 相同）。 */
export const consistencyLedgerJson = (ledger: ConsistencyLedger): string => JSON.stringify(ledger, null, 2);

/**
 * 开始核对时的台账（与桌面版 extractConsistencyLedger 的前半相同）：沿用同一版本、参考与否相符的已有结果；checkChanges 时还须本节正文
 * 与核对时相同（比对修复中续跑时不因修复改动重新核对）。参考小节的结果不能用于同一小节作为本轮目标时。失败原因不沿用。
 * pending 为要核对的小节；unchanged 为 true 时（比对修复中续跑且没有缺失的小节）沿用台账，不重写文件。
 * html 为小节文件 → 当前 HTML（只在 checkChanges 时读）。
 */
export function reuseConsistencyLedger(input: {
  readonly sections: readonly ConsistencyAuditSection[];
  readonly stored: ConsistencyLedger | null;
  readonly html: ReadonlyMap<string, string>;
  readonly checkChanges: boolean;
}): { ledger: ConsistencyLedger; pending: ConsistencyAuditSection[]; unchanged: boolean } {
  const kept: Record<string, ConsistencyLedgerEntry> = {};
  for (const section of input.sections) {
    const entry = input.stored?.sections[section.id];
    if (
      entry?.version === CONSISTENCY_LEDGER_VERSION &&
      (section.reference || !entry.reference) &&
      (!input.checkChanges || entry.hash === consistencyHtmlHash(sectionHtml(input.html, section)))
    ) {
      kept[section.id] = entry;
    }
  }
  const pending = input.sections.filter((section) => !kept[section.id]);
  return { ledger: { version: CONSISTENCY_LEDGER_VERSION, sections: kept, failures: {} }, pending, unchanged: !input.checkChanges && !pending.length };
}

const sectionHtml = (html: ReadonlyMap<string, string>, section: ContentWritingTarget): string => {
  const value = html.get(section.file);
  // 文件不存在或过大由调用方在调用前处理（8.10f2），这里缺少是程序错误。
  if (value === undefined) throw new TypeError(`缺少小节 ${section.file} 的 HTML`);
  return value;
};

/** 一节核对成功：写入结果，清除失败原因（与桌面版 checkLedgerSections 相同）。 */
export function recordLedgerSuccess(ledger: ConsistencyLedger, section: ConsistencyAuditSection, html: string, result: ConsistencyExtraction): ConsistencyLedger {
  const { [section.id]: _cleared, ...failures } = ledger.failures;
  const entry: ConsistencyLedgerEntry = { version: CONSISTENCY_LEDGER_VERSION, hash: consistencyHtmlHash(html), ...(section.reference ? { reference: true as const } : {}), ...result };
  return { ...ledger, sections: { ...ledger.sections, [section.id]: entry }, failures };
}

/** 一节核对失败（取消除外）：原因记入台账，交给主 Agent 重新核对或自行核对。 */
export function recordLedgerFailure(ledger: ConsistencyLedger, sectionId: string, message: string): ConsistencyLedger {
  return { ...ledger, failures: { ...ledger.failures, [sectionId]: message } };
}

// 台账是本任务自己写的，但按不可信数据校验形状（与其他阶段状态的解析相同），不合格时为程序错误。
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

function checkIssue(value: unknown): boolean {
  return isRecord(value) && isText(value.block_id) && isText(value.type) && isText(value.problem) && isText(value.evidence) && isText(value.suggestion);
}
function checkFact(value: unknown): boolean {
  return isRecord(value) && isText(value.block_id) && isText(value.category) && isText(value.subject) && isText(value.value) && isText(value.quote);
}
function checkEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.version === 'number' &&
    isText(value.hash) &&
    (value.reference === undefined || value.reference === true) &&
    Array.isArray(value.issues) &&
    value.issues.every(checkIssue) &&
    Array.isArray(value.facts) &&
    value.facts.every(checkFact)
  );
}

/** 已保存的台账（null 表示还没有）。 */
export function parseConsistencyLedger(raw: unknown): ConsistencyLedger | null {
  if (raw === undefined || raw === null) return null;
  const valid =
    isRecord(raw) &&
    typeof raw.version === 'number' &&
    isRecord(raw.sections) &&
    Object.values(raw.sections).every(checkEntry) &&
    isRecord(raw.failures) &&
    Object.values(raw.failures).every(isText);
  if (!valid) throw new TypeError('一致性台账不合法');
  return raw as unknown as ConsistencyLedger;
}

/**
 * 台账文件（与桌面版 buildLedgerMarkdown 逐字相同）：小节目录、核对失败的小节与原因、本轮目标的问题（目录顺序）、可核对事实（按类别，
 * 类别内按主体排列；参考小节只提供事实）。
 */
export function buildLedgerMarkdown(sections: readonly ConsistencyAuditSection[], ledger: ConsistencyLedger): string {
  const incremental = sections.some((section) => section.reference);
  const label = (section: ConsistencyAuditSection) => `${section.number} ${section.title}`;
  const tag = (section: ConsistencyAuditSection) => (!incremental ? '' : section.reference ? '[参考·只读] ' : '[本轮目标] ');
  const checked = sections.filter((section) => ledger.sections[section.id]);
  const failed = sections.filter((section) => !ledger.sections[section.id]);
  const issues = checked.filter((section) => !section.reference).flatMap((section) => ledger.sections[section.id]!.issues.map((issue) => ({ section, issue })));
  const facts = checked.flatMap((section) => ledger.sections[section.id]!.facts.map((fact) => ({ section, fact })));
  const factLines = CONSISTENCY_FACT_CATEGORIES.flatMap((category) => {
    const group = facts.filter(({ fact }) => fact.category === category).sort((left, right) => left.fact.subject.localeCompare(right.fact.subject, 'zh-Hans-CN'));
    return group.length
      ? [
          `### ${category}`,
          ...group.map(({ section, fact }) => `- ${fact.subject}：${fact.value} —— ${section.number}${section.reference ? '（参考）' : ''} [${fact.block_id || '未定位'}]${fact.quote ? `“${fact.quote}”` : ''}`),
          '',
        ]
      : [];
  });
  return [
    '# 正文一致性事实台账',
    `程序并发核对${incremental ? '本轮新增小节，并汇总已完成小节的事实作为只读参考' : '本轮各目标小节'}，只读。方括号内为原小节 HTML 中元素的 id；核实原文时使用 search-sections 或定点读取原小节文件。`,
    '',
    '## 小节目录',
    ...sections.map((section) => `- ${tag(section)}${label(section)}｜小节 ID：${section.id}｜文件：${section.file}`),
    '',
    ...(failed.length
      ? [
          `## 核对失败的小节（共 ${failed.length} 节，其问题和事实未列入本台账）`,
          '先调用 recheck-sections 重新核对（失败原因指向本节 HTML 时可先修正再核对）；仍失败时读取原小节文件自行核对问题和事实，提交结论时在 manually_checked_section_ids 中列出。',
          ...failed.map((section) => `- ${tag(section)}${label(section)}｜小节 ID：${section.id}｜文件：${section.file}｜原因：${ledger.failures[section.id] || '尚未核对'}`),
          '',
        ]
      : []),
    `## 一、${incremental ? '本轮目标' : ''}小节核对发现的问题（共 ${issues.length} 项）`,
    ...(issues.length
      ? issues.map(({ section, issue }, index) => `${index + 1}. [${label(section)}｜${section.id}｜${issue.block_id || '未定位'}] ${issue.type}：${issue.problem}；依据：${issue.evidence}；建议：${issue.suggestion}`)
      : ['无']),
    '',
    `## 二、可核对事实（共 ${facts.length} 条，按类别及主体排列${incremental ? '；标注“参考”的来自已完成小节，只读' : ''}）`,
    ...(facts.length ? factLines : ['无']),
  ].join('\n');
}

/** 核对有失败的小节时给用户看的说明（与桌面版 extractLedger 的 onActivity 消息相同）。 */
export const consistencyLedgerFailureLog = (failed: number): string => `${failed} 个小节一致性核对失败，已写入台账交由主 Agent 重新核对或自行核对。`;

// ---- 单小节核对的请求 ----

/** 全轮相同的核对规则放在 system，只提供全局事实公共段和本节正文，便于并发请求复用前缀缓存（与桌面版 buildExtractionSystem 逐字相同）。 */
export const CONSISTENCY_EXTRACTION_SYSTEM = `你负责投标正文一致性审计中的单小节核对，只处理本次请求提供的一个小节，不改写正文。一致性审计只关注两类问题：正文前后矛盾，以及正文与全局事实设定冲突。任务包括两部分。
一、核对问题（issues），只报告两类：
1. 与全局事实冲突：本节说法与全局事实设定中明确写出的内容相反，或数量、日期、期限、地点、金额、编号、名称、参数等取值不一致。
2. 小节内部矛盾：本节对同一对象、同一条件和时间范围的两处说法不能同时成立，例如数量、日期、期限、频次、时限、地点、金额、技术参数不一致，或同一事项的责任方互相排斥。
判断前核对对象、适用条件和时间范围，因对象、条件或阶段不同产生的差异不属于问题。以下情况不是问题，不报告：用词、称谓、表述不同或详略不同；全局事实未提及的补充内容（例如岗位、流程、交付物、频次、承诺），只要不与全局事实或本节其他内容冲突；承诺语气强弱；文风、润色和篇幅。不追究内容是否有材料依据。只报告会影响阅读理解或项目实施的明显问题；没有问题时 issues 为空数组。
二、可核对事实（facts）：抽取本节中有具体取值或明确归属、其他小节可能写出不同说法的陈述，用于跨小节比对，例如人数与数量、日期与期限、频次与时限、地点与范围、金额、技术参数、编号与名称，以及某项工作明确由哪一方负责。value 使用简短写法；同一事实只记一次；不抽取流程说明、一般性职责描述或没有具体取值、具体归属的表述。
输出一个 JSON 对象：{"issues":[{"block_id":"段落编号","type":"问题类型","problem":"矛盾说明","evidence":"依据，引用全局事实或本节原文","suggestion":"建议的统一结论"}],"facts":[{"category":"类别","subject":"事实主体，如“服务期”","value":"本节中的取值或归属，如“一年”","block_id":"段落编号","quote":"本节原文摘录，不超过40字"}]}
type 只能取：${CONSISTENCY_ISSUE_TYPES.join('、')}。category 只能取：${CONSISTENCY_FACT_CATEGORIES.join('、')}。block_id 原样填写正文方括号内的段落编号（如 B3），无法对应具体段落时填空字符串。只输出 JSON，不输出其他内容。`;

/** 各节共用的公共材料（单独一条 user 消息，与桌面版 sharedInput 逐字相同）。 */
export const consistencyExtractionSharedInput = (facts: string): string => `全局事实设定（完整内容）：\n${facts}`;

/** 预热公共前缀（多于一节时先发，与桌面版 warmPromptPrefix 的参数相同）。 */
export const CONSISTENCY_WARMUP_LOG_TITLE = '一致性核对-公共前缀预热';
export function consistencyExtractionWarmupMessages(facts: string): ChatMessage[] {
  return sharedPrefixMessages(CONSISTENCY_EXTRACTION_SYSTEM, consistencyExtractionSharedInput(facts));
}

/** 核对结果不可用（桌面版 requestJson 的 validator / normalizer 抛出的错误）。 */
export class ConsistencyExtractionOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsistencyExtractionOutputError';
  }
}

export interface ConsistencyExtractionRequest {
  readonly logTitle: string;
  readonly progressLabel: string;
  readonly failureMessage: string;
  readonly messages: ChatMessage[];
  /** 整理并校验解析出的 JSON（不可信数据）；不可用时抛出 ConsistencyExtractionOutputError。 */
  parse(output: unknown): ConsistencyExtraction;
}

// 与 JS 的属性访问相同（output?.issues 等）：对象与数组取属性，其他值没有这些属性。
const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined);

// 桌面版 (output?.issues || []).map(...)：非数组的真值在桌面版抛 V8 的 TypeError，这里给出固定说明（见差异第 3 项）。
function listOf(value: unknown, name: string): unknown[] {
  if (!value) return [];
  if (!Array.isArray(value)) throw new ConsistencyExtractionOutputError(`${name} 须为数组`);
  return value;
}

/**
 * 一节的核对请求（与桌面版 checkLedgerSections 中每节的部分相同）：本节正文用程序分配的段落编号（B1、B2…），模型无从改写不规范的原始
 * id；返回时换回真实 id（也接受原样写出的块内 id），无法对应的置空。参考小节不报告问题，只抽取事实。
 */
export function consistencyExtractionRequest(section: ConsistencyAuditSection, html: string, facts: string): ConsistencyExtractionRequest {
  const blocks = auditBlocks(html);
  const ids = new Set(blocks.flatMap((block) => block.ids));
  const labels = new Map(blocks.map((block, index) => [`B${index + 1}`, block.id]));
  const blockId = (value: unknown): string => {
    const raw = String(value ?? '').trim().replace(/^\[|\]$/g, '').trim();
    return labels.get(raw) || (ids.has(raw) ? raw : '');
  };
  const item = `本节：${section.number} ${section.title}（小节 ID：${section.id}）\n${section.reference ? '本节为已完成的参考小节：issues 返回空数组，只抽取 facts。\n' : ''}本节正文（方括号内为段落编号）：\n${blocks.map((block, index) => `[B${index + 1}] ${block.text}`).join('\n')}`;
  return {
    logTitle: `一致性核对-${section.number}-${section.title}`,
    progressLabel: `一致性核对 ${section.number}`,
    failureMessage: `小节 ${section.number} ${section.title} 的一致性核对结果无效`,
    messages: sharedPrefixMessages(CONSISTENCY_EXTRACTION_SYSTEM, consistencyExtractionSharedInput(facts), item),
    parse(output) {
      const issues = (section.reference ? [] : listOf(field(output, 'issues'), 'issues')).map((issue) => ({ ...(issue as object), block_id: blockId(field(issue, 'block_id')) })) as unknown as ConsistencyIssue[];
      const factList = listOf(field(output, 'facts'), 'facts').map((fact) => ({ ...(fact as object), block_id: blockId(field(fact, 'block_id')) })) as unknown as ConsistencyFact[];
      const text = (value: unknown) => typeof value === 'string' && value.trim();
      for (const issue of issues) {
        if (!CONSISTENCY_ISSUE_TYPES.includes(issue.type) || !text(issue.problem) || typeof issue.evidence !== 'string' || typeof issue.suggestion !== 'string') {
          throw new ConsistencyExtractionOutputError('issues 每项须包含合法 type 及 problem、evidence、suggestion');
        }
      }
      for (const fact of factList) {
        if (!CONSISTENCY_FACT_CATEGORIES.includes(fact.category) || !text(fact.subject) || !text(fact.value) || typeof fact.quote !== 'string') {
          throw new ConsistencyExtractionOutputError('facts 每项须包含合法 category 及 subject、value、quote');
        }
      }
      return { issues, facts: factList };
    },
  };
}

// ---- 持久状态 ----

/** complete-consistency-round 提交的结论（与桌面版工具参数相同）。 */
export interface ConsistencySubmission {
  readonly summary: string;
  readonly remaining_issues: readonly string[];
  readonly manually_checked_section_ids?: readonly string[];
}

/**
 * 一致性审计的持久状态（与桌面版相同，随任务的 checkpoint 保存）：extracting 为核对小节事实，running 为主 Agent 跨节比对修复，
 * completed 为提交通过后结束；failed_sections 为派发后尚未修复成功的小节，repaired_section_ids 为本轮修复成功的小节；submission 为
 * 待提交校验的结论，结束时并入状态。
 */
export interface ConsistencyState {
  readonly status: 'extracting' | 'running' | 'completed';
  readonly extract_completed: number;
  readonly extract_total: number;
  readonly remaining_issues: readonly string[];
  readonly failed_sections: readonly string[];
  readonly repaired_section_ids?: readonly string[];
  readonly summary: string;
  readonly manually_checked_section_ids?: readonly string[];
  readonly submission: ConsistencySubmission | null;
}

/** 进入审计时的状态（与桌面版 createAuditState 相同）。 */
export function createConsistencyState(): ConsistencyState {
  return { status: 'extracting', extract_completed: 0, extract_total: 0, remaining_issues: [], failed_sections: [], summary: '', submission: null };
}

/** 核对的进度（与桌面版 onProgress 保存的相同：已有结果的小节数与审计范围的小节数）。 */
export function recordExtractionProgress(state: ConsistencyState, completed: number, total: number): ConsistencyState {
  return { ...state, extract_completed: completed, extract_total: total };
}

/** 核对结束，进入主 Agent 跨节比对修复（与桌面版 extractLedger 的结尾相同）。 */
export function startConsistencyRepair(state: ConsistencyState): ConsistencyState {
  return { ...state, status: 'running' };
}

function checkSubmission(value: unknown): value is ConsistencySubmission {
  return (
    isRecord(value) &&
    isText(value.summary) &&
    isTextList(value.remaining_issues) &&
    (value.manually_checked_section_ids === undefined || isTextList(value.manually_checked_section_ids))
  );
}

/** checkpoint 中的审计状态（null 表示没有进入审计）。 */
export function parseConsistencyState(raw: unknown): ConsistencyState | null {
  if (raw === undefined || raw === null) return null;
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  const valid =
    isRecord(raw) &&
    (raw.status === 'extracting' || raw.status === 'running' || raw.status === 'completed') &&
    count(raw.extract_completed) &&
    count(raw.extract_total) &&
    isTextList(raw.remaining_issues) &&
    isTextList(raw.failed_sections) &&
    (raw.repaired_section_ids === undefined || isTextList(raw.repaired_section_ids)) &&
    isText(raw.summary) &&
    (raw.manually_checked_section_ids === undefined || isTextList(raw.manually_checked_section_ids)) &&
    (raw.submission === null || checkSubmission(raw.submission));
  if (!valid) throw new TypeError('一致性审计状态不合法');
  return raw as unknown as ConsistencyState;
}

/** 当前是否可修复（与桌面版 requireAuditing 相同：recheck / repair / complete 只在 running 时执行）。 */
export const CONSISTENCY_NOT_RUNNING_MESSAGE = '当前不在可修复的一致性审计阶段';

/**
 * 提交通过后审计结束（与桌面版 runContentGenerationAgent 相同）：结论并入状态，remaining_issues 另加按次数放行的问题（accepted）。
 */
export function completeConsistencyAudit(state: ConsistencyState, acceptedMessages: readonly string[]): ConsistencyState {
  const submitted = state.submission;
  if (!submitted) throw new TypeError('一致性审计结论尚未提交');
  return { ...state, ...submitted, submission: null, status: 'completed', remaining_issues: [...submitted.remaining_issues, ...acceptedMessages] };
}

/** 审计完成时的任务日志（与桌面版 onConsistencyProgress 在 completed 时写的相同）。 */
export function consistencyCompletedLog(state: Pick<ConsistencyState, 'remaining_issues'>): string {
  return state.remaining_issues.length
    ? `一致性审计结束，保留 ${state.remaining_issues.length} 项未解决问题：${state.remaining_issues.join('；')}`
    : '本次目标小节一致性审计及修复完成，未发现尚未解决的矛盾。';
}

// ---- 阶段提示词 ----

/**
 * 单轮审计（与桌面版 buildConsistencyPrompt 逐字相同）：只处理正文前后矛盾和与全局事实冲突；主 Agent 基于台账比对，统一经
 * repair-sections 修复。incremental 为审计范围中有参考小节。
 */
export function buildConsistencyPrompt(state: Pick<ConsistencyState, 'status'>, { hasKnowledgeBase, incremental }: { hasKnowledgeBase: boolean; incremental: boolean }): string {
  if (state.status === 'completed') return '一致性审计已经结束。保留现有正文及结果清单，读取正文生成结果.json并标记 task_complete=true；不要重新审计、修复或调整字数。';
  return `现在执行全文一致性审计，一次完成审计和修复，不分轮次。一致性审计只处理两类问题：正文前后矛盾（同一小节内部或不同小节之间），以及正文与全局事实设定冲突。程序已${incremental ? '核对本轮新增小节，并汇总已完成小节的事实作为参考' : '并发核对本轮每个目标小节'}，结果在《${CONSISTENCY_LEDGER_FILE}》：包括小节与全局事实的冲突、小节内部矛盾，以及按类别排列的可核对事实。
${incremental ? '本轮为新增小节审计：只审计和修改本轮目标小节；台账中标注“参考·只读”的已完成小节不修改，只作为比对依据。新增小节与参考小节不一致时，修改新增小节，使其与参考小节保持一致。\n' : ''}1. 阅读全局事实设定.md和该台账。台账的阅读方式自行决定，可按类别分段读取，但须覆盖其中全部问题和全部类别的事实；不必逐节通读正文。台账列出“核对失败的小节”时，这些小节的问题和事实未列入台账：先调用 recheck-sections 重新核对（失败原因指向本节 HTML 时可先修正再核对）；仍失败时读取原小节文件自行核对问题和事实，提交结论时在 manually_checked_section_ids 中列出。
2. 复核台账列出的小节问题，剔除因对象、适用条件或阶段不同而产生的差异；再按类别比对各小节事实，找出同一事实取值不同或说法互相排斥的地方，例如数量、日期、期限、频次、时限、地点、金额、技术参数、编号与名称不一致，或同一事项的责任方互相排斥。需要核实原文时，用 search-sections 按关键词定位具体矛盾所在段落，或定点读取原小节文件；不要逐节通读全部正文，不为寻找近义说法反复检索。
3. 统一取值：与全局事实冲突的，以全局事实设定为准；全局事实未规定的，可参考项目概述.md、招标文件关键信息.md${hasKnowledgeBase ? '及知识库' : ''}等材料；没有可确认的材料或材料之间互相冲突时，由你选定一个合理取值。一致性审计的目标是全文一致、正文自身不矛盾，外部材料只作参考，不因缺少依据而保留矛盾。
4. 以下内容不是问题，不修改：用词、称谓、表述不同或详略不同；全局事实未提及的补充内容（例如岗位、流程、交付物、频次、承诺），只要不与全局事实或其他内容冲突；承诺语气强弱；文风和润色。不追究内容是否有材料依据，不撤回或削弱承诺，只处理会影响阅读理解或项目实施的矛盾。
5. 确定统一结论后，将需要修改的小节写入 ${taskFilePath('repair')}，格式为 {"rules":"可选，统一修复规则","sections":[{"section_id":"小节 ID","instructions":"本节具体矛盾及统一结论"}]}，再调用 repair-sections 派发；section_id 从台账“小节目录”原样复制${incremental ? '，只能提交本轮目标小节' : ''}。${TASK_FILE_WRITING}同一取值需要在多个小节统一时，写成统一规则放入 rules（写明统一后的取值及适用范围，例如“服务期统一为一年”），并列出涉及的小节，这些小节 instructions 可填空字符串，子任务会在各自小节按规则修改；个别矛盾在该节 instructions 写清段落 ID、矛盾内容及统一结论。子任务按该结论修复，不自行选择另一套取值。需要修改的小节超过 5 个时通过 repair-sections 并发修复；5 个及以下可以直接修改对应小节文件，按同一结论修改。
6. repair-sections 返回本批统计和未成功项；程序清单/一致性修复结果.json 按小节累积本轮全部派发结果（summary 为已修复与未成功小节数，各节 status 为最近一次结果，changes 为改动段落修改前后的文本），按需读取核实修复结果；未执行的项（ID 不属于本轮目标、正在编辑或缺少要求）按提示改正后重新派发，未解决项如实保留，本轮处理后交由统一提交校验决定是否继续修复；任务文件内容即本次派发的任务，再次派发时改写为失败、未执行或明显漏改的小节，已修好的小节不重复派发。需要分批时可以依次改写任务文件并多次提交。
7. 本轮处理并核实真实结果后调用 complete-consistency-round 提交结论，完成标记放在该调用上；程序统一校验，由统一规则决定继续修复或结束审计进入后续流程。remaining_issues 只记录确实无法在本轮修复的矛盾${incremental ? '（例如参考小节之间、或参考小节与全局事实之间的矛盾）' : ''}；本次目标内没有问题时直接提交。
已插入的图片块、图注、提示词、引用、顺序和图片表格布局不得修改，提交时程序逐节核对，不一致会退回并附上原始图片块；普通文字可改，原表格和实质信息应保留。不检查或调整总字数。正文留在原小节 HTML 文件中，不修改输入资料、台账、其他小节或业务数据库。`;
}

// ---- 工具的名称、标签与说明（与桌面版逐字相同） ----

export const SEARCH_SECTIONS_TOOL_LABEL = '检索正文小节';
export const SEARCH_SECTIONS_TOOL_DESCRIPTION =
  '在本轮目标小节及已完成参考小节的最新正文纯文本中按关键词检索段落，任一关键词命中即返回小节及段落 ID，用于定位具体矛盾；参考小节结果标记 reference=true，只读。检索文本不含 HTML 标记和图片提示词。';
export const RECHECK_SECTIONS_TOOL_LABEL = '重新核对小节';
export const RECHECK_SECTIONS_TOOL_DESCRIPTION =
  '对台账“核对失败的小节”重新执行程序核对；失败原因指向本节 HTML 时可先修正再核对。只处理审计范围内尚无核对结果的小节，成功后问题和事实写入台账并更新台账文件。返回 total、success 和 unresolved（未执行或仍失败的小节及原因）；仍失败时读取原小节文件自行核对，并在 complete-consistency-round 的 manually_checked_section_ids 中列出。';
export const REPAIR_SECTIONS_TOOL_LABEL = '并发修复一致性问题';
export const REPAIR_SECTIONS_TOOL_DESCRIPTION = `主 Agent 确定统一结论后，读取 ${taskFilePath('repair')} 中需要修改的目标小节，分配给子任务并发修复。格式为 {"rules":"可选，统一修复规则","sections":[{"section_id":"从台账“小节目录”原样复制的本轮目标小节 ID","instructions":"本节具体矛盾：段落 ID、矛盾内容及统一结论；只需按 rules 修改时填空字符串"}]}。rules 适用于本次派发的每个小节：同一取值需要在多个小节统一时写明统一后的取值及适用范围，子任务在各自小节按规则修改相关表述。${TASK_FILE_WRITING}文件内容即本次派发的任务，再次派发前按需改写。各子任务原生 edit 自己的小节，只改与矛盾直接相关的内容，保留图片，不检查或调整字数。返回 total、success 和 unresolved：ID 错误、参考小节、正在编辑或缺少要求的项未执行并说明原因，其他小节照常修复，未成功项返回主 Agent，在本轮提交时统一处理；程序清单/一致性修复结果.json 按小节累积本轮各次派发的最新状态及成功项的 changes（改动段落修改前后的纯文本）。`;
export const COMPLETE_CONSISTENCY_ROUND_TOOL_LABEL = '提交一致性审计结论';
export const COMPLETE_CONSISTENCY_ROUND_TOOL_DESCRIPTION = '本轮处理后提交真实审计结论，由程序统一校验；接受后结束审计并进入后续流程。';

// ---- search-sections ----

export interface ConsistencySearchMatch {
  readonly section_id: string;
  readonly number: string;
  readonly title: string;
  readonly block_id: string;
  readonly text: string;
  readonly reference?: true;
}

/**
 * 在审计范围的最新正文中按关键词检索段落（与桌面版 search-sections 相同）：不区分大小写、按字面匹配，任一关键词命中即列出，至多 80 条
 * （total 为全部命中数），超过 400 字的段落截取首个命中位置前后的片段。sections 为审计范围（目录顺序）中要检索的各节与当前 HTML。
 */
export function searchConsistencySections(
  sections: readonly { readonly section: ConsistencyAuditSection; readonly html: string }[],
  params: { readonly keywords: readonly string[]; readonly section_ids?: readonly string[] | undefined },
): { total: number; truncated: boolean; matches: ConsistencySearchMatch[] } {
  const scope = params.section_ids?.length ? new Set(params.section_ids) : null;
  const keywords = params.keywords.map((keyword) => keyword.toLowerCase());
  const matches: ConsistencySearchMatch[] = [];
  let total = 0;
  for (const { section, html } of sections) {
    if (scope && !scope.has(section.id)) continue;
    for (const block of auditBlocks(html)) {
      const lower = block.text.toLowerCase();
      const positions = keywords.map((keyword) => lower.indexOf(keyword)).filter((index) => index >= 0);
      if (!positions.length) continue;
      total += 1;
      if (matches.length >= SEARCH_LIMIT) continue;
      const start = Math.max(0, Math.min(...positions) - SNIPPET_LENGTH / 2);
      const text =
        block.text.length <= SNIPPET_LENGTH
          ? block.text
          : `${start ? '…' : ''}${block.text.slice(start, start + SNIPPET_LENGTH)}${start + SNIPPET_LENGTH < block.text.length ? '…' : ''}`;
      matches.push({ section_id: section.id, number: section.number, title: section.title, block_id: block.id, text, ...(section.reference ? { reference: true as const } : {}) });
    }
  }
  return { total, truncated: total > matches.length, matches };
}

/** 检索哪些小节（与桌面版相同：给出 section_ids 时只读这些，否则读全部审计范围）。 */
export function searchScopeSections(sections: readonly ConsistencyAuditSection[], sectionIds: readonly string[] | undefined): ConsistencyAuditSection[] {
  const scope = sectionIds?.length ? new Set(sectionIds) : null;
  return sections.filter((section) => !scope || scope.has(section.id));
}

// ---- recheck-sections ----

/** 要重新核对的小节与未执行的原因（与桌面版 recheck-sections 相同：只处理审计范围内尚无核对结果的小节）。 */
export function planConsistencyRecheck(
  sectionIds: readonly string[],
  sections: readonly ConsistencyAuditSection[],
  ledger: ConsistencyLedger,
): { pending: ConsistencyAuditSection[]; skipped: Map<string, string> } {
  const byId = new Map(sections.map((section) => [section.id, section]));
  const skipped = new Map<string, string>();
  const pending: ConsistencyAuditSection[] = [];
  for (const id of sectionIds) {
    if (!byId.has(id)) skipped.set(id, `未执行：小节 ID 不属于审计范围：${id}。请从台账“小节目录”原样复制小节 ID。`);
    else if (ledger.sections[id]) skipped.set(id, '未执行：该小节已有核对结果，无需重新核对。');
    else pending.push(byId.get(id)!);
  }
  return { pending, skipped };
}

export type ConsistencyRecheckItem = { readonly section_id: string; readonly status: 'success' } | { readonly section_id: string; readonly status: 'error'; readonly error: string };

/** recheck-sections 的结果（与桌面版相同）。 */
export function consistencyRecheckResult(
  sectionIds: readonly string[],
  skipped: ReadonlyMap<string, string>,
  ledger: ConsistencyLedger,
): { total: number; success: number; unresolved: ConsistencyRecheckItem[] } {
  const results: ConsistencyRecheckItem[] = sectionIds.map((id) =>
    skipped.has(id)
      ? { section_id: id, status: 'error', error: skipped.get(id)! }
      : ledger.sections[id]
        ? { section_id: id, status: 'success' }
        : { section_id: id, status: 'error', error: ledger.failures[id] || '核对未完成' },
  );
  return { total: results.length, success: results.filter((item) => item.status === 'success').length, unresolved: results.filter((item) => item.status !== 'success') };
}

// ---- repair-sections ----

/** 任务文件 任务/一致性修复.json 的内容（与桌面版相同，已按预置 Schema 校验）。 */
export interface ConsistencyRepairTask {
  readonly rules?: string;
  readonly sections: readonly { readonly section_id: string; readonly instructions: string }[];
}

export interface ConsistencyRepairJob {
  readonly section_id: string;
  readonly instructions: string;
}

/** ID 抄错时给出开头相同的目标小节（至少前 8 位或整段相同），便于主 Agent 直接改正后重新派发（与桌面版 unknownSectionMessage 相同）。 */
export function unknownSectionMessage(id: string, targets: ReadonlyMap<string, ContentWritingTarget>): string {
  const commonPrefix = (value: string) => {
    let index = 0;
    while (index < id.length && index < value.length && id[index] === value[index]) index += 1;
    return index;
  };
  const candidates = [...targets.values()].filter((section) => commonPrefix(section.id) >= Math.min(8, section.id.length)).map((section) => `${section.number} ${section.title}（${section.id}）`);
  return `未执行：小节 ID 不属于本轮目标：${id}。${candidates.length ? `ID 开头相同的目标小节：${candidates.join('；')}。` : ''}请从台账“小节目录”原样复制小节 ID 后重新派发。`;
}

/**
 * 一次派发（与桌面版 repair-sections 的开头相同）：同节要求合并；参考小节、不属于本轮目标、正在其他批次中修复、没有要求且本批没有规则的项
 * 逐项说明、不拖累同批其他小节；只按规则修改的小节用 RULE_CHECK_INSTRUCTIONS。order 为结果的顺序（首次出现的顺序），instructions 为
 * 子会话的公共要求（含本批规则）。editing 为正在修复的小节（各批共用）。
 */
export function planConsistencyRepair(input: {
  readonly task: ConsistencyRepairTask;
  readonly targets: readonly ContentWritingTarget[];
  readonly references: readonly ConsistencyAuditSection[];
  readonly editing: ReadonlySet<string>;
}): { order: string[]; jobs: ConsistencyRepairJob[]; skipped: Map<string, string>; instructions: string } {
  const targets = new Map(input.targets.map((section) => [section.id, section]));
  const referenceIds = new Set(input.references.map((section) => section.id));
  const rules = input.task.rules?.trim() || '';
  const order: string[] = [];
  const requests = new Map<string, string[]>();
  const skipped = new Map<string, string>();
  for (const job of input.task.sections) {
    const id = job.section_id.trim();
    if (!order.includes(id)) order.push(id);
    if (referenceIds.has(id)) skipped.set(id, '未执行：该小节为已完成的参考小节，本轮只修改新增小节；请调整新增小节与其保持一致。');
    else if (!targets.has(id)) skipped.set(id, unknownSectionMessage(id, targets));
    else requests.set(id, [...(requests.get(id) || []), job.instructions.trim()].filter(Boolean));
  }
  const jobs: ConsistencyRepairJob[] = [];
  for (const [id, parts] of requests) {
    if (input.editing.has(id)) skipped.set(id, '未执行：该小节正在其他批次中修复，请等待该批结束后再派发。');
    else if (!parts.length && !rules) skipped.set(id, '未执行：instructions 为空且本批未提供 rules，缺少修复要求。');
    else jobs.push({ section_id: id, instructions: parts.join('\n') || RULE_CHECK_INSTRUCTIONS });
  }
  const instructions = `${REPAIR_INSTRUCTIONS}${rules ? `\n本批统一修复规则（适用于本批每个小节，按语义判断本节全文中的相关表述）：\n${rules}` : ''}`;
  return { order, jobs, skipped, instructions };
}

/** 派发前先登记待完成项（取消或中断恢复后仍需处理），只增本批小节（与桌面版相同）。 */
export function registerConsistencyRepair(state: ConsistencyState, sectionIds: readonly string[]): ConsistencyState {
  return { ...state, failed_sections: [...new Set([...state.failed_sections, ...sectionIds])] };
}

/** 本批结束：修复成功的小节移出待完成项、记入已修复（与桌面版相同，基于最新状态，只动本批小节）。 */
export function settleConsistencyRepair(state: ConsistencyState, succeeded: readonly string[]): ConsistencyState {
  const done = new Set(succeeded);
  return {
    ...state,
    failed_sections: state.failed_sections.filter((id) => !done.has(id)),
    repaired_section_ids: [...new Set([...(state.repaired_section_ids || []), ...done])],
  };
}

/** 一节的修复结果：子会话的结果（成功时附改动段落），或未执行的说明。 */
export type ConsistencyRepairResult =
  | { readonly section_id: string; readonly status: 'success'; readonly changes: readonly AuditBlockChange[]; readonly [key: string]: unknown }
  | { readonly section_id: string; readonly status: string; readonly error?: string | undefined; readonly [key: string]: unknown };

/**
 * 本批各节的结果（与桌面版相同）：按 order 排列，成功的附修复前后改动的段落，未执行的为 error 与原因。before / after 为成功小节修复前后的
 * HTML（按小节 id）。
 */
export function consistencyRepairResults(input: {
  readonly order: readonly string[];
  readonly edited: readonly { readonly section_id: string; readonly status: string; readonly [key: string]: unknown }[];
  readonly skipped: ReadonlyMap<string, string>;
  readonly before: ReadonlyMap<string, string>;
  readonly after: ReadonlyMap<string, string>;
}): ConsistencyRepairResult[] {
  const byId = new Map(
    input.edited.map((item) => [
      item.section_id,
      item.status === 'success' ? { ...item, changes: blockChanges(input.before.get(item.section_id)!, input.after.get(item.section_id)!) } : item,
    ]),
  );
  return input.order.map((id) => byId.get(id) || { section_id: id, status: 'error', error: input.skipped.get(id) });
}

/** 程序清单 一致性修复结果.json：按小节累积，状态取最近一次派发，改动依次追加（与桌面版 mergeRepairResults 相同）。 */
export function mergeConsistencyRepairResults(
  previous: { readonly results?: readonly ConsistencyRepairResult[] } | null,
  batch: readonly ConsistencyRepairResult[],
): { summary: { repaired: number; failed: number }; results: ConsistencyRepairResult[] } {
  const merged = new Map((previous?.results || []).map((item) => [item.section_id, item]));
  for (const item of batch) {
    const old = merged.get(item.section_id);
    const oldChanges = old?.changes as readonly AuditBlockChange[] | undefined;
    merged.set(item.section_id, oldChanges ? ({ ...item, changes: [...oldChanges, ...((item.changes as readonly AuditBlockChange[] | undefined) || [])] } as ConsistencyRepairResult) : item);
  }
  const results = [...merged.values()];
  const repaired = results.filter((item) => item.status === 'success').length;
  return { summary: { repaired, failed: results.length - repaired }, results };
}

/** repair-sections 交给模型的结果（与桌面版 batchResponse 相同：统计、未成功项、还原的本批以外小节与程序清单的路径）。 */
export function consistencyRepairResponse(results: readonly ConsistencyRepairResult[], restored: readonly string[]): Record<string, unknown> {
  return { ...compactResults(results), ...(restored.length ? { restored_files: [...restored] } : {}), detail_file: CONSISTENCY_REPAIR_LIST_FILE };
}

// ---- complete-consistency-round ----

/** 登记本轮结论（与桌面版相同：只登记，统一提交检查接受后再结束审计）。 */
export function submitConsistencyRound(state: ConsistencyState, submission: ConsistencySubmission): ConsistencyState {
  return { ...state, submission };
}

/** 并发任务未结束时不能提交（与桌面版相同）。 */
export const CONSISTENCY_PENDING_MESSAGE = '请等待全部并发任务结束';

// ---- 提交校验 ----

export interface ContentConsistencyIssue extends Omit<ContentSectionSummary, 'words'> {
  readonly severity: 'quality';
  readonly type: 'consistency-repair' | 'consistency-check';
  readonly message: string;
  readonly fixable: false;
}

/**
 * 本轮尚未完成的修复与核对目标（与桌面版 collectConsistencySubmissionIssues 相同）：结论已提交时，派发后仍未修复成功的小节、尚无核对结果
 * 且未在 manually_checked_section_ids 中列出的小节为 quality 问题；remaining_issues 不新增失败条件。
 */
export function collectConsistencySubmissionIssues(state: ConsistencyState, sections: readonly ConsistencyAuditSection[], ledger: ConsistencyLedger | null): ContentConsistencyIssue[] {
  if (!state.submission) return [];
  const byId = new Map(sections.map((section) => [section.id, section]));
  const summary = (section: ConsistencyAuditSection) => ({ section_id: section.id, file: section.file, number: section.number, title: section.title });
  const issues: ContentConsistencyIssue[] = state.failed_sections.map((id) => {
    const section = byId.get(id);
    // 待完成项只登记本轮目标（planConsistencyRepair），不在审计范围中是程序错误（桌面版此处同样出错）。
    if (!section) throw new TypeError(`一致性修复的小节不在审计范围中：${id}`);
    return {
      severity: 'quality',
      type: 'consistency-repair',
      ...summary(section),
      fixable: false,
      message: `小节 ${section.number} ${section.title} 的一致性修复尚未成功，请按已确定的统一结论继续处理并提交真实结果。`,
    };
  });
  const manual = new Set(state.submission.manually_checked_section_ids || []);
  for (const section of sections) {
    if (ledger?.sections[section.id] || manual.has(section.id)) continue;
    issues.push({
      severity: 'quality',
      type: 'consistency-check',
      ...summary(section),
      fixable: false,
      message: `小节 ${section.number} ${section.title} 尚无核对结果；可重新核对，或读取原文自行核对后在 manually_checked_section_ids 中列出。`,
    });
  }
  return issues;
}
