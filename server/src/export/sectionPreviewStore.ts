// 小节 Word 预览的存储（路线图第 8 步 8.12b，迁移 0053_section_word_preview）：预览 docx 的写入与按任务查找。
// 预览任务（8.12c）与接口（8.12d）调用，本模块不接任务和接口。组织和用户一律来自 TenantContext，所有查询都经 withTenant：
// - 只有创建者能访问（0053 的 RESTRICTIVE 策略），同组织的其他成员、其他组织与不存在的一样返回 null，项目删除后不可见；
// - 每个用户在每个项目中只保留最近一次：写入完成时在同一事务中替换本人在同一项目中旧的预览（src/artifacts/store.ts 的
//   completeArtifact），被替换的立即过期、未被替换的创建 24 小时后过期，由清理任务删除；查找只返回 24 小时内、未被替换的；
// - “最近一次”按任务创建的先后：较早的任务较晚完成时不替换较新任务的预览，它的结果不保存（返回 null）；
// - 计入组织存储配额，超出时抛 413 STORAGE_QUOTA_EXCEEDED，旧的预览原样保留。
import { sql, type Kysely } from 'kysely';
import { findArtifact, NewerArtifactExistsError, writeArtifact, type ArtifactRecord } from '../artifacts/store.ts';
import { DOCX_MIME } from '../db/migrations/0027_template_preview.ts';
import { SECTION_PREVIEW_KIND, SECTION_PREVIEW_RETENTION_HOURS } from '../db/migrations/0053_section_word_preview.ts';
import type { Database } from '../db/schema.ts';
import { withTenant, type TenantContext } from '../db/tenant.ts';
import type { ObjectStore } from '../files/objectStore.ts';

/** 小节预览产物的文件名（对象的登记名；下载时的文件名由 8.12d 决定）。 */
export const SECTION_PREVIEW_ARTIFACT_NAME = 'section-preview.docx';

const RETENTION = sql.raw(`interval '${SECTION_PREVIEW_RETENTION_HOURS} hours'`);

/**
 * 把预览 docx 存为当前用户在项目中的预览（登记 → 写对象 → 替换旧的预览并完成、检查配额）。jobId 是生成它的预览任务。
 * 本人已有较新任务的预览时不保存，返回 null。
 */
export async function writeSectionPreviewArtifact(
  db: Kysely<Database>,
  context: TenantContext,
  store: ObjectStore,
  target: { projectId: string; jobId: string },
  docx: Buffer,
): Promise<ArtifactRecord | null> {
  try {
    return await writeArtifact(
      db,
      context,
      store,
      { kind: SECTION_PREVIEW_KIND, name: SECTION_PREVIEW_ARTIFACT_NAME, mime: DOCX_MIME, projectId: target.projectId, jobId: target.jobId },
      docx,
    );
  } catch (error) {
    if (error instanceof NewerArtifactExistsError) return null;
    throw error;
  }
}

/** 某个预览任务的结果（24 小时内、未被替换、当前用户创建）；没有、已过期、不可访问时返回 null。 */
export async function findSectionPreview(
  db: Kysely<Database>,
  context: TenantContext,
  target: { projectId: string; jobId: string },
): Promise<ArtifactRecord | null> {
  const row = await withTenant(db, context, (trx) =>
    trx
      .selectFrom('artifacts')
      .select('id')
      .where('kind', '=', SECTION_PREVIEW_KIND)
      .where('project_id', '=', target.projectId)
      .where('job_id', '=', target.jobId)
      .where('created_by', '=', context.userId)
      .where('status', '=', 'ready')
      .where('superseded_at', 'is', null)
      .where('created_at', '>', sql<Date>`now() - ${RETENTION}`)
      .executeTakeFirst(),
  );
  return row ? findArtifact(db, context, row.id) : null;
}
