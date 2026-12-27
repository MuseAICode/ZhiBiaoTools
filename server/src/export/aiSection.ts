// 整本导出中一个 AI 小节的正文（路线图第 8 步 8.12a；docs/SERVER_DESIGN.md 第 7.82 节），取代桌面版 technicalPlanExport.cjs 的 readAiSection
// 与 inspect（导出前的结构检查）。来源只有已入库的正文（technical_plan_section_bodies，入队时取进快照），不读 agent 沙箱、工作区与检查点。
//
// - 核对：再按入库的同一规则（normalizeSectionHtml，受限 HTML 白名单）规范化一次，结果必须与快照逐字相同，配图引用必须是产物 id，并按
//   桌面版导出前的规则检查结构（findHtmlStructureIssues，含源码完整性）。入库时已保证，这里是兜底（绕过入库规则的数据、收紧规则之前的旧
//   正文）：不合规的小节不导出正文，提示用户修改或重新生成，其余照常导出（#183 用户决定 2，不实现桌面版的自动修复）；
// - 转换器内部标记（APPMARK…）：助手用它们标出标题、图注与自检位置，按段落文字识别；正文写有这样的文字时可以伪造标题编号，或使整本
//   转换失败（文末的 APPMARKLAYOUT 段落）。AI 正文是不可信内容，含这类文字（包括拆在多个行内标签中的）的小节按不合规处理；
// - 没有引用的配图（尚未生成）：助手遇到没有引用的 img 会使整本失败，这里按助手对缺图的写法原位改为文字提示并保留图注，正文照常导出
//   （#183 用户决定 3；桌面版整节不导出）。有引用而产物不可用的由助手原位提示。
import { defaultTreeAdapter, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { attribute, childrenOf, closest, descendants, findHtmlStructureIssues, isElement } from '../technicalPlan/htmlStructure.ts';
import { prepareSectionBody, SectionBodyRejectedError } from '../technicalPlan/sectionBodies.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

/** 助手内部标记的共同前缀（openxmlhelper 的 RestrictedHtmlDocumentRenderer / RestrictedHtmlWordInserter）。 */
const CONVERTER_MARKER = 'APPMARK';

/** 小节中的一处配图，按文档顺序。 */
export interface SectionImage {
  /** 产物 id；没有引用（尚未生成）时为 null，已在原位改为文字提示。 */
  assetRef: string | null;
  /** 图注，没有时为图片说明（alt），用于让用户找到位置；纯文本。 */
  caption: string;
}

export type DocumentAiSection =
  | { readonly valid: true; readonly html: string; readonly images: readonly SectionImage[] }
  | { readonly valid: false };

function textOf(node: ChildNode): string {
  if (node.nodeName === '#text') return (node as DefaultTreeAdapterTypes.TextNode).value;
  return isElement(node) ? childrenOf(node).map(textOf).join('') : '';
}

function paragraph(text: string, emphasized: boolean): Element {
  const p = defaultTreeAdapter.createElement('p', 'http://www.w3.org/1999/xhtml' as Element['namespaceURI'], []);
  if (!emphasized) defaultTreeAdapter.insertText(p, text);
  else {
    const em = defaultTreeAdapter.createElement('em', p.namespaceURI, []);
    defaultTreeAdapter.insertText(em, text);
    defaultTreeAdapter.appendChild(p, em);
  }
  return p;
}

/** 核对一节已入库的正文，返回可以放进整本 HTML 的正文与配图（见文件头）。 */
export function prepareAiSection(source: string): DocumentAiSection {
  try {
    if (prepareSectionBody(source).html !== source) return { valid: false };
  } catch (error) {
    if (error instanceof SectionBodyRejectedError) return { valid: false };
    throw error;
  }
  if (findHtmlStructureIssues(source, { checkSourceCompleteness: true }).length > 0) return { valid: false };
  const fragment = parseFragment(source);
  if (source.includes(CONVERTER_MARKER) || fragment.childNodes.map(textOf).join('').includes(CONVERTER_MARKER)) return { valid: false };

  let replaced = false;
  const images = descendants(fragment).filter((node) => node.tagName === 'img').map((img): SectionImage => {
    // 结构检查已保证 img 是 figure 的直接子元素。
    const figure = closest(img, 'figure')!;
    const figcaption = figure.childNodes.find((child) => isElement(child) && child.tagName === 'figcaption');
    const captionText = figcaption ? textOf(figcaption).trim() : '';
    const alt = (attribute(img, 'alt') ?? '').trim();
    const assetRef = (attribute(img, 'data-app-asset-ref') ?? '').trim() || null;
    if (assetRef === null) {
      const parent = figure.parentNode!;
      const notices = [paragraph(alt ? `[图片无法导出：${alt}]` : '[图片无法导出]', true), ...(captionText ? [paragraph(captionText, false)] : [])];
      for (const notice of notices) defaultTreeAdapter.insertBefore(parent, notice, figure);
      defaultTreeAdapter.detachNode(figure);
      replaced = true;
    }
    return { assetRef, caption: captionText || alt };
  });
  return { valid: true, html: replaced ? serialize(fragment) : source, images };
}

/** 逐节核对快照中的 AI 正文。每节之间让出事件循环：整本正文可以有几十 MiB，不能长时间挡住 worker 的续租与其他任务。 */
export async function prepareAiSections(sources: ReadonlyMap<string, string>, signal?: AbortSignal): Promise<Map<string, DocumentAiSection>> {
  const prepared = new Map<string, DocumentAiSection>();
  for (const [id, source] of sources) {
    if (signal?.aborted) break;
    prepared.set(id, prepareAiSection(source));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return prepared;
}
