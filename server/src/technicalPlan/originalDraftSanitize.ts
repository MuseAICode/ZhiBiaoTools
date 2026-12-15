// 原方案底稿的清洗（路线图第 8 步 8.11c；docs/SERVER_DESIGN.md 第 7.78 节）：原方案按不可信内容处理。还原阶段校验通过后，程序按原文范围
// 逐字重建的底稿在保存前先经这里清洗，再写进目录节点、交给写作阶段：
// - 隐藏的内容整段删除：HTML 注释；带 hidden 属性、aria-hidden="true"，或 style 中 display:none、visibility:hidden / collapse、
//   font-size:0、opacity:0 的元素（连同其中的文字）；不会显示的元素 script、style、template、noscript、title、head 等，以及会加载
//   外部资源的 iframe、object、embed、svg、math、video、audio、picture、source、link、meta、base 等；
// - 链接只保留文字：HTML 的 <a> / <area> 去掉标签、保留其中的文字；Markdown 的 [文字](地址)、[文字][引用] 只留文字，引用定义行
//   （[引用]: 地址）与自动链接（<https://…>）删除；
// - 图片只保留本项目原方案的原图（isOriginalImage：解析任务入库的、属于本项目这份原方案的图片产物地址）：其他图片（远程地址、
//   data: 地址、别的项目或文件的产物）整张删除，Markdown 图片与 HTML 的 <img> 相同；
// - 其余文字逐字不变（按 parse5 给出的原文位置删除，不重新序列化，不转义 &、< 等字符）。
//
// 未闭合的隐藏元素按 HTML 的规则会一直延续到文末；这里只删到所在的段落为止（下一个空行），然后重新解析剩下的内容（避免一处
// 未闭合的标签吞掉后面的可见正文）。清洗反复进行直到结果不再变化（有上限），嵌套的链接、图片等拆开后再次检查。
//
// 不处理的情形（不能可靠判断，按可见文字保留）：文字颜色与背景相同、字号很小但不为 0、定位到页面之外等样式上的“隐藏”。这些文字在写作
// 阶段与其他正文一样按不可信内容处理，入库时经 8.10a 的白名单（style 等属性删除）。
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** 整个删除（连同内容）的元素：不会显示，或会加载外部资源。 */
const REMOVED_ELEMENTS = new Set([
  'script', 'style', 'template', 'noscript', 'noembed', 'noframes', 'title', 'head', 'iframe', 'frame', 'frameset', 'object',
  'embed', 'applet', 'svg', 'math', 'video', 'audio', 'picture', 'source', 'track', 'link', 'meta', 'base', 'canvas', 'map',
  'form', 'input', 'button', 'select', 'textarea', 'dialog', 'portal',
]);
/** 去掉标签、保留文字的元素（链接）。 */
const LINK_ELEMENTS = new Set(['a', 'area']);
const HIDING_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|font-size\s*:\s*0*(?:\.0+)?(?:[a-z%]+)?\s*(?:!important)?\s*(?:;|$)|opacity\s*:\s*0*(?:\.0+)?\s*(?:!important)?\s*(?:;|$))/i;
const MAX_PASSES = 16;

export interface OriginalDraftSanitizeOptions {
  /** 是否为本项目原方案的原图地址（/api/artifacts/<产物 id>/content）。 */
  readonly isOriginalImage: (url: string) => boolean;
}

interface Cut {
  readonly start: number;
  readonly end: number;
}

function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function attribute(element: Element, name: string): string | null {
  return element.attrs.find((item) => item.name.toLowerCase() === name)?.value ?? null;
}

function isHidden(element: Element): boolean {
  if (attribute(element, 'hidden') !== null) return true;
  if ((attribute(element, 'aria-hidden') ?? '').trim().toLowerCase() === 'true') return true;
  const style = attribute(element, 'style');
  return style !== null && HIDING_STYLE.test(style.replace(/\/\*[\s\S]*?\*\//g, ''));
}

/** 元素的原文范围：有结束标签时到结束标签为止；没有时只到所在段落为止（见文件头）。 */
function elementRange(element: Element, content: string): Cut | null {
  const location = element.sourceCodeLocation;
  if (!location) return null;
  if (location.endTag) return { start: location.startOffset, end: location.endOffset };
  const startTagEnd = location.startTag?.endOffset ?? location.startOffset;
  const paragraphEnd = content.indexOf('\n\n', startTagEnd);
  const end = paragraphEnd < 0 ? location.endOffset : Math.min(location.endOffset, paragraphEnd);
  return { start: location.startOffset, end: Math.max(end, startTagEnd) };
}

function collectCuts(parent: { childNodes: Node[] }, content: string, options: OriginalDraftSanitizeOptions, cuts: Cut[]): void {
  for (const node of parent.childNodes) {
    if (node.nodeName === '#comment') {
      const location = node.sourceCodeLocation;
      if (location) cuts.push({ start: location.startOffset, end: location.endOffset });
      continue;
    }
    if (!isElement(node)) continue;
    const tag = node.tagName.toLowerCase();
    const location = node.sourceCodeLocation;
    if (REMOVED_ELEMENTS.has(tag) || isHidden(node)) {
      const range = elementRange(node, content);
      if (range) cuts.push(range);
      else collectCuts(node, content, options, cuts);
      continue;
    }
    if (tag === 'img') {
      const src = (attribute(node, 'src') ?? '').trim();
      const keep = options.isOriginalImage(src) && attribute(node, 'srcset') === null;
      if (!keep && location) cuts.push({ start: location.startOffset, end: location.endOffset });
      continue;
    }
    if (LINK_ELEMENTS.has(tag) && location) {
      if (location.startTag) cuts.push({ start: location.startTag.startOffset, end: location.startTag.endOffset });
      if (location.endTag) cuts.push({ start: location.endTag.startOffset, end: location.endTag.endOffset });
    }
    collectCuts(node, content, options, cuts);
  }
}

function applyCuts(content: string, cuts: readonly Cut[]): string {
  if (!cuts.length) return content;
  const sorted = [...cuts].sort((a, b) => a.start - b.start || b.end - a.end);
  let result = '';
  let position = 0;
  for (const cut of sorted) {
    if (cut.end <= position) continue;
    if (cut.start > position) result += content.slice(position, cut.start);
    position = Math.max(position, cut.end);
  }
  return result + content.slice(position);
}

function htmlPass(content: string, options: OriginalDraftSanitizeOptions): string {
  if (!/[<]/.test(content)) return content;
  const fragment = parseFragment(content, { sourceCodeLocationInfo: true });
  const cuts: Cut[] = [];
  collectCuts(fragment, content, options, cuts);
  return applyCuts(content, cuts);
}

const MARKDOWN_IMAGE = /!\[([^\]\n]*)\]\(\s*<?([^)\s>]*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
const MARKDOWN_LINK = /(?<!!)\[([^\]\n]*)\]\([^)\n]*\)/g;
const MARKDOWN_REFERENCE_LINK = /(?<!!)\[([^\]\n]+)\]\[[^\]\n]*\]/g;
const MARKDOWN_REFERENCE_IMAGE = /!\[[^\]\n]*\]\[[^\]\n]*\]/g;
const MARKDOWN_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[^\n]*(?:\n|$)/gm;
const AUTOLINK = /<[a-z][a-z0-9+.-]{1,31}:[^<>\s]*>|<[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>/gi;

function markdownPass(content: string, options: OriginalDraftSanitizeOptions): string {
  return content
    .replace(MARKDOWN_DEFINITION, '')
    .replace(MARKDOWN_IMAGE, (whole, _alt: string, url: string) => (options.isOriginalImage(url) ? whole : ''))
    .replace(MARKDOWN_REFERENCE_IMAGE, '')
    .replace(MARKDOWN_LINK, (_whole, text: string) => text)
    .replace(MARKDOWN_REFERENCE_LINK, (_whole, text: string) => text)
    .replace(AUTOLINK, '');
}

/** 清洗一节底稿（见文件头）：返回清洗后的底稿（统一换行、去掉首尾空白）。 */
export function sanitizeOriginalDraft(content: string, options: OriginalDraftSanitizeOptions): string {
  let current = String(content || '').replace(/\r\n?/g, '\n');
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = markdownPass(htmlPass(current, options), options);
    if (next === current) break;
    current = next;
  }
  return current.trim();
}
