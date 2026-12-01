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
// 不新增表，不改已有的 RLS 策略，不新增数据库角色；应用角色对 artifacts 的列级 INSERT 授权增加 job_id（与 0027 的 preview_sha256 相同）。
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { APP_ROLE } from '../roles.ts';

async function run(db: Kysely<unknown>, statements: readonly RawBuilder<unknown>[]): Promise<void> {
  for (const statement of statements) await statement.execute(db);
}

const app = sql.id(APP_ROLE);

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
  ]);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`REVOKE INSERT (job_id) ON artifacts FROM ${app}`,
    sql`DROP TRIGGER artifacts_job_check ON artifacts`,
    sql`DROP FUNCTION artifacts_job_check()`,
    sql`DROP INDEX artifacts_project_job_idx`,
    sql`ALTER TABLE artifacts DROP CONSTRAINT artifacts_job_project`,
    sql`ALTER TABLE artifacts DROP COLUMN job_id`,
  ]);
}
