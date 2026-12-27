// 清理任务作废遗留的任务图片时，把章节重写也当作可续用的重试（路线图第 8 步 8.11d3；docs/SERVER_DESIGN.md 第 7.81 节；#179 用户决定 A）。
//
// 迁移 0049 的条件“项目中已没有可续用它的重试”只看正文生成任务。8.11d2 起章节重写（content-section-rewrite）与正文生成共用正文
// 会话、可以失败后重试，只看正文生成有三个问题：
// 1. 可以重试的失败章节重写生成的图片，任务结束 7 天后被作废，之后的重试引用作废的产物、入库失败；
// 2. 章节重写执行中（正文生成已结束），它从正文会话继承来的图片（之前的任务创建、尚未被正文引用）不受“进行中”的保护；
// 3. 正文生成失败后又有章节重写成功时，正文生成的重试已不可能（正文会话的现场已是章节重写的），正文生成遗留的图片却永远保留。
// 改为：项目中没有未结束的正文生成或章节重写任务，且这两类任务中最近的一个不是失败（“可能可以重试”时保守保留，与 0049 相同，
// 不重算会话与签名）。其余条件（没有正文引用、创建它的任务已结束超过 7 天等）不变。
//
// 替换清理角色的 UPDATE 策略 artifacts_cleanup_supersede 与函数 cleanup_supersede_job_images（属主、SECURITY DEFINER、search_path 与
// 执行授权同 0049）；不新增表、列授权与数据库角色，清理角色的权限范围不变（仍只读 jobs 的已授权列，对计费表没有任何权限）。
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { CLEANUP_ROLE } from '../roles.ts';
import { CLEANUP_BATCH_MAX } from './0024_cleanup.ts';
import { JOB_ACTIVE_STATUSES } from './0021_jobs.ts';
import { CONTENT_GENERATION_JOB_TYPE_0049, JOB_IMAGE_RETENTION_DAYS } from './0049_artifact_job.ts';

async function run(db: Kysely<unknown>, statements: readonly RawBuilder<unknown>[]): Promise<void> {
  for (const statement of statements) await statement.execute(db);
}

const cleanup = sql.id(CLEANUP_ROLE);
const SECURE = sql.raw('SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
const BATCH = sql.raw(`least(greatest(coalesce(p_limit, 1), 1), ${CLEANUP_BATCH_MAX})`);
const RETENTION = sql.raw(`interval '${JOB_IMAGE_RETENTION_DAYS} days'`);
const ACTIVE = sql.join(JOB_ACTIVE_STATUSES.map((status) => sql.lit(status)));

/** 章节重写任务的类型（与 src/technicalPlan/store.ts 的 SECTION_REWRITE_JOB_TYPE 相同，迁移中不引用应用代码）。 */
export const SECTION_REWRITE_JOB_TYPE_0051 = 'content-section-rewrite';
/** 使用正文会话、可以失败后重试的任务类型（0049 只有正文生成）。 */
export const CONTENT_SESSION_JOB_TYPES_0051 = [CONTENT_GENERATION_JOB_TYPE_0049, SECTION_REWRITE_JOB_TYPE_0051] as const;

/** 0049 的条件，“可续用的重试”按 types 中的任务类型判断。别名由调用处给出（策略中是表名本身，函数中是别名）。 */
function jobImageOrphaned(a: string, types: readonly string[]): RawBuilder<unknown> {
  const c = (column: string) => sql.ref(`${a}.${column}`);
  const TYPES = sql.join(types.map((type) => sql.lit(type)));
  return sql`(${c('job_id')} IS NOT NULL AND ${c('kind')} = 'image' AND ${c('status')} = 'ready' AND ${c('superseded_at')} IS NULL
    AND ${c('project_id')} IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.technical_plan_section_images xi WHERE xi.org_id = ${c('org_id')} AND xi.artifact_id = ${c('id')})
    AND NOT EXISTS (SELECT 1 FROM public.jobs xj WHERE xj.id = ${c('job_id')}
      AND (xj.finished_at IS NULL OR xj.finished_at > now() - ${RETENTION}))
    AND NOT EXISTS (SELECT 1 FROM public.jobs xa WHERE xa.org_id = ${c('org_id')} AND xa.project_id = ${c('project_id')}
      AND xa.type IN (${TYPES}) AND xa.status IN (${ACTIVE}))
    AND (SELECT xl.status FROM public.jobs xl WHERE xl.org_id = ${c('org_id')} AND xl.project_id = ${c('project_id')} AND xl.type IN (${TYPES})
      ORDER BY xl.created_at DESC, xl.id DESC LIMIT 1) IS DISTINCT FROM 'failed')`;
}

function replace(types: readonly string[]): RawBuilder<unknown>[] {
  return [
    sql`DROP POLICY artifacts_cleanup_supersede ON artifacts`,
    sql`CREATE POLICY artifacts_cleanup_supersede ON artifacts FOR UPDATE TO ${cleanup} USING (${jobImageOrphaned('artifacts', types)}) WITH CHECK (true)`,
    // 函数属于清理角色：以它的身份替换（与 0049 创建时相同），属主与授权不变。
    sql`GRANT CREATE ON SCHEMA public TO ${cleanup}`,
    sql`SET ROLE ${cleanup}`,
    sql`CREATE OR REPLACE FUNCTION cleanup_supersede_job_images(p_limit integer) RETURNS integer
          LANGUAGE plpgsql VOLATILE ${SECURE}
          AS $$
          DECLARE
            v_count integer;
          BEGIN
            -- 守卫（0023）把 superseded_at 写成当前时间；条件在 UPDATE 时重新检查（多个 worker 同时执行时只会多做一次）。
            UPDATE public.artifacts a SET superseded_at = now() WHERE a.id IN (
              SELECT x.id FROM public.artifacts x
              WHERE ${jobImageOrphaned('x', types)}
              ORDER BY x.created_at, x.id
              LIMIT ${BATCH})
              AND ${jobImageOrphaned('a', types)};
            GET DIAGNOSTICS v_count = ROW_COUNT;
            RETURN v_count;
          END
          $$`,
    sql`RESET ROLE`,
    sql`REVOKE CREATE ON SCHEMA public FROM ${cleanup}`,
  ];
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await run(db, replace(CONTENT_SESSION_JOB_TYPES_0051));
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await run(db, replace([CONTENT_GENERATION_JOB_TYPE_0049]));
}
