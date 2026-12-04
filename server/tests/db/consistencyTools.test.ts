// 业务工具 search-sections、repair-sections、complete-consistency-round（路线图第 8 步 8.10f3）经 agent-gw 与真实数据库的长时调用交接
// （迁移 0047_agent_tool_requests）：沙箱一侧调用，未完成时 pending、以相同参数再次调用；执行者一侧 serveAgentToolRequests 认领请求、
// 用各工具的执行函数执行（工作区与子会话是替身），结果交回调用方；参数不合法时 400；不在比对修复中、任务文件不合格时 422（说明交给
// Agent）；子会话遇到致命错误时 503（固定说明），执行者停止认领并交出该错误。工具登记的参数、次数上限与生产登记相同，只缩短等待。
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_TASK_LIMITS } from '../../src/agent/budget.ts';
import { buildAgentEndpointApp } from '../../src/agent/endpoint.ts';
import type { AgentChildPromptOutcome, AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { buildAgentGateway } from '../../src/agent/gateway.ts';
import { issueAgentJobToken } from '../../src/agent/tokenStore.ts';
import { AGENT_TOOL_FAILED_MESSAGE, createAgentLongTool, serveAgentToolRequests, type AgentLongToolExecutor } from '../../src/agent/toolRequests.ts';
import { agentToolRegistry } from '../../src/agent/toolRegistry.ts';
import { setAgentToolScope } from '../../src/agent/toolScope.ts';
import { AGENT_TOOL_CALL_PATH, createAgentToolRegistry } from '../../src/agent/tools.ts';
import { createDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/schema.ts';
import { withTenant, type TenantContext } from '../../src/db/tenant.ts';
import { JobTaskLimitError } from '../../src/jobs/definitions.ts';
import { claimJob, insertJob, type RunRef } from '../../src/jobs/store.ts';
import {
  COMPLETE_CONSISTENCY_ROUND_TOOL,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  CONSISTENCY_REPAIR_LIST_FILE,
  REPAIR_SECTIONS_TOOL,
  SEARCH_SECTIONS_TOOL,
  type ConsistencyRepairTask,
  type ConsistencyState,
} from '../../src/technicalPlan/contentConsistency.ts';
import {
  COMPLETE_CONSISTENCY_ROUND_TOOL_OPTIONS,
  completeConsistencyRoundTool,
  CONSISTENCY_REPAIR_TASK_FILE,
  createCompleteConsistencyRoundExecutor,
  createRepairSectionsExecutor,
  createSearchSectionsExecutor,
  REPAIR_SECTIONS_TOOL_OPTIONS,
  repairSectionsTool,
  SEARCH_SECTIONS_TOOL_OPTIONS,
  searchSectionsTool,
  type ConsistencyStateAccess,
  type RepairSectionsOptions,
} from '../../src/technicalPlan/contentConsistencyTools.ts';
import { createContentSectionEditActivity } from '../../src/technicalPlan/contentSectionEditing.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import { createLogCapture } from '../helpers.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const RELAY_KEY = 'relay-key-'.padEnd(48, 'k');
const TTL_MS = 30 * 60_000;
const LEASE_MS = 60_000;
const WAIT_MS = 400;
const NAMES = [SEARCH_SECTIONS_TOOL, REPAIR_SECTIONS_TOOL, COMPLETE_CONSISTENCY_ROUND_TOOL];
const OPTIONS = [SEARCH_SECTIONS_TOOL_OPTIONS, REPAIR_SECTIONS_TOOL_OPTIONS, COMPLETE_CONSISTENCY_ROUND_TOOL_OPTIONS];
const TOOLS = createAgentToolRegistry(OPTIONS.map((options) => createAgentLongTool({ ...options, waitMs: WAIT_MS, pollMs: 20 })));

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
  expect(await setAgentToolScope(appDb, run, NAMES, NAMES)).toBe(true);
  return { run, token: issued!.token };
}

async function call(token: string, name: string, args: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${gwOrigin}${AGENT_TOOL_CALL_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, arguments: args }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

/** 沙箱内的桩：pending 时以相同参数再次调用，直到拿到结果或错误。 */
async function callUntilDone(token: string, name: string, args: unknown): Promise<{ status: number; body: Record<string, any>; calls: number }> {
  for (let calls = 1; calls <= 50; calls += 1) {
    const response = await call(token, name, args);
    if (response.status !== 200 || response.body.result?.pending !== true) return { ...response, calls };
  }
  throw new Error(`${name} did not finish`);
}

interface RepairCase {
  name: string;
  targets: ContentWritingTarget[];
  completed: ContentWritingTarget[];
  files: Record<string, string>;
  task: ConsistencyRepairTask;
  edits: Record<string, { html?: string; status: string; error?: string }>;
  state: ConsistencyState;
  expected: { response: Record<string, unknown>; saves: unknown[] };
}
// 8.10f1 的对照数据：没有规则时空要求的项未执行（桌面版的结果，两节成功、一节未执行）。
const FIXTURE = JSON.parse(readFileSync(new URL('../technicalPlan/fixtures/contentConsistencyCases.json', import.meta.url), 'utf8')) as { repair: RepairCase[] };
const REPAIR = FIXTURE.repair.find((item) => item.name === '没有规则时空要求的项未执行，与已有清单合并')!;
const materials = (item: { targets: ContentWritingTarget[]; completed?: ContentWritingTarget[]; outline?: never[] }) => ({
  targets: item.targets,
  completedSections: item.completed ?? [],
  outline: item.outline ?? [],
  rules: '规范',
  factsRequirements: '事实要求',
});

/** 内存中的工作区；子会话替身按对照数据写出本节，要花一些时间，第一次工具调用拿到 pending。 */
function memoryRun(files: Record<string, string>, child: () => AgentChildPromptOutcome | Promise<AgentChildPromptOutcome>) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'utf8')]));
  const run: RepairSectionsOptions['run'] = {
    async readFiles(paths, limits = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      return new Map(
        paths.filter((path) => store.has(path)).map((path) => {
          const data = store.get(path)!;
          return [path, { size: data.length, data: data.length <= (limits.maxFileBytes ?? Infinity) ? data : null }];
        }),
      );
    },
    async writeFiles(list) {
      for (const file of list) store.set(file.path, file.data);
    },
    async removeFiles(paths) {
      for (const path of paths) store.delete(path);
    },
    async childPrompt(input) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS + 200));
      const section = REPAIR.targets.find((target) => input.prompt.includes(`文件为 ${target.file}。`))!;
      const edit = REPAIR.edits[section.id]!;
      if (edit.html !== undefined) store.set(section.file, Buffer.from(edit.html, 'utf8'));
      return child();
    },
  };
  return { run, store };
}
const completed = (): AgentChildPromptOutcome => ({ status: 'completed', session: null, turns: 1, reason: null });

function stateAccess(initial: ConsistencyState | null) {
  let current = initial;
  const saves: ConsistencyState[] = [];
  const access: ConsistencyStateAccess = {
    get: () => current,
    save: (state) => {
      current = state;
      saves.push(state);
    },
  };
  return { access, saves };
}

function serve(member: Member, run: RunRef, executors: Map<string, AgentLongToolExecutor>) {
  const controller = new AbortController();
  const serving = serveAgentToolRequests({ db: appDb, ref: { tenant: member.context, jobId: run.jobId, runId: run.runId }, executors, signal: controller.signal, pollMs: 20 });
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
    toolsForJobType: (type) => (type === 'content-generation' ? NAMES : []),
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

describe('一致性审计的三个工具经 agent-gw', () => {
  it('生产登记的工具与这里的参数、上限相同（只缩短等待）', () => {
    for (const [name, tool] of [
      [SEARCH_SECTIONS_TOOL, searchSectionsTool],
      [REPAIR_SECTIONS_TOOL, repairSectionsTool],
      [COMPLETE_CONSISTENCY_ROUND_TOOL, completeConsistencyRoundTool],
    ] as const) {
      const registered = agentToolRegistry.get(name)!;
      const tested = TOOLS.get(name)!;
      for (const key of ['argumentsSchema', 'maxArgumentBytes', 'maxCallsPerJob', 'maxCallsPerMinute'] as const) {
        expect(tested[key]).toEqual(registered[key]);
        expect(registered[key]).toEqual(tool[key]);
      }
    }
  });

  it('参数不合法时 400', async () => {
    const member = await newOrg();
    const { token } = await runningJob(member);
    for (const bad of [{}, { keywords: [] }, { keywords: [''] }, { keywords: ['k'], extra: 1 }, { keywords: ['k'], section_ids: ['x'.repeat(65)] }]) {
      expect((await call(token, SEARCH_SECTIONS_TOOL, bad)).status).toBe(400);
    }
    expect((await call(token, REPAIR_SECTIONS_TOOL, { sections: [] })).status).toBe(400);
    for (const bad of [{ summary: 's' }, { remaining_issues: [] }, { summary: 's', remaining_issues: [], extra: 1 }, { summary: 's', remaining_issues: [1] }]) {
      expect((await call(token, COMPLETE_CONSISTENCY_ROUND_TOOL, bad)).status).toBe(400);
    }
  });

  it('repair-sections：pending 后取回结果（与桌面版相同），清单写进工作区；之后检索与提交结论', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const { run: workspace, store } = memoryRun({ ...REPAIR.files, [CONSISTENCY_REPAIR_TASK_FILE]: JSON.stringify(REPAIR.task) }, completed);
    const consistency = stateAccess({ ...REPAIR.state, failed_sections: [] });
    const activity = createContentSectionEditActivity();
    const executors = new Map<string, AgentLongToolExecutor>([
      [REPAIR_SECTIONS_TOOL, createRepairSectionsExecutor({ run: workspace, materials: materials(REPAIR), activity, consistency: consistency.access })],
      [SEARCH_SECTIONS_TOOL, createSearchSectionsExecutor({ run: workspace, materials: materials(REPAIR) })],
      [COMPLETE_CONSISTENCY_ROUND_TOOL, createCompleteConsistencyRoundExecutor({ activity, consistency: consistency.access })],
    ]);
    const { controller, serving } = serve(member, run, executors);
    const repaired = await callUntilDone(token, REPAIR_SECTIONS_TOOL, {});
    expect(repaired.status).toBe(200);
    expect(repaired.calls).toBeGreaterThan(1);
    expect(repaired.body.result).toEqual(REPAIR.expected.response);
    expect(store.has(CONSISTENCY_REPAIR_LIST_FILE)).toBe(true);

    const searched = await callUntilDone(token, SEARCH_SECTIONS_TOOL, { keywords: ['服务期一年'] });
    expect(searched.status).toBe(200);
    expect(searched.body.result).toMatchObject({ total: 2, truncated: false });

    const submission = { summary: '已统一', remaining_issues: [] };
    const submitted = await callUntilDone(token, COMPLETE_CONSISTENCY_ROUND_TOOL, submission);
    expect(submitted.body.result).toEqual({ submitted: true });
    expect(consistency.saves.at(-1)).toMatchObject({ submission });
    controller.abort();
    expect(await serving).toBeNull();
    const rows = await superuser.selectFrom('agent_tool_requests').select(['tool', 'status', 'outcome']).where('job_id', '=', run.jobId).orderBy('created_at').execute();
    expect(rows).toEqual(NAMES.map(() => ({ status: 'consumed', outcome: 'succeeded' })).map((row, index) => ({ tool: [REPAIR_SECTIONS_TOOL, SEARCH_SECTIONS_TOOL, COMPLETE_CONSISTENCY_ROUND_TOOL][index], ...row })));
  });

  it('不在比对修复中、任务文件不存在时 422，说明交给 Agent，执行者继续认领', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const notRunning = stateAccess({ ...REPAIR.state, status: 'completed' });
    const runningState = stateAccess(REPAIR.state);
    const activity = createContentSectionEditActivity();
    const { run: workspace } = memoryRun(REPAIR.files, () => {
      throw new Error('the child session must not be started');
    });
    const executors = new Map<string, AgentLongToolExecutor>([
      [REPAIR_SECTIONS_TOOL, createRepairSectionsExecutor({ run: workspace, materials: materials(REPAIR), activity, consistency: runningState.access })],
      [COMPLETE_CONSISTENCY_ROUND_TOOL, createCompleteConsistencyRoundExecutor({ activity, consistency: notRunning.access })],
    ]);
    const { controller, serving } = serve(member, run, executors);
    const missing = await callUntilDone(token, REPAIR_SECTIONS_TOOL, {});
    expect(missing.status).toBe(422);
    expect(missing.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: `请先将任务写入 ${CONSISTENCY_REPAIR_TASK_FILE}，再调用本工具提交` });
    const rejected = await callUntilDone(token, COMPLETE_CONSISTENCY_ROUND_TOOL, { summary: 's', remaining_issues: [] });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: CONSISTENCY_NOT_RUNNING_MESSAGE });
    expect(runningState.saves).toEqual([]);
    expect(notRunning.saves).toEqual([]);
    controller.abort();
    expect(await serving).toBeNull();
  });

  it('子会话遇到致命错误：503 固定说明，执行者停止认领并交出该错误', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const limit = new JobTaskLimitError('task_turn_limit');
    const { run: workspace } = memoryRun({ ...REPAIR.files, [CONSISTENCY_REPAIR_TASK_FILE]: JSON.stringify(REPAIR.task) }, () => {
      throw limit;
    });
    const consistency = stateAccess(REPAIR.state);
    const execute = createRepairSectionsExecutor({ run: workspace, materials: materials(REPAIR), activity: createContentSectionEditActivity(), consistency: consistency.access });
    const { serving } = serve(member, run, new Map([[REPAIR_SECTIONS_TOOL, execute]]));
    const done = await callUntilDone(token, REPAIR_SECTIONS_TOOL, {});
    expect(done.status).toBe(503);
    expect(done.body.error).toMatchObject({ code: 'AGENT_TOOL_FAILED', message: AGENT_TOOL_FAILED_MESSAGE });
    expect(await serving).toBe(limit);
    // 只保存了派发前的登记。
    expect(consistency.saves).toEqual([REPAIR.expected.saves[0]]);
  });
});
