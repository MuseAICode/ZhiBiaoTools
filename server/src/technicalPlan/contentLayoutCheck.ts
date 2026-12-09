// 格式自检的纯逻辑（路线图第 8 步 8.10h1；docs/SERVER_DESIGN.md 第 7.71 节），取代桌面版 contentGenerationLayout.cjs 中的
// analyzeLayout 与 runContentLayoutCheck 的状态部分、contentGenerationLayoutTools.cjs 中 supplement-layout-sections 不读写文件、
// 不调用模型的部分，以及 contentGenerationTask.cjs 的 onLayoutProgress 在完成时写的任务日志，与桌面版逐项相同：
// - 留白分析（analyzeLayout）：读 8.8c 的版式 JSON（render-layout 沙箱的输出，worker 已按不可信输入校验），按实际文流（单栏；
//   两栏时为通栏标题之间的左栏、右栏）找出“下一页 / 栏的第一个内容是本轮目标小节的图片块、且图片块放不进本页 / 栏剩余空间”的
//   大留白（≥ 3 厘米、> 4 行），按邻近完整正文行的行高与每行字数估算建议补写字数（测试直接调用桌面版的同名函数逐条核对）；
// - 持久状态（检测 → 补写 → 复查 → 完成）与 checkpoint 中的解析、阶段提示词、工具的名称与说明；
// - 补写（每处留白一次请求）：按图片标识（缺失时按检测时的顶层下标）定位图片块（locateLayoutGap）、system 与本处的请求、结果检查
//   （纯文本、不超过建议字数、不少于 70%，不合要求时追问一次，与字数校正共用 requestWithFollowUp）、写回位置（图片块的分隔注释之前，
//   补写段落 id 由图片块 id 确定，已存在即已补写）、本轮结束按文件复查、工具结果与完成时的任务日志。
//   与桌面版逐条相同（测试按桌面版 cheerio 1.2.0 预先生成的对照数据核对，含完整执行的重放）。
//
// **材料取服务端的输入**（与字数校正、去表格相同）：本轮目标小节、全局事实与事实处理要求取服务端生成的写作材料，不读工作区中的
// 正文编排决策.json 与 全局事实设定.md；各节 HTML 由调用方经 run.readFiles 读出后传入。版式 JSON 中的文字（前文 preceding_text、
// 目标块文字 target_text）是正文，只作为数据保存，不进入提示词（补写请求的前文取工作区中的 HTML，与桌面版相同）。
//
// 本模块不调用模型、不读写数据库与工作区、不创建沙箱；导出自检 Word 与测量（export 沙箱 → renderWordLayout → analyzeLayout）随
// 8.10h2，补写工具的执行随 8.10h3，阶段接入任务随 8.10h4。进度报告（桌面版 onActivity）不移植，页面的分步进度随第 9 步。
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import type { ChatMessage } from '../ai/gateway.ts';
import type { LayoutBlock, LayoutLine, LayoutParagraph, WordLayout } from '../render/wordLayout.ts';
import { extractAiSource, sharedPrefixMessages, type ContentWritingTarget } from './contentSectionWriting.ts';
import type { FollowUpEvaluation } from './contentWordAdjust.ts';
import { attribute, childrenOf, descendants, isElement } from './htmlStructure.ts';
import { countReadableWords } from './readableWords.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;
type CommentNode = DefaultTreeAdapterTypes.CommentNode;

/** 与桌面版 LAYOUT_TOOL 相同。 */
export const SUPPLEMENT_LAYOUT_SECTIONS_TOOL = 'supplement-layout-sections';
/** 格式补写阶段主 Agent 只调用补写工具（与桌面版 LAYOUT_TOOLS 相同）。 */
export const LAYOUT_TOOLS: readonly string[] = Object.freeze([SUPPLEMENT_LAYOUT_SECTIONS_TOOL, 'report-failure']);
export const SUPPLEMENT_LAYOUT_SECTIONS_TOOL_LABEL = '补写排版留白';
export const SUPPLEMENT_LAYOUT_SECTIONS_TOOL_DESCRIPTION =
  '仅在格式补写阶段调用：程序按检测到的留白逐处定位图片块，生成补写段落、核对字数后插在图片前，返回完成情况和未补写位置原因。本阶段只调用本工具，并在本次调用上设置 task_complete=true。';
/** 不在补写阶段时调用工具（与桌面版的说明相同，交回 Agent）。 */
export const LAYOUT_NOT_SUPPLEMENTING_MESSAGE = '当前不在格式补写阶段';
/** 补写字数下限占建议字数的比例；超过建议字数会把内容挤到下一页，宁少勿多（与桌面版 LAYOUT_MIN_RATIO 相同）。 */
export const LAYOUT_MIN_RATIO = 0.7;

// ---- 留白分析 ----

/**
 * 自检 Word 中的一个定位标记对应的来源（桌面版 technicalPlanExport.build 在 layoutCheck 时为每个顶层块与标题写的 APPMARKLAYOUT
 * 标记，8.10h2 在 Web 版的组装中生成）：name 为书签名，正文块带 file / block_index / image / figure_ids / text，标题带 heading。
 */
export interface LayoutSource {
  readonly name: string;
  readonly section_id: string;
  readonly file?: string;
  readonly block_index?: number;
  readonly image?: boolean;
  readonly figure_ids?: readonly string[];
  readonly text?: string;
  readonly heading?: number;
}

/** 一处需要补写的留白（与桌面版 analyzeLayout 的结果相同）。 */
export interface LayoutGap {
  readonly section_id: string;
  // 以下四项取自来源，标题等来源中没有时为 undefined（与桌面版相同，写进 checkpoint 时省略）。
  readonly file?: string | undefined;
  readonly block_index?: number | undefined;
  readonly figure_ids?: readonly string[] | undefined;
  readonly target_text?: string | undefined;
  readonly page: number;
  /** 1 / 2 为左栏 / 右栏（单栏为 1），0 为通栏。 */
  readonly column: number;
  readonly gap_cm: number;
  readonly suggested_words: number;
  readonly preceding_text: string;
}

interface FlowSlot {
  readonly page: number;
  readonly column: number;
  readonly blocks: readonly LayoutBlock[];
  readonly limit: number;
}

const isParagraph = (block: LayoutBlock): block is LayoutParagraph => block.kind === 'paragraph';
const lineText = (line: LayoutLine): string => line.spans.map((span) => span.text || '').join('');
// Math.max / Math.min 的展开在数组很大时会超出调用栈，这里逐项比较（空数组时与 Math.max() / Math.min() 相同）。
const maxOf = (values: readonly number[]): number => values.reduce((max, value) => Math.max(max, value), Number.NEGATIVE_INFINITY);
const minOf = (values: readonly number[]): number => values.reduce((min, value) => Math.min(min, value), Number.POSITIVE_INFINITY);

// 布局中的单元格段落坐标已相对于页面正文区，递归只取内容，不把单元格空白当页尾（与桌面版 paragraphs 相同）。
function paragraphs(blocks: readonly LayoutBlock[]): LayoutParagraph[] {
  return blocks.flatMap((block) => {
    if (isParagraph(block)) return [block];
    const rows = 'rows' in block ? block.rows : [];
    return rows.flatMap((row) => row.cells.flatMap((cell) => paragraphs(cell.blocks || [])));
  });
}

// 按实际文流分组：单栏；或通栏标题之间的左栏、右栏。通栏边界前的平衡留白不处理（与桌面版 flowSlots 相同）。
function flowSlots(layout: WordLayout, twoColumn: boolean): FlowSlot[] {
  const slots: FlowSlot[] = [];
  for (const page of layout.pages) {
    const width = page.contentBox.width;
    const dual = twoColumn && page.fragments.some((block) => block.box.width > width * 0.35 && block.box.width < width * 0.6);
    if (!dual) {
      slots.push({ page: page.index + 1, column: 1, blocks: page.fragments, limit: page.contentBox.height });
      continue;
    }
    let band: LayoutBlock[] = [];
    const flush = (limit: number) => {
      for (const column of [1, 2]) {
        const blocks = band.filter((block) => (block.box.x < width / 2 ? 1 : 2) === column);
        if (blocks.length) slots.push({ page: page.index + 1, column, blocks, limit });
      }
      band = [];
    };
    for (const block of page.fragments) {
      if (block.box.width > width * 0.8) {
        flush(block.box.y);
        slots.push({ page: page.index + 1, column: 0, blocks: [block], limit: block.box.y + block.box.height });
      } else band.push(block);
    }
    flush(page.contentBox.height);
  }
  return slots;
}

/** 3 厘米（磅）：小于它的留白不补写。 */
const MIN_GAP_POINTS = (72 / 2.54) * 3;

/**
 * 只为确切映射到下一页 / 栏图片块的大留白安排补写，页内、表内和图片内部空白均不计入（与桌面版 analyzeLayout 相同）。
 * 下一章标题、最后一页、显式分页、跨页图片的续片都不是补写位置；能放下的块不归因于图片挤出；只用邻近的完整正文行估算。
 */
export function analyzeLayout(layout: WordLayout, sources: readonly LayoutSource[], targetIds: ReadonlySet<string>, twoColumn = false): LayoutGap[] {
  const sourcesByName = new Map(sources.map((source) => [source.name, source]));
  const sourceByParagraph = new Map((layout.destinations || []).flatMap((destination) => {
    const source = sourcesByName.get(destination.anchor.name);
    return source ? [[destination.anchor.paragraphId, source] as const] : [];
  }));
  const slots = flowSlots(layout, twoColumn);
  const gaps: LayoutGap[] = [];
  for (let index = 0; index < slots.length - 1; index++) {
    const slot = slots[index]!;
    const next = slots[index + 1]!;
    const currentParagraphs = paragraphs(slot.blocks);
    const following = paragraphs(next.blocks).find((p) => p.lines.some((line) => line.drawings?.length || line.spans?.some((span) => span.text?.trim())));
    const source = following && sourceByParagraph.get(following.paragraphId);
    if (!following || !source?.image || !targetIds.has(source.section_id) || following.fragmentIndex > 0
      || following.props?.some((prop) => prop.localName === 'pageBreakBefore')
      || (slot.page === next.page && next.column === 0)) continue;
    const bottom = Math.max(0, maxOf(slot.blocks.map((block) => block.box.y + block.box.height)));
    const gap = slot.limit - bottom;
    if (gap < MIN_GAP_POINTS) continue;
    const nextParagraphs = paragraphs(next.blocks);
    const nextSourceIndex = nextParagraphs.findIndex((p, i) => i > 0 && sourceByParagraph.has(p.paragraphId)
      && sourceByParagraph.get(p.paragraphId) !== source);
    const imageBlock = nextParagraphs.slice(0, nextSourceIndex < 0 ? undefined : nextSourceIndex);
    const blockHeight = maxOf(imageBlock.map((p) => p.box.y + p.box.height)) - minOf(imageBlock.map((p) => p.box.y));
    if (blockHeight <= gap) continue;
    const columnWidth = maxOf(slot.blocks.map((block) => block.box.width));
    const body = currentParagraphs.filter((p) => p.outlineLevel == null && p.styleId === 'Normal'
      && Math.abs(p.box.width - columnWidth) < columnWidth * 0.08
      && !p.lines.some((line) => line.drawings?.length));
    const samples = body.slice(-8).flatMap((p) => p.lines.slice(0, -1)).filter((line) => countReadableWords(lineText(line)) > 0);
    if (!samples.length) continue;
    const lineHeight = samples.reduce((sum, line) => sum + line.box.height, 0) / samples.length;
    if (gap <= lineHeight * 4) continue;
    const wordsPerLine = samples.reduce((sum, line) => sum + countReadableWords(lineText(line)), 0) / samples.length;
    const spacing: { before?: number; after?: number } = body.at(-1)?.spacing || {};
    const usable = gap - lineHeight - (spacing.before || 0) - (spacing.after || 0);
    const words = Math.floor(Math.floor(usable / lineHeight) * wordsPerLine);
    if (words <= 0) continue;
    gaps.push({
      section_id: source.section_id, file: source.file, block_index: source.block_index,
      figure_ids: source.figure_ids, target_text: source.text, page: slot.page, column: slot.column,
      gap_cm: Number(((gap * 2.54) / 72).toFixed(2)), suggested_words: words,
      preceding_text: currentParagraphs.at(-1)?.lines.map(lineText).join('').slice(-160) || '',
    });
  }
  return gaps;
}

// ---- 持久状态 ----

/** 一个需要补写的小节（与桌面版 runContentLayoutCheck 写的 jobs 相同）。 */
export interface LayoutJob {
  readonly section_id: string;
  readonly file: string;
  readonly original_words: number;
  readonly gaps: readonly LayoutGap[];
}

export interface LayoutFailure {
  readonly reason: string;
  /** 服务端请求失败（桌面版 isAiRequestError）：继续时重试；结果不可用的不再重试。 */
  readonly retry: boolean;
}

export interface LayoutFailedGap {
  readonly section_id: string;
  readonly number: string;
  readonly title: string;
  readonly figure_id: string;
  readonly reason: string;
}

/**
 * 格式自检的持久状态（与桌面版 layout_check 相同，随任务的 checkpoint 保存）：checking（待检测）→ supplementing（有留白，等待
 * 补写工具；没有留白时直接 completed）→ 提交后 rechecking（待复查）→ completed（remaining_gaps 为复查后仍有的留白）。
 * failures 按留白键记录补写失败；本轮补写结束按文件复查，completed_section_ids / failed_gaps 为复查结果，submission 为 {} 表示已复查、
 * 待提交（进入时没有该字段，与桌面版相同）。
 */
export interface LayoutCheckState {
  readonly status: 'checking' | 'supplementing' | 'rechecking' | 'completed';
  readonly jobs: readonly LayoutJob[];
  readonly completed_section_ids: readonly string[];
  readonly failures: Readonly<Record<string, LayoutFailure>>;
  readonly failed_gaps: readonly LayoutFailedGap[];
  readonly remaining_gaps: readonly LayoutGap[];
  readonly submission?: Readonly<Record<string, never>> | null;
}

/** 进入格式自检时的状态（与桌面版 runContentLayoutCheck 首次保存的相同）。 */
export function createLayoutCheckState(): LayoutCheckState {
  return { status: 'checking', jobs: [], completed_section_ids: [], failures: {}, failed_gaps: [], remaining_gaps: [] };
}

/** 检测前后的小节（桌面版 readContentGenerationResult 的 sections 中的一项）。 */
export interface LayoutResultSection {
  readonly section_id: string;
  readonly file: string;
  readonly words: number;
}

/** 首次检测完成（与桌面版相同）：按结果中小节的顺序把留白归到各节，有留白时进入补写，否则完成。 */
export function layoutCheckInspected(state: LayoutCheckState, sections: readonly LayoutResultSection[], gaps: readonly LayoutGap[]): LayoutCheckState {
  const jobs = sections.flatMap((section) => {
    const items = gaps.filter((gap) => gap.section_id === section.section_id);
    return items.length ? [{ section_id: section.section_id, file: section.file, original_words: section.words, gaps: items }] : [];
  });
  return { ...state, jobs, status: jobs.length ? 'supplementing' : 'completed', remaining_gaps: [] };
}

/** 补写工具已提交，提交校验通过后待复查（与桌面版相同：清除 submission，状态为 rechecking）。 */
export function layoutCheckSubmitted(state: LayoutCheckState): LayoutCheckState {
  return { ...state, submission: null, status: 'rechecking' };
}

/** 复查完成（与桌面版相同）：remaining_gaps 为复查后仍有的留白，本轮不再补写。 */
export function layoutCheckRechecked(state: LayoutCheckState, gaps: readonly LayoutGap[]): LayoutCheckState {
  return { ...state, status: 'completed', remaining_gaps: gaps };
}

// checkpoint 是本任务自己写的，但按不可信数据校验形状（与其他阶段状态的解析相同），不合格时为程序错误。
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const optional = (value: unknown, check: (item: unknown) => boolean): boolean => value === undefined || check(value);

function checkGap(value: unknown): boolean {
  return isRecord(value) && isText(value.section_id) && optional(value.file, isText) && optional(value.block_index, isCount) &&
    optional(value.figure_ids, isTextList) && optional(value.target_text, isText) && isCount(value.page) && isCount(value.column) &&
    isFiniteNumber(value.gap_cm) && isCount(value.suggested_words) && value.suggested_words > 0 && isText(value.preceding_text);
}
function checkJob(value: unknown): boolean {
  return isRecord(value) && isText(value.section_id) && isText(value.file) && isFiniteNumber(value.original_words) &&
    Array.isArray(value.gaps) && value.gaps.every(checkGap);
}
function checkFailedGap(value: unknown): boolean {
  return isRecord(value) && isText(value.section_id) && isText(value.number) && isText(value.title) && isText(value.figure_id) && isText(value.reason);
}

/** checkpoint 中的格式自检状态（null 表示没有进入格式自检）。 */
export function parseLayoutCheckState(raw: unknown): LayoutCheckState | null {
  if (raw === undefined || raw === null) return null;
  const valid =
    isRecord(raw) &&
    (raw.status === 'checking' || raw.status === 'supplementing' || raw.status === 'rechecking' || raw.status === 'completed') &&
    Array.isArray(raw.jobs) &&
    raw.jobs.every(checkJob) &&
    isTextList(raw.completed_section_ids) &&
    isRecord(raw.failures) &&
    Object.values(raw.failures).every((failure) => isRecord(failure) && isText(failure.reason) && typeof failure.retry === 'boolean') &&
    Array.isArray(raw.failed_gaps) &&
    raw.failed_gaps.every(checkFailedGap) &&
    Array.isArray(raw.remaining_gaps) &&
    raw.remaining_gaps.every(checkGap) &&
    (raw.submission === undefined || raw.submission === null || (isRecord(raw.submission) && Object.keys(raw.submission).length === 0));
  if (!valid) throw new TypeError('格式自检状态不合法');
  return raw as unknown as LayoutCheckState;
}

// ---- 补写位置 ----

/** 留白在状态中的键：小节 id + 第一个图片标识，缺失时为检测时的顶层下标（与桌面版 gapKey 相同）。 */
export function layoutGapKey(sectionId: string, gap: Pick<LayoutGap, 'figure_ids' | 'block_index'>): string {
  return `${sectionId}:${gap.figure_ids?.[0] || `block-${gap.block_index}`}`;
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// domutils 的 textContent（cheerio 的 text()）：文本节点的文字，元素取全部后代（含 template 的内容），注释为空。
function textContent(node: ChildNode | ParentNode): string {
  if (node.nodeName === '#text') return (node as TextNode).value;
  if (!isElement(node)) return '';
  return childrenOf(node).map(textContent).join('');
}

interface TopLevelNode {
  readonly kind: 'marker' | 'element';
  readonly node: ChildNode;
  readonly start: number;
  readonly end: number;
}

/** 顶层的 app:block 分隔注释与元素及其源码偏移（与桌面版 topLevelNodes 相同，偏移对应原文）。 */
function topLevelNodes(html: string): { root: ParentNode; nodes: TopLevelNode[] } {
  const root = parseFragment(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
  const nodes = root.childNodes.flatMap((node): TopLevelNode[] => {
    const location = node.sourceCodeLocation;
    if (!location) return [];
    if (node.nodeName === '#comment') {
      return /^\s*app:block\s*$/.test((node as CommentNode).data) ? [{ kind: 'marker', node, start: location.startOffset, end: location.endOffset }] : [];
    }
    return isElement(node) ? [{ kind: 'element', node, start: location.startOffset, end: location.endOffset }] : [];
  });
  return { root, nodes };
}

// $(node).find('figure').addBack('figure')：元素自身（是 figure 时）与其中的全部 figure（含 template 的内容）。
const figuresOf = (node: Element): Element[] => [...(node.tagName === 'figure' ? [node] : []), ...descendants(node).filter((item) => item.tagName === 'figure')];

/** 留白后的图片块在本节当前 HTML 中的位置。 */
export interface LocatedLayoutGap {
  /** 补写段落的 id（图片块 id 或第一个图片标识，截到 59 字符，加 `_lead`）。 */
  readonly leadId: string;
  /** 本节已有该 id 的元素，即已补写。 */
  readonly inserted: boolean;
  /** 插入位置：图片块前紧邻的分隔注释之前，没有分隔注释时为图片块之前（源码偏移）。 */
  readonly insertAt: number;
  /** 图片块前最近两个段落或列表的文字（空白合并，用换行连接）。 */
  readonly preceding: string;
  /** 图片块中各图注的文字（用“；”连接）。 */
  readonly caption: string;
}

/**
 * 按图片标识定位留白后的图片块，标识缺失时退回检测时的顶层下标（该块须含图片）；找不到时为 null（与桌面版 locateGap 相同）。
 * 补写段落 id 由图片块 id 确定，存在即已补写。
 */
export function locateLayoutGap(html: string, gap: Pick<LayoutGap, 'figure_ids' | 'block_index'>): LocatedLayoutGap | null {
  const { root, nodes } = topLevelNodes(html);
  const elements = nodes.filter((item) => item.kind === 'element');
  const elementOf = (item: TopLevelNode) => item.node as Element;
  const figureId = gap.figure_ids?.[0];
  let index = figureId ? elements.findIndex((item) => figuresOf(elementOf(item)).some((figure) => attribute(figure, 'id') === figureId)) : -1;
  const byIndex = gap.block_index === undefined ? undefined : elements[gap.block_index];
  if (index < 0 && !figureId && byIndex && figuresOf(elementOf(byIndex)).length > 0) index = gap.block_index!;
  if (index < 0) return null;
  const element = elements[index]!;
  const leadId = `${String(attribute(elementOf(element), 'id') || figureId).slice(0, 59)}_lead`;
  const position = nodes.indexOf(element);
  const marker = nodes[position - 1]?.kind === 'marker' ? nodes[position - 1]! : null;
  const preceding = elements.slice(0, index).filter((item) => ['p', 'ul', 'ol'].includes(elementOf(item).tagName)).slice(-2)
    .map((item) => textContent(item.node).replace(/\s+/g, ' ').trim()).join('\n');
  return {
    leadId,
    inserted: descendants(root).some((node) => attribute(node, 'id') === leadId),
    insertAt: marker ? marker.start : element.start,
    preceding,
    caption: descendants(elementOf(element)).filter((node) => node.tagName === 'figcaption').map((node) => textContent(node).trim()).join('；'),
  };
}

/** 补写时找不到图片块（与桌面版的说明相同）。 */
export const LAYOUT_GAP_NOT_FOUND_MESSAGE = '未找到对应的图片块';
/** 补写后写回时图片块已不在当前 HTML 中（与桌面版的说明相同）。 */
export const LAYOUT_GAP_CHANGED_MESSAGE = '图片块在补写期间已变化，未写回';

/** 补写前（LAYOUT_GAP_NOT_FOUND_MESSAGE）或写回时（LAYOUT_GAP_CHANGED_MESSAGE）找不到图片块，本处失败、不写回。 */
export class LayoutGapMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayoutGapMissingError';
  }
}

/**
 * 补写结果写回本节（与桌面版写回的部分相同）：按本节当前 HTML（写回前重读，同节其他位置可能已先插入）重新定位，插在图片块的分隔
 * 注释之前，其余内容逐字节不变；已补写时不再插入。找不到图片块时抛出 LayoutGapMissingError。
 */
export function applyLayoutSupplement(html: string, gap: Pick<LayoutGap, 'figure_ids' | 'block_index'>, text: string): string {
  const target = locateLayoutGap(html, gap);
  if (!target) throw new LayoutGapMissingError(LAYOUT_GAP_CHANGED_MESSAGE);
  if (target.inserted) return html;
  return `${html.slice(0, target.insertAt)}<!-- app:block -->\n<p id="${target.leadId}">${escapeHtml(text)}</p>\n\n${html.slice(target.insertAt)}`;
}

// ---- 补写请求 ----

/** 全轮相同的补写规则放在 system，便于并发请求复用前缀缓存（与桌面版 SUPPLEMENT_SYSTEM 逐字相同）。 */
export const LAYOUT_SUPPLEMENT_SYSTEM = `你负责为投标正文补写一段过渡文字，插在指定图片之前，用于填补排版留白。
要求：写一段连贯的纯文本，承接前文并自然引出后面的图片；内容与本节标题和写作重点直接相关，有实际信息，不用重复套话填空；不新增无依据的事实、数值或承诺，全局事实未明确的信息按本项目事实缺失处理要求执行；不用标题、列表、Markdown、HTML 或 LaTeX。
字数口径：每个汉字计 1 字，连续的英文字母或数字计 1 字，标点和空白不计。字数必须在要求范围内，宁少勿多。
只输出这一段文字。`;

/** 补写请求用到的公共材料（服务端生成的写作材料：全局事实设定、事实处理要求）。 */
export interface LayoutSupplementMaterials {
  readonly facts: string;
  readonly decisions: { readonly global_facts_requirements: string };
}

/** 各节共用的公共材料（单独一条 user 消息，与桌面版 sharedInput 逐字相同）。 */
export function layoutSupplementSharedInput(materials: LayoutSupplementMaterials): string {
  return `全局事实设定（完整内容）：\n${materials.facts}\n\n本项目事实缺失处理要求：\n${materials.decisions.global_facts_requirements}`;
}

/** 预热公共前缀的日志标题与说明（多于一处时先发，与桌面版 warmPromptPrefix 的参数相同）。 */
export const LAYOUT_SUPPLEMENT_WARMUP_LOG_TITLE = '格式补写-公共前缀预热';
export const LAYOUT_SUPPLEMENT_WARMUP_LABEL = '格式补写公共材料';

/** 补写结果不可用：说明交回模型修正（同一对话追问一次）。 */
export class LayoutSupplementOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayoutSupplementOutputError';
  }
}

export interface LayoutSupplementRequest {
  readonly logTitle: string;
  readonly messages: ChatMessage[];
  /** 检查一次回复；不可用时抛出（说明交回模型，见 requestWithFollowUp）。通过时为补写的一段纯文本。 */
  evaluate(reply: string): FollowUpEvaluation<string>;
}

/**
 * 一处留白的补写请求与结果检查（与桌面版 supplementLayoutGaps 中每处的部分相同）：located 为请求前按本节当前 HTML 定位的结果；
 * 字数上限为建议字数，下限为其 70%（向上取整）；超过上限的结果不可用，少于下限的作为备选并追问一次。
 */
export function layoutSupplementRequest(input: {
  readonly materials: LayoutSupplementMaterials;
  readonly section: ContentWritingTarget;
  readonly gap: Pick<LayoutGap, 'suggested_words'>;
  readonly located: Pick<LocatedLayoutGap, 'preceding' | 'caption'>;
}): LayoutSupplementRequest {
  const { materials, section, gap, located } = input;
  const maximum = gap.suggested_words;
  const minimum = Math.ceil(maximum * LAYOUT_MIN_RATIO);
  const plan = section.content_plan as { writing_focus?: unknown } | undefined;
  const chapterPath = typeof section.chapter_path === 'string' && section.chapter_path ? section.chapter_path : section.title;
  const focus = (typeof plan?.writing_focus === 'string' && plan.writing_focus) || '未提供';
  return {
    logTitle: `格式补写-${section.number}-${section.title}`,
    messages: sharedPrefixMessages(
      LAYOUT_SUPPLEMENT_SYSTEM,
      layoutSupplementSharedInput(materials),
      `本节：${section.number} ${section.title}（${chapterPath}）\n本节写作重点：${focus}\n补写位置前文：\n${located.preceding || '无'}\n其后图片的图注：${located.caption || '无'}\n补写字数：${minimum}～${maximum} 字。`,
    ),
    evaluate(reply) {
      const content = extractAiSource(reply, 'text').replace(/\s*\n\s*/g, '').trim();
      if (!content) throw new LayoutSupplementOutputError('没有输出文字');
      if (/[<>]/.test(content)) throw new LayoutSupplementOutputError('只输出一段纯文本，不使用 HTML 标签');
      const words = countReadableWords(content);
      if (words > maximum) {
        return { feedback: `本次补写 ${words} 字，超过上限 ${maximum} 字。请删减到 ${minimum}～${maximum} 字，只输出一段纯文本。`, reason: `补写 ${words} 字，超过上限 ${maximum} 字` };
      }
      if (words < minimum) {
        return { value: content, distance: maximum - words, feedback: `本次补写 ${words} 字，少于 ${minimum} 字。请补充到 ${minimum}～${maximum} 字，只输出一段纯文本。`, reason: `补写 ${words} 字，少于 ${minimum} 字` };
      }
      return { accept: true, value: content };
    },
  };
}

// ---- 补写的一次调用 ----

/** 一处要补写的留白。 */
export interface LayoutSupplementItem {
  readonly job: LayoutJob;
  readonly gap: LayoutGap;
  readonly section: ContentWritingTarget;
  readonly key: string;
}

const targetOf = (targets: ReadonlyMap<string, ContentWritingTarget>, sectionId: string): ContentWritingTarget => {
  const section = targets.get(sectionId);
  // jobs 来自本轮目标小节，缺少是程序错误。
  if (!section) throw new TypeError(`缺少小节 ${sectionId} 的写作目标`);
  return section;
};
const sectionHtml = (sections: ReadonlyMap<string, string>, section: ContentWritingTarget): string => {
  const html = sections.get(section.file);
  // 文件不存在或过大由调用方在调用前处理（8.10h3），这里缺少是程序错误。
  if (html === undefined) throw new TypeError(`缺少小节 ${section.file} 的 HTML`);
  return html;
};

/**
 * 一次调用的开始（与桌面版 supplementLayoutGaps 的开头相同）：清除服务端请求失败的记录（继续时重试；结果不可用的不再重试），
 * 要补写的位置为没有失败记录、且尚未插入补写段落的。targets 为本轮目标（id → 目标），sections 为小节文件 → 当前 HTML。
 */
export function startLayoutSupplement(
  state: LayoutCheckState,
  targets: ReadonlyMap<string, ContentWritingTarget>,
  sections: ReadonlyMap<string, string>,
): { state: LayoutCheckState; items: LayoutSupplementItem[] } {
  const failures = Object.fromEntries(Object.entries(state.failures).filter(([, failure]) => !failure.retry));
  const next: LayoutCheckState = { ...state, failures };
  const items = next.jobs
    .flatMap((job) => job.gaps.map((gap) => ({ job, gap, section: targetOf(targets, job.section_id), key: layoutGapKey(job.section_id, gap) })))
    .filter((item) => !next.failures[item.key] && !locateLayoutGap(sectionHtml(sections, item.section), item.gap)?.inserted);
  return { state: next, items };
}

/** 一处补写失败（未写回）：原因记入失败记录，retry 为服务端请求失败（继续时重试）。 */
export function recordLayoutFailure(state: LayoutCheckState, item: LayoutSupplementItem, error: { readonly message: string; readonly retry: boolean }): LayoutCheckState {
  return { ...state, failures: { ...state.failures, [item.key]: { reason: error.message, retry: error.retry } } };
}

/**
 * 各节的完成（与桌面版 settle 相同）：一节的位置全部处理完、且都补写成功时计入 completed_section_ids。本轮结束的复查
 * （finishLayoutSupplement）按文件重新给出，这里只是本轮执行中的进度。
 */
export function createLayoutSettlement(items: readonly LayoutSupplementItem[]): (state: LayoutCheckState, item: LayoutSupplementItem, ok: boolean) => LayoutCheckState {
  const pending = new Map<string, number>();
  for (const item of items) pending.set(item.job.section_id, (pending.get(item.job.section_id) ?? 0) + 1);
  const failed = new Set<string>();
  return (state, item, ok) => {
    if (!ok) failed.add(item.job.section_id);
    const left = pending.get(item.job.section_id)! - 1;
    pending.set(item.job.section_id, left);
    if (left || failed.has(item.job.section_id)) return state;
    return { ...state, completed_section_ids: [...new Set([...state.completed_section_ids, item.job.section_id])] };
  };
}

/**
 * 本轮结束按文件复查（与桌面版 supplementLayoutGaps 的结尾相同）：全部位置已插入补写的小节完成，其余位置连同原因（没有失败记录的
 * 为“补写未完成”）记入 failed_gaps；submission 置为 {}。
 */
export function finishLayoutSupplement(
  state: LayoutCheckState,
  targets: ReadonlyMap<string, ContentWritingTarget>,
  sections: ReadonlyMap<string, string>,
): LayoutCheckState {
  const completed: string[] = [];
  const failedGaps: LayoutFailedGap[] = [];
  for (const job of state.jobs) {
    const section = targetOf(targets, job.section_id);
    const html = sectionHtml(sections, section);
    const missing = job.gaps.filter((gap) => !locateLayoutGap(html, gap)?.inserted);
    if (!missing.length) completed.push(job.section_id);
    for (const gap of missing) {
      failedGaps.push({
        section_id: job.section_id, number: section.number, title: section.title, figure_id: gap.figure_ids?.[0] || '',
        reason: state.failures[layoutGapKey(job.section_id, gap)]?.reason || '补写未完成',
      });
    }
  }
  return { ...state, completed_section_ids: completed, failed_gaps: failedGaps, submission: {} };
}

// ---- 提示词、结果与日志 ----

/** 阶段提示词只交代调用工具；定位、补写、核对和写回都由工具完成（与桌面版 buildLayoutPrompt 逐字相同）。 */
export function buildLayoutPrompt(state: Pick<LayoutCheckState, 'jobs' | 'submission'>): string {
  if (state.submission) {
    return `格式补写已经完成。调用 ${SUPPLEMENT_LAYOUT_SECTIONS_TOOL} 读取结果，并在该调用上设置 task_complete=true；不要读取或修改正文，也不要调用其他工具。`;
  }
  const gaps = state.jobs.reduce((sum, job) => sum + job.gaps.length, 0);
  return `正文生成、字数校正、一致性审计及可选的去表格已结束。程序已按当前模板导出 Word 并检测页栏留白：共 ${state.jobs.length} 个小节、${gaps} 处需要在图片前补写文字。调用 ${SUPPLEMENT_LAYOUT_SECTIONS_TOOL}，并在该调用上设置 task_complete=true。工具由程序按图片定位、生成补写段落、核对字数并写回；不要读取或修改正文，也不要调用其他工具。工具返回后本阶段结束，程序随后重新导出复查。工具报错时按错误说明重新调用。`;
}

/** 工具结果：补写完成的小节数和未补写位置原因（与桌面版 layoutSupplementResult 相同）。 */
export function layoutSupplementResult(state: LayoutCheckState): {
  sections: number;
  completed: number;
  failed: { number: string; title: string; figure_id: string; reason: string }[];
} {
  return {
    sections: state.jobs.length,
    completed: state.completed_section_ids.length,
    failed: state.failed_gaps.map(({ number, title, figure_id, reason }) => ({ number, title, figure_id, reason })),
  };
}

/** 格式自检完成时的任务日志（与桌面版 onLayoutProgress 在 completed 时写的相同）：先列补写失败的位置，再列复查后仍有的留白。 */
export function layoutCheckCompletedLog(state: LayoutCheckState): string {
  const gaps = state.jobs.reduce((sum, job) => sum + job.gaps.length, 0);
  const supplement = gaps
    ? `格式补写：补写 ${gaps - state.failed_gaps.length} 处` +
      (state.failed_gaps.length ? `，${state.failed_gaps.length} 处未补写——${state.failed_gaps.map((item) => `${item.number} ${item.title} 图 ${item.figure_id || '未定位'} 前（${item.reason}）`).join('；')}` : '') +
      '。'
    : '';
  return supplement + (state.remaining_gaps.length
    ? `格式自检补写后仍有 ${state.remaining_gaps.length} 处明显留白，本轮不再补写：${state.remaining_gaps.map((gap) => `第${gap.page}页第${gap.column}栏约${gap.gap_cm}cm`).join('；')}`
    : gaps ? '复查未发现需要补写的明显页栏留白。' : '格式自检完成，未发现本次目标小节中需要补写的明显页栏留白。');
}
