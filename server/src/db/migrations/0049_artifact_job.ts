// 产物记下创建它的任务（路线图第 8 步 8.10d5b；docs/SERVER_DESIGN.md 第 7.57 节）：正文配图的入库与作废要找出“本任务执行期间创建、
// 没有任何引用者的图片产物”（#136 用户决定），包括 worker 在图片已入库、checkpoint 尚未保存时崩溃遗留的、不在对应关系中的图片。
// 对应关系随 checkpoint 保存，崩溃时会丢失最近一条提示词期间的记录；产物行在写入对象之前登记（beginArtifact），同一行带上任务 id，
// 不会丢失。
//
// - artifacts.job_id：任务中写入的产物（目前只有 src/render/generatedImages.ts 的 storeImagesAsPng：AI 生图与正文配图的转图结果）
//   登记时写入，之后不能改（应用角色没有这一列的 UPDATE 授权，0008 的守卫照常拦住已完成产物的其他改动）；其他产物为空；
// - 不设外键：清理任务按保留期删除已结束的任务（0024），产物可能比任务留得久；已完成的产物不能再改，ON DELETE SET NULL 会被 0008 的
//   守卫拒绝。改为登记时由触发器检查（artifacts_job_check，AR006）：任务必须属于同一组织、同一项目（RLS 下求值，应用角色只看得到
//   本组织的任务），有 job_id 的产物必须属于项目；
// - 部分索引 artifacts_project_job_idx：正文入库时按 (项目, 任务) 查找本任务链创建的图片。
//
// 清理任务作废遗留的任务图片（#141 用户决定 1）：正文入库时只作废参与本轮写作的任务创建的图片，失败后既不重试、也不再生成的任务
// 创建的图片会一直计入配额。清理任务（src/cleanup/cleanup.ts 的 job_images 一类）经 cleanup_supersede_job_images 把满足以下全部条件的
// 图片标为已被替换，再按 0024 的替换窗口删除：
// - 任务写入的图片（job_id 非空、kind = image、已完成、未被替换）；
// - 没有任何小节正文引用（technical_plan_section_images）；
// - 创建它的任务已结束超过 7 天（未结束的任务 finished_at 为空，0021 的 jobs_finished_shape；任务记录已被清理任务删除的按已结束处理）；
// - 项目中已没有可续用它的重试：项目中没有未结束的正文生成任务，且最近一个正文生成任务不是失败（失败的正文生成可以重试，重试接续
//   失败任务的写作状态与配图，store.ts 的 contentGenerationRetrySourceIn；这里不重算会话与签名，按“可能可以重试”保守保留）。
// 清理角色 bidtools_cleanup 多了：artifacts 的 SELECT (job_id) 与 UPDATE (superseded_at)，只放行上述条件的 UPDATE 策略；jobs 的
// SELECT (org_id, project_id, type, created_at)；technical_plan_section_images 的 SELECT (org_id, artifact_id) 与只读策略。
//
// 不新增表，不改已有的 RLS 策略（只新增清理角色的策略），不新增数据库角色；应用角色对 artifacts 的列级 INSERT 授权增加 job_id
// （与 0027 的 preview_sha256 相同）。
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { APP_ROLE, CLEANUP_ROLE } from '../roles.ts';
import { CLEANUP_BATCH_MAX } from './0024_cleanup.ts';
import { JOB_ACTIVE_STATUSES } from './0021_jobs.ts';

async function run(db: Kysely<unknown>, statements: readonly RawBuilder<unknown>[]): Promise<void> {
  for (const statement of statements) await statement.execute(db);
}

const app = sql.id(APP_ROLE);
const cleanup = sql.id(CLEANUP_ROLE);
const SECURE = sql.raw('SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
const BATCH = sql.raw(`least(greatest(coalesce(p_limit, 1), 1), ${CLEANUP_BATCH_MAX})`);

/** 创建图片的任务结束多少天后，清理任务才作废它遗留的、没有被引用的图片（#141 用户决定 1）。 */
export const JOB_IMAGE_RETENTION_DAYS = 7;
/** 正文生成任务的类型（与 src/technicalPlan/store.ts 的 CONTENT_GENERATION_JOB_TYPE 相同，迁移中不引用应用代码）。 */
export const CONTENT_GENERATION_JOB_TYPE_0049 = 'content-generation';

const RETENTION = sql.raw(`interval '${JOB_IMAGE_RETENTION_DAYS} days'`);
const ACTIVE = sql.join(JOB_ACTIVE_STATUSES.map((status) => sql.lit(status)));
const CONTENT = sql.lit(CONTENT_GENERATION_JOB_TYPE_0049);

/** 遗留的任务图片（见文件头）。别名由调用处给出：策略中是表名本身，函数中是别名；二者用同一份表达式。 */
function jobImageOrphaned(a: string): RawBuilder<unknown> {
  const c = (column: string) => sql.ref(`${a}.${column}`);
  return sql`(${c('job_id')} IS NOT NULL AND ${c('kind')} = 'image' AND ${c('status')} = 'ready' AND ${c('superseded_at')} IS NULL
    AND ${c('project_id')} IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.technical_plan_section_images xi WHERE xi.org_id = ${c('org_id')} AND xi.artifact_id = ${c('id')})
    AND NOT EXISTS (SELECT 1 FROM public.jobs xj WHERE xj.id = ${c('job_id')}
      AND (xj.finished_at IS NULL OR xj.finished_at > now() - ${RETENTION}))
    AND NOT EXISTS (SELECT 1 FROM public.jobs xa WHERE xa.org_id = ${c('org_id')} AND xa.project_id = ${c('project_id')}
      AND xa.type = ${CONTENT} AND xa.status IN (${ACTIVE}))
    AND (SELECT xl.status FROM public.jobs xl WHERE xl.org_id = ${c('org_id')} AND xl.project_id = ${c('project_id')} AND xl.type = ${CONTENT}
      ORDER BY xl.created_at DESC, xl.id DESC LIMIT 1) IS DISTINCT FROM 'failed')`;
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`ALTER TABLE artifacts ADD COLUMN job_id uuid`,
    sql`ALTER TABLE artifacts ADD CONSTRAINT artifacts_job_project CHECK (job_id IS NULL OR project_id IS NOT NULL)`,
    sql`CREATE INDEX artifacts_project_job_idx ON artifacts (org_id, project_id, job_id) WHERE job_id IS NOT NULL`,
    // 普通函数（SECURITY INVOKER）：任务的可见性受 RLS 约束，只看得到本组织的任务。
    sql`CREATE FUNCTION artifacts_job_check() RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            IF NEW.job_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM public.jobs j WHERE j.id = NEW.job_id AND j.org_id = NEW.org_id AND j.project_id = NEW.project_id
            ) THEN
              RAISE EXCEPTION 'artifact job must belong to the same project' USING ERRCODE = 'AR006';
            END IF;
            RETURN NEW;
          END
          $$`,
    sql`REVOKE ALL ON FUNCTION artifacts_job_check() FROM PUBLIC`,
    sql`CREATE TRIGGER artifacts_job_check BEFORE INSERT ON artifacts FOR EACH ROW EXECUTE FUNCTION artifacts_job_check()`,
    sql`GRANT INSERT (job_id) ON artifacts TO ${app}`,

    // ---- 清理任务作废遗留的任务图片（见文件头） ----
    sql`GRANT SELECT (job_id), UPDATE (superseded_at) ON artifacts TO ${cleanup}`,
    sql`CREATE POLICY artifacts_cleanup_supersede ON artifacts FOR UPDATE TO ${cleanup} USING (${jobImageOrphaned('artifacts')}) WITH CHECK (true)`,
    sql`GRANT SELECT (org_id, project_id, type, created_at) ON jobs TO ${cleanup}`,
    sql`GRANT SELECT (org_id, artifact_id) ON technical_plan_section_images TO ${cleanup}`,
    sql`CREATE POLICY technical_plan_section_images_cleanup_select ON technical_plan_section_images FOR SELECT TO ${cleanup} USING (true)`,
    sql`GRANT CREATE ON SCHEMA public TO ${cleanup}`,
    sql`SET ROLE ${cleanup}`,
    sql`CREATE FUNCTION cleanup_supersede_job_images(p_limit integer) RETURNS integer
          LANGUAGE plpgsql VOLATILE ${SECURE}
          AS $$
          DECLARE
            v_count integer;
          BEGIN
            -- 守卫（0023）把 superseded_at 写成当前时间；条件在 UPDATE 时重新检查（多个 worker 同时执行时只会多做一次）。
            UPDATE public.artifacts a SET superseded_at = now() WHERE a.id IN (
              SELECT x.id FROM public.artifacts x
              WHERE ${jobImageOrphaned('x')}
              ORDER BY x.created_at, x.id
              LIMIT ${BATCH})
              AND ${jobImageOrphaned('a')};
            GET DIAGNOSTICS v_count = ROW_COUNT;
            RETURN v_count;
          END
          $$`,
    sql`REVOKE ALL ON FUNCTION cleanup_supersede_job_images(integer) FROM PUBLIC`,
    sql`GRANT EXECUTE ON FUNCTION cleanup_supersede_job_images(integer) TO ${app}`,
    sql`RESET ROLE`,
    sql`REVOKE CREATE ON SCHEMA public FROM ${cleanup}`,
  ]);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`SET ROLE ${cleanup}`,
    sql`DROP FUNCTION cleanup_supersede_job_images(integer)`,
    sql`RESET ROLE`,
    sql`DROP POLICY technical_plan_section_images_cleanup_select ON technical_plan_section_images`,
    sql`REVOKE SELECT (org_id, artifact_id) ON technical_plan_section_images FROM ${cleanup}`,
    sql`REVOKE SELECT (org_id, project_id, type, created_at) ON jobs FROM ${cleanup}`,
    sql`DROP POLICY artifacts_cleanup_supersede ON artifacts`,
    sql`REVOKE SELECT (job_id), UPDATE (superseded_at) ON artifacts FROM ${cleanup}`,
    sql`REVOKE INSERT (job_id) ON artifacts FROM ${app}`,
    sql`DROP TRIGGER artifacts_job_check ON artifacts`,
    sql`DROP FUNCTION artifacts_job_check()`,
    sql`DROP INDEX artifacts_project_job_idx`,
    sql`ALTER TABLE artifacts DROP CONSTRAINT artifacts_job_project`,
    sql`ALTER TABLE artifacts DROP COLUMN job_id`,
  ]);
}
