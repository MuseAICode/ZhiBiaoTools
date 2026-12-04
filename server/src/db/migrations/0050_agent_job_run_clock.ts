// Agent 执行记录改用实际时刻（路线图第 8 步 8.3d 的修正；docs/SERVER_DESIGN.md 第 5.3 节）。
//
// 0036 的 agent_job_runs 以 now() 记录时刻。PostgreSQL 的 now() 是**事务开始时间**，而记录时刻的语句都在等锁之后执行：
// - 认领（claimJob）先开事务、再等组织咨询锁：同一组织的前一个 Agent 任务在这期间结束并提交时，后一个记下的 started_at 早于前一个的
//   ended_at（实际并不重叠，并发检查在锁内照常生效），两次执行的时段在记录上重叠；
// - 续租与结束：结束（finishRun）先开事务、再锁任务行；这期间一次续租先拿到行锁并提交了更晚的 last_seen_at 时，结束写入的
//   last_seen_at（自己的事务开始时间）比已有的早，触发器以 AR001 拒绝，任务无法收尾。
// 改为在语句执行时取 clock_timestamp()（等到锁之后的实际时刻），同一组织先后执行的记录不再重叠，续租与结束按拿到锁的先后单调前进：
// - started_at 的默认值改为 clock_timestamp()；last_seen_at 去掉默认值，由插入前的触发器设为与 started_at 相同（两个默认值分别求值
//   会差几微秒，不保证 last_seen_at >= started_at）。应用角色仍不能写这两列（0036 的列授权不变）；超级用户写入的显式时间（测试中
//   模拟之前的用量）原样保留；
// - 守卫触发器的“last_seen_at 不能超过现在”改为与 clock_timestamp() 比较（续租与结束写入的是语句执行时的时刻，晚于事务开始）；
// - 续租与结束的写入改用 clock_timestamp()（src/agent/quota.ts）。
// 当日用量（agentRuntimeUsedToday）用 now() 只是确定“哪一天”，不记录时刻，不改。
//
// 不改 RLS 策略、列授权与数据库角色；新增的触发器函数不授予任何角色执行。
import { sql, type Kysely, type RawBuilder } from 'kysely';

async function run(db: Kysely<unknown>, statements: readonly RawBuilder<unknown>[]): Promise<void> {
  for (const statement of statements) await statement.execute(db);
}

/** 0036 的守卫，“现在”取 nowExpression。 */
function guard(nowExpression: 'now()' | 'clock_timestamp()'): RawBuilder<unknown> {
  return sql`CREATE OR REPLACE FUNCTION agent_job_runs_guard() RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            IF NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.job_id IS DISTINCT FROM OLD.job_id
               OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
              RAISE EXCEPTION 'agent job run identity is immutable' USING ERRCODE = 'AR001';
            END IF;
            IF OLD.ended_at IS NOT NULL THEN
              RAISE EXCEPTION 'agent job run has ended' USING ERRCODE = 'AR001';
            END IF;
            IF NEW.last_seen_at < OLD.last_seen_at OR NEW.last_seen_at > ${sql.raw(nowExpression)} THEN
              RAISE EXCEPTION 'agent job run time can only advance up to now' USING ERRCODE = 'AR001';
            END IF;
            RETURN NEW;
          END
          $$`;
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    sql`ALTER TABLE agent_job_runs ALTER COLUMN started_at SET DEFAULT clock_timestamp()`,
    sql`ALTER TABLE agent_job_runs ALTER COLUMN last_seen_at DROP DEFAULT`,
    // 默认值先于 BEFORE INSERT 触发器求值，NOT NULL 与 CHECK 在触发器之后检查。
    sql`CREATE FUNCTION agent_job_runs_stamp() RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            NEW.last_seen_at := coalesce(NEW.last_seen_at, NEW.started_at);
            RETURN NEW;
          END
          $$`,
    sql`CREATE TRIGGER agent_job_runs_stamp BEFORE INSERT ON agent_job_runs FOR EACH ROW EXECUTE FUNCTION agent_job_runs_stamp()`,
    sql`REVOKE ALL ON FUNCTION agent_job_runs_stamp() FROM PUBLIC`,
    guard('clock_timestamp()'),
  ]);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await run(db, [
    guard('now()'),
    sql`DROP TRIGGER agent_job_runs_stamp ON agent_job_runs`,
    sql`DROP FUNCTION agent_job_runs_stamp()`,
    sql`ALTER TABLE agent_job_runs ALTER COLUMN last_seen_at SET DEFAULT now()`,
    sql`ALTER TABLE agent_job_runs ALTER COLUMN started_at SET DEFAULT now()`,
  ]);
}
