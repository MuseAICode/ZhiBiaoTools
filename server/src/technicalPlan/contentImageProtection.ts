// 正文写作阶段的图片保护（路线图第 8 步 8.10c3b1、8.10d4；docs/SERVER_DESIGN.md 第 7.47、7.56 节），取代桌面版
// contentGenerationEditTools.cjs 的 createContentImageProtection、imageStructure、imageBlocks 与 captureImages。
//
// 桌面版在 check-word-count 确认全部正文就绪后进入保护：记录各目标小节的图片结构与原始图片块（提交时比对），并经 setActiveTools 把
// Agent 可用的工具换成 WORD_ADJUSTMENT_TOOLS（不再有 generate-sections 与配图工具），另在 beforeToolCall 中拒绝其他工具。
// Web 版一条提示词的工具在发出时已经确定（沙箱内的桩、令牌的工具范围），提示词执行期间不能换；改为由执行者一侧的长时工具在执行前
// 检查保护状态：进入保护后 generate-sections 与配图工具按 AgentToolRequestRejection 交回 Agent，说明与桌面版 beforeToolCall 的相同。
// 保护状态随任务的 checkpoint 保存（state()），续跑时传回。
//
// 图片结构与原始图片块（8.10d4）：
// - imageStructure、imageBlocks 与桌面版（cheerio 1.2.0）对同一输入的结果逐字相同：桌面版用 cheerio（parse5 + htmlparser2 树）解析，这里
//   直接用 parse5 的默认树，按 cheerio 的规则还原（htmlStructure.ts 的说明）：`$('figure, img')`、`$('table')`、find 进入 <template> 的内容；
//   imageStructure 的 parents 沿真实父链（穿过 template），imageBlocks 的 `$(node).parents(...)` 到 template 内容的根即停止；属性按
//   htmlparser2 树的 attribs（以不带前缀的属性名为键）；`$.html(node)` 即 parse5 的 serializeOuter；
// - 进入保护时按各目标小节当时的 HTML 记录（captureContentImageRecords）；提交校验与 fix-submission-issues 的复查在保护开始后比对
//   （contentSubmission.ts 的 image-block 问题，附原始图片块）；未进入保护时不比对（桌面版 recorded 返回 null）。
//
// 与桌面版的差异（#138 说明）：
// 1. 记录的保存：桌面版存在工作区外的任务目录（baseline.saveRecord）。Web 版没有工作区外的任务目录，checkpoint 至多 1 MiB，记录写进
//    工作区的 程序记录/图片保护记录.json 并登记为受保护文件（写作阶段的 persist：baseline.write，原件在 worker 的内存中、登记随
//    checkpoint 保存，Agent 改动后还原，平台只用原件）；续跑后原件不可用时按当前文件补建（与桌面版“旧任务缺少记录时按当前文件补建”相同）；
// 2. 记录的形状：图片结构只存 SHA-256（只用于比对是否相同，桌面版存整段字符串），原始图片块原样保存；
// 3. 记录的上限：序列化后超过 CONTENT_IMAGE_RECORD_MAX_BYTES 时不进入保护、交回 Agent（桌面版不限）。上限保证提交问题清单
//    （附原始图片块）不超过工作区单个文件的写入上限。
import { createHash } from 'node:crypto';
import { parseFragment, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';
import { AgentToolRequestRejection } from '../agent/toolRequests.ts';
import { childrenOf, isElement } from './htmlStructure.ts';

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** 图片保护记录在工作区中的路径（登记为受保护文件，见文件头差异第 1 项）。 */
export const CONTENT_IMAGE_RECORD_FILE = '程序记录/图片保护记录.json';
/** 图片保护记录序列化后的上限（见文件头差异第 3 项）。 */
export const CONTENT_IMAGE_RECORD_MAX_BYTES = 6 * 1024 * 1024;
/** 记录超过上限时交回 Agent 的说明。 */
export const CONTENT_IMAGE_RECORD_TOO_LARGE_MESSAGE = '含图片的表格与图片块合计过大，无法启用图片保护；请精简含图片的表格后再调用。';

/** 保护状态（写进任务的 checkpoint）。 */
export interface ContentImageProtectionState {
  readonly active: boolean;
}

/** 一节在保护开始时的图片记录。 */
export interface ContentImageRecord {
  /** imageStructure 的 SHA-256（十六进制）。 */
  readonly structureSha256: string;
  /** 原始图片块（imageBlocks）。 */
  readonly blocks: readonly string[];
}

/** 各目标小节的记录（键为小节文件）。 */
export type ContentImageRecords = Readonly<Record<string, ContentImageRecord>>;

export interface ContentImageProtection {
  /** 是否已进入保护。 */
  readonly active: boolean;
  /**
   * 进入保护（已进入时不变）：按各目标小节当前的 HTML（键为小节文件）记录图片结构与原始图片块，经 persist 保存后才进入。记录超过
   * 上限时抛 AgentToolRequestRejection，不进入。
   */
  enter(sections: ReadonlyMap<string, string>): Promise<void>;
  /** 保护期间不能执行的业务工具：已进入保护时抛 AgentToolRequestRejection（桌面版 beforeToolCall 的说明）。 */
  assertToolAllowed(name: string): void;
  /** 保护开始后返回该小节的图片记录；未进入保护（或没有记录）时为 null。 */
  recorded(file: string): ContentImageRecord | null;
  state(): ContentImageProtectionState;
}

export interface ContentImageProtectionOptions {
  /** 已进入保护时的记录（续跑时由写作阶段读出或补建）。 */
  readonly records?: ContentImageRecords | null;
  /** 保存记录（写作阶段：写入工作区并登记为受保护文件）；不给出时只保存在内存中。 */
  readonly persist?: (content: Buffer) => Promise<void>;
}

/** 解析 checkpoint 中的保护状态（不合法时抛 TypeError：checkpoint 由执行者写下，不合法是程序错误）。 */
export function parseContentImageProtectionState(raw: unknown): ContentImageProtectionState {
  if (raw === null || raw === undefined) return { active: false };
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1 || typeof (raw as Record<string, unknown>).active !== 'boolean') {
    throw new TypeError('图片保护的状态不合法');
  }
  return { active: (raw as { active: boolean }).active };
}

interface VisitedElement {
  readonly node: Element;
  /** 真实父链上的元素（近者在前，穿过 template）。 */
  readonly ancestors: readonly Element[];
  /** cheerio 的 parents（近者在前，到 template 内容的根即停止）。 */
  readonly scopedAncestors: readonly Element[];
}

// 先序遍历全部元素（与 cheerio 的选择器相同，进入 template 的内容），同时记下两种父链。
function visitElements(root: ParentNode): VisitedElement[] {
  const result: VisitedElement[] = [];
  const walk = (parent: ParentNode, ancestors: readonly Element[], scopedAncestors: readonly Element[]) => {
    for (const child of childrenOf(parent)) {
      if (!isElement(child)) continue;
      result.push({ node: child, ancestors, scopedAncestors });
      walk(child, [child, ...ancestors], child.tagName === 'template' ? [] : [child, ...scopedAncestors]);
    }
  };
  walk(root, [], []);
  return result;
}

// htmlparser2 树的 attribs 以不带前缀的属性名为键（如 svg 中的 xlink:href 与 href 是同一个键）：同名时取后者的值与命名空间、前者的位置。
// 解析后按此合并，序列化（$.html）与属性比对都以合并后的为准。
function collapseAttributes(node: Element): void {
  const merged = new Map<string, Element['attrs'][number]>();
  for (const attr of node.attrs) merged.set(attr.name, attr);
  if (merged.size !== node.attrs.length) node.attrs = [...merged.values()];
}

/**
 * 按 cheerio 的 load(html, null, false) 解析小节（CRLF 先换成 LF，属性按 htmlparser2 树合并）；序列化（parse5 的 serialize /
 * serializeOuter）与桌面版的 $.html() 逐字相同。字数校正的图片块与表格占位（contentWordAdjust.ts）共用。
 */
export function parseSection(html: string): ParentNode {
  const root = parseFragment(String(html).replace(/\r\n/g, '\n'), { scriptingEnabled: true });
  for (const { node } of visitElements(root)) collapseAttributes(node);
  return root;
}
const isImageNode = (node: Element): boolean => node.tagName === 'figure' || node.tagName === 'img';

// 属性按名称排序（与桌面版相同用 localeCompare；同名的已由 collapseAttributes 合并）。
function sortedAttributes(node: Element): Record<string, string> {
  return Object.fromEntries(node.attrs.map((attr) => [attr.name, attr.value] as const).sort(([a], [b]) => a.localeCompare(b)));
}

const TABLE_TAGS = new Set(['table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th']);

type LayoutNode = { image: number } | { tag: string; attributes: Record<string, string>; children: LayoutNode[] };

/** 只提取图片及其承载结构（与桌面版 imageStructure 逐字相同）；表格里的普通说明文字不属于图片保护范围。 */
export function imageStructure(html: string): string {
  const all = visitElements(parseSection(html));
  const images = all.filter(({ node, ancestors }) => isImageNode(node) && !ancestors.some((parent) => parent.tagName === 'figure'));
  const imageIndex = new Map(images.map(({ node }, index) => [node, index]));
  // 保留表格布局和图片所在单元格，忽略普通文字及其段落/列表包装。
  const layout = (node: Element): LayoutNode[] => {
    const index = imageIndex.get(node);
    if (index !== undefined) return [{ image: index }];
    const children = childrenOf(node).flatMap((child) => (isElement(child) ? layout(child) : []));
    return TABLE_TAGS.has(node.tagName) ? [{ tag: node.tagName, attributes: sortedAttributes(node), children }] : children;
  };
  const tables = all.filter(({ node }) => node.tagName === 'table' && visitElements(node).some((item) => isImageNode(item.node)));
  return JSON.stringify({
    images: images.map(({ node, ancestors }) => ({
      html: serializeOuter(node),
      parents: ancestors.map((parent) => ({ tag: parent.tagName, attributes: sortedAttributes(parent) })),
    })),
    tables: tables.map(({ node }) => layout(node)),
  });
}

/** 原始图片块（与桌面版 imageBlocks 逐字相同）：含图片的表格整体作为一块，其余为顶层 figure 或游离 img，按出现顺序。 */
export function imageBlocks(html: string): string[] {
  const blocks: Element[] = [];
  for (const { node, scopedAncestors } of visitElements(parseSection(html))) {
    if (!isImageNode(node) || scopedAncestors.some((parent) => parent.tagName === 'figure')) continue;
    const tables = scopedAncestors.filter((parent) => parent.tagName === 'table');
    const block = tables.length ? tables[tables.length - 1]! : node;
    if (!blocks.includes(block)) blocks.push(block);
  }
  return blocks.map((node) => serializeOuter(node));
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 一节当前的图片结构是否与记录相同。 */
export function matchesContentImageRecord(html: string, record: ContentImageRecord): boolean {
  return sha256(imageStructure(html)) === record.structureSha256;
}

/** 按各小节当前的 HTML 记录图片结构与原始图片块（桌面版 captureImages；不存在的小节由调用方略去）。 */
export function captureContentImageRecords(sections: ReadonlyMap<string, string>): ContentImageRecords {
  return Object.fromEntries([...sections].map(([file, html]) => [file, { structureSha256: sha256(imageStructure(html)), blocks: imageBlocks(html) }]));
}

/** 记录的序列化；超过 CONTENT_IMAGE_RECORD_MAX_BYTES 时为 null。 */
export function serializeContentImageRecords(records: ContentImageRecords): Buffer | null {
  const content = Buffer.from(JSON.stringify({ version: 1, sections: records }), 'utf8');
  return content.length > CONTENT_IMAGE_RECORD_MAX_BYTES ? null : content;
}

/** 解析保存的记录（只解析本模块写下的原件；不合法时抛 TypeError，属程序错误）。 */
export function parseContentImageRecords(content: Buffer): ContentImageRecords {
  const raw = JSON.parse(content.toString('utf8')) as unknown;
  const sections = typeof raw === 'object' && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>).version === 1
    ? (raw as Record<string, unknown>).sections
    : undefined;
  if (typeof sections !== 'object' || sections === null || Array.isArray(sections)) throw new TypeError('图片保护的记录不合法');
  const records: Record<string, ContentImageRecord> = Object.create(null) as Record<string, ContentImageRecord>;
  for (const [file, value] of Object.entries(sections)) {
    const record = value as Record<string, unknown> | null;
    if (
      typeof record !== 'object' || record === null || typeof record.structureSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.structureSha256) ||
      !Array.isArray(record.blocks) || !record.blocks.every((block) => typeof block === 'string')
    ) {
      throw new TypeError('图片保护的记录不合法');
    }
    records[file] = { structureSha256: record.structureSha256, blocks: record.blocks as string[] };
  }
  return records;
}

export function createContentImageProtection(state?: ContentImageProtectionState, options: ContentImageProtectionOptions = {}): ContentImageProtection {
  let active = parseContentImageProtectionState(state ?? null).active;
  let records: ContentImageRecords | null = active ? (options.records ?? null) : null;
  return {
    get active() {
      return active;
    },
    async enter(sections) {
      if (active) return;
      const captured = captureContentImageRecords(sections);
      const content = serializeContentImageRecords(captured);
      if (content === null) throw new AgentToolRequestRejection(CONTENT_IMAGE_RECORD_TOO_LARGE_MESSAGE);
      await options.persist?.(content);
      records = captured;
      active = true;
    },
    assertToolAllowed(name: string) {
      if (active) throw new AgentToolRequestRejection(`正文编辑期间不能调用 ${name}，请只调整文字并保留图片。`);
    },
    recorded(file) {
      return active && records !== null && Object.hasOwn(records, file) ? records[file]! : null;
    },
    state: () => ({ active }),
  };
}
