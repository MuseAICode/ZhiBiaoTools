// 小节 Word 预览的预览副本（路线图第 8 步 8.12c；docs/SERVER_DESIGN.md 第 7.84 节），与桌面版 contentGenerationOutput.cjs 的
// previewContentSection 交给 Word 助手的 HTML 逐字相同。顺序不能调换：
// 1. 补齐提示词结束标签（closeOpenTemplates），使并入模板的图片回到 figure；
// 2. figure 自身的第一张图片（含被加粗或链接包裹的）没有引用，或引用的图片不可用时，整个 figure 换成一段文字“图片生成中：图注”。
//    桌面版按工作区中的文件是否存在判断，Web 版按产物是否是本项目可见的图片（已完成、未被替换）判断，可用的编号由调用方给出；
// 3. 其余结构问题再按 convertibleHtml 修复（在 2 之后，避免尚无图片的 figure 被修复删除）。
//
// 只处理副本，入库的正文不回写；修复与替换的结果只交给断网的 export-section 沙箱。
// 测试按桌面版对同一输入的结果逐条核对（tests/export/sectionPreview.test.ts）。
import { defaultTreeAdapter, parseFragment, serialize } from 'parse5';
import { parseSection } from '../technicalPlan/contentImageProtection.ts';
import { convertibleHtml } from '../technicalPlan/contentWordConversion.ts';
import { attribute, closeOpenTemplates, descendants, isElement, ownImages } from '../technicalPlan/htmlStructure.ts';
import { replaceWith, textContent } from '../technicalPlan/htmlStructureRepair.ts';

export interface SectionPreviewCopy {
  readonly html: string;
  /** 换成“图片生成中”的配图数。 */
  readonly pendingImages: number;
}

/** 由入库的正文生成预览副本（见文件头）。available 判断引用的图片是否可用。 */
export function sectionPreviewHtml(source: string, available: (assetRef: string) => boolean): SectionPreviewCopy {
  const closed = closeOpenTemplates(source).html;
  const root = parseSection(closed);
  let pendingImages = 0;
  for (const figure of descendants(root).filter((node) => node.tagName === 'figure')) {
    const image = ownImages(figure)[0];
    const reference = image && attribute(image, 'data-app-asset-ref');
    if (reference && available(reference)) continue;
    const caption = figure.childNodes
      .filter((child) => isElement(child) && child.tagName === 'figcaption')
      .map(textContent)
      .join('')
      .trim();
    const [notice] = parseFragment('<p></p>').childNodes;
    if (!notice || !isElement(notice)) throw new Error('unexpected fragment');
    defaultTreeAdapter.insertText(notice, `图片生成中${caption ? `：${caption}` : ''}`);
    replaceWith(figure, [notice]);
    pendingImages += 1;
  }
  return { html: convertibleHtml(pendingImages > 0 ? serialize(root) : closed).html, pendingImages };
}
