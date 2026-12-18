// 正文配图的纯逻辑（路线图第 8 步 8.10d1；docs/SERVER_DESIGN.md 第 7.52 节），取代桌面版 client/electron/services/
// contentGenerationImageTools.cjs 中不读写文件、不调用模型与渲染的部分，与桌面版逐项相同：
// - 小节中的配图（readSectionImages）：每个 figure 的 image_id、生成方式、画框比例、提示词、图注、当前引用与文件是否存在、是否原方案图片、
//   布局（单张或所在图片表格的 data-app-preset）；结构不合格时整节报错，说明与桌面版相同；
// - list-section-images 的结果（listSectionImages）：交给模型的统计、程序清单 `程序清单/正文图片清单.json` 的内容；
// - 回填（applySectionImageReferences）：按小节合并，只改 img 的 data-app-asset-ref（按解析器给出的原文位置，其余字符不变），同一小节
//   任何一项不合格时整节不写；
// - 生成与转图的一批（planSectionImageBatch、sectionImageBatchOutput）：同一任务文件中 image_id 不重复、按最新正文确认图片位置、已有有效
//   图片跳过（regenerate 明确要求替换，原方案图片始终复用），交给模型的统计；
// - 请求：HTML / Mermaid 源码的系统提示词（buildImageSourcePrompt）、AI 生图的提示词与参数（contentAiImageRequest，风格说明见
//   aiImageStyles.ts 的 buildImageStylePrompt）；
// - 四个任务文件（配图生成、HTML转图、Mermaid转图、图片回填）的读取与校验（readContentImageTask，与桌面版 readTaskFile 相同）。
//
// 桌面版用 cheerio（parse5 + htmlparser2 树）解析，这里直接用 parse5 的默认树（与 htmlStructure.ts 相同的遍历规则，进入 <template> 的
// 内容）。测试按桌面版对同一工作区的结果逐条核对（tests/technicalPlan/contentSectionImages.test.ts，cheerio 预先生成对照数据）。
//
// 本模块只处理文字，不读写工作区与数据库、不调用模型与渲染：工作区中的文件由调用方经 run.readFiles 读出后传入（files：路径 → 内容，
// 不存在为 null；existingFiles：确认是文件的工作区路径，按 contentImageWorkspacePath 规范化），要写回的小节由调用方经 run.writeFiles 写入。
// 业务工具的执行见 contentSectionImageTools.ts（清单与回填，8.10d2）；生图与渲染、图片入库随 8.10d3 起各项。正文、提示词、任务文件都是 Agent 与模型写的不可信输入，
// 只按固定规则解析，结果中的文字按不可信纯文本交回 Agent。
import { Ajv } from 'ajv';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { AI_IMAGE_STYLES, buildImageStylePrompt } from './aiImageStyles.ts';
import { compactResults } from './contentSectionWriting.ts';
import { contentImageWorkspacePath } from './contentSubmission.ts';
import { CONTENT_IMAGE_TASK_DIRS, CONTENT_TASK_FILE_SCHEMAS, TASK_FILE_WRITING, taskFilePath, type ContentImageTaskDirs, type ContentTaskFileKey } from './contentWriting.ts';
import { attribute, childrenOf, closest, descendants, isElement } from './htmlStructure.ts';

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ElementLocation = NonNullable<Element['sourceCodeLocation']>;

/** 正文图片清单（与桌面版 LIST_FILES.images 相同）。 */
export const CONTENT_IMAGES_LIST_FILE = '程序清单/正文图片清单.json';

/** 清单目录下的正文图片清单（章节重写在 程序清单/单节修改 下，与桌面版 `${listDir}/正文图片清单.json` 相同，8.11d1）。 */
export function contentImagesListFile(dirs: ContentImageTaskDirs = CONTENT_IMAGE_TASK_DIRS): string {
  return `${dirs.listDir}/正文图片清单.json`;
}

/** 配图的业务工具名（与桌面版相同）。 */
export const LIST_SECTION_IMAGES_TOOL = 'list-section-images';
export const APPLY_SECTION_IMAGES_TOOL = 'apply-section-images';
export const GENERATE_SECTION_IMAGES_TOOL = 'generate-section-images';
export const RENDER_HTML_IMAGE_TOOL = 'render-html-image';
export const RENDER_MERMAID_IMAGE_TOOL = 'render-mermaid-image';

/** 配图不合格（正文结构、图片标识、引用、任务文件）：说明与桌面版相同，交给 Agent 修正后重试。 */
export class ContentImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentImageError';
  }
}

/** 本轮目标小节（file 为工作区中的正文路径）；restoredImageRefs 为本节底稿中原图的工作区副本路径（8.11b2 接入，与桌面版 restored_content.images 的 asset_ref 相同）。 */
export interface ContentImageSection {
  readonly id: string;
  readonly file: string;
  readonly restoredImageRefs?: readonly string[];
}

export type ImageGeneration = 'aiImage' | 'htmlImage' | 'mermaid';
export type ImageFrameSize = 'square' | 'wide' | 'tall' | 'panorama';
const GENERATIONS: ReadonlySet<string> = new Set(['aiImage', 'htmlImage', 'mermaid']);
const FRAME_SIZES: ReadonlySet<string> = new Set(['square', 'wide', 'tall', 'panorama']);

/** 交给模型的一张图（与桌面版 list-section-images 中每张图的字段与顺序相同）。 */
export interface ListedSectionImage {
  readonly image_id: string;
  readonly figure_id: string;
  readonly generation: ImageGeneration;
  readonly frame_size: ImageFrameSize;
  readonly prompt: string;
  readonly alt: string;
  readonly caption: string;
  readonly asset_ref: string;
  readonly asset_exists: boolean;
  readonly reused_original: boolean;
  readonly fit: string;
}

/** 小节中的一张图（含布局与原文位置，供统计与回填）。 */
export interface SectionImage extends ListedSectionImage {
  readonly section_id: string;
  readonly file: string;
  /** single，或所在图片表格的 data-app-preset（没有时为空字符串）。 */
  readonly layout: string;
  /** 所在的图片表格（统计布局组数时按表格计数）。 */
  readonly table: Element | undefined;
  /** 图文表格中左格的图（可以没有图注）。 */
  readonly image_text_left: boolean;
  readonly location: ElementLocation | undefined;
}

/** 正文中的配图引用对应的工作区路径；不是工作区内使用正斜杠的相对路径时抛出（与桌面版 resolveImageWorkspaceFile 相同）。 */
export function resolveImageWorkspacePath(reference: string): string {
  const path = contentImageWorkspacePath(reference);
  if (path === null) throw new ContentImageError('图片或源码路径必须是当前工作区内使用正斜杠的相对路径');
  return path;
}

/** 正文文件不存在时的说明（桌面版为读取文件的系统错误，含本机路径；Web 版不给出工作区以外的路径）。 */
export function missingSectionFileMessage(file: string): string {
  return `正文文件不存在：${file}`;
}

/** 正文文件超过读取上限时的说明（8.10d2；桌面版没有读取上限）。 */
export function oversizedSectionFileMessage(file: string): string {
  return `小节 HTML 文件过大，无法读取：${file}`;
}

/** 元素中全部文字（与 cheerio 的 text() 相同：进入 template 的内容，含 script / style 中的文字，不含注释）。 */
function textContent(node: ParentNode): string {
  let text = '';
  for (const child of childrenOf(node)) {
    if (child.nodeName === '#text') text += (child as DefaultTreeAdapterTypes.TextNode).value;
    else if (isElement(child)) text += textContent(child);
  }
  return text;
}

/** 同级中位于前面的 td（与 cheerio 的 prevAll('td') 相同）。 */
function previousCells(node: Element): number {
  const parent = node.parentNode;
  if (!parent) return 0;
  const siblings = childrenOf(parent);
  let count = 0;
  for (const sibling of siblings) {
    if (sibling === node) break;
    if (isElement(sibling) && sibling.tagName === 'td') count += 1;
  }
  return count;
}

const imageId = (sectionId: string, figureId: string): string => `${encodeURIComponent(sectionId)}/${encodeURIComponent(figureId)}`;

/**
 * 读取一节的配图（与桌面版 readSectionImages 相同的检查与顺序）：html 为正文（不存在时为 null），existingFiles 为工作区中确认是文件的路径。
 * 不重新序列化 HTML，回填时按原文位置修改。
 */
export function readSectionImages(section: ContentImageSection, html: string | null, existingFiles: ReadonlySet<string>): { html: string; images: SectionImage[] } {
  resolveImageWorkspacePath(section.file);
  if (html === null) throw new ContentImageError(missingSectionFileMessage(section.file));
  const root = parseFragment(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
  const all = descendants(root);
  const ids = new Set<string>();
  const restored = new Set(section.restoredImageRefs ?? []);
  const images = all
    .filter((node) => node.tagName === 'figure')
    .map((figure): SectionImage => {
      const id = attribute(figure, 'id');
      if (!id?.trim() || ids.has(id)) throw new ContentImageError(`小节 ${section.id} 的 figure id 为空或重复：${id || '空'}`);
      ids.add(id);
      const inner = descendants(figure);
      const image = inner.filter((node) => node.tagName === 'img');
      const prompt = inner.filter((node) => node.tagName === 'template' && attribute(node, 'data-app-role') === 'prompt');
      const generation = attribute(figure, 'data-app-generation');
      const frameSize = attribute(figure, 'data-app-size');
      if (inner.some((node) => node.tagName === 'figure') || image.length !== 1 || prompt.length !== 1 || !textContent(prompt[0]!).trim()) {
        throw new ContentImageError(`图片 ${id} 必须有一个 img 和一个非空提示词，不能嵌套 figure`);
      }
      if (!generation || !GENERATIONS.has(generation) || !frameSize || !FRAME_SIZES.has(frameSize)) {
        throw new ContentImageError(`图片 ${id} 的生成方式或画框比例无效`);
      }
      const img = image[0]!;
      const reference = attribute(img, 'data-app-asset-ref') || '';
      const table = closest(figure, 'table');
      const layout = table ? attribute(table, 'data-app-preset') || '' : 'single';
      const exists = reference ? existingFiles.has(resolveImageWorkspacePath(reference)) : false;
      const cell = closest(figure, 'td');
      return {
        image_id: imageId(section.id, id),
        section_id: section.id,
        file: section.file,
        figure_id: id,
        generation: generation as ImageGeneration,
        frame_size: frameSize as ImageFrameSize,
        prompt: textContent(prompt[0]!).trim(),
        alt: attribute(img, 'alt') || '',
        caption: inner
          .filter((node) => node.tagName === 'figcaption')
          .map(textContent)
          .join('')
          .trim(),
        asset_ref: reference,
        asset_exists: exists,
        reused_original: reference.startsWith('原图/') || restored.has(reference),
        fit: attribute(figure, 'data-app-fit') || '',
        layout,
        table: table ?? undefined,
        image_text_left: layout === 'imageText' && (cell === null || previousCells(cell) === 0),
        location: img.sourceCodeLocation ?? undefined,
      };
    });
  if (all.filter((node) => node.tagName === 'img').length !== images.length) {
    throw new ContentImageError(`小节 ${section.id} 存在 figure 之外的图片，请先修复正文结构`);
  }
  return { html, images };
}

/**
 * 按调用方读出的文件读取一节的配图：files 为正文路径 → 内容（不存在为 null），tooLarge 为超过读取上限、没有读出内容的正文路径
 * （8.10d2，说明见 oversizedSectionFileMessage）。
 */
function readTargetImages(
  section: ContentImageSection,
  files: ReadonlyMap<string, string | null>,
  existingFiles: ReadonlySet<string>,
  tooLarge: ReadonlySet<string>,
): { html: string; images: SectionImage[] } {
  if (tooLarge.has(section.file)) {
    resolveImageWorkspacePath(section.file);
    throw new ContentImageError(oversizedSectionFileMessage(section.file));
  }
  return readSectionImages(section, files.get(section.file) ?? null, existingFiles);
}

/** 交给模型的字段（去掉小节、文件、布局与位置；与桌面版的解构相同）。 */
function listed(image: SectionImage): ListedSectionImage {
  return {
    image_id: image.image_id,
    figure_id: image.figure_id,
    generation: image.generation,
    frame_size: image.frame_size,
    prompt: image.prompt,
    alt: image.alt,
    caption: image.caption,
    asset_ref: image.asset_ref,
    asset_exists: image.asset_exists,
    reused_original: image.reused_original,
    fit: image.fit,
  };
}

/** 正文中各 img 的引用对应的工作区路径（调用方据此确认哪些图片文件存在；不合格的引用不列出，读取时按桌面版报错）。 */
export function sectionImageReferencePaths(html: string): string[] {
  const root = parseFragment(html, { scriptingEnabled: true });
  const paths = new Set<string>();
  for (const node of descendants(root)) {
    if (node.tagName !== 'img') continue;
    const path = contentImageWorkspacePath(attribute(node, 'data-app-asset-ref') || '');
    if (path !== null) paths.add(path);
  }
  return [...paths];
}

// ---- list-section-images ----

export interface SectionImagesSummary {
  readonly new_images: number;
  readonly reused_original_images: number;
  readonly new_images_by_generation: Record<string, number>;
  readonly new_layout_groups: Record<string, number>;
  readonly missing_caption: string[];
  readonly missing_fit: string[];
  readonly missing_asset: string[];
}

export type SectionImagesListResult =
  | { readonly section_id: string; readonly status: 'success'; readonly images: ListedSectionImage[] }
  | { readonly section_id: string; readonly status: 'error'; readonly error: string };

export interface SectionImagesListOutput {
  /** 交给模型的结果（与桌面版工具结果的 text 相同，JSON.stringify 后交回）。 */
  readonly text: Record<string, unknown>;
  /** 要写入的程序清单（不传 section_ids 时）：内容与桌面版 writeListFile 相同。 */
  readonly listFile: { readonly path: string; readonly content: string } | null;
  readonly summary: SectionImagesSummary;
  readonly results: SectionImagesListResult[];
}

const count = <T>(list: readonly T[], key: (item: T) => string): Record<string, number> =>
  list.reduce<Record<string, number>>((counts, item) => ({ ...counts, [key(item)]: (counts[key(item)] || 0) + 1 }), {});

/**
 * list-section-images（与桌面版相同）：sectionIds 未给出时读取全部目标，完整清单写入程序清单，模型只接收数量统计与读取失败的小节；
 * 给出时只读这些小节、直接返回明细，不改写清单。files 为正文路径 → 内容（不存在为 null），tooLarge 见 readTargetImages。
 */
export function listSectionImages(
  targets: ReadonlyMap<string, ContentImageSection>,
  sectionIds: readonly string[] | undefined,
  files: ReadonlyMap<string, string | null>,
  existingFiles: ReadonlySet<string>,
  tooLarge: ReadonlySet<string> = new Set(),
  dirs: ContentImageTaskDirs = CONTENT_IMAGE_TASK_DIRS,
): SectionImagesListOutput {
  const listFile = contentImagesListFile(dirs);
  const parsed: SectionImage[] = [];
  const results = (sectionIds ?? [...targets.keys()]).map((id): SectionImagesListResult => {
    try {
      const target = targets.get(id);
      if (!target) throw new ContentImageError(`不能读取非目标小节：${id}`);
      const { images } = readTargetImages(target, files, existingFiles, tooLarge);
      parsed.push(...images);
      return { section_id: id, status: 'success', images: images.map(listed) };
    } catch (error) {
      return { section_id: id, status: 'error', error: (error as Error).message };
    }
  });
  const added = parsed.filter((image) => !image.reused_original);
  const tables = new Set(added.filter((image) => image.table).map((image) => image.table!));
  const summary: SectionImagesSummary = {
    new_images: added.length,
    reused_original_images: parsed.length - added.length,
    new_images_by_generation: { aiImage: 0, htmlImage: 0, mermaid: 0, ...count(added, (image) => image.generation) },
    new_layout_groups: {
      single: added.filter((image) => image.layout === 'single').length,
      imageText: 0,
      threeImages: 0,
      fourImages: 0,
      ...count([...tables], (table) => attribute(table, 'data-app-preset') || 'unknown'),
    },
    missing_caption: parsed.filter((image) => !image.caption && !image.image_text_left).map((image) => image.image_id),
    missing_fit: parsed.filter((image) => !image.fit).map((image) => image.image_id),
    missing_asset: parsed.filter((image) => !image.asset_exists).map((image) => image.image_id),
  };
  const shown = results.filter((result) => result.status !== 'success' || result.images.length);
  if (sectionIds) return { text: { summary, results: shown }, listFile: null, summary, results };
  const { missing_caption, missing_fit, missing_asset, ...counts } = summary;
  const errors = results.filter((result) => result.status !== 'success');
  return {
    text: {
      file: listFile,
      summary: { ...counts, missing_caption_count: missing_caption.length, missing_fit_count: missing_fit.length, missing_asset_count: missing_asset.length },
      ...(errors.length ? { errors } : {}),
    },
    listFile: { path: listFile, content: JSON.stringify({ summary, results: shown }, null, 2) },
    summary,
    results,
  };
}

// ---- 回填 ----

export interface ImageReferenceItem {
  readonly image_id: string;
  readonly asset_ref: string;
  readonly previous_asset_ref: string;
}

export type ImageReferenceResult =
  | { readonly image_id: string; readonly section_id?: string; readonly status: 'success'; readonly asset_ref: string }
  | { readonly image_id: string; readonly section_id?: string; readonly status: 'error'; readonly error: string };

interface RangeEdit {
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

/** 只替换或插入图片引用属性（与桌面版 imageReferenceEdit 相同）：位置来自解析器，其他原始字符不变。 */
function imageReferenceEdit(html: string, image: SectionImage, assetRef: string): RangeEdit {
  const location = image.location;
  if (!location?.startTag) throw new ContentImageError(`无法定位图片原始标签：${image.image_id}`);
  const attr = location.attrs?.['data-app-asset-ref'];
  const value = assetRef.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const text = `data-app-asset-ref="${value}"`;
  if (attr) return { start: attr.startOffset, end: attr.endOffset, newText: text };
  const tag = html.slice(location.startTag.startOffset, location.startTag.endOffset);
  const closing = tag.search(/\s*\/?>$/);
  if (closing < 0) throw new ContentImageError(`无法定位图片标签结尾：${image.image_id}`);
  const offset = location.startTag.startOffset + closing;
  return { start: offset, end: offset, newText: ` ${text}` };
}

/** 按位置修改（与桌面版 textEdit.cjs 的 applyRangeEdits 在这里用到的部分相同：换行与原文一致、不重叠、内容须有变化）。 */
function applyRangeEdits(source: string, edits: readonly RangeEdit[]): string {
  const crlf = source.includes('\r\n');
  const errors: string[] = [];
  const planned: RangeEdit[] = [];
  edits.forEach((edit, index) => {
    const normalized = edit.newText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const newText = crlf ? normalized.replace(/\n/g, '\r\n') : normalized;
    if (source.slice(edit.start, edit.end) === newText) errors.push(`rangeEdit[${index}] 替换内容没有变化`);
    else planned.push({ start: edit.start, end: edit.end, newText });
  });
  const ordered = [...planned].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.start < ordered[index - 1]!.end) {
      errors.push(`edit ranges overlap: ${ordered[index - 1]!.start}-${ordered[index - 1]!.end} and ${ordered[index]!.start}-${ordered[index]!.end}`);
      break;
    }
  }
  if (errors.length) throw new ContentImageError(errors.join('；'));
  let content = source;
  for (const edit of [...planned].sort((a, b) => b.start - a.start || b.end - a.end)) content = `${content.slice(0, edit.start)}${edit.newText}${content.slice(edit.end)}`;
  return content;
}

/** 回填可以使用的图片资源（不能是 HTML / Mermaid 源码）。 */
const IMAGE_ASSET = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

/** 回填项中的图片路径（调用方据此确认哪些文件存在；不合格的路径不列出，回填时按桌面版报错）。 */
export function imageReferenceItemPaths(items: readonly { readonly asset_ref: string }[]): string[] {
  return [...new Set(items.map((item) => contentImageWorkspacePath(item.asset_ref)).filter((path): path is string => path !== null))];
}

export interface ImageReferenceOutput {
  /** 与输入同序的结果。 */
  readonly results: ImageReferenceResult[];
  /** 要写回的小节：正文路径 → 修改后的内容（只含有修改的小节）。 */
  readonly writes: Map<string, string>;
}

/**
 * 按小节合并回填（与桌面版 applyImageReferences 相同）：同一小节原子保存、任何一项不合格时整节不写；引用已与 previous_asset_ref
 * 不同时要求刷新清单；与当前引用相同的项不重复修改。批量回填工具与生成、转图后的逐张回填共用。tooLarge 见 readTargetImages。
 */
export function applySectionImageReferences(
  items: readonly ImageReferenceItem[],
  targets: ReadonlyMap<string, ContentImageSection>,
  files: ReadonlyMap<string, string | null>,
  existingFiles: ReadonlySet<string>,
  tooLarge: ReadonlySet<string> = new Set(),
): ImageReferenceOutput {
  const groups = new Map<string, ImageReferenceItem[]>();
  const results = new Map<string, ImageReferenceResult>();
  const writes = new Map<string, string>();
  for (const item of items) {
    try {
      const parts = item.image_id.split('/');
      const id = decodeURIComponent(parts[0]!);
      if (parts.length !== 2 || !targets.has(id)) throw new ContentImageError('图片不属于本次目标小节，请使用清单中的 image_id');
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(item);
    } catch (error) {
      results.set(item.image_id, { image_id: item.image_id, status: 'error', error: (error as Error).message });
    }
  }
  for (const [id, group] of groups) {
    const target = targets.get(id)!;
    try {
      const { html, images: current } = readTargetImages(target, files, existingFiles, tooLarge);
      const edits: RangeEdit[] = [];
      for (const item of group) {
        const image = current.find((candidate) => candidate.image_id === item.image_id);
        if (!image) throw new ContentImageError(`图片标识不存在：${item.image_id}`);
        if (!existingFiles.has(resolveImageWorkspacePath(item.asset_ref))) throw new ContentImageError(`图片文件不存在：${item.asset_ref}`);
        if (!IMAGE_ASSET.test(item.asset_ref)) throw new ContentImageError('回填必须使用图片资源，不能使用 HTML/Mermaid 源码');
        if (image.asset_ref === item.asset_ref) continue;
        if (image.asset_ref !== item.previous_asset_ref) throw new ContentImageError(`图片引用已变化，请刷新清单：${item.image_id}`);
        edits.push(imageReferenceEdit(html, image, item.asset_ref));
      }
      if (edits.length) writes.set(target.file, applyRangeEdits(html, edits));
      for (const item of group) results.set(item.image_id, { image_id: item.image_id, section_id: id, status: 'success', asset_ref: item.asset_ref });
    } catch (error) {
      for (const item of group) results.set(item.image_id, { image_id: item.image_id, section_id: id, status: 'error', error: (error as Error).message });
    }
  }
  return { results: items.map((item) => results.get(item.image_id)!), writes };
}

/** apply-section-images 交给模型的结果（与桌面版相同）：同一任务文件中 image_id 不能重复。 */
export function applySectionImagesTask(
  items: readonly ImageReferenceItem[],
  targets: ReadonlyMap<string, ContentImageSection>,
  files: ReadonlyMap<string, string | null>,
  existingFiles: ReadonlySet<string>,
  tooLarge: ReadonlySet<string> = new Set(),
): ImageReferenceOutput & { readonly text: ReturnType<typeof compactResults<ImageReferenceResult>> } {
  if (new Set(items.map((item) => item.image_id)).size !== items.length) throw new ContentImageError('同一任务文件中回填的 image_id 不能重复');
  const output = applySectionImageReferences(items, targets, files, existingFiles, tooLarge);
  return { ...output, text: compactResults(output.results) };
}

// ---- 生成与转图的一批 ----

export type ImageKind = 'ai' | 'html' | 'mermaid';

/** 一批中的一项（配图生成、HTML转图、Mermaid转图的任务文件；转图时 kind 由工具给出）。 */
export interface SectionImageJob {
  readonly image_id: string;
  readonly kind: ImageKind;
  readonly prompt?: string;
  readonly size?: string;
  readonly title?: string;
  readonly style?: string;
  readonly frame_size?: ImageFrameSize;
  readonly source_file?: string;
  readonly regenerate?: boolean;
}

export interface SectionImageBatch {
  /** 这一项在最新正文中的图片（找不到时抛出，说明与桌面版相同；找不到的图片不请求模型）。 */
  current(job: SectionImageJob): SectionImage;
  /** 已有有效图片（跳过）；原方案图片的文件缺失时抛出（不重新生成，要求修复原图引用）。 */
  completed(job: SectionImageJob): boolean;
  /** 本批涉及的小节（生成成功后逐张回填时重新读取）。 */
  readonly sectionIds: readonly string[];
}

/**
 * 一批开始前（与桌面版 runImageBatch 的开头、readImageReferences、completedImage 相同）：image_id 不能重复；按最新正文确认各图位置，
 * 小节读取失败时其中各项按该说明失败。tooLarge 为超过读取上限、没有读出内容的正文路径（8.10d3a，说明见 oversizedSectionFileMessage）。
 */
export function planSectionImageBatch(
  jobs: readonly SectionImageJob[],
  targets: ReadonlyMap<string, ContentImageSection>,
  files: ReadonlyMap<string, string | null>,
  existingFiles: ReadonlySet<string>,
  tooLarge: ReadonlySet<string> = new Set(),
): SectionImageBatch {
  if (new Set(jobs.map((job) => job.image_id)).size !== jobs.length) throw new ContentImageError('同一任务文件中图片的 image_id 不能重复');
  const references = new Map<string, SectionImage>();
  const errors = new Map<string, string>();
  const sectionIds = [...new Set(jobs.map((job) => decodeURIComponent(job.image_id.split('/')[0]!)))];
  for (const id of sectionIds) {
    try {
      const target = targets.get(id);
      if (!target) throw new ContentImageError('图片不属于本次目标小节，请使用清单中的 image_id');
      for (const image of readTargetImages(target, files, existingFiles, tooLarge).images) references.set(image.image_id, image);
    } catch (error) {
      errors.set(id, (error as Error).message);
    }
  }
  const current = (job: SectionImageJob): SectionImage => {
    if (job.image_id.split('/').length === 2 && references.has(job.image_id)) return references.get(job.image_id)!;
    throw new ContentImageError(errors.get(decodeURIComponent(job.image_id.split('/')[0]!)) || `正文中不存在该图片，请使用清单中的 image_id：${job.image_id}`);
  };
  return {
    current,
    completed(job) {
      const image = current(job);
      if (image.reused_original && !image.asset_exists) throw new ContentImageError('原方案图片不重新生成，请修复原图引用');
      return image.asset_exists && (image.reused_original || !job.regenerate);
    },
    sectionIds,
  };
}

/** 一批中一项的结果（与桌面版 runImageBatch 的 result 相同）。 */
export interface SectionImageJobResult {
  readonly image_id: string;
  readonly kind: ImageKind;
  readonly status: 'success' | 'skipped' | 'needs_repair' | 'error' | 'cancelled';
  readonly stage?: 'generate' | 'render' | 'complete';
  readonly source_file?: string;
  readonly frame_size?: ImageFrameSize;
  readonly asset_ref?: string;
  readonly width?: number;
  readonly height?: number;
  readonly layout_issues?: readonly unknown[];
  readonly error?: string;
  readonly applied?: boolean;
  readonly previous_asset_ref?: string;
  readonly apply_error?: string;
}

/** 一批结束后交给模型的结果（与桌面版相同）：只列未成功或未回填的项；有这样的项时为错误结果。 */
export function sectionImageBatchOutput(
  results: readonly SectionImageJobResult[],
  cancelled: boolean,
): { text: Record<string, unknown>; isError: boolean } {
  const applied = results.filter((result) => result.applied !== undefined);
  const unresolved = results.filter((result) => result.status !== 'skipped' && (result.status !== 'success' || !result.applied));
  return {
    text: {
      total: results.length,
      applied: applied.filter((result) => result.applied).length,
      skipped: results.filter((result) => result.status === 'skipped').length,
      unresolved,
      ...(cancelled ? { cancelled: true } : {}),
    },
    isError: unresolved.length > 0,
  };
}

// ---- 请求 ----

/** HTML 配图的固定设计高度（宽 1240，含四周 40px 内边距；与桌面版相同）。 */
export const HTML_IMAGE_HEIGHTS: Readonly<Record<ImageFrameSize, number>> = Object.freeze({ square: 1240, wide: 827, tall: 1653, panorama: 698 });

/** 并发源码模型的系统提示词（与桌面版 buildImageSourcePrompt 相同）：只处理当前图片，布局规范随请求提供。 */
export function buildImageSourcePrompt(kind: 'html' | 'mermaid', frameSize?: string): string {
  const common =
    '你负责生成投标文件中一张独立配图的源码。只返回源码，不输出 Markdown 围栏或解释。仅使用本次请求提供的内容和数据，不虚构事实、数值或承诺；你没有检索、文件写入或渲染工具，不负责正文编排、生成其他图片或回填正文。';
  if (kind === 'mermaid') {
    return `${common}\n生成 Mermaid 源码：流程图使用 flowchart，思维导图使用 mindmap，实体关系图使用 erDiagram。使用合法语法，正确处理中文标签，节点与连线清晰，避免过度密集。不要生成 HTML。`;
  }
  const height = frameSize !== undefined && Object.hasOwn(HTML_IMAGE_HEIGHTS, frameSize) ? HTML_IMAGE_HEIGHTS[frameSize as ImageFrameSize] : undefined;
  if (!height) throw new ContentImageError('HTML 配图必须提供合法的 frame_size：square、wide、tall 或 panorama');
  return `${common}
生成完整独立 HTML 文档，可用 HTML/CSS/SVG 绘图，不受正文受限 HTML 标签限制；不使用脚本、外部资源或网络依赖。
画布比例为 ${frameSize}，固定设计尺寸为1240×${height}px，以 body 为画布，宽高包含程序统一设置的四周40px内边距，内部可用区域为1160×${height - 80}px；程序按2倍像素输出。保持 body 的 Flex/Grid 布局，不额外包一层画布或重复添加外层边距。
采用正式简洁的配色、清晰层次、统一字体和线条，正文及节点文字不小于24px。标题和主体共同利用可用空间，主体用 Flex/Grid 分配剩余高度，卡片、节点及图形均衡分布，不在底部留下大块空白。
内容不得侵入边距或超出画布，不通过无意义文字、拉伸图形、空卡片或整体缩小内容填满版面，不用隐藏溢出来掩盖裁切。`;
}

/** 源码请求的日志标题（与桌面版相同）。 */
export function imageSourceLogTitle(kind: 'html' | 'mermaid', imageIdValue: string): string {
  return `Agent 配图源码-${kind}-${imageIdValue}`;
}

/**
 * AI 生图的请求（与桌面版 generateImage 的参数与 normalizeImagePrompt 相同）：提示词去掉首尾空白后追加风格说明与统一限制；size 原样
 * 交给 AI 网关（网关按服务商规则检查）；title 只用于日志标题（“AI生图-图名”）。
 */
export function contentAiImageRequest(job: SectionImageJob): { prompt: string; size: string | undefined; logTitle: string } {
  const prompt = String(job.prompt || '').trim();
  if (!prompt) throw new ContentImageError('生图提示词为空');
  return { prompt: buildImageStylePrompt(prompt, job.style), size: job.size, logTitle: job.title ? `AI生图-${job.title}` : 'AI生图' };
}

// ---- 任务文件 ----

export type ContentImageTaskKey = Extract<ContentTaskFileKey, 'images' | 'renderHtml' | 'renderMermaid' | 'applyImages'>;

const ajv = new Ajv({ allErrors: true, strict: true });
const validators = {
  images: ajv.compile(CONTENT_TASK_FILE_SCHEMAS.images),
  renderHtml: ajv.compile(CONTENT_TASK_FILE_SCHEMAS.renderHtml),
  renderMermaid: ajv.compile(CONTENT_TASK_FILE_SCHEMAS.renderMermaid),
  applyImages: ajv.compile(CONTENT_TASK_FILE_SCHEMAS.applyImages),
} as const;

/**
 * 读取配图的任务文件（与桌面版 readTaskFile 相同）：content 为文件内容，不存在时为 null；结构错误交回 Agent 修正。taskDir 为任务文件目录
 * （章节重写为 任务/单节修改，8.11d1）。
 */
export function readContentImageTask(key: 'applyImages', content: string | null, taskDir?: string): ImageReferenceItem[];
export function readContentImageTask(key: Exclude<ContentImageTaskKey, 'applyImages'>, content: string | null, taskDir?: string): SectionImageJob[];
export function readContentImageTask(key: ContentImageTaskKey, content: string | null, taskDir: string = CONTENT_IMAGE_TASK_DIRS.taskDir): ImageReferenceItem[] | SectionImageJob[] {
  const file = taskFilePath(key, taskDir);
  if (content === null) throw new ContentImageError(`请先将任务写入 ${file}，再调用本工具提交`);
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^﻿/, ''));
  } catch (error) {
    throw new ContentImageError(`${file} 不是有效 JSON：${(error as Error).message}`);
  }
  const validate = validators[key];
  if (!validate(value)) throw new ContentImageError(`${file} 格式错误：${ajv.errorsText(validate.errors, { dataVar: file })}`);
  const images = (value as { images: Record<string, unknown>[] }).images;
  if (key === 'renderHtml') return images.map((image) => ({ ...image, kind: 'html' }) as SectionImageJob);
  if (key === 'renderMermaid') return images.map((image) => ({ ...image, kind: 'mermaid' }) as SectionImageJob);
  return images as unknown as ImageReferenceItem[] | SectionImageJob[];
}

// ---- 工具说明（与桌面版相同；沙箱内的桩随 8.10d2 / 8.10d3） ----

const AI_IMAGE_STYLE_OPTIONS = Object.entries(AI_IMAGE_STYLES)
  .map(([key, { label, usage }]) => `${key}=${label}（${usage}）`)
  .join('；');
const SKIP_NOTE = '对应图片已有有效引用时自动跳过，重复提交同一任务文件不会重新生成；需要替换已有图片时该项加 "regenerate": true，原方案图片不重新生成。';

export const SECTION_IMAGE_TOOL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  [LIST_SECTION_IMAGES_TOOL]: '读取正文图片清单',
  [APPLY_SECTION_IMAGES_TOOL]: '批量回填正文图片',
  [GENERATE_SECTION_IMAGES_TOOL]: '批量生成正文图片',
  [RENDER_HTML_IMAGE_TOOL]: '批量 HTML 转图片',
  [RENDER_MERMAID_IMAGE_TOOL]: '批量 Mermaid 转图片',
});

/**
 * 五个配图工具的说明（与桌面版相同；htmlImageOptimization 为生成配置中的“HTML 配图版式优化”，dirs 为任务文件与清单的目录，章节重写为
 * 单节修改 子目录，8.11d1）。
 */
export function sectionImageToolDescriptions(htmlImageOptimization: boolean, dirs: ContentImageTaskDirs = CONTENT_IMAGE_TASK_DIRS): Readonly<Record<string, string>> {
  const taskFile = (key: ContentTaskFileKey) => taskFilePath(key, dirs.taskDir);
  const render = (kind: 'html' | 'mermaid') =>
    `读取 ${taskFile(kind === 'html' ? 'renderHtml' : 'renderMermaid')} 中的全部转图任务并提交，格式为 {"images":[{"image_id":"沿用源码生成时的 image_id","source_file":"当前工作区内的源码相对路径，如 图片/实施流程.${kind === 'html' ? 'html' : 'mmd'}"${kind === 'html' ? ',"frame_size":"与正文 figure 的 data-app-size 一致"' : ''}}]}，源码使用 UTF-8，不带 Markdown 围栏。${kind === 'html' ? 'frame_size 设计尺寸：square=1240×1240，wide=1240×827，tall=1240×1653，panorama=1240×698，尺寸包含四周40px内边距；按此尺寸编写 HTML，程序以 body 为固定画布截图并以2倍像素输出。' : ''}${SKIP_NOTE}${TASK_FILE_WRITING}由现有本地渲染队列控制并发并转为 PNG。每张成功后程序立即回填正文图片引用。返回 total、applied、skipped 和 unresolved，unresolved 只列未成功或回填失败的项及其 status、源码路径、error 或 apply_error。${kind === 'html' && htmlImageOptimization ? '返回 needs_repair 时，按 layout_issues 修改源码后重新渲染，直到成功。' : ''}只对失败或需要修正的项修改源码后重新提交，保留其他结果。`;
  return {
    [LIST_SECTION_IMAGES_TOOL]: `读取本轮目标小节的最新 HTML，整理每张图片的 image_id、生成方式、比例、适配方式、提示词、图注、当前引用及文件存在状态；没有图片的小节不列出。不传 section_ids 时读取全部目标，完整清单写入 ${contentImagesListFile(dirs)}，返回 summary：本轮新增图片数、生成方式分布、各布局组数，以及缺少图注、data-app-fit 或有效引用的图片数量；具体 image_id 见清单文件中的 summary，布局核对和分布统计直接使用 summary。传 section_ids 时只读取这些小节，直接返回其图片明细，不改写清单文件。image_id 原样传给图片工具及回填工具，不自行拼接。reused_original 为原方案图片，只复用、不重新生成。`,
    [APPLY_SECTION_IMAGES_TOOL]: `图片工具已自动回填成功图片，本工具只用于重试 applied=false 的项或修复原图引用。读取 ${taskFile('applyImages')} 中的全部回填项并提交，格式为 {"images":[{"image_id":"清单标识","asset_ref":"图片工具返回的 asset_ref","previous_asset_ref":"图片工具返回的 previous_asset_ref 或清单中的原引用，未填写时为空字符串"}]}。${TASK_FILE_WRITING}按小节合并保存，只修改 img 的 data-app-asset-ref。引用已变化则先刷新清单；同一地址重复提交不会重复修改。未成功的项不要写入，原图直接复用。返回 total、success 和 unresolved（回填失败的项及原因），只在本次所需回填全部成功后标记任务完成。`,
    [GENERATE_SECTION_IMAGES_TOOL]: `读取 ${taskFile('images')} 中的全部图片任务并提交生成，格式为 {"images":[{"image_id":"清单标识","kind":"ai/html/mermaid","prompt":"…"}]}。image_id 原样使用正文图片清单标识，文件内唯一；kind 为 ai、html 或 mermaid。AI 项 prompt 按主体、可见元素、视角景别与构图、环境光线依次正向描述画面，写出区分本图的具体视觉元素，保留与正文画框一致的宽高比例及构图方向；画面形式由 style 决定，不写冲突的风格描述，品牌、水印和无关文字的限制由程序统一追加，无须重复罗列。AI 项必填 size：逐图依据正文 data-app-size 选择对应比例的具体尺寸，square=1:1、wide=3:2、tall=3:4、panorama=16:9，gpt-image-2-1k 模型的 tall 使用 768x1024，不得传画框名称或省略尺寸；必填 style，按该图 template 中注明的画面形式选择：${AI_IMAGE_STYLE_OPTIONS}；可选 title 为简短图名。HTML/Mermaid 项 prompt 写明图片表达目的、准确内容和数据，保留与正文画框一致的宽高比例及构图方向，不只给文件路径或要求模型检索；HTML 项必填 frame_size，与正文 figure 的 data-app-size 一致。${SKIP_NOTE}${TASK_FILE_WRITING}AI 使用生图队列，HTML/Mermaid 使用文本队列生成源码，每张源码完成后立即进入对应本地渲染队列；超限自动排队。每张成功后程序立即回填正文图片引用，无须再调用回填工具。返回 total、applied（本次成功并回填的数量）、skipped（已有图片跳过的数量）和 unresolved；unresolved 只列未成功或回填失败的项，含 status、stage、asset_ref、source_file、error，回填失败另有 apply_error 与 previous_asset_ref，可刷新清单后用回填工具重试。${htmlImageOptimization ? 'HTML 返回 needs_repair 时，按 layout_issues 修改源码后转图，直到成功。' : ''}有 source_file 的失败项直接修复并调用 render 工具，不重新生成源码；无源码的失败项才重试生成。暂停结果保留已完成产物，恢复仅补未完成项。`,
    [RENDER_HTML_IMAGE_TOOL]: render('html'),
    [RENDER_MERMAID_IMAGE_TOOL]: render('mermaid'),
  };
}
