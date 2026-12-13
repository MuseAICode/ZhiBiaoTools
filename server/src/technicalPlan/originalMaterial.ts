// 原方案还原结果的存放与写作材料（路线图第 8 步 8.11b1；docs/SERVER_DESIGN.md 第 7.75 节），取代桌面版 contentGenerationTask.cjs 中
// 与底稿有关的纯逻辑：
// - 来源哈希（桌面版 textHash(originalPlanMarkdown.trim())）：底稿只在原方案未变化时有效；
// - 有效底稿的判断（getOriginalMaterialRuntimeState）：编排中的 original_material 标为已还原、来源哈希与当前原方案相同、有原文范围、
//   目录节点的 content（底稿）不为空；
// - 一节还原结果的保存内容（restoreOriginalMaterialsIfNeeded 中的 saveSectionAndContentPlan）：底稿统一换行并去掉首尾空白，写进目录
//   节点的 content（不按正文规范化，与桌面版 preserveOriginal 相同）；original_material 记下是否已还原、来源哈希、原文范围、字数与时间；
// - 还原率（updateOriginalRestorationStats）：只统计有效底稿的原文范围；
// - 写作材料中的底稿（buildContentGenerationFiles 的 restored_content）：底稿文件 已还原内容/<编码后的小节 id>.md、字数、原图与工作区
//   副本路径的对应关系；全文已有字数（existingTotalWords）。
//
// 与桌面版的差异：
// 1. 原图的工作区副本名与桌面版同样是“原图/<原图引用的 sha256><扩展名>”。桌面版的扩展名取自本机文件路径；服务端的原图引用是
//    /api/artifacts/<产物 id>/content（originalPlanRestoration.ts 文件头差异第 1 项），扩展名取自图片产物的名称（解析任务入库时的
//    image-0001.png 等，与桌面版本机文件名相同），所以副本名中的哈希与桌面版不同、扩展名相同。原图复制进工作区、登记保护、交给配图
//    工具与入库见 originalImageCopies.ts（8.11b2）。
// 2. 底稿的字数（restored_content.words、original_material.restored_words）：统计函数相同；底稿的 HTML 表格中有原图时，桌面版的本机
//    地址会留下“<img src="”的片段计入字数（每处多 2 个字），服务端没有（同 originalPlanRestoration.ts 文件头差异第 3 项）。
// 3. 全文已有字数：运行进度中某节保存的字数不是数字时按底稿重新统计（桌面版用 ?? 直接相加；服务端的运行进度只写入数字）。
//
// 本模块不读写数据库与工作区；还原阶段接入正文生成属 8.11c。
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { normalizeOriginalMaterial, type ContentPlan, type LeafContext, type OriginalMaterial } from './contentPlanning.ts';
import {
  calculateOriginalRestoration,
  originalImageReferences,
  type OriginalAssignment,
  type OriginalLineRange,
  type OriginalRestorationStats,
  type OriginalSource,
} from './originalPlanRestoration.ts';
import { countReadableWords } from './readableWords.ts';

/** 写作材料中底稿文件的目录（与桌面版相同）。 */
export const RESTORED_CONTENT_DIR = '已还原内容';
/** 原图在工作区中的副本目录（与桌面版相同，复制见 originalImageCopies.ts）。 */
export const ORIGINAL_IMAGE_DIR = '原图';
/** 原图的工作区副本路径（originalImageAssetRef 给出的形式；扩展名为解析任务入库的五种图片格式）。 */
const ORIGINAL_IMAGE_ASSET_PATH = /^原图\/[0-9a-f]{64}\.(?:png|jpg|gif|webp|bmp)$/;

/** 是否为原图的工作区副本路径（originalImageAssetRef 的形式）。 */
export function isOriginalImageAssetPath(path: string): boolean {
  return ORIGINAL_IMAGE_ASSET_PATH.test(path);
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** 原方案的来源哈希（与桌面版 textHash(originalPlanMarkdown.trim()) 相同）。 */
export function originalPlanSourceHash(markdown: string): string {
  return sha256(String(markdown || '').trim());
}

/** 一节底稿的状态（与桌面版 getOriginalMaterialRuntimeState 相同）。 */
export interface OriginalMaterialState {
  readonly originalMaterial: OriginalMaterial;
  /** 目录节点的 content（底稿）。 */
  readonly content: string;
  /** 有效底稿：已还原、来源哈希与当前原方案相同、有原文范围、底稿不为空。 */
  readonly validRestored: boolean;
  /** 标为已还原但底稿已失效（原方案变化、底稿为空等）。 */
  readonly needsRestoreRepair: boolean;
  /** 有效底稿还没有整理扩写。 */
  readonly needsOptimization: boolean;
}

/**
 * 一节底稿的状态。sourceHash 为当前原方案的来源哈希，没有原方案时为 null（都不需要处理，与桌面版相同）；plan 为该节已保存的编排，
 * content 为目录节点的 content。
 */
export function originalMaterialState(input: { readonly sourceHash: string | null; readonly plan: ContentPlan | null | undefined; readonly content: string }): OriginalMaterialState {
  const originalMaterial = normalizeOriginalMaterial(input.plan?.original_material);
  const content = String(input.content || '');
  if (input.sourceHash === null) return { originalMaterial, content, validRestored: false, needsRestoreRepair: false, needsOptimization: false };
  const validRestored = Boolean(
    originalMaterial.restored && originalMaterial.source_hash === input.sourceHash && originalMaterial.source_ranges.length && content.trim(),
  );
  return {
    originalMaterial,
    content,
    validRestored,
    needsRestoreRepair: Boolean(originalMaterial.restored && !validRestored),
    needsOptimization: Boolean(validRestored && !originalMaterial.optimized),
  };
}

/**
 * 一节还原结果的保存内容（与桌面版 restoreOriginalMaterialsIfNeeded 相同）：assignment 为校验通过的分配（validateOriginalRestoration
 * 重建的底稿在 content 中），没有分配给本节时底稿为空、标为未还原。返回写进目录节点 content 的底稿与编排中的 original_material。
 */
export function restoredSectionMaterial(input: {
  readonly assignment: (OriginalAssignment & { readonly content: string }) | undefined;
  readonly sourceHash: string;
  readonly restoredAt: string;
}): { content: string; originalMaterial: OriginalMaterial } {
  const { assignment } = input;
  const content = assignment ? assignment.content.replace(/\r\n?/g, '\n').trim() : '';
  return {
    content,
    originalMaterial: normalizeOriginalMaterial({
      restored: Boolean(assignment),
      optimized: false,
      source_hash: input.sourceHash,
      source_ranges: assignment?.source_ranges ?? [],
      restored_words: countReadableWords(content),
      restored_at: input.restoredAt,
    }),
  };
}

/** 还原率（与桌面版 updateOriginalRestorationStats 相同）：只统计有效底稿的原文范围，重复引用同一原文段只计一次。 */
export function originalRestorationStats(source: OriginalSource, states: readonly OriginalMaterialState[], sourceHash: string): OriginalRestorationStats {
  const ranges = states.flatMap((state) => (state.validRestored ? (state.originalMaterial.source_ranges as OriginalLineRange[]) : []));
  return calculateOriginalRestoration(source, ranges, sourceHash);
}

/** 底稿在写作材料中的文件（与桌面版相同）。 */
export function restoredContentFile(nodeId: string): string {
  return `${RESTORED_CONTENT_DIR}/${encodeURIComponent(nodeId)}.md`;
}

/** 原图与工作区副本的对应关系（restored_content.images 的一项）。 */
export interface RestoredImageRef {
  readonly source_ref: string;
  readonly asset_ref: string;
}

/** 原图的工作区副本路径：原图/<原图引用的 sha256><扩展名>（与桌面版相同；扩展名取自图片产物的名称，见文件头）。 */
export function originalImageAssetRef(sourceRef: string, fileName: string): string {
  return `${ORIGINAL_IMAGE_DIR}/${sha256(sourceRef)}${posix.extname(fileName)}`;
}

/**
 * 底稿中的原图与工作区副本的对应关系（与桌面版相同：去重、保持首次出现的顺序）。fileNameOf 给出原图对应的图片产物的名称
 * （调用方读出，原图不属于本项目的原方案时由调用方报错）。
 */
export function restoredImageRefs(content: string, fileNameOf: (sourceRef: string) => string): RestoredImageRef[] {
  return [...new Set(originalImageReferences(content))].map((source_ref) => ({ source_ref, asset_ref: originalImageAssetRef(source_ref, fileNameOf(source_ref)) }));
}

/**
 * 底稿中原图引用对应的工作区副本路径，保留出现顺序与次数（核对正文中的原图用，与桌面版 validateSectionOriginalImages 取
 * originalImageReferences(底稿) 相同，只是换成工作区路径）。
 */
export function expectedOriginalImageAssetRefs(content: string, fileNameOf: (sourceRef: string) => string): string[] {
  return originalImageReferences(content).map((sourceRef) => originalImageAssetRef(sourceRef, fileNameOf(sourceRef)));
}

/** 一节有效底稿（写作材料的输入）。 */
export interface RestoredSectionContent {
  readonly content: string;
  readonly images: readonly RestoredImageRef[];
}

/**
 * 本次启动时全文已有正文的字数（与桌面版 existingTotalWords 相同）：已生成的小节用保存的字数（运行进度的 section_words），
 * 未生成的小节统计底稿，避免漏算或重复计算。
 */
export function existingContentWords(leaves: readonly LeafContext[], sectionWords: Readonly<Record<string, unknown>>, contentOf: (nodeId: string) => string): number {
  return leaves.reduce((sum, { item }) => {
    const saved = sectionWords[item.id];
    return sum + (typeof saved === 'number' ? saved : countReadableWords(contentOf(item.id) || item.content || ''));
  }, 0);
}
