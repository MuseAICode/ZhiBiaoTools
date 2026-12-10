// 业务工具 supplement-layout-sections（路线图第 8 步 8.10h3）经 agent-gw 与真实数据库的长时调用交接（迁移 0047_agent_tool_requests）：
// 沙箱一侧以空参数调用，未完成时 pending、以相同参数再次调用；执行者一侧 serveAgentToolRequests 认领请求、用 supplement-layout-sections
// 的执行函数逐处补写并写回（工作区与 JobAi 是替身），结果（补写的小节数、完成的小节数、未补写位置原因）交回调用方；不在补写阶段时 422
// （说明交给 Agent）；连续失败守卫触发时 503（固定说明），执行者停止认领并交出 AI_UPSTREAM_UNAVAILABLE。工具登记的参数、次数上限与
// 生产登记相同，只缩短等待。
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
import { LAYOUT_NOT_SUPPLEMENTING_MESSAGE, SUPPLEMENT_LAYOUT_SECTIONS_TOOL, type LayoutCheckState } from '../../src/technicalPlan/contentLayoutCheck.ts';
import {
  createSupplementLayoutSectionsExecutor,
  SUPPLEMENT_LAYOUT_SECTIONS_TOOL_OPTIONS,
  supplementLayoutSectionsTool,
} from '../../src/technicalPlan/contentLayoutSupplementTool.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import { createLogCapture } from '../helpers.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const RELAY_KEY = 'relay-key-'.padEnd(48, 'k');
const TTL_MS = 30 * 60_000;
const LEASE_MS = 60_000;
const WAIT_MS = 400;
const TOOLS = createAgentToolRegistry([createAgentLongTool({ ...SUPPLEMENT_LAYOUT_SECTIONS_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 })]);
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
  expect(await setAgentToolScope(appDb, run, [SUPPLEMENT_LAYOUT_SECTIONS_TOOL], [SUPPLEMENT_LAYOUT_SECTIONS_TOOL])).toBe(true);
  return { run, token: issued!.token };
}

async function call(token: string, args: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${gwOrigin}${AGENT_TOOL_CALL_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: SUPPLEMENT_LAYOUT_SECTIONS_TOOL, arguments: args }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

/** 沙箱内的桩：pending 时以相同参数再次调用，直到拿到结果或错误。 */
async function callUntilDone(token: string): Promise<{ status: number; body: Record<string, any>; calls: number }> {
  for (let calls = 1; calls <= 50; calls += 1) {
    const response = await call(token, {});
    if (response.status !== 200 || response.body.result?.pending !== true) return { ...response, calls };
  }
  throw new Error('supplement-layout-sections did not finish');
}

interface Run {
  name: string;
  targets: ContentWritingTarget[];
  files: Record<string, string>;
  initial: LayoutCheckState;
  expected: { calls: { logTitle: string; attempt: number; messages: { content: string }[]; reply?: string; error?: { message: string } }[]; state: LayoutCheckState; result: Record<string, unknown>; files: Record<string, string> };
}
// 8.10h1 的对照数据：一节一处一次通过（桌面版的回复、结果、状态与写回后的正文）。
const RUN = (JSON.parse(readFileSync(new URL('../technicalPlan/fixtures/contentLayoutCheckCases.json', import.meta.url), 'utf8')) as { runs: Run[] }).runs.find(
  (item) => item.name === '一节一处一次通过',
)!;
const MATERIALS = { facts: '# 全局事实\n\n工期 180 天。', decisions: { global_facts_requirements: '全局事实未明确的信息不写具体数值。', targets: RUN.targets } };
const initialState = () => ({ layout: RUN.initial, attempts: {}, warmups: 0 });

function memoryRun(files: Record<string, string>) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'utf8')]));
  return {
    store,
    async readFiles(paths: readonly string[]): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      return new Map(paths.filter((path) => store.has(path)).map((path) => [path, { size: store.get(path)!.length, data: store.get(path)! }]));
    },
    async writeFiles(list: readonly { path: string; data: Buffer }[]): Promise<void> {
      for (const file of list) store.set(file.path, file.data);
    },
  };
}

/** 替身模型：按小节给出桌面版的回复（服务端失败的小节抛出服务商一侧的失败）；模型调用要花一些时间，第一次工具调用拿到 pending。 */
function fakeAi(reply: (stepKey: string) => string | Error): JobAi {
  return {
    async chat(request) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS + 200));
      const value = reply(request.stepKey);
      if (value instanceof Error) throw value;
      return { requestId: randomUUID(), content: value, reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {} as ChatResult['usage'], billing: { status: 'billed', amount: 0n } };
    },
  };
}
const UPSTREAM = () => new JobError('AI_UPSTREAM_ERROR', '模型服务暂时不可用');
const desktopReply = (): string => RUN.expected.calls[0]!.reply!;

function serve(member: Member, run: RunRef, execute: ReturnType<typeof createSupplementLayoutSectionsExecutor>['execute']) {
  const controller = new AbortController();
  const serving = serveAgentToolRequests({
    db: appDb,
    ref: { tenant: member.context, jobId: run.jobId, runId: run.runId },
    executors: new Map([[SUPPLEMENT_LAYOUT_SECTIONS_TOOL, execute]]),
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
    toolsForJobType: (type) => (type === 'content-generation' ? [SUPPLEMENT_LAYOUT_SECTIONS_TOOL] : []),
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

describe('supplement-layout-sections 经 agent-gw', () => {
  it('生产登记的工具与这里的参数、上限相同（只缩短等待）', () => {
    const registered = agentToolRegistry.get(SUPPLEMENT_LAYOUT_SECTIONS_TOOL)!;
    expect(registered.name).toBe(supplementLayoutSectionsTool.name);
    const tested = TOOLS.get(SUPPLEMENT_LAYOUT_SECTIONS_TOOL)!;
    for (const key of ['argumentsSchema', 'maxArgumentBytes', 'maxCallsPerJob', 'maxCallsPerMinute'] as const) {
      expect(tested[key]).toEqual(registered[key]);
      expect(registered[key]).toEqual(supplementLayoutSectionsTool[key]);
    }
  });

  it('pending 后以相同参数取回结果；补写并写回工作区；参数不是空对象时 400', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    expect((await call(token, { section_ids: ['sec-1'] })).status).toBe(400);
    const workspace = memoryRun(RUN.files);
    const executor = createSupplementLayoutSectionsExecutor({ run: workspace, ai: fakeAi(desktopReply), model: MODEL, materials: MATERIALS, state: initialState(), warmupSettleMs: 0 });
    const { controller, serving } = serve(member, run, executor.execute);
    const done = await callUntilDone(token);
    controller.abort();
    expect(await serving).toBeNull();
    expect(done.status).toBe(200);
    expect(done.calls).toBeGreaterThan(1);
    expect(done.body.result).toEqual(RUN.expected.result);
    for (const [path, content] of Object.entries(RUN.expected.files)) expect(workspace.store.get(path)!.toString('utf8')).toBe(content);
    expect(executor.state().layout).toEqual(RUN.expected.state);
    const rows = await superuser.selectFrom('agent_tool_requests').select(['tool', 'status', 'outcome']).where('job_id', '=', run.jobId).execute();
    expect(rows).toEqual([{ tool: SUPPLEMENT_LAYOUT_SECTIONS_TOOL, status: 'consumed', outcome: 'succeeded' }]);
  });

  it('不在补写阶段时 422，说明交给 Agent，执行者继续认领', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const executor = createSupplementLayoutSectionsExecutor({ run: memoryRun(RUN.files), ai: fakeAi(() => new Error('the model must not be called')), model: MODEL, materials: MATERIALS });
    const { controller, serving } = serve(member, run, executor.execute);
    const done = await callUntilDone(token);
    expect(done.status).toBe(422);
    expect(done.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: LAYOUT_NOT_SUPPLEMENTING_MESSAGE });
    controller.abort();
    expect(await serving).toBeNull();
  });

  it('连续失败守卫触发：503 固定说明，执行者停止认领并交出 AI_UPSTREAM_UNAVAILABLE；正文不变', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const workspace = memoryRun(RUN.files);
    // 一处留白（守卫上限 1，测试用）：服务商一侧的失败。
    const executor = createSupplementLayoutSectionsExecutor({ run: workspace, ai: fakeAi(UPSTREAM), model: MODEL, materials: MATERIALS, state: initialState(), warmupSettleMs: 0, guardLimit: 1 });
    const { serving } = serve(member, run, executor.execute);
    const done = await callUntilDone(token);
    expect(done.status).toBe(503);
    expect(done.body.error).toMatchObject({ code: 'AGENT_TOOL_FAILED', message: AGENT_TOOL_FAILED_MESSAGE });
    const error = await serving;
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe(AI_UPSTREAM_UNAVAILABLE);
    for (const [path, content] of Object.entries(RUN.files)) expect(workspace.store.get(path)!.toString('utf8')).toBe(content);
  });
});
