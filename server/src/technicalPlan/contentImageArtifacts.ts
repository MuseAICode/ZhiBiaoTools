// 正文配图入库时的引用换算（路线图第 8 步 8.10d5b；docs/SERVER_DESIGN.md 第 7.57 节）。桌面版的正文与配图文件都留在本机工作区，
// img 的 data-app-asset-ref 是工作区路径（图片/<名称>.png）；Web 版入库的正文中它必须是本项目的图片产物 id（8.10a，sectionBodies.ts）。
// 配图工具（8.10d2、8.10d3）把转图与生成的结果写成图片产物，再写进工作区 `图片/<UUID>.png`，对应关系记在 ContentImageAssets 中
// （contentSectionImageRender.ts，随写作阶段的 checkpoint 保存）。本模块据此：
// - 提交校验（contentImageArtifactIssues）：正文引用的工作区图片存在、但不是配图工具写入的（Agent 自己写的、复制的、上一次任务留下
//   的）时为阻塞问题，交回主 Agent 用配图工具重新生成（不交给提交问题修复子任务）。桌面版没有这一条（本机文件直接随正文保存）；
// - 入库（bindContentImageArtifacts）：把提交校验读到的同一份正文中每个 img 的 data-app-asset-ref 换成对应的图片产物 id（按解析器给出的
//   原文位置，只改这一个属性值，其余字符不变），再交给 8.10a 的白名单与入库。
//
// - 从已保存的正文恢复对应关系（restoreContentImageAssets，8.10d5c，#141 用户决定 2）：写作阶段首次进入时，工作区各 AI 小节正文引用的
//   `图片/<UUID>.png` 中，内容（SHA-256 与大小）与本项目已随正文入库的配图产物完全相同的，按工作区路径记入对应关系。目录变更后的局部
//   生成接着上一次的会话时，未改动小节的配图（上一次任务写入、已入库）因此直接复用：提交校验不再要求重新生成，入库时换回同一个产物
//   id，不重新调用生图或文本模型、不重复收费。只认本项目各小节正文正在引用的、已完成未被替换的 PNG 产物，内容不同（Agent 改写或
//   替换了文件）的不恢复，仍按上面的阻塞问题交回 Agent。
//
// 正文是 Agent 写出的不可信内容，只按固定规则解析；问题说明中的引用路径只作为纯文本交回同一个 Agent。工作区中的图片只用来计算摘要。
import { createHash } from 'node:crypto';
import { parseFragment } from 'parse5';
import { AGENT_READ_MAX_FILES, AGENT_READ_TOTAL_MAX_BYTES, isAgentReadablePath, type AgentRun } from '../agent/execution.ts';
import { isContentImageAssetPath, type ContentImageAssets } from './contentSectionImageRender.ts';
import type { ContentSectionIssue, ContentSubmissionFile, ContentSubmissionTarget } from './contentSubmission.ts';
import { contentImagePaths, contentImageWorkspacePath } from './contentSubmission.ts';
import { readContentSectionFiles } from './contentWordCount.ts';
import { descendants } from './htmlStructure.ts';
import type { SavedSectionImage } from './store.ts';

/** 一条问题至多列出这么多个引用。 */
const MAX_LISTED_REFS = 5;
/** 正文引用了不是配图工具写入的图片时的说明前缀。 */
export const CONTENT_IMAGE_NOT_GENERATED_MESSAGE = '正文引用的图片不是配图工具生成的，无法随正文保存；请用 generate-section-images 或转图工具重新生成（成功后自动回填）';

const ATTRIBUTE = 'data-app-asset-ref';

/** 正文中各 img（含 <template> 中的）的配图引用及其在原文中的位置（按文档顺序；原图的核对也用它，originalImageCopies.ts）。 */
export function imageReferences(html: string): { value: string | undefined; location: { startOffset: number; endOffset: number } | undefined }[] {
  const root = parseFragment(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
  return descendants(root)
    .filter((node) => node.tagName === 'img')
    .map((node) => ({
      value: node.attrs.find((attr) => attr.name === ATTRIBUTE)?.value,
      location: node.sourceCodeLocation?.attrs?.[ATTRIBUTE],
    }));
}

/**
 * 正文引用的工作区图片中，存在、但没有对应图片产物的（见文件头）：每节至多一条阻塞问题（image-ref，不能交给修复子任务）。
 * 引用不合格或图片文件不存在的已由提交校验报告（contentSubmission.ts），这里不重复。
 */
export function contentImageArtifactIssues(
  targets: readonly ContentSubmissionTarget[],
  files: ReadonlyMap<string, ContentSubmissionFile>,
  existingImages: ReadonlySet<string>,
  artifactId: (path: string) => string | undefined,
): ContentSectionIssue[] {
  const issues: ContentSectionIssue[] = [];
  for (const target of targets) {
    const data = files.get(target.file)?.data;
    if (!data) continue;
    const unbound = new Set<string>();
    for (const { value } of imageReferences(data.toString('utf8'))) {
      const path = contentImageWorkspacePath(value ?? '');
      if (path !== null && existingImages.has(path) && artifactId(path) === undefined) unbound.add(value!);
    }
    if (!unbound.size) continue;
    const listed = [...unbound].slice(0, MAX_LISTED_REFS);
    issues.push({
      section_id: target.id,
      ...(target.number !== undefined ? { number: target.number } : {}),
      title: target.title,
      file: target.file,
      type: 'image-ref',
      severity: 'blocking',
      message: `${CONTENT_IMAGE_NOT_GENERATED_MESSAGE}：${listed.join('、')}${unbound.size > listed.length ? ` 等 ${unbound.size} 张` : ''}`,
      fixable: false,
    });
  }
  return issues;
}

/**
 * 把正文中每个 img 的 data-app-asset-ref 换成对应的图片产物 id（见文件头）。没有这一属性的 img 原样保留（是否允许由 8.10a 的入库规则
 * 决定）；引用不能换算（不合格、没有对应的产物）是调用方的程序错误（提交校验已拦住），抛 TypeError。
 */
export function bindContentImageArtifacts(html: string, artifactId: (path: string) => string | undefined): string {
  const edits: { start: number; end: number; text: string }[] = [];
  for (const { value, location } of imageReferences(html)) {
    if (value === undefined) continue;
    const path = contentImageWorkspacePath(value);
    const id = path === null ? undefined : artifactId(path);
    if (id === undefined || !location) throw new TypeError('正文中有不能换算为图片产物的配图引用');
    edits.push({ start: location.startOffset, end: location.endOffset, text: `${ATTRIBUTE}="${id}"` });
  }
  let output = html;
  for (const edit of edits.sort((a, b) => b.start - a.start)) output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
  return output;
}

/**
 * 从已保存的正文恢复对应关系（见文件头）：sections 为要查看的小节正文（写作阶段给出全部 AI 叶子），saved 为本项目已随正文入库的配图
 * （store.ts 的 listSavedSectionImages）。已在对应关系中的路径不变；超过对应关系的上限时只恢复到上限。返回恢复的张数。
 */
export async function restoreContentImageAssets(
  run: Pick<AgentRun, 'readFiles'>,
  sections: readonly Pick<ContentSubmissionTarget, 'file'>[],
  saved: readonly SavedSectionImage[],
  assets: ContentImageAssets,
): Promise<number> {
  if (saved.length === 0 || sections.length === 0) return 0;
  const byDigest = new Map(saved.map((image) => [`${image.sha256}:${image.size}`, image.artifactId]));
  const maxBytes = Math.max(...saved.map((image) => image.size));
  const { files } = await readContentSectionFiles(run, sections);
  const candidates = [
    ...new Set([...files.values()].flatMap((file) => (file.data ? contentImagePaths(file.data.toString('utf8')) : []))),
  ].filter((path) => isContentImageAssetPath(path) && isAgentReadablePath(path) && assets.artifactId(path) === undefined);
  let restored = 0;
  let pending = candidates;
  while (pending.length && assets.remaining() > 0) {
    const batch = pending.slice(0, AGENT_READ_MAX_FILES);
    const read = await run.readFiles(batch, { maxFileBytes: maxBytes, maxTotalBytes: AGENT_READ_TOTAL_MAX_BYTES });
    const retry: string[] = [];
    for (const path of batch) {
      const file = read.get(path);
      if (!file) continue;
      if (file.data === null) {
        // 合计上限之外的（自身不超过单个上限）下一轮再读；超过最大的已保存配图的不会相同。
        if (file.size <= maxBytes) retry.push(path);
        continue;
      }
      const artifactId = byDigest.get(`${createHash('sha256').update(file.data).digest('hex')}:${file.data.length}`);
      if (artifactId === undefined || assets.remaining() === 0) continue;
      assets.record(path, artifactId);
      restored += 1;
    }
    if (retry.length === batch.length) throw new TypeError('读取工作区图片没有进展');
    pending = [...retry, ...pending.slice(batch.length)];
  }
  return restored;
}
