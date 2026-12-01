// 平台默认生图模型（路线图第 8 步 8.10d5a；#137 用户决定：第一版由平台管理员在模型白名单中指定一个默认生图模型，组织级的选择以后再做；
// docs/SERVER_DESIGN.md 第 10.13 节）。
//
// - platform_models.is_default_image：至多一行为 true（部分唯一索引 platform_models_default_image_key），且只能是生图模型
//   （CHECK platform_models_default_image_kind）；
// - 指定与取消只能经平台管理员的 SECURITY DEFINER 函数（属主 bidtools_billing）：
//   - ai_admin_set_default_image_model(模型 id)：模型须存在（BL014）、是生图模型（BL017）、已启用且按平台默认价可调用
//     （ai_model_price_for 的检查：BL012 已停用、BL002 未定价、BL013 免费标记与价格矛盾）；已有的默认模型同时取消，
//     指定为当前默认模型时不变；以事务级咨询锁串行化，并发指定不会触发唯一索引冲突；
//   - ai_admin_clear_default_image_model()：取消默认生图模型，返回被取消的模型 id（没有时为 null）；
// - 指定之后停用模型或价格失效**不会**自动取消：任务执行时照常取默认生图模型，由网关的白名单检查拒绝调用
//   （8.10d3b：该图失败、任务日志写明是平台配置原因），停用仍可用于紧急下线；
// - 应用角色只读（platform_models 已有的 SELECT 策略），任务执行时经 resolveDefaultImageModel 读取。
//
// 不新增表，不改已有表的 RLS 策略，不新增数据库角色；bidtools_billing 对 platform_models 的列级 UPDATE 授权增加 is_default_image。
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { APP_ROLE, BILLING_ROLE } from '../roles.ts';

async function run(db: Kysely<unknown>, statements: readonly RawBuilder<unknown>[]): Promise<void> {
  for (const statement of statements) await statement.execute(db);
}

const app = sql.id(APP_ROLE);
const billing = sql.id(BILLING_ROLE);
const SECURE = sql.raw('SECURITY DEFINER SET search_path = pg_catalog, pg_temp');

/** 串行化默认生图模型的指定与取消的咨询锁（事务级）。 */
export const DEFAULT_IMAGE_MODEL_LOCK = 'platform_models.default_image';

const APP_FUNCTIONS = ['ai_admin_set_default_image_model(uuid)', 'ai_admin_clear_default_image_model()'] as const;

export async function up(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`ALTER TABLE platform_models ADD COLUMN is_default_image boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE platform_models ADD CONSTRAINT platform_models_default_image_kind CHECK (NOT is_default_image OR kind = 'image')`,
    sql`CREATE UNIQUE INDEX platform_models_default_image_key ON platform_models ((true)) WHERE is_default_image`,
    sql`GRANT UPDATE (is_default_image) ON platform_models TO ${billing}`,

    sql`GRANT CREATE ON SCHEMA public TO ${billing}`,
    sql`SET ROLE ${billing}`,

    sql`CREATE FUNCTION ai_admin_set_default_image_model(p_model_id uuid)
          RETURNS TABLE (model_id uuid, provider text, model text, updated_at timestamptz)
          LANGUAGE plpgsql VOLATILE ${SECURE}
          AS $$
          DECLARE
            v_operator uuid := public.billing_require_platform_admin();
            v_model public.platform_models%ROWTYPE;
          BEGIN
            PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${sql.lit(DEFAULT_IMAGE_MODEL_LOCK)}));
            SELECT m.* INTO v_model FROM public.platform_models m WHERE m.id = p_model_id FOR UPDATE;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'platform model not found' USING ERRCODE = 'BL014';
            END IF;
            IF v_model.kind <> 'image' THEN
              RAISE EXCEPTION 'not an image model' USING ERRCODE = 'BL017';
            END IF;
            -- 已启用、按平台默认价可调用（组织专属价不参与：p_org_id 为 null）。
            PERFORM public.ai_model_price_for(NULL, v_model.provider, v_model.model, 'image');
            IF NOT v_model.is_default_image THEN
              UPDATE public.platform_models m SET is_default_image = false, updated_by = v_operator, updated_at = now()
                WHERE m.is_default_image;
              UPDATE public.platform_models m SET is_default_image = true, updated_by = v_operator, updated_at = now()
                WHERE m.id = p_model_id;
            END IF;
            RETURN QUERY
              SELECT m.id, m.provider, m.model, m.updated_at FROM public.platform_models m WHERE m.id = p_model_id;
          END
          $$`,

    sql`CREATE FUNCTION ai_admin_clear_default_image_model() RETURNS uuid
          LANGUAGE plpgsql VOLATILE ${SECURE}
          AS $$
          DECLARE
            v_operator uuid := public.billing_require_platform_admin();
            v_model_id uuid;
          BEGIN
            PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${sql.lit(DEFAULT_IMAGE_MODEL_LOCK)}));
            UPDATE public.platform_models m SET is_default_image = false, updated_by = v_operator, updated_at = now()
              WHERE m.is_default_image
              RETURNING m.id INTO v_model_id;
            RETURN v_model_id;
          END
          $$`,

    ...APP_FUNCTIONS.map((signature) => sql`REVOKE ALL ON FUNCTION ${sql.raw(signature)} FROM PUBLIC`),
    ...APP_FUNCTIONS.map((signature) => sql`GRANT EXECUTE ON FUNCTION ${sql.raw(signature)} TO ${app}`),
    sql`RESET ROLE`,
    sql`REVOKE CREATE ON SCHEMA public FROM ${billing}`,
  ]);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`GRANT CREATE ON SCHEMA public TO ${billing}`,
    sql`SET ROLE ${billing}`,
    ...APP_FUNCTIONS.map((signature) => sql`DROP FUNCTION ${sql.raw(signature)}`),
    sql`RESET ROLE`,
    sql`REVOKE CREATE ON SCHEMA public FROM ${billing}`,
    sql`REVOKE UPDATE (is_default_image) ON platform_models FROM ${billing}`,
    sql`DROP INDEX platform_models_default_image_key`,
    sql`ALTER TABLE platform_models DROP CONSTRAINT platform_models_default_image_kind`,
    sql`ALTER TABLE platform_models DROP COLUMN is_default_image`,
  ]);
}
