// 整本导出结果中的缺失配图清单（路线图第 8 步 8.12a，#183 用户决定 3 的补充）：technical_plan_export_requests 增加 missing_images——
// 有图片没能导出的小节，每节给出缺失的是第几张图片、图注与原因。前端在导出完成时据此醒目提示（第 9 步）。
//
// - 已有的行取默认值 []（0029 的守卫不允许再改已完成的请求，加列的默认值不触发它）；
// - 未完成的请求必须为 []，与其他结果列一起在完成时写入一次（0029 的守卫 TX001 照常拦住之后的改动）；
// - 应用角色只多了这一列的 UPDATE 授权（没有 INSERT 授权）；不改 RLS 策略与数据库角色。
import { sql, type Kysely } from 'kysely';
import { APP_ROLE } from '../roles.ts';

/** 清单（jsonb 的文本形式）的字节上限：小节至多 2,000 个、图片明细至多 2,000 条，标题、图注各截到 200 字（documentHtml.ts）。 */
export const TECHNICAL_PLAN_EXPORT_MISSING_IMAGES_MAX_BYTES = 8 * 1024 * 1024;

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE technical_plan_export_requests
    ADD COLUMN missing_images jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD CONSTRAINT technical_plan_export_requests_missing_images CHECK (jsonb_typeof(missing_images) = 'array'
      AND octet_length(missing_images::text) <= ${sql.lit(TECHNICAL_PLAN_EXPORT_MISSING_IMAGES_MAX_BYTES)}
      AND (completed_at IS NOT NULL OR missing_images = '[]'::jsonb))`.execute(db);
  await sql`GRANT UPDATE (missing_images) ON technical_plan_export_requests TO ${sql.id(APP_ROLE)}`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE technical_plan_export_requests DROP COLUMN missing_images`.execute(db);
}
