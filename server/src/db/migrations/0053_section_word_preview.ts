// 小节 Word 预览的存储（路线图第 8 步 8.12b；#183 用户决定 1 选 A：临时产物）。预览任务（8.12c）与接口（8.12d）在之后的 PR 中接上，
// 本迁移只建存储：产物种类 technical-plan-section-preview（MIME 为 docx）。
// - 必须属于一个项目、记下创建它的任务（0049 的 job_id，接口按任务取结果，不另建请求表）、不能有来源文件和样张哈希
//   （CHECK artifacts_owner_present）；
// - 每个用户在每个项目中只保留最近一次：同一用户、同一项目中“已完成、未被替换”的预览至多一个（部分唯一索引）。新的预览完成时在
//   同一事务中先把旧的标为已被替换，再标记完成（src/artifacts/store.ts 的 completeArtifact）；
// - 只有创建者可以访问：在 0008 的本组织策略之外新增一条 RESTRICTIVE 策略（只收紧，0008 的策略不改），应用角色看不到、改不了
//   别人的预览，通用产物接口（GET /api/artifacts）同样受它约束。其他种类不受影响；
// - 配额：0008 的配额函数照常计入组织存储配额（以 bidtools_storage 统计，不受上述策略影响）；
// - 保留期：被替换的立即过期，未被替换的创建 24 小时后过期，由清理任务（0024）先删对象、再删行。过期条件写进 0024 的清理函数与只对
//   清理角色生效的 DELETE 策略（同一份表达式，0027 / 0028 / 0030 的写法），0030 的条件原样保留；清理角色的授权不变
//   （用到的 kind、created_at、superseded_at 之前已授），对计费表仍没有任何权限。
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { APP_ROLE, CLEANUP_ROLE } from '../roles.ts';
import { artifactCleanupFunctions, artifactCleanupPolicy, DOCX_MIME, kindMimeCheck, TEMPLATE_PREVIEW_KIND } from './0027_template_preview.ts';
import { TECHNICAL_PLAN_EXPORT_KIND } from './0028_technical_plan_export.ts';
import {
  artifactExpired as artifactExpired0030,
  ARTIFACT_MIMES as ARTIFACT_MIMES_0030,
  FEASIBILITY_REPORT_EXPORT_KIND,
} from './0030_feasibility_report_export.ts';

async function run(db: Kysely<unknown>, statements: readonly RawBuilder<unknown>[]): Promise<void> {
  for (const statement of statements) await statement.execute(db);
}

const app = sql.id(APP_ROLE);
const cleanup = sql.id(CLEANUP_ROLE);

export const SECTION_PREVIEW_KIND = 'technical-plan-section-preview';
/** 产物种类与允许的 MIME（0030 的种类加上小节预览）。 */
export const ARTIFACT_MIMES = { ...ARTIFACT_MIMES_0030, [SECTION_PREVIEW_KIND]: [DOCX_MIME] } as const;
export const ARTIFACT_KINDS = Object.keys(ARTIFACT_MIMES) as (keyof typeof ARTIFACT_MIMES)[];
/** 未被替换的小节预览保留的小时数（#183 用户决定 1）。 */
export const SECTION_PREVIEW_RETENTION_HOURS = 24;

const RETENTION = sql.raw(`interval '${SECTION_PREVIEW_RETENTION_HOURS} hours'`);
const SECTION_PREVIEW = sql.lit(SECTION_PREVIEW_KIND);
const TEMPLATE_PREVIEW = sql.lit(TEMPLATE_PREVIEW_KIND);
const PROJECT_EXPORTS = sql.join([TECHNICAL_PLAN_EXPORT_KIND, FEASIBILITY_REPORT_EXPORT_KIND].map((kind) => sql.lit(kind)));

/** 0030 的过期条件加上“小节预览已被替换，或创建超过 24 小时”。别名由调用处给出（策略中是表名本身，函数中是别名）。 */
export function artifactExpired(a: string): RawBuilder<unknown> {
  const c = (column: string) => sql.ref(`${a}.${column}`);
  return sql`(${artifactExpired0030(a)} OR (${c('kind')} = ${SECTION_PREVIEW}
    AND (${c('superseded_at')} IS NOT NULL OR ${c('created_at')} <= now() - ${RETENTION})))`;
}

/** 产物归属规则：0030 的规则，可选加上小节预览（属于项目、记下任务、没有来源文件与样张哈希）。 */
function ownerPresent(withSectionPreview: boolean): RawBuilder<unknown> {
  const sectionPreview = withSectionPreview
    ? sql`WHEN kind = ${SECTION_PREVIEW} THEN project_id IS NOT NULL AND job_id IS NOT NULL AND source_file_id IS NULL AND preview_sha256 IS NULL`
    : sql``;
  return sql`CHECK (CASE
    WHEN kind = ${TEMPLATE_PREVIEW} THEN project_id IS NULL AND source_file_id IS NULL AND preview_sha256 IS NOT NULL
    WHEN kind IN (${PROJECT_EXPORTS}) THEN project_id IS NOT NULL AND source_file_id IS NULL AND preview_sha256 IS NULL
    ${sectionPreview}
    ELSE (project_id IS NOT NULL OR source_file_id IS NOT NULL) AND preview_sha256 IS NULL
  END)`;
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_mime`,
    sql`ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_mime CHECK (${kindMimeCheck(ARTIFACT_MIMES)})`,
    sql`ALTER TABLE artifacts DROP CONSTRAINT artifacts_owner_present`,
    sql`ALTER TABLE artifacts ADD CONSTRAINT artifacts_owner_present ${ownerPresent(true)}`,
    sql`CREATE UNIQUE INDEX artifacts_section_preview_current_key ON artifacts (org_id, project_id, created_by)
          WHERE kind = ${SECTION_PREVIEW} AND status = 'ready' AND superseded_at IS NULL`,
    sql`CREATE POLICY artifacts_section_preview_owner ON artifacts AS RESTRICTIVE FOR ALL TO ${app}
          USING (kind <> ${SECTION_PREVIEW} OR created_by = app_current_user_id())`,

    // 清理：产物的过期条件加上小节预览（CREATE OR REPLACE 需要 schema 的 CREATE 权限，用完收回）。
    artifactCleanupPolicy(artifactExpired),
    sql`GRANT CREATE ON SCHEMA public TO ${cleanup}`,
    sql`SET ROLE ${cleanup}`,
    ...artifactCleanupFunctions(artifactExpired),
    sql`RESET ROLE`,
    sql`REVOKE CREATE ON SCHEMA public FROM ${cleanup}`,
  ]);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`GRANT CREATE ON SCHEMA public TO ${cleanup}`,
    sql`SET ROLE ${cleanup}`,
    ...artifactCleanupFunctions(artifactExpired0030),
    sql`RESET ROLE`,
    sql`REVOKE CREATE ON SCHEMA public FROM ${cleanup}`,
    artifactCleanupPolicy(artifactExpired0030),
    sql`DROP POLICY artifacts_section_preview_owner ON artifacts`,
    // 小节预览的行在回滚时删除（只用于开发环境；对象成为孤儿，由清理任务按对象键前缀删除）。表强制 RLS，删除前临时取消强制。
    sql`ALTER TABLE artifacts NO FORCE ROW LEVEL SECURITY`,
    sql`DELETE FROM artifacts WHERE kind = ${SECTION_PREVIEW}`,
    sql`ALTER TABLE artifacts FORCE ROW LEVEL SECURITY`,
    sql`DROP INDEX artifacts_section_preview_current_key`,
    sql`ALTER TABLE artifacts DROP CONSTRAINT artifacts_owner_present`,
    sql`ALTER TABLE artifacts ADD CONSTRAINT artifacts_owner_present ${ownerPresent(false)}`,
    sql`ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_mime`,
    sql`ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_mime CHECK (${kindMimeCheck(ARTIFACT_MIMES_0030)})`,
  ]);
}
