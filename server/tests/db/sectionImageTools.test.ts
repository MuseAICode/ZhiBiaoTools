// 业务工具 list-section-images、apply-section-images（路线图第 8 步 8.10d2）、render-html-image、render-mermaid-image（8.10d3a）与
// generate-section-images（8.10d3b，模型调用是替身）经
// agent-gw 与真实数据库的长时调用交接（迁移 0047_agent_tool_requests）：沙箱一侧调用；执行者一侧 serveAgentToolRequests 认领请求、用
// 工具的执行函数读取正文与任务文件、写回清单、图片与回填后的正文（工作区、转图与入库是替身），结果交回调用方；参数不合法时 400；
// 任务文件不合法时 422（说明交给 Agent）；check-word-count 进入图片保护后配图工具都 422。工具登记的参数、次数上限与生产登记相同，
// 只缩短等待。
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_TASK_LIMITS } from '../../src/agent/budget.ts';
import { buildAgentEndpointApp } from '../../src/agent/endpoint.ts';
import type { AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { buildAgentGateway } from '../../src/agent/gateway.ts';
import { issueAgentJobToken } from '../../src/agent/tokenStore.ts';
import { createAgentLongTool, serveAgentToolRequests, type AgentLongToolExecutor } from '../../src/agent/toolRequests.ts';
import { agentToolRegistry } from '../../src/agent/toolRegistry.ts';
import { setAgentToolScope } from '../../src/agent/toolScope.ts';
import { AGENT_TOOL_CALL_PATH, createAgentToolRegistry } from '../../src/agent/tools.ts';
import { createDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/schema.ts';
import { withTenant, type TenantContext } from '../../src/db/tenant.ts';
import { claimJob, insertJob, type RunRef } from '../../src/jobs/store.ts';
import { createContentImageProtection } from '../../src/technicalPlan/contentImageProtection.ts';
import {
  APPLY_SECTION_IMAGES_TOOL,
  APPLY_SECTION_IMAGES_TOOL_OPTIONS,
  applySectionImagesTool,
  createApplySectionImagesExecutor,
  createListSectionImagesExecutor,
  LIST_SECTION_IMAGES_TOOL,
  LIST_SECTION_IMAGES_TOOL_OPTIONS,
  listSectionImagesTool,
} from '../../src/technicalPlan/contentSectionImageTools.ts';
import { CONTENT_IMAGES_LIST_FILE } from '../../src/technicalPlan/contentSectionImages.ts';
import {
  createContentImageAssets,
  createRenderSectionImagesExecutor,
  RENDER_HTML_IMAGE_TOOL,
  RENDER_HTML_IMAGE_TOOL_OPTIONS,
  RENDER_MERMAID_IMAGE_TOOL,
  RENDER_MERMAID_IMAGE_TOOL_OPTIONS,
  renderHtmlImageTool,
  renderMermaidImageTool,
  type ContentImageServices,
} from '../../src/technicalPlan/contentSectionImageRender.ts';
import {
  createGenerateSectionImagesExecutor,
  GENERATE_SECTION_IMAGES_TOOL,
  GENERATE_SECTION_IMAGES_TOOL_OPTIONS,
  generateSectionImagesTool,
} from '../../src/technicalPlan/contentSectionImageGeneration.ts';
import { CHECK_WORD_COUNT_TOOL, CHECK_WORD_COUNT_TOOL_OPTIONS, createCheckWordCountExecutor } from '../../src/technicalPlan/contentWordCount.ts';
import type { JobAi } from '../../src/jobs/definitions.ts';
import { taskFilePath } from '../../src/technicalPlan/contentWriting.ts';
import { createLogCapture } from '../helpers.ts';
import { MATERIALS } from '../technicalPlan/generateSectionsFixture.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const RELAY_KEY = 'relay-key-'.padEnd(48, 'k');
const TTL_MS = 30 * 60_000;
const LEASE_MS = 60_000;
const WAIT_MS = 400;
const TOOLS = createAgentToolRegistry([
  createAgentLongTool({ ...LIST_SECTION_IMAGES_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 }),
  createAgentLongTool({ ...APPLY_SECTION_IMAGES_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 }),
  createAgentLongTool({ ...CHECK_WORD_COUNT_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 }),
  createAgentLongTool({ ...RENDER_HTML_IMAGE_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 }),
  createAgentLongTool({ ...RENDER_MERMAID_IMAGE_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 }),
  createAgentLongTool({ ...GENERATE_SECTION_IMAGES_TOOL_OPTIONS, waitMs: WAIT_MS, pollMs: 20 }),
]);
const ALL = [LIST_SECTION_IMAGES_TOOL, APPLY_SECTION_IMAGES_TOOL, CHECK_WORD_COUNT_TOOL, RENDER_HTML_IMAGE_TOOL, RENDER_MERMAID_IMAGE_TOOL, GENERATE_SECTION_IMAGES_TOOL];
const TARGETS = MATERIALS.decisions.targets;
const FIGURE = (ref = '') =>
  `<!-- app:block -->\n<p id="s_p001">正文段落。</p>\n\n<!-- app:block -->\n<figure id="f1" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">施工现场布置</template><img alt="示意图"${ref ? ` data-app-asset-ref="${ref}"` : ''}><figcaption>图 1 施工现场</figcaption></figure>`;
const imageId = (sectionId: string) => `${encodeURIComponent(sectionId)}/f1`;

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
  expect(await setAgentToolScope(appDb, run, ALL, ALL)).toBe(true);
  return { run, token: issued!.token };
}

/** 沙箱内的桩：pending 时以相同参数再次调用，直到拿到结果或错误。 */
async function callUntilDone(token: string, name: string, args: unknown = {}): Promise<{ status: number; body: Record<string, any> }> {
  for (let calls = 1; calls <= 50; calls += 1) {
    const response = await fetch(`${gwOrigin}${AGENT_TOOL_CALL_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args }),
    });
    const text = await response.text();
    const body = text ? (JSON.parse(text) as Record<string, any>) : {};
    if (response.status !== 200 || body.result?.pending !== true) return { status: response.status, body };
  }
  throw new Error(`${name} did not finish`);
}

function memoryRun(files: Record<string, string>) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'utf8')]));
  return {
    store,
    async readFiles(paths: readonly string[], limits: { maxFileBytes?: number } = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      return new Map(paths.filter((path) => store.has(path)).map((path) => [path, { size: store.get(path)!.length, data: store.get(path)!.length <= (limits.maxFileBytes ?? Infinity) ? store.get(path)! : null }]));
    },
    async writeFiles(list: readonly { path: string; data: Buffer }[]): Promise<void> {
      for (const file of list) store.set(file.path, file.data);
    },
  };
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
    toolsForJobType: (type) => (type === 'content-generation' ? ALL : []),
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

const APPLY_TASK = taskFilePath('applyImages');

describe('list-section-images、apply-section-images 经 agent-gw', () => {
  it('生产登记的工具与这里的参数、上限相同（只缩短等待）', () => {
    for (const [name, tool] of [
      [LIST_SECTION_IMAGES_TOOL, listSectionImagesTool],
      [APPLY_SECTION_IMAGES_TOOL, applySectionImagesTool],
      [RENDER_HTML_IMAGE_TOOL, renderHtmlImageTool],
      [RENDER_MERMAID_IMAGE_TOOL, renderMermaidImageTool],
      [GENERATE_SECTION_IMAGES_TOOL, generateSectionImagesTool],
    ] as const) {
      const registered = agentToolRegistry.get(name)!;
      expect(registered.name).toBe(tool.name);
      const tested = TOOLS.get(name)!;
      for (const key of ['argumentsSchema', 'maxArgumentBytes', 'maxCallsPerJob', 'maxCallsPerMinute'] as const) {
        expect(tested[key]).toEqual(registered[key]);
        expect(registered[key]).toEqual(tool[key]);
      }
    }
  });

  it('参数不合法时 400，不登记请求', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    for (const args of [{ section_ids: 'x' }, { section_ids: ['a', 'a'] }, { section_ids: ['x'.repeat(65)] }, { other: true }]) {
      expect((await callUntilDone(token, LIST_SECTION_IMAGES_TOOL, args)).status).toBe(400);
    }
    expect((await callUntilDone(token, APPLY_SECTION_IMAGES_TOOL, { force: true })).status).toBe(400);
    expect((await callUntilDone(token, RENDER_HTML_IMAGE_TOOL, { images: [] })).status).toBe(400);
    expect((await callUntilDone(token, RENDER_MERMAID_IMAGE_TOOL, { source_file: 'a.mmd' })).status).toBe(400);
    expect((await callUntilDone(token, GENERATE_SECTION_IMAGES_TOOL, { images: [] })).status).toBe(400);
    expect(await superuser.selectFrom('agent_tool_requests').select('id').where('job_id', '=', run.jobId).execute()).toEqual([]);
  });

  it('清单写回工作区、只交回统计；回填后正文的引用更新；任务文件不合法时 422；进入图片保护后两个工具都 422', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const workspace = memoryRun({ ...Object.fromEntries(TARGETS.map((target) => [target.file, FIGURE()])), '图片/a.png': 'png' });
    const protection = createContentImageProtection();
    const options = { run: workspace, targets: TARGETS, protection };
    const executors = new Map<string, AgentLongToolExecutor>([
      [LIST_SECTION_IMAGES_TOOL, createListSectionImagesExecutor(options)],
      [APPLY_SECTION_IMAGES_TOOL, createApplySectionImagesExecutor(options)],
      [CHECK_WORD_COUNT_TOOL, createCheckWordCountExecutor({ ...options, wordControl: MATERIALS.decisions.word_control, protection })],
    ]);
    const { controller, serving } = serve(member, run, executors);

    const listed = await callUntilDone(token, LIST_SECTION_IMAGES_TOOL);
    expect(listed.status).toBe(200);
    expect(listed.body.result).toMatchObject({ file: CONTENT_IMAGES_LIST_FILE, summary: { new_images: TARGETS.length, missing_asset_count: TARGETS.length } });
    const list = JSON.parse(workspace.store.get(CONTENT_IMAGES_LIST_FILE)!.toString('utf8'));
    expect(list.summary.missing_asset).toEqual(TARGETS.map((target) => imageId(target.id)));

    const detail = await callUntilDone(token, LIST_SECTION_IMAGES_TOOL, { section_ids: [TARGETS[0]!.id] });
    expect(detail.status).toBe(200);
    expect(detail.body.result.results).toEqual([expect.objectContaining({ section_id: TARGETS[0]!.id, status: 'success' })]);

    expect((await callUntilDone(token, APPLY_SECTION_IMAGES_TOOL)).body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: `请先将任务写入 ${APPLY_TASK}，再调用本工具提交` });
    workspace.store.set(APPLY_TASK, Buffer.from(JSON.stringify({ images: TARGETS.map((target) => ({ image_id: imageId(target.id), asset_ref: '图片/a.png', previous_asset_ref: '' })) })));
    const applied = await callUntilDone(token, APPLY_SECTION_IMAGES_TOOL);
    expect(applied.status).toBe(200);
    expect(applied.body.result).toEqual({ total: TARGETS.length, success: TARGETS.length, skipped: 0, unresolved: [] });
    for (const target of TARGETS) expect(workspace.store.get(target.file)!.toString('utf8')).toBe(FIGURE('图片/a.png'));

    // 全部正文与配图就绪：check-word-count 进入图片保护，之后两个配图工具交回 Agent。
    expect((await callUntilDone(token, CHECK_WORD_COUNT_TOOL)).status).toBe(200);
    expect(protection.active).toBe(true);
    for (const name of [LIST_SECTION_IMAGES_TOOL, APPLY_SECTION_IMAGES_TOOL]) {
      const blocked = await callUntilDone(token, name);
      expect(blocked.status).toBe(422);
      expect(blocked.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: `正文编辑期间不能调用 ${name}，请只调整文字并保留图片。` });
    }
    controller.abort();
    expect(await serving).toBeNull();
    const rows = await superuser.selectFrom('agent_tool_requests').select(['tool', 'outcome']).where('job_id', '=', run.jobId).orderBy('created_at').execute();
    expect(rows).toEqual([
      { tool: LIST_SECTION_IMAGES_TOOL, outcome: 'succeeded' },
      { tool: LIST_SECTION_IMAGES_TOOL, outcome: 'succeeded' },
      { tool: APPLY_SECTION_IMAGES_TOOL, outcome: 'rejected' },
      { tool: APPLY_SECTION_IMAGES_TOOL, outcome: 'succeeded' },
      { tool: CHECK_WORD_COUNT_TOOL, outcome: 'succeeded' },
      { tool: LIST_SECTION_IMAGES_TOOL, outcome: 'rejected' },
      { tool: APPLY_SECTION_IMAGES_TOOL, outcome: 'rejected' },
    ]);
  });

  it('render-html-image：转图、入库、写入图片并回填，结果交回调用方；任务文件不合法时 422；进入图片保护后两个转图工具都 422', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const target = TARGETS[0]!;
    const workspace = memoryRun({ ...Object.fromEntries(TARGETS.map((item) => [item.file, FIGURE()])), '图片/f1.html': '<body>图</body>' });
    const protection = createContentImageProtection();
    const assets = createContentImageAssets();
    const services: ContentImageServices = {
      render: async (_kind, items) => items.map(() => ({ status: 'rendered', png: Buffer.from('png'), layoutIssues: [] })),
      store: async (pngs) => pngs.map(() => ({ status: 'stored', artifactId: randomUUID(), png: Buffer.from('small'), width: 1920, height: 1280 })),
      load: async () => null,
    };
    const options = { run: workspace, targets: TARGETS, protection, assets, services };
    const executors = new Map<string, AgentLongToolExecutor>([
      [RENDER_HTML_IMAGE_TOOL, createRenderSectionImagesExecutor({ ...options, kind: 'html' })],
      [RENDER_MERMAID_IMAGE_TOOL, createRenderSectionImagesExecutor({ ...options, kind: 'mermaid' })],
      [CHECK_WORD_COUNT_TOOL, createCheckWordCountExecutor({ run: workspace, targets: TARGETS, wordControl: MATERIALS.decisions.word_control, protection })],
    ]);
    const { controller, serving } = serve(member, run, executors);

    const task = taskFilePath('renderHtml');
    workspace.store.set(task, Buffer.from('{"images":[{"image_id":"x"}]}'));
    expect((await callUntilDone(token, RENDER_HTML_IMAGE_TOOL)).status).toBe(422);
    workspace.store.set(task, Buffer.from(JSON.stringify({ images: [{ image_id: imageId(target.id), source_file: '图片/f1.html', frame_size: 'wide' }] })));
    const rendered = await callUntilDone(token, RENDER_HTML_IMAGE_TOOL);
    expect(rendered.status).toBe(200);
    expect(rendered.body.result).toEqual({ total: 1, applied: 1, skipped: 0, unresolved: [] });
    const [path] = Object.keys(assets.state().assets);
    expect(workspace.store.get(path!)!.toString()).toBe('small');
    expect(workspace.store.get(target.file)!.toString('utf8')).toBe(FIGURE(path));

    // 其余小节补上图片后全部就绪：check-word-count 进入图片保护，之后两个转图工具交回 Agent。
    workspace.store.set('图片/a.png', Buffer.from('png'));
    for (const item of TARGETS.slice(1)) workspace.store.set(item.file, Buffer.from(FIGURE('图片/a.png')));
    expect((await callUntilDone(token, CHECK_WORD_COUNT_TOOL)).status).toBe(200);
    expect(protection.active).toBe(true);
    for (const name of [RENDER_HTML_IMAGE_TOOL, RENDER_MERMAID_IMAGE_TOOL]) {
      const blocked = await callUntilDone(token, name);
      expect(blocked.status).toBe(422);
      expect(blocked.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: `正文编辑期间不能调用 ${name}，请只调整文字并保留图片。` });
    }
    controller.abort();
    expect(await serving).toBeNull();
    const rows = await superuser.selectFrom('agent_tool_requests').select(['tool', 'outcome']).where('job_id', '=', run.jobId).orderBy('created_at').execute();
    expect(rows).toEqual([
      { tool: RENDER_HTML_IMAGE_TOOL, outcome: 'rejected' },
      { tool: RENDER_HTML_IMAGE_TOOL, outcome: 'succeeded' },
      { tool: CHECK_WORD_COUNT_TOOL, outcome: 'succeeded' },
      { tool: RENDER_HTML_IMAGE_TOOL, outcome: 'rejected' },
      { tool: RENDER_MERMAID_IMAGE_TOOL, outcome: 'rejected' },
    ]);
  });
  it('generate-section-images：生图读回产物、写入图片并回填，结果交回调用方；任务文件不合法时 422；进入图片保护后 422', async () => {
    const member = await newOrg();
    const { run, token } = await runningJob(member);
    const target = TARGETS[0]!;
    const workspace = memoryRun(Object.fromEntries(TARGETS.map((item) => [item.file, FIGURE()])));
    const protection = createContentImageProtection();
    const assets = createContentImageAssets();
    const generated = randomUUID();
    const services: ContentImageServices = {
      render: async () => [],
      store: async () => [],
      load: async (id) => (id === generated ? Buffer.from('ai-png') : null),
    };
    const ai: JobAi = {
      chat: async () => Promise.reject(new Error('not used')),
      generateImages: async () => ({ requestId: 'r', images: [{ artifactId: generated, width: 1536, height: 1024 }], failures: [], reused: false, billing: { status: 'billed', amount: 0n, images: 1 } }),
    };
    const executors = new Map<string, AgentLongToolExecutor>([
      [
        GENERATE_SECTION_IMAGES_TOOL,
        createGenerateSectionImagesExecutor({ run: workspace, targets: TARGETS, protection, assets, services, ai, model: { provider: 'deepseek', model: 'deepseek-chat' }, imageModel: { provider: 'qwen', model: 'wanx-v1' } }).execute,
      ],
      [CHECK_WORD_COUNT_TOOL, createCheckWordCountExecutor({ run: workspace, targets: TARGETS, wordControl: MATERIALS.decisions.word_control, protection })],
    ]);
    const { controller, serving } = serve(member, run, executors);

    const task = taskFilePath('images');
    workspace.store.set(task, Buffer.from('{"images":[{"image_id":"x","kind":"ai"}]}'));
    expect((await callUntilDone(token, GENERATE_SECTION_IMAGES_TOOL)).status).toBe(422);
    workspace.store.set(task, Buffer.from(JSON.stringify({ images: [{ image_id: imageId(target.id), kind: 'ai', prompt: '施工现场布置', size: '1536x1024', style: 'realistic_photo' }] })));
    const done = await callUntilDone(token, GENERATE_SECTION_IMAGES_TOOL);
    expect(done.status).toBe(200);
    expect(done.body.result).toEqual({ total: 1, applied: 1, skipped: 0, unresolved: [] });
    const [path] = Object.keys(assets.state().assets);
    expect(assets.artifactId(path!)).toBe(generated);
    expect(workspace.store.get(path!)!.toString()).toBe('ai-png');
    expect(workspace.store.get(target.file)!.toString('utf8')).toBe(FIGURE(path));

    workspace.store.set('图片/a.png', Buffer.from('png'));
    for (const item of TARGETS.slice(1)) workspace.store.set(item.file, Buffer.from(FIGURE('图片/a.png')));
    expect((await callUntilDone(token, CHECK_WORD_COUNT_TOOL)).status).toBe(200);
    const blocked = await callUntilDone(token, GENERATE_SECTION_IMAGES_TOOL);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error).toMatchObject({ code: 'AGENT_TOOL_REJECTED', message: `正文编辑期间不能调用 ${GENERATE_SECTION_IMAGES_TOOL}，请只调整文字并保留图片。` });
    controller.abort();
    expect(await serving).toBeNull();
    const rows = await superuser.selectFrom('agent_tool_requests').select(['tool', 'outcome']).where('job_id', '=', run.jobId).orderBy('created_at').execute();
    expect(rows).toEqual([
      { tool: GENERATE_SECTION_IMAGES_TOOL, outcome: 'rejected' },
      { tool: GENERATE_SECTION_IMAGES_TOOL, outcome: 'succeeded' },
      { tool: CHECK_WORD_COUNT_TOOL, outcome: 'succeeded' },
      { tool: GENERATE_SECTION_IMAGES_TOOL, outcome: 'rejected' },
    ]);
  });
});
