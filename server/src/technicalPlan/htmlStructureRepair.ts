// 小节 HTML 的结构修复（路线图第 8 步 8.10g2；docs/SERVER_DESIGN.md 第 7.69 节），与桌面版 client/electron/utils/htmlStructure.cjs 的
// repairHtmlStructure（及其 placeFigure）相同：只用于小节 Word 转换的副本（contentWordConversion.ts 的 convertibleHtml），源 HTML 不回写。
//
// 桌面版用 cheerio（parse5 + htmlparser2 树）解析并就地修改，这里直接用 parse5 的默认树，按 cheerio 1.2.0 的规则还原同样的结果
// （树的遍历规则见 htmlStructure.ts 的说明，解析与序列化同 contentImageProtection.ts 的 parseSection）：
// - after / replaceWith：锚点没有父节点时不插入；after 的锚点不是元素（如移出的注释）时同样不插入（cheerio 只在可含子节点的节点后插入），
//   所以 figure 中注释之后的内容留在原处，新建的段落与拆出的 figure 不进入文档——与桌面版相同；
// - `$('<tag></tag>')` 按片段解析新建（与 cheerio 相同，解析结果可能不止一个节点或为空）；`.attr(对象)` 改已有属性的值、没有时追加到末尾；
// - text() 取全部文本节点（含 script / style 与 <template> 的内容，不含注释）；find 进入 <template> 的内容；
// - 节点的父节点：<template> 的内容中的顶层节点为内容片段（不是元素），cheerio 中为 template 唯一的根节点，两者都不算元素。
// 测试按桌面版对同一输入的结果逐条核对（tests/technicalPlan/htmlStructureRepair.test.ts）。
//
// 本模块处理的是入库后的正文（不可信输入）；修复副本只交给 export-section 沙箱，不另做清洗。
import { defaultTreeAdapter, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { parseSection } from './contentImageProtection.ts';
import {
  attribute,
  closeOpenTemplates,
  closest,
  descendants,
  FIGURE_SIZES,
  invalidEndTags,
  isElement,
  ownImages,
  stripInvalidEndTags,
} from './htmlStructure.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type Template = DefaultTreeAdapterTypes.Template;
type TextNode = DefaultTreeAdapterTypes.TextNode;

// 这些容器可直接放置块级 figure；段落、标题及加粗、链接等行内包裹中的图片须在图片位置拆开包裹（与桌面版相同）。
const FIGURE_CONTAINERS = new Set(['li', 'td', 'th', 'blockquote', 'div', 'section', 'dd']);

const isText = (node: ChildNode): node is TextNode => node.nodeName === '#text';

/** 可修改的子节点数组：template 的子节点在它的内容中。 */
function childList(parent: ParentNode): ChildNode[] {
  if (isElement(parent) && parent.tagName === 'template') return (parent as Template).content.childNodes;
  return parent.childNodes;
}

/** 从父节点中移除（cheerio 的 remove）。 */
function detach(node: ChildNode): void {
  const parent = node.parentNode;
  if (parent) {
    const siblings = childList(parent);
    const index = siblings.lastIndexOf(node);
    if (index >= 0) siblings.splice(index, 1);
  }
  node.parentNode = null;
}

/** 依次插入到 parent 的第 index 个位置（先从原位置移除，cheerio 的 uniqueSplice）。 */
function insertAt(parent: ParentNode, index: number, nodes: readonly ChildNode[]): void {
  for (const node of nodes) detach(node);
  childList(parent).splice(index, 0, ...nodes);
  for (const node of nodes) node.parentNode = parent;
}

/** cheerio 的 after：在每个锚点之后插入（除最后一个锚点外都插入副本）；锚点须是元素且有父节点，否则跳过。 */
function insertAfter(anchors: readonly ChildNode[], nodes: readonly ChildNode[]): void {
  anchors.forEach((anchor, index) => {
    const parent = anchor.parentNode;
    if (!isElement(anchor) || !parent || !childList(parent).includes(anchor)) return;
    const items = index < anchors.length - 1 ? nodes.map(cloneNode) : nodes;
    for (const item of items) detach(item);
    insertAt(parent, childList(parent).indexOf(anchor) + 1, items);
  });
}

/** cheerio 的 replaceWith：没有父节点时不替换。小节预览的占位（src/export/sectionPreview.ts）共用。 */
export function replaceWith(node: ChildNode, nodes: readonly ChildNode[]): void {
  const parent = node.parentNode;
  if (!parent) return;
  for (const item of nodes) detach(item);
  const siblings = childList(parent);
  siblings.splice(siblings.indexOf(node), 1, ...nodes);
  for (const item of nodes) item.parentNode = parent;
  if (!nodes.includes(node)) node.parentNode = null;
}

/** cheerio 的 `$('<tag ...></tag>')`：按片段解析，返回顶层节点。 */
function create(html: string): ChildNode[] {
  return [...parseFragment(html, { scriptingEnabled: true }).childNodes];
}

/** cheerio 的 attr(name, value)：已有时改值（位置不变），没有时追加。 */
function setAttribute(node: Element, name: string, value: string): void {
  const existing = node.attrs.find((attr) => attr.name === name);
  if (existing) existing.value = value;
  else node.attrs.push({ name, value });
}

/** domhandler 的 cloneNode(node, true)。 */
function cloneNode(node: ChildNode): ChildNode {
  if (isText(node)) return defaultTreeAdapter.createTextNode(node.value);
  if (!isElement(node)) return defaultTreeAdapter.createCommentNode((node as DefaultTreeAdapterTypes.CommentNode).data);
  const clone = defaultTreeAdapter.createElement(node.tagName, node.namespaceURI, node.attrs.map((attr) => ({ ...attr })));
  if (clone.tagName === 'template') defaultTreeAdapter.setTemplateContent(clone as Template, defaultTreeAdapter.createDocumentFragment());
  for (const child of childList(node)) {
    const copy = cloneNode(child);
    childList(clone).push(copy);
    copy.parentNode = clone.tagName === 'template' ? (clone as Template).content : clone;
  }
  return clone;
}

/** cheerio 的 append：把 nodes 追加到每个元素，除最后一个外都追加副本。 */
function append(targets: readonly ChildNode[], nodes: readonly ChildNode[]): void {
  const elements = targets.filter(isElement);
  elements.forEach((element, index) => {
    const items = index < elements.length - 1 ? nodes.map(cloneNode) : nodes;
    insertAt(element, childList(element).length, items);
  });
}

/** domutils 的 textContent（cheerio 的 text()）：文本节点的文字，元素取全部后代（含 template 的内容），注释为空。 */
export function textContent(node: ChildNode): string {
  if (isText(node)) return node.value;
  if (!isElement(node)) return '';
  return childList(node).map(textContent).join('');
}

const directImages = (figure: Element): Element[] => figure.childNodes.filter((child): child is Element => isElement(child) && child.tagName === 'img');

/**
 * 游离图片就地放入 figure：图片在段落、标题或行内包裹中时，从图片位置逐层拆开包裹，图片之后的内容移入同名新元素，figure 插在前后两部分
 * 之间，保持图文顺序；同段多图依次拆分。拆出后只剩空白的部分删除（与桌面版 placeFigure 相同）。
 */
function placeFigure(img: Element, figure: ChildNode[]): void {
  let node: ChildNode = img;
  let tail: ChildNode[] | null = null;
  for (;;) {
    const parent: ParentNode | null = node.parentNode;
    // htmlparser2 树中 script / style 的 type 不是 'tag'。
    if (!parent || !isElement(parent) || parent.tagName === 'script' || parent.tagName === 'style' || FIGURE_CONTAINERS.has(parent.tagName)) break;
    const siblings = childList(parent);
    const rest = siblings.slice(siblings.indexOf(node) + 1);
    tail = null;
    if (rest.length) {
      tail = create(`<${parent.tagName}></${parent.tagName}>`);
      for (const element of tail.filter(isElement)) {
        for (const attr of parent.attrs) if (attr.name !== 'id') setAttribute(element, attr.name, attr.value);
      }
      append(tail, rest);
      insertAfter([parent], tail);
    }
    node = parent;
  }
  if (node === img) {
    replaceWith(img, figure);
    return;
  }
  insertAfter([node], figure);
  detach(img);
  for (const part of [[node], tail].filter((item): item is ChildNode[] => Boolean(item))) {
    const text = part.map(textContent).join('');
    const blocks = part.some((item) => isElement(item) && descendants(item).some((child) => ['img', 'table', 'figure'].includes(child.tagName)));
    if (!text.trim() && !blocks) part.forEach(detach);
  }
}

/**
 * 按小节独立解析以补齐未闭合元素，并把 figure 调整为 Word 转换可接受的结构（与桌面版 repairHtmlStructure 逐字相同，修复说明的文字与
 * 顺序相同）。先补齐提示词模板并删除异常标记，被并入模板的图片和正文回到原位，后续修复不会把它们随 figure 删除。
 */
export function repairHtmlStructure(html: unknown): { html: string; repairs: string[] } {
  const templates = closeOpenTemplates(html);
  const markers = invalidEndTags(templates.html).length;
  const root = parseSection(stripInvalidEndTags(templates.html));
  const repairs: string[] = [];
  if (templates.closed) repairs.push(`补齐 ${templates.closed} 处提示词结束标签 </template>`);
  if (markers) repairs.push(`删除 ${markers} 处异常结束标记`);
  const label = (figure: Element) => `figure${attribute(figure, 'id') ? `#${attribute(figure, 'id')}` : ''}`;
  // 文档顺序即由外到内：误入 figure 的正文和嵌套 figure 先移到其后，再轮到被移出的 figure 自身。
  for (const figure of descendants(root).filter((node) => node.tagName === 'figure')) {
    if (!directImages(figure).length) {
      const wrapped = ownImages(figure)[0];
      if (wrapped) {
        insertAt(figure, 0, [wrapped]);
        repairs.push(`${label(figure)} 的图片移为直接子元素`);
      }
    }
    if (!FIGURE_SIZES.has((attribute(figure, 'data-app-size') || '').trim())) {
      setAttribute(figure, 'data-app-size', 'wide');
      repairs.push(`${label(figure)} 补充画框比例`);
    }
    // 多出的图片各自拆成同比例的 figure；误入的正文和嵌套 figure 依原顺序移到其后。
    const fit = attribute(figure, 'data-app-fit');
    const frame: [string, string][] = [['data-app-size', attribute(figure, 'data-app-size')!], ...(fit ? [['data-app-fit', fit] as [string, string]] : [])];
    const [image, ...extraImages] = directImages(figure);
    // cheerio 中 anchor 是节点集合：移过一次之后即不再是 figure 自身（即使没有插入成功）。
    let anchor: readonly ChildNode[] = [figure];
    let movedAny = false;
    for (const child of [...figure.childNodes]) {
      if (child === image || (isElement(child) && ['figcaption', 'template'].includes(child.tagName))) continue;
      if (isText(child) && !child.value.trim()) continue;
      let moved: ChildNode[];
      if (isElement(child) && extraImages.includes(child)) {
        moved = create('<figure></figure>');
        for (const element of moved.filter(isElement)) for (const [name, value] of frame) setAttribute(element, name, value);
        append(moved, [child]);
      } else if (isText(child)) {
        moved = create('<p></p>');
        for (const element of moved.filter(isElement)) {
          childList(element).splice(0).forEach((item) => { item.parentNode = null; });
          defaultTreeAdapter.insertText(element, child.value.trim());
        }
        detach(child);
      } else {
        moved = [child];
      }
      insertAfter(anchor, moved);
      anchor = moved;
      movedAny = true;
    }
    if (movedAny) repairs.push(`${label(figure)} 内的其他内容移到图片之后`);
    if (!image) {
      detach(figure);
      repairs.push(`移除缺少图片的 ${label(figure)}`);
    }
  }
  for (const img of descendants(root).filter((node) => node.tagName === 'img')) {
    if (closest(img, 'figure')) continue;
    const figure = create('<figure data-app-size="wide" data-app-fit="contain"></figure>');
    append(figure, [cloneNode(img)]);
    placeFigure(img, figure);
    repairs.push('游离图片放入 figure');
  }
  return { html: serialize(root), repairs: [...new Set(repairs)] };
}
