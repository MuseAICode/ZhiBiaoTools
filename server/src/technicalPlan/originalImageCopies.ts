// 原方案图片：复制进工作区、复制为本项目的图片产物，以及正文中原图引用的核对（路线图第 8 步 8.11b2；docs/SERVER_DESIGN.md 第 7.76 节）。
// 取代桌面版 contentGenerationAgent.cjs 的 copyRestoredImages 与 baseline.setGroup(BASELINE_GROUPS.originalImages)，以及
// contentGenerationTask.cjs 的 validateSectionOriginalImages（originalPlanRestoration.cjs 的 validateOriginalImages）。
//
// - 复制（copyOriginalImages）：首次进入写作阶段时（续跑沿用工作区中的副本，与桌面版相同），本轮目标的有效底稿中用到的原图
//   （按工作区副本路径去重）逐张读出原方案的图片产物，复制为本项目的图片产物（#168 决定 2 选 a：记下本任务、计入组织存储配额；
//   最终没有被正文引用的在入库时作废，与配图相同，7.57 节），再写进工作区 原图/<sha256><扩展名> 并登记为受保护文件（分组
//   original-images，整组替换）；对应关系（工作区路径 → 复制的产物 id）记进写作状态的 images，入库时与配图一样换成产物 id。
//   不放宽 8.10a 的入库规则（TP046）：正文引用的是复制的产物，原方案被替换或删除时已入库的正文不受影响。
// - 核对（originalImageIssues / assertOriginalImages）：项目有原方案时，每个目标小节正文中的原图引用（data-app-asset-ref 为原图副本
//   路径的 img，按文档顺序，含 <template> 中的）必须与本节底稿中的原图逐一相同（顺序与次数不变）；没有有效底稿的小节不能出现原图。
//   提交校验时不符为阻塞问题（交回主 Agent，不交给修复子任务），入库前再核对一次（提交校验读到的同一份内容，不符是程序错误）。
//
// 与桌面版的差异：
// 1. 桌面版的核对在把正文写回目录节点时（validateSectionOriginalImages，按原文范围取回的原文与本机地址 app-asset://）；Web 版的正文
//    在入库前就要核对，比对的是工作区副本路径，期望值取有效底稿（底稿由 8.11a 的校验保证原图完整、顺序不变）。正文中“是原图”的判断
//    按副本路径的形式（原图/<64 位十六进制><扩展名>），桌面版按原方案中全部原图的地址；不是这一形式的引用由配图的检查处理。
// 2. 桌面版原样复制本机文件；Web 版的工作区只收 png / jpg / gif / webp（agent 模板的放入规则），原方案中的 BMP 图片不能放入，
//    遇到时失败并说明（TECHNICAL_PLAN_ORIGINAL_IMAGE_UNSUPPORTED）。复制的图片产物保持原格式与名称（导出 Word 时按格式处理）。
// 3. 受保护文件有数量与合计大小的上限（workspaceBaseline.ts：1,000 个、64 MiB，原件在 worker 的内存中）；本轮用到的原图放不下时
//    失败并说明（TECHNICAL_PLAN_ORIGINAL_IMAGES_TOO_LARGE），桌面版没有这一上限。
//
// 原图来自用户上传的原方案，解析时已按不可信输入校验（文件头与类型一致）；复制时再核对一次。日志不写图片内容与地址。
import type { AgentRun } from '../agent/execution.ts';
import { AGENT_BASELINE_MAX_BYTES, AGENT_BASELINE_MAX_FILES } from '../agent/workspaceBaseline.ts';
import { supersedeArtifactsById, writeArtifact } from '../artifacts/store.ts';
import type { TenantContext } from '../db/tenant.ts';
import type { Database } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import type { ObjectStore } from '../files/objectStore.ts';
import { JobError, JobInterruptedError, JobStorageQuotaError } from '../jobs/definitions.ts';
import { imageMatchesMime } from '../parse/output.ts';
import type { Kysely } from 'kysely';
import { imageReferences } from './contentImageArtifacts.ts';
import type { ContentImageAssets } from './contentSectionImageRender.ts';
import { contentImageWorkspacePath, type ContentSectionIssue, type ContentSubmissionFile, type ContentSubmissionTarget } from './contentSubmission.ts';
import { isOriginalImageAssetPath } from './originalMaterial.ts';
import type { OriginalImageArtifact } from './store.ts';

/** 原图副本的受保护文件分组（桌面版 BASELINE_GROUPS.originalImages）。 */
export const ORIGINAL_IMAGES_GROUP = 'original-images';
/** 正文中的原图与底稿不符（与桌面版 validateOriginalImages 的说明相同）。 */
export const ORIGINAL_IMAGES_MESSAGE = '原方案图片遗漏、重复或顺序/归属改变，请原样保留本小节全部原图引用';
/** 工作区能放入的原图扩展名（agent 模板的放入规则中的图片格式；解析任务入库的图片名称为 image-0001.<扩展名>）。 */
const WORKSPACE_EXTENSIONS = new Set(['png', 'jpg', 'gif', 'webp']);

/** 正文中的原图引用（工作区副本路径），按文档顺序、保留次数。 */
export function originalImageRefsIn(html: string): string[] {
  return imageReferences(html).flatMap(({ value }) => {
    const path = contentImageWorkspacePath(value ?? '');
    return path !== null && isOriginalImageAssetPath(path) ? [path] : [];
  });
}

/** 正文中的原图与期望的逐一相同（与桌面版 validateOriginalImages 的比较相同）。 */
export function originalImagesMatch(html: string, expected: readonly string[]): boolean {
  const actual = originalImageRefsIn(html);
  return actual.length === expected.length && actual.every((path, index) => path === expected[index]);
}

/**
 * 提交校验（见文件头）：expected 为各目标小节（id）期望的原图（项目没有原方案时为空，不核对；没有有效底稿的小节为空列表）。
 * 正文不存在或读不出的由提交校验报告，这里跳过。
 */
export function originalImageIssues(
  targets: readonly ContentSubmissionTarget[],
  files: ReadonlyMap<string, ContentSubmissionFile>,
  expected: ReadonlyMap<string, readonly string[]>,
): ContentSectionIssue[] {
  const issues: ContentSectionIssue[] = [];
  for (const target of targets) {
    const images = expected.get(target.id);
    const data = files.get(target.file)?.data;
    if (images === undefined || !data || originalImagesMatch(data.toString('utf8'), images)) continue;
    issues.push({
      section_id: target.id,
      ...(target.number !== undefined ? { number: target.number } : {}),
      title: target.title,
      file: target.file,
      type: 'image-ref',
      severity: 'blocking',
      message: ORIGINAL_IMAGES_MESSAGE,
      fixable: false,
    });
  }
  return issues;
}

/** 入库前的核对（见文件头）：bodies 为提交校验读到的正文（换成产物 id 之前）。不符是程序错误，按正文不可用失败。 */
export function assertOriginalImages(bodies: readonly { readonly nodeId: string; readonly html: string }[], expected: ReadonlyMap<string, readonly string[]>): void {
  for (const body of bodies) {
    const images = expected.get(body.nodeId);
    if (images !== undefined && !originalImagesMatch(body.html, images)) throw new JobError('TECHNICAL_PLAN_CONTENT_INVALID', '正文结果不可用');
  }
}

/** 一张要复制的原图：工作区副本路径与原方案的图片产物。 */
export interface OriginalImageCopy {
  readonly assetRef: string;
  readonly artifact: OriginalImageArtifact;
}

export interface OriginalImageCopyContext {
  readonly db: Kysely<Database>;
  readonly tenant: TenantContext;
  readonly objectStore: ObjectStore | null;
  readonly jobId: string;
  readonly signal: AbortSignal;
}

const missing = (): JobError => new JobError('TECHNICAL_PLAN_ORIGINAL_IMAGE_MISSING', '原方案图片资源缺失，请重新导入原 Word');

/** 读出原图的内容：大小与登记的不符、文件头与类型不符时按原图缺失处理。 */
async function readOriginalImage(objectStore: ObjectStore, artifact: OriginalImageArtifact): Promise<Buffer> {
  const object = await objectStore.get(artifact.storageKey);
  if (!object) throw missing();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of object.body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > artifact.size) {
      object.body.destroy();
      throw missing();
    }
    chunks.push(buffer);
  }
  const data = Buffer.concat(chunks);
  if (size !== artifact.size || !imageMatchesMime(data, artifact.mime)) throw missing();
  return data;
}

/** 除原图之外已登记的受保护文件数与合计大小（续用同一份登记时原图分组整体替换，不计入）。 */
function otherProtectedUsage(run: Pick<AgentRun, 'baseline'>): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const [group, entries] of Object.entries(run.baseline.toState().groups)) {
    if (group === ORIGINAL_IMAGES_GROUP) continue;
    for (const entry of Object.values(entries)) {
      files += 1;
      bytes += entry.size;
    }
  }
  return { files, bytes };
}

/**
 * 复制原图（见文件头）：images 已按工作区副本路径去重。成功后对应关系记进 assets，返回复制的张数；写到一半失败时已复制的产物作废、
 * 对应关系不变。超出存储配额时任务暂停（JobStorageQuotaError）。
 */
export async function copyOriginalImages(
  context: OriginalImageCopyContext,
  run: Pick<AgentRun, 'baseline' | 'sandbox'>,
  projectId: string,
  images: readonly OriginalImageCopy[],
  assets: ContentImageAssets,
): Promise<number> {
  if (!images.length) return 0;
  for (const { assetRef } of images) {
    const extension = assetRef.slice(assetRef.lastIndexOf('.') + 1);
    if (!WORKSPACE_EXTENSIONS.has(extension)) {
      throw new JobError(
        'TECHNICAL_PLAN_ORIGINAL_IMAGE_UNSUPPORTED',
        `原方案中有 ${extension.toUpperCase()} 格式的图片，暂不能在正文中复用；请在原 Word 中将其改为 PNG 或 JPEG 后重新导入原方案`,
      );
    }
  }
  const usage = otherProtectedUsage(run);
  const bytes = images.reduce((sum, image) => sum + image.artifact.size, 0);
  if (usage.files + images.length > AGENT_BASELINE_MAX_FILES || usage.bytes + bytes > AGENT_BASELINE_MAX_BYTES || images.length > assets.remaining()) {
    throw new JobError(
      'TECHNICAL_PLAN_ORIGINAL_IMAGES_TOO_LARGE',
      `本次生成的小节用到的原方案图片过多或过大（${images.length} 张，合计 ${Math.ceil(bytes / (1024 * 1024))} MiB），超出正文工作区的上限`,
    );
  }
  if (!context.objectStore) throw new JobError('STORAGE_UNAVAILABLE', '文件存储暂不可用，请稍后再试');
  const objectStore = context.objectStore;
  const copied: string[] = [];
  const files: { path: string; data: Buffer }[] = [];
  try {
    for (const { assetRef, artifact } of images) {
      if (context.signal.aborted) throw new JobInterruptedError();
      const data = await readOriginalImage(objectStore, artifact);
      const copy = await writeArtifact(context.db, context.tenant, objectStore, { kind: 'image', name: artifact.name, mime: artifact.mime, projectId, jobId: context.jobId }, data);
      copied.push(copy.id);
      files.push({ path: assetRef, data });
    }
    await run.baseline.write(run.sandbox, ORIGINAL_IMAGES_GROUP, files, { replace: true, signal: context.signal });
  } catch (error) {
    await supersedeArtifactsById(context.db, context.tenant, copied).catch(() => 0);
    if (error instanceof AppError && error.code === 'STORAGE_QUOTA_EXCEEDED') throw new JobStorageQuotaError({ cause: error });
    throw error;
  }
  images.forEach(({ assetRef }, index) => assets.record(assetRef, copied[index]!));
  return images.length;
}
