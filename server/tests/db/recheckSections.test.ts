// 业务工具 recheck-sections（路线图第 8 步 8.10f2）经 agent-gw 与真实数据库的长时调用交接（迁移 0047_agent_tool_requests）：
// 沙箱一侧以 section_ids 调用，未完成时 pending、以相同参数再次调用；执行者一侧 serveAgentToolRequests 认领请求、用 recheck-sections 的
// 执行函数重新核对并重写台账（工作区、受保护文件的登记与 JobAi 是替身），结果（total、success、unresolved）交回调用方；参数不合法时 400；
// 不在比对修复中时 422（说明交给 Agent）；连续失败守卫触发时 503（固定说明），执行者停止认领并交出 AI_UPSTREAM_UNAVAILABLE。工具登记的
// 参数、次数上限与生产登记相同，只缩短等待。
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_TASK_LIMITS } from '../../src/agent/budget.ts';
import { buildAgentEndpointApp } from '../../src/agent/endpoint.ts';
import type { AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { buildAgentGateway } from '../../src/agent/gateway.ts';
import { issueAgentJobToken } from '../../src/agent/tokenStore.ts';
import { AGENT_TOOL_FAILED_MESSAGE, createAgentLongTool, serveAgentToolRequests } from '../../src/agent/toolRequests.ts';
import { agentToolRegistry } from '../../src/agent/toolRegistry.ts';
import { setAgentToolScope } from '../../src/agent/toolScope.ts';
import { AGENT_TOOL_CALL_PATH, createAgentToolRegistry } from '../../src/agent/tools.ts';
import type { ChatResult } from '../../src/ai/gateway.ts';
import { createDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/schema.ts';
import { withTenant, type TenantContext } from '../../src/db/tenant.ts';
import { AI_UPSTREAM_UNAVAILABLE } from '../../src/jobs/aiBatchGuard.ts';
import { JobError, type JobAi } from '../../src/jobs/definitions.ts';
import { claimJob, insertJob, type RunRef } from '../../src/jobs/store.ts';
import {
  CONSISTENCY_LEDGER_FILE,
  CONSISTENCY_LEDGER_JSON,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  RECHECK_SECTIONS_TOOL,
  type ConsistencyLedger,
  type ConsistencyState,
} from '../../src/technicalPlan/contentConsistency.ts';
import {
  createConsistencyLedgerChecker,
  createRecheckSectionsExecutor,
  RECHECK_SECTIONS_TOOL_OPTIONS,
  recheckSectionsTool,
} from '../../src/technicalPlan/contentConsistencyLedger.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import { createLogCapture } from '../helpers.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const RELAY_KEY = 'relay-key-'.padEnd(48, 'k');
const TTL_MS = 30 * 60_000;
const LEASE_MS = 60_000;
const WAIT_MS = 400;
const TOOLS = createAgentToolRegistry([createAgentLongTool({ ...RECHECK_SECTIONS_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 })]);
const MODEL = { provider: 'deepseek', model: 'deepseek-chat' } as const;

let testDb: TestDatabase;
let superuser: Kysely<any>;
let database: DatabaseHandle;
let appDb: Kysely<Database>;
let endpoint: FastifyInstance;
let agentGw: FastifyInstance;
let gwOrigin: string;

interface Member {
  orgId: string;
  context: TenantContext;
}

async function newOrg(): Promise<Member> {
  const orgId = randomUUID();
  const userId = randomUUID();
  await superuser.insertInto('organizations').values({ id: orgId, name: orgId, kind: 'team' }).execute();
  await superuser.insertInto('users').values({ id: userId, email: `${userId}@example.com`, password_hash: 'x', email_verified_at: new Date() }).execute();
  await superuser.insertInto('org_memberships').values({ org_id: orgId, user_id: userId, role: 'owner' }).execute();
  return { orgId, context: { orgId, userId, role: 'owner' } };
}

async function runningJob(member: Member): Promise<{ run: RunRef; token: string }> {
  const project = await withTenant(appDb, member.context, (trx) =>
    trx.insertInto('projects').values({ org_id: member.orgId, kind: 'technical-plan', name: '项目', created_by: member.context.userId }).returning('id').executeTakeFirstOrThrow(),
  );
  const job = await insertJob(appDb, member.context, { type: 'content-generation', params: {}, projectId: project.id, agentLimits: AGENT_TASK_LIMITS.contentGeneration });
  const runId = randomUUID();
  const claimed = await claimJob(appDb, { orgId: member.orgId, jobId: job.id, runId, leaseMs: LEASE_MS, orgRunningLimit: 100, agentQuota: { orgAgentRunningLimit: 100 }, attemptsFor: () => 5 });
  expect(claimed.kind).toBe('claimed');
  const run = { orgId: member.orgId, jobId: job.id, runId };
  const issued = await issueAgentJobToken(appDb, run, TTL_MS);
  expect(await setAgentToolScope(appDb, run, [RECHECK_SECTIONS_TOOL], [RECHECK_SECTIONS_TOOL])).toBe(true);
  return { run, token: issued!.token };
}

async function call(token: string, args: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${gwOrigin}${AGENT_TOOL_CALL_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: RECHECK_SECTIONS_TOOL, arguments: args }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

/** 沙箱内的桩：pending 时以相同参数再次调用，直到拿到结果或错误。 */
async function callUntilDone(token: string, args: unknown): Promise<{ status: number; body: Record<string, any>; calls: number }> {
  for (let calls = 1; calls <= 50; calls += 1) {
    const response = await call(token, args);
    if (response.status !== 200 || response.body.result?.pending !== true) return { ...response, calls };
  }
  throw new Error('recheck-sections did not finish');
}

interface Workspace {
  targets: ContentWritingTarget[];
  completed: ContentWritingTarget[];
  files: Record<string, string>;
  ledger: ConsistencyLedger;
  params: { section_ids: string[] };
  replies: Record<string, unknown>;
  expected: { calls: { logTitle: string; failureMessage?: string; error?: string }[]; result: { total: number; success: number; unresolved: { section_id: string; status: string; error: string }[] } };
}
// 8.10f1 的对照数据：未执行、成功与仍失败（参考小节与目标小节各一节成功，一节结果不合法；桌面版的回复与结果）。
const RUN = (JSON.parse(readFileSync(new URL('../technicalPlan/fixtures/contentConsistencyCases.json', import.meta.url), 'utf8')) as { recheck: (Workspace & { name: string })[] }).recheck.find(
  (item) => item.name === '未执行、成功与仍失败',
)!;
const MATERIALS = { targets: RUN.targets, completedSections: RUN.completed, outline: [], facts: '## 项目\n服务期一年，项目经理 1 名。' };
const SECTIONS = new Map([...RUN.targets, ...RUN.completed].map((section) => [section.id, section]));
const RUNNING = () => ({ status: 'running' }) as ConsistencyState;

/** 内存中的工作区与受保护文件的登记。 */
function memoryRun(files: Record<string, string>, ledger: ConsistencyLedger) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'utf8')]));
  const originals = new Map<string, Buffer>([[CONSISTENCY_LEDGER_JSON, Buffer.from(JSON.stringify(ledger), 'utf8')]]);
  return {
    store,
    sandbox: { id: 'sandbox' } as never,
    async readFiles(paths: readonly string[]): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      return new Map(paths.filter((path) => store.has(path)).map((path) => [path, { size: store.get(path)!.length, data: store.get(path)! }]));
    },
    baseline: {
      original: (path: string) => originals.get(path) ?? null,
      async write(_sandbox: unknown, _group: string, list: readonly { path: string; data: Buffer }[]) {
        for (const file of list) {
          store.set(file.path, file.data);
          originals.set(file.path, file.data);
        }
      },
    } as never,
  };
}

/** 替身模型：按小节给出桌面版的回复（预热为空；修复请求回复同样的内容）；模型调用要花一些时间，第一次工具调用拿到 pending。 */
function fakeAi(reply: (stepKey: string) => string | Error): JobAi {
  return {
    async chat(request) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS + 200));
      const value = reply(request.stepKey);
      if (value instanceof Error) throw value;
      return { requestId: randomUUID(), content: value, reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {} as ChatResult['usage'], billing: { status: 'billed', amount: 0n } };
    },
  } as JobAi;
}
const UPSTREAM = () => new JobError('AI_UPSTREAM_ERROR', '模型服务暂时不可用');
const desktopReply = (stepKey: string): string | Error => {
  const [prefix, id] = stepKey.split(':');
  if (prefix === 'content-consistency-prefix') return '';
  const section = SECTIONS.get(id!)!;
  const logTitle = `一致性核对-${section.number}-${section.title}`;
  return JSON.stringify(RUN.replies[logTitle] ?? { issues: [], facts: [] });
};

function executorFor(workspace: ReturnType<typeof memoryRun>, ai: JobAi, consistency: () => ConsistencyState | null = RUNNING, guardLimit?: number) {
  const checker = createConsistencyLedgerChecker({ run: workspace, ai, model: MODEL, materials: MATERIALS, warmupSettleMs: 0, ...(guardLimit !== undefined ? { guardLimit } : {}) });
  return createRecheckSectionsExecutor({ checker, consistency });
}

function serve(member: Member, run: RunRef, execute: ReturnType<typeof createRecheckSectionsExecutor>) {
  const controller = new AbortController();
  const serving = serveAgentToolRequests({
    db: appDb,
    ref: { tenant: member.context, jobId: run.jobId, runId: run.runId },
    executors: new Map([[RECHECK_SECTIONS_TOOL, execute]]),
    signal: controller.signal,
    pollMs: 20,
  });
  return { controller, serving };
}
beforeAll(async () => {
  testDb = await createTestDatabase();
  const owner = connect(testDb.ownerConfig);
  try {
    expect((await migrateToLatest(owner)).error).toBeUndefined();
  } finally {
    await owner.destroy();
  }
  superuser = testDb.admin;
  database = createDatabase(testDb.appConfig);
  appDb = database.db;
  endpoint = await buildAgentEndpointApp({
    db: appDb,
    relayKey: RELAY_KEY,
    logLevel: 'info',
    logStream: createLogCapture().stream,
    tools: TOOLS,
    toolsForJobType: (type) => (type === 'content-generation' ? [RECHECK_SECTIONS_TOOL] : []),
  });
  await endpoint.listen({ host: '127.0.0.1', port: 0 });
  const endpointOrigin = `http://127.0.0.1:${(endpoint.server.address() as AddressInfo).port}`;
  agentGw = await buildAgentGateway({ upstream: endpointOrigin, relayKey: RELAY_KEY, logLevel: 'info', logStream: createLogCapture().stream });
  await agentGw.listen({ host: '127.0.0.1', port: 0 });
  gwOrigin = `http://127.0.0.1:${(agentGw.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await agentGw?.close();
  await endpoint?.close();
  await database?.destroy();
  await testDb?.drop();
});

describe('recheck-sections 经 agent-gw', () => {
  it('生产登记的工具与这里的参数、上限相同（只缩短等待）', () => {
    const registered = agentToolRegistry.get(RECHECK_SECTIONS_TOOL)!;
    expect(registered.name).toBe(recheckSectionsTool.name);
    const tested = TOOLS.get(RECHECK_SECTIONS_TOOL)!;
    for (const key of ['argumentsSchema', 'maxArgumentBytes', 'maxCallsPerJob', 'maxCallsPerMinute'] as const) {
      expect(tested[key]).toEqual(registered[key]);
      expect(registered[key]).toEqual(recheckSectionsTool[key]);
    }
  });

  it('pending 后以相同参数取回结果，台账写进工作区；参数不合法时 400', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    for (const bad of [{}, { section_ids: [] }, { section_ids: ['a', 'a'] }, { section_ids: [''] }, { section_ids: ['x'.repeat(65)] }, { section_ids: ['a'], extra: 1 }]) {
      expect((await call(token, bad)).status).toBe(400);
    }
    const workspace = memoryRun(RUN.files, RUN.ledger);
    const { controller, serving } = serve(member, run, executorFor(workspace, fakeAi(desktopReply)));
    const done = await callUntilDone(token, RUN.params);
    controller.abort();
    expect(await serving).toBeNull();
    expect(done.status).toBe(200);
    expect(done.calls).toBeGreaterThan(1);
    // 结果不合法的节按桌面版 requestJson 修复与重试 3 次，原因为“failureMessage：原因”。
    const invalid = RUN.expected.calls.find((item) => item.error !== undefined)!;
    expect(done.body.result).toEqual({
      ...RUN.expected.result,
      unresolved: RUN.expected.result.unresolved.map((item) => (item.error === invalid.error ? { ...item, error: `${invalid.failureMessage}：${invalid.error}` } : item)),
    });
    expect(workspace.store.has(CONSISTENCY_LEDGER_FILE)).toBe(true);
    const ledger = JSON.parse(workspace.store.get(CONSISTENCY_LEDGER_JSON)!.toString('utf8')) as ConsistencyLedger;
    expect(Object.keys(ledger.sections).sort()).toEqual(['ref-1', 'sec-1', 'sec-2']);
    const rows = await superuser.selectFrom('agent_tool_requests').select(['tool', 'status', 'outcome']).where('job_id', '=', run.jobId).execute();
    expect(rows).toEqual([{ tool: RECHECK_SECTIONS_TOOL, status: 'consumed', outcome: 'succeeded' }]);
  });

  it('不在比对修复中时 422，说明交给 Agent，执行者继续认领', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const execute = executorFor(memoryRun(RUN.files, RUN.ledger), fakeAi(() => new Error('the model must not be called')), () => ({ status: 'extracting' }) as ConsistencyState);
    const { controller, serving } = serve(member, run, execute);
    const done = await callUntilDone(token, RUN.params);
    expect(done.status).toBe(422);
    expect(done.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: CONSISTENCY_NOT_RUNNING_MESSAGE });
    controller.abort();
    expect(await serving).toBeNull();
  });

  it('连续失败守卫触发：503 固定说明，执行者停止认领并交出 AI_UPSTREAM_UNAVAILABLE', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    // 三节都是服务商一侧的失败（守卫上限 2，测试用）。
    const execute = executorFor(memoryRun(RUN.files, RUN.ledger), fakeAi((stepKey) => (stepKey.startsWith('content-consistency-prefix') ? '' : UPSTREAM())), RUNNING, 2);
    const { serving } = serve(member, run, execute);
    const done = await callUntilDone(token, RUN.params);
    expect(done.status).toBe(503);
    expect(done.body.error).toMatchObject({ code: 'AGENT_TOOL_FAILED', message: AGENT_TOOL_FAILED_MESSAGE });
    const error = await serving;
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
  });
});
