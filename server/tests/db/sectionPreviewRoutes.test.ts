// 小节 Word 预览接口（路线图 8.12d，src/routes/technicalPlan.ts）的数据库与接口测试：
// 1. 入队：登录与项目归属，没有正文 / 模板时不入队，取代本人排队中的旧预览，按用户限流；
// 2. 状态与下载：pending / ready / failed / expired 与附件下载；只有发起人可以访问，同组织的同事与所有者和不存在的一样 404。
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { DEFAULT_AUTH_RATE_LIMITS, type AuthRateLimitSettings } from '../../src/auth/rateLimit.ts';
import { createDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/schema.ts';
import type { TenantContext } from '../../src/db/tenant.ts';
import { SECTION_PREVIEW_JOB_TYPE } from '../../src/export/sectionPreviewJob.ts';
import { writeSectionPreviewArtifact } from '../../src/export/sectionPreviewStore.ts';
import { attachmentDisposition } from '../../src/files/filename.ts';
import type { ObjectStore } from '../../src/files/objectStore.ts';
import { sectionPreviewFileName } from '../../src/routes/technicalPlan.ts';
import { saveGenerationConfig, saveOutline, saveSectionBody } from '../../src/technicalPlan/store.ts';
import { defaultExportFormat } from '../../src/templates/exportFormat.ts';
import { createTemplate } from '../../src/templates/store.ts';
import { syncSystemTemplates } from '../../src/templates/system.ts';
import { RESTRICTED_HTML_BLOCK_MARKER } from '../../src/templates/restrictedHtml.ts';
import { fastHasher, sameSiteHeaders, testConfig } from '../helpers.ts';
import { buildZip } from '../sandbox/zipFixtures.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const PASSWORD = 'quiet-harbor-maple-58';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const RELAXED_LIMITS: AuthRateLimitSettings = Object.fromEntries(
  Object.entries(DEFAULT_AUTH_RATE_LIMITS).map(([key, value]) => [
    key,
    'limit' in value ? { ...value, limit: 10_000 } : { ...value, freeFailures: 10_000 },
  ]),
) as unknown as AuthRateLimitSettings;

const DOCX = buildZip([
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
  { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
]);

interface Member {
  userId: string;
  orgId: string;
  cookie: string;
  context: TenantContext;
}

let testDb: TestDatabase;
let superuser: Kysely<any>;
let owner: Kysely<Database>;
let database: DatabaseHandle;
let appDb: Kysely<Database>;
let app: FastifyInstance;
let strictApp: FastifyInstance;
let noStorageApp: FastifyInstance;

const objects = new Map<string, Buffer>();
const store: ObjectStore = {
  async put(key, body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    objects.set(key, Buffer.concat(chunks));
  },
  async get(key) {
    const content = objects.get(key);
    return content ? { body: Readable.from(content), size: content.length } : null;
  },
  async exists(key) {
    return objects.has(key);
  },
  async delete(key) {
    objects.delete(key);
  },
};

async function login(email: string): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', headers: sameSiteHeaders, payload: { email, password: PASSWORD } });
  expect(response.statusCode, response.body).toBe(200);
  const header = response.headers['set-cookie'];
  return /__Host-session=([A-Za-z0-9_-]{43});/.exec(Array.isArray(header) ? header[0]! : String(header))![1]!;
}

/** 新建一个用户及其组织（owner），或以普通成员加入已有组织，并登录。 */
async function newMember(orgId: string = randomUUID()): Promise<Member> {
  const hasher = await fastHasher();
  const userId = randomUUID();
  const email = `${userId}@example.com`;
  const existing = await superuser.selectFrom('organizations').select('id').where('id', '=', orgId).executeTakeFirst();
  if (!existing) await superuser.insertInto('organizations').values({ id: orgId, name: email, kind: 'team' }).execute();
  await superuser.insertInto('users').values({ id: userId, email, password_hash: await hasher.hash(PASSWORD), email_verified_at: new Date() }).execute();
  const role = existing ? 'member' : 'owner';
  await superuser.insertInto('org_memberships').values({ org_id: orgId, user_id: userId, role }).execute();
  return { userId, orgId, cookie: await login(email), context: { orgId, userId, role } };
}

async function newProject(member: Member, kind = 'technical-plan'): Promise<string> {
  return (await superuser.insertInto('projects')
    .values({ org_id: member.orgId, kind, name: '项目', created_by: member.userId })
    .returning('id').executeTakeFirstOrThrow()).id;
}

/** 技术方案项目：一个有正文的 AI 小节，已选模板。 */
async function setup(member: Member, options: { body?: boolean; template?: boolean } = {}) {
  const projectId = await newProject(member);
  const sectionId = randomUUID();
  await saveOutline(appDb, member.context, projectId, {
    reason: 'replace',
    outlineData: { project_name: '项目', outline: [{ id: sectionId, title: '机密小节标题', content_mode: 'ai-generate' }] },
  });
  if (options.template ?? true) {
    const template = await createTemplate(appDb, member.context, { ...defaultExportFormat(), template_name: `模板${projectId.slice(0, 8)}` });
    await saveGenerationConfig(appDb, member.context, projectId, { exportTemplateId: template.id });
  }
  if (options.body ?? true) await saveSectionBody(appDb, member.context, projectId, sectionId, `${RESTRICTED_HTML_BLOCK_MARKER}\n<p id="p1">正文</p>`);
  return { projectId, sectionId };
}

function call(member: Member | null, method: 'GET' | 'POST', url: string, target: FastifyInstance = app) {
  return target.inject({
    method,
    url: `/api/projects${url}`,
    headers: { ...sameSiteHeaders, ...(member ? { cookie: `__Host-session=${member.cookie}` } : {}) },
  });
}

async function expectError(response: Awaited<ReturnType<typeof call>>, status: number, code: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error.code).toBe(code);
}

type Target = { projectId: string; sectionId: string };
const previewUrl = ({ projectId, sectionId }: Target) => `/${projectId}/technical-plan/chapters/${sectionId}/preview`;
const statusUrl = (projectId: string, jobId: string) => `/${projectId}/technical-plan/section-preview/${jobId}`;

async function enqueue(member: Member, target: Target, from: FastifyInstance = app) {
  const response = await call(member, 'POST', previewUrl(target), from);
  expect(response.statusCode, response.body).toBe(202);
  return response.json() as { job: { id: string; type: string; status: string; projectId: string }; supersededJobIds: string[] };
}

const jobRows = (projectId: string) => superuser.selectFrom('jobs').select(['id', 'status', 'user_id', 'params', 'lock_key']).where('project_id', '=', projectId).orderBy('created_at').execute();
const finish = (jobId: string, values: Record<string, unknown> = { status: 'succeeded' }) => superuser.updateTable('jobs').set({ finished_at: sql`now()`, ...values }).where('id', '=', jobId).execute();

/** 模拟任务完成（任务本身见 sectionPreviewJob.test.ts）。 */
async function complete(member: Member, projectId: string, jobId: string) {
  const artifact = await writeSectionPreviewArtifact(appDb, member.context, store, { projectId, jobId }, DOCX);
  await finish(jobId);
  return artifact!;
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  owner = connect(testDb.ownerConfig) as Kysely<Database>;
  expect((await migrateToLatest(owner as Kysely<unknown>)).error).toBeUndefined();
  await syncSystemTemplates(owner as Kysely<unknown> as never);
  superuser = testDb.admin;
  database = createDatabase(testDb.appConfig);
  appDb = database.db;
  const common = { database, passwordHasher: await fastHasher(), mailer: { send: async () => {} } };
  const config = { ...testConfig, database: testDb.appConfig };
  app = await buildApp(config, { ...common, rateLimits: RELAXED_LIMITS, objectStore: store });
  strictApp = await buildApp(config, {
    ...common,
    rateLimits: { ...RELAXED_LIMITS, sectionPreviewPerUser: { limit: 2, windowMs: 60_000 } },
    objectStore: store,
  });
  noStorageApp = await buildApp(config, { ...common, rateLimits: RELAXED_LIMITS });
});

afterAll(async () => {
  await app?.close();
  await strictApp?.close();
  await noStorageApp?.close();
  await database?.destroy();
  await owner?.destroy();
  await testDb?.drop();
});

describe('POST /api/projects/:projectId/technical-plan/chapters/:nodeId/preview', () => {
  it('需要登录；其他组织的、不存在的、不是技术方案的项目 404，不入队', async () => {
    const member = await newMember();
    const target = await setup(member);
    const foreign = await setup(await newMember());
    expect((await call(null, 'POST', previewUrl(target))).statusCode).toBe(401);
    await expectError(await call(member, 'POST', previewUrl(foreign)), 404, 'PROJECT_NOT_FOUND');
    await expectError(await call(member, 'POST', previewUrl({ ...target, projectId: randomUUID() })), 404, 'PROJECT_NOT_FOUND');
    await expectError(await call(member, 'POST', previewUrl({ ...target, projectId: await newProject(member, 'feasibility-report') })), 404, 'PROJECT_NOT_FOUND');
    expect((await call(member, 'POST', previewUrl({ ...target, sectionId: 'not-a-uuid' }))).statusCode).toBe(400);
    expect([...(await jobRows(target.projectId)), ...(await jobRows(foreign.projectId))]).toEqual([]);
  });

  it('没有正文（含其他项目的小节）404、没有有效模板 400：不入队', async () => {
    const member = await newMember();
    const other = await setup(member);
    const empty = await setup(member, { body: false });
    const noTemplate = await setup(member, { template: false });
    await expectError(await call(member, 'POST', previewUrl(empty)), 404, 'SECTION_PREVIEW_EMPTY');
    await expectError(await call(member, 'POST', previewUrl({ ...empty, sectionId: other.sectionId })), 404, 'SECTION_PREVIEW_EMPTY');
    await expectError(await call(member, 'POST', previewUrl(noTemplate)), 400, 'TECHNICAL_PLAN_TEMPLATE_REQUIRED');
    expect([...(await jobRows(empty.projectId)), ...(await jobRows(noTemplate.projectId))]).toEqual([]);
  });

  it('202：新建预览任务（响应不含参数，小节 id 不区分大小写）；新请求取消本人排队中的旧预览，同事的不动', async () => {
    const member = await newMember();
    const colleague = await newMember(member.orgId);
    const target = await setup(member);
    const first = await enqueue(member, { ...target, sectionId: target.sectionId.toUpperCase() });
    expect(first.job).toMatchObject({ type: SECTION_PREVIEW_JOB_TYPE, status: 'queued', projectId: target.projectId });
    expect(first.job).not.toHaveProperty('params');
    expect(first.supersededJobIds).toEqual([]);
    const theirs = await enqueue(colleague, target);
    const second = await enqueue(member, target);
    expect(second.supersededJobIds).toEqual([first.job.id]);
    const params = { sectionId: target.sectionId };
    expect(await jobRows(target.projectId)).toEqual([
      { id: first.job.id, status: 'cancelled', user_id: member.userId, params, lock_key: null },
      { id: theirs.job.id, status: 'queued', user_id: colleague.userId, params, lock_key: null },
      { id: second.job.id, status: 'queued', user_id: member.userId, params, lock_key: null },
    ]);
    const status = await call(member, 'GET', statusUrl(target.projectId, first.job.id));
    expect(status.json()).toMatchObject({ status: 'failed', fileName: null, error: { code: 'JOB_CANCELLED' } });
  });

  it('按用户限流：超出时 429 与 Retry-After，不入队、不取消旧的；其他用户与整本导出不受影响', async () => {
    const member = await newMember();
    const colleague = await newMember(member.orgId);
    const target = await setup(member);
    await enqueue(member, target, strictApp);
    const latest = await enqueue(member, target, strictApp);
    const limited = await call(member, 'POST', previewUrl(target), strictApp);
    await expectError(limited, 429, 'TOO_MANY_REQUESTS');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    const rows = await jobRows(target.projectId);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === latest.job.id)?.status).toBe('queued');
    await enqueue(colleague, target, strictApp);
    expect((await call(member, 'POST', `/${target.projectId}/technical-plan/export`, strictApp)).statusCode).toBe(202);
  });

  it('限流的默认值与样张相同：120 次 / 10 分钟', () => {
    expect(DEFAULT_AUTH_RATE_LIMITS.sectionPreviewPerUser).toEqual({ limit: 120, windowMs: 600_000 });
  });
});

describe('GET /api/projects/:projectId/technical-plan/section-preview/:jobId', () => {
  it('pending → ready；附件下载（类型、长度、nosniff、CSP、no-store），文件名不含小节标题', async () => {
    const member = await newMember();
    const target = await setup(member);
    const { job } = await enqueue(member, target);
    const url = statusUrl(target.projectId, job.id);
    const pending = await call(member, 'GET', url);
    expect(pending.headers['cache-control']).toBe('no-store');
    expect(pending.json()).toMatchObject({ id: job.id, status: 'pending', fileName: null, size: null, error: null, completedAt: null });
    await expectError(await call(member, 'GET', `${url}/content`), 409, 'SECTION_PREVIEW_NOT_READY');

    await complete(member, target.projectId, job.id);
    const ready = (await call(member, 'GET', statusUrl(target.projectId, job.id.toUpperCase()))).json();
    expect(ready).toMatchObject({ id: job.id, status: 'ready', size: DOCX.length, error: null });
    expect(ready.fileName).toMatch(/^小节预览_\d{8}_\d{6}\.docx$/);
    expect(ready.fileName).toBe(sectionPreviewFileName({ createdAt: new Date(ready.createdAt) }));
    const download = await call(member, 'GET', `${url}/content`);
    expect(download.statusCode, download.body).toBe(200);
    expect(download.rawPayload.equals(DOCX)).toBe(true);
    expect(download.headers).toMatchObject({
      'content-type': DOCX_MIME, 'content-length': String(DOCX.length), 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'no-store', 'content-disposition': attachmentDisposition(ready.fileName),
    });
    await expectError(await call(member, 'GET', `${url}/content`, noStorageApp), 503, 'FILE_STORAGE_DISABLED');
  });

  it('只有发起人：同事、组织所有者、其他组织、其他项目、其他类型的任务与不存在的一样 404', async () => {
    const owner = await newMember();
    const member = await newMember(owner.orgId);
    const colleague = await newMember(owner.orgId);
    const stranger = await newMember();
    const target = await setup(member);
    const otherProject = await newProject(member);
    const { job } = await enqueue(member, target);
    const artifact = await complete(member, target.projectId, job.id);
    const exportJob = (await call(member, 'POST', `/${target.projectId}/technical-plan/export`)).json().job.id as string;
    for (const suffix of ['', '/content']) {
      for (const reader of [owner, colleague]) await expectError(await call(reader, 'GET', statusUrl(target.projectId, job.id) + suffix), 404, 'SECTION_PREVIEW_NOT_FOUND');
      await expectError(await call(stranger, 'GET', statusUrl(target.projectId, job.id) + suffix), 404, 'PROJECT_NOT_FOUND');
      await expectError(await call(member, 'GET', statusUrl(otherProject, job.id) + suffix), 404, 'SECTION_PREVIEW_NOT_FOUND');
      await expectError(await call(member, 'GET', statusUrl(target.projectId, exportJob) + suffix), 404, 'SECTION_PREVIEW_NOT_FOUND');
      await expectError(await call(member, 'GET', statusUrl(target.projectId, randomUUID()) + suffix), 404, 'SECTION_PREVIEW_NOT_FOUND');
      expect((await call(null, 'GET', statusUrl(target.projectId, job.id) + suffix)).statusCode).toBe(401);
    }
    // 通用的产物接口同样取不到（0053 的策略）。
    for (const reader of [owner, colleague, stranger]) {
      const response = await app.inject({ method: 'GET', url: `/api/artifacts/${artifact.id}/content`, headers: { ...sameSiteHeaders, cookie: `__Host-session=${reader.cookie}` } });
      expect(response.statusCode).toBe(404);
    }
  });

  it('失败：返回错误代码与说明（尚无正文、已有更新的预览），下载 409', async () => {
    const member = await newMember();
    const target = await setup(member);
    const { job } = await enqueue(member, target);
    await finish(job.id, { status: 'failed', error_code: 'SECTION_PREVIEW_SUPERSEDED', error_message: '已有更新的预览，本次结果未保存' });
    expect((await call(member, 'GET', statusUrl(target.projectId, job.id))).json()).toMatchObject({
      status: 'failed', fileName: null, size: null, error: { code: 'SECTION_PREVIEW_SUPERSEDED', message: '已有更新的预览，本次结果未保存' },
    });
    await expectError(await call(member, 'GET', `${statusUrl(target.projectId, job.id)}/content`), 409, 'SECTION_PREVIEW_NOT_READY');
  });

  it('被新的预览替换、超过 24 小时：expired / 410；对象缺失时下载 410', async () => {
    const member = await newMember();
    const target = await setup(member);
    const first = await enqueue(member, target);
    await complete(member, target.projectId, first.job.id);
    const second = await enqueue(member, target);
    const artifact = await complete(member, target.projectId, second.job.id);
    const expectExpired = async (jobId: string) => {
      expect((await call(member, 'GET', statusUrl(target.projectId, jobId))).json()).toMatchObject({ status: 'expired', fileName: null, size: null, error: null });
      await expectError(await call(member, 'GET', `${statusUrl(target.projectId, jobId)}/content`), 410, 'SECTION_PREVIEW_EXPIRED');
    };
    await expectExpired(first.job.id);
    objects.delete(artifact.storageKey);
    await expectError(await call(member, 'GET', `${statusUrl(target.projectId, second.job.id)}/content`), 410, 'SECTION_PREVIEW_EXPIRED');
    // 已完成的产物不可改（触发器），测试中停用触发器把创建时间提前。
    await superuser.transaction().execute(async (trx) => {
      await sql`ALTER TABLE artifacts DISABLE TRIGGER artifacts_guard`.execute(trx);
      await trx.updateTable('artifacts').set({ created_at: sql`now() - interval '25 hours'` }).where('id', '=', artifact.id).execute();
      await sql`ALTER TABLE artifacts ENABLE TRIGGER artifacts_guard`.execute(trx);
    });
    await expectExpired(second.job.id);
  });
});
