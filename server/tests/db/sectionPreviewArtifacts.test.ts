// 小节 Word 预览的存储（路线图第 8 步 8.12b，迁移 0053、src/export/sectionPreviewStore.ts）：
// 1. 归属（CHECK）：必须有项目与任务、不能有来源文件和样张哈希、MIME 必须是 docx；计入组织存储配额；
// 2. 只有创建者可以访问（RESTRICTIVE 策略）：同组织的其他成员经 Store、通用产物读取、直接 SQL 都看不到、改不了；
// 3. 每个用户在每个项目中只保留最近一次，同一项目的其他用户互不影响；较早的任务较晚完成时不替换较新的；完成失败时旧的原样保留；
// 4. 按任务查找只返回 24 小时内、未被替换的。
// 到期与被替换后的清理见 tests/db/cleanup.test.ts。对象存储用内存实现。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findArtifact, listArtifacts, supersedeArtifactsById, writeArtifact } from '../../src/artifacts/store.ts';
import { DOCX_MIME } from '../../src/db/migrations/0027_template_preview.ts';
import { SECTION_PREVIEW_KIND } from '../../src/db/migrations/0053_section_word_preview.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/schema.ts';
import { withTenant, type TenantContext } from '../../src/db/tenant.ts';
import { writeTechnicalPlanExportArtifact } from '../../src/export/documentStore.ts';
import { findSectionPreview, SECTION_PREVIEW_ARTIFACT_NAME, writeSectionPreviewArtifact } from '../../src/export/sectionPreviewStore.ts';
import type { ObjectStore } from '../../src/files/objectStore.ts';
import { DOCUMENT_MAX_BYTES, ORG_STORAGE_QUOTA_BYTES } from '../../src/files/policy.ts';
import { storageUsage } from '../../src/files/store.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const HOUR = 60 * 60 * 1000;
const QUOTA = Number(ORG_STORAGE_QUOTA_BYTES);
const MARKDOWN = 'text/markdown; charset=utf-8';
const DOCX = Buffer.from('PK\u0003\u0004 section preview');

let testDb: TestDatabase;
let superuser: Kysely<any>;
let appDb: Kysely<Database>;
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

async function newMember(orgId: string, role: 'owner' | 'member' = 'member'): Promise<TenantContext> {
  const userId = randomUUID();
  await superuser.insertInto('users').values({ id: userId, email: `${userId}@example.com`, password_hash: 'x' }).execute();
  await superuser.insertInto('org_memberships').values({ org_id: orgId, user_id: userId, role }).execute();
  return { orgId, userId, role };
}

async function newOrg(): Promise<TenantContext> {
  const orgId = randomUUID();
  await superuser.insertInto('organizations').values({ id: orgId, name: orgId, kind: 'team' }).execute();
  return newMember(orgId, 'owner');
}

async function newProject(ctx: TenantContext): Promise<string> {
  return (await superuser.insertInto('projects')
    .values({ org_id: ctx.orgId, kind: 'technical-plan', name: '项目', created_by: ctx.userId })
    .returning('id').executeTakeFirstOrThrow()).id;
}

/** 预览任务的记录（ageMs：多久之前创建，决定任务的先后）。 */
async function newJob(ctx: TenantContext, projectId: string, ageMs = 0): Promise<string> {
  return (await superuser.insertInto('jobs').values({
    org_id: ctx.orgId, project_id: projectId, user_id: ctx.userId, type: 'test-job', status: 'succeeded',
    created_at: new Date(Date.now() - ageMs), finished_at: new Date(),
  }).returning('id').executeTakeFirstOrThrow()).id;
}

async function fillUsage(orgId: string, bytes: number) {
  for (let left = bytes; left > 0; left -= DOCUMENT_MAX_BYTES) {
    await superuser.insertInto('files').values({
      org_id: orgId, purpose: 'tender', display_name: 'filler.pdf', extension: 'pdf', status: 'uploaded', mime: 'application/pdf',
      size_bytes: Math.min(left, DOCUMENT_MAX_BYTES), sha256: Buffer.alloc(32), created_by: randomUUID(), uploaded_at: new Date(),
    }).execute();
  }
}

async function expectSqlError(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

async function backdateArtifact(id: string, ms: number): Promise<void> {
  // 守卫禁止改已完成的产物，测试中临时关掉触发器回拨时间。
  await superuser.transaction().execute(async (trx) => {
    await sql`ALTER TABLE artifacts DISABLE TRIGGER artifacts_guard`.execute(trx);
    await sql`UPDATE artifacts SET created_at = created_at - ${`${ms} milliseconds`}::interval WHERE id = ${id}::uuid`.execute(trx);
    await sql`ALTER TABLE artifacts ENABLE TRIGGER artifacts_guard`.execute(trx);
  });
}

/** 项目中的全部小节预览（超级用户读取）：id → 是否已被替换。 */
async function previewsOf(projectId: string): Promise<Record<string, boolean>> {
  const rows = await superuser.selectFrom('artifacts').select(['id', 'superseded_at'])
    .where('project_id', '=', projectId).where('kind', '=', SECTION_PREVIEW_KIND).execute();
  return Object.fromEntries(rows.map((row) => [row.id, row.superseded_at !== null]));
}

async function write(ctx: TenantContext, projectId: string, jobId: string, docx = DOCX) {
  const record = await writeSectionPreviewArtifact(appDb, ctx, store, { projectId, jobId }, docx);
  if (!record) throw new Error('预览没有保存');
  return record;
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
  appDb = connect<Database>(testDb.appConfig, 5);
});

afterAll(async () => {
  await appDb?.destroy();
  await testDb?.drop();
});

describe('归属与配额', () => {
  it('写入对象、记下任务、计入组织存储配额；按任务查找，项目删除后不可见', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const jobId = await newJob(ctx, project);
    const before = (await storageUsage(appDb, ctx)).used;
    expect(await findSectionPreview(appDb, ctx, { projectId: project, jobId })).toBeNull();
    const record = await write(ctx, project, jobId);
    expect(record).toMatchObject({
      kind: SECTION_PREVIEW_KIND, name: SECTION_PREVIEW_ARTIFACT_NAME, mime: DOCX_MIME, projectId: project, sourceFileId: null,
      size: DOCX.length, sha256: createHash('sha256').update(DOCX).digest('hex'), createdBy: ctx.userId,
    });
    expect(objects.get(record.storageKey)?.equals(DOCX)).toBe(true);
    expect((await superuser.selectFrom('artifacts').select('job_id').where('id', '=', record.id).executeTakeFirstOrThrow()).job_id).toBe(jobId);
    expect((await storageUsage(appDb, ctx)).used).toBe(before + DOCX.length);
    expect(await findSectionPreview(appDb, ctx, { projectId: project, jobId })).toEqual(record);
    // 其他任务、其他项目查不到。
    expect(await findSectionPreview(appDb, ctx, { projectId: project, jobId: await newJob(ctx, project) })).toBeNull();
    expect(await findSectionPreview(appDb, ctx, { projectId: await newProject(ctx), jobId })).toBeNull();

    await superuser.updateTable('projects').set({ deleted_at: new Date(), deleted_by: ctx.userId }).where('id', '=', project).execute();
    expect(await findSectionPreview(appDb, ctx, { projectId: project, jobId })).toBeNull();
    expect(await findArtifact(appDb, ctx, record.id)).toBeNull();
  });

  it('归属规则由数据库强制：缺项目或任务、有来源文件或样张哈希、MIME 不是 docx、任务不属于该项目都拒绝；Store 在写库前拒绝；其他种类的规则不变', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const jobId = await newJob(ctx, project);
    const file = (await superuser.insertInto('files').values({
      org_id: ctx.orgId, project_id: project, purpose: 'tender', display_name: 'a.pdf', extension: 'pdf', status: 'uploaded',
      mime: 'application/pdf', size_bytes: 1, sha256: Buffer.alloc(32), created_by: ctx.userId, uploaded_at: new Date(),
    }).returning('id').executeTakeFirstOrThrow()).id;
    const insert = (values: Record<string, unknown>) => withTenant(appDb, ctx, (trx) => trx.insertInto('artifacts').values({
      org_id: ctx.orgId, created_by: ctx.userId, kind: SECTION_PREVIEW_KIND, name: SECTION_PREVIEW_ARTIFACT_NAME, mime: DOCX_MIME,
      project_id: project, job_id: jobId, ...values,
    } as never).execute());
    await expectSqlError(insert({ job_id: null }), '23514');
    await expectSqlError(insert({ project_id: null, job_id: null, source_file_id: file }), '23514');
    await expectSqlError(insert({ source_file_id: file }), '23514');
    await expectSqlError(insert({ preview_sha256: randomBytes(32) }), '23514');
    await expectSqlError(insert({ mime: MARKDOWN }), '23514');
    await expectSqlError(insert({ job_id: await newJob(ctx, await newProject(ctx)) }), 'AR006');
    await insert({});
    await insert({ kind: 'markdown', mime: MARKDOWN, job_id: null });
    await insert({ kind: 'technical-plan-export', job_id: null });
    await insert({ kind: 'feasibility-report-export', job_id: null });
    await expectSqlError(insert({ kind: 'technical-plan-export', job_id: null, source_file_id: file }), '23514');
    await insert({ kind: 'template-preview', project_id: null, job_id: null, preview_sha256: randomBytes(32) });

    const base = { kind: SECTION_PREVIEW_KIND, name: SECTION_PREVIEW_ARTIFACT_NAME, mime: DOCX_MIME } as const;
    for (const input of [
      base, { ...base, projectId: project }, { ...base, jobId }, { ...base, projectId: project, jobId, sourceFileId: file },
      { ...base, projectId: project, jobId, previewSha256: randomBytes(32) }, { ...base, projectId: project, jobId, mime: MARKDOWN },
    ]) {
      await expect(writeArtifact(appDb, ctx, store, input, DOCX)).rejects.toThrow(TypeError);
    }
  });

  it('超出组织配额时拒绝（413）：旧的预览原样保留，新的不留下对象和登记行', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const jobId = await newJob(ctx, project, 1_000);
    const first = await write(ctx, project, jobId);
    await fillUsage(ctx.orgId, QUOTA - (await storageUsage(appDb, ctx)).used - DOCX.length + 1);
    await expect(writeSectionPreviewArtifact(appDb, ctx, store, { projectId: project, jobId: await newJob(ctx, project) }, DOCX))
      .rejects.toMatchObject({ statusCode: 413, code: 'STORAGE_QUOTA_EXCEEDED' });
    expect(await previewsOf(project)).toEqual({ [first.id]: false });
    expect((await findSectionPreview(appDb, ctx, { projectId: project, jobId }))?.id).toBe(first.id);
    expect([...objects.keys()].filter((key) => key.startsWith(`org/${ctx.orgId}/`))).toEqual([first.storageKey]);
  });
});

describe('只有创建者可以访问', () => {
  it('同组织的其他成员（含所有者）与其他组织：按任务、按 id、列表都看不到，直接 SQL 也读不到、改不了；其他种类照常在组织内可见', async () => {
    const owner = await newOrg();
    const ctx = await newMember(owner.orgId);
    const outsider = await newOrg();
    const project = await newProject(owner);
    const jobId = await newJob(ctx, project);
    const record = await write(ctx, project, jobId);
    const shared = await writeTechnicalPlanExportArtifact(appDb, ctx, store, project, DOCX);

    expect((await findArtifact(appDb, ctx, record.id))?.id).toBe(record.id);
    expect((await listArtifacts(appDb, ctx, { projectId: project, limit: 10 })).map((a) => a.id).sort()).toEqual([record.id, shared.id].sort());
    for (const other of [owner, outsider]) {
      expect(await findSectionPreview(appDb, other, { projectId: project, jobId })).toBeNull();
      expect(await findArtifact(appDb, other, record.id)).toBeNull();
      expect(await listArtifacts(appDb, other, { projectId: project, kind: SECTION_PREVIEW_KIND, limit: 10 })).toEqual([]);
      expect(await supersedeArtifactsById(appDb, other, [record.id])).toBe(0);
      const rows = await withTenant(appDb, other, (trx) => trx.selectFrom('artifacts').select('id').where('kind', '=', SECTION_PREVIEW_KIND).execute());
      expect(rows).toEqual([]);
    }
    expect((await listArtifacts(appDb, owner, { projectId: project, limit: 10 })).map((a) => a.id)).toEqual([shared.id]);
    expect(await previewsOf(project)).toEqual({ [record.id]: false });
    // 配额按组织合计，仍包含同事看不到的预览。
    expect((await storageUsage(appDb, owner)).used).toBe(2 * DOCX.length);
  });

  it('不能以别人的身份登记预览（42501）', async () => {
    const ctx = await newOrg();
    const colleague = await newMember(ctx.orgId);
    const project = await newProject(ctx);
    const jobId = await newJob(ctx, project);
    await expectSqlError(withTenant(appDb, ctx, (trx) => trx.insertInto('artifacts').values({
      org_id: ctx.orgId, created_by: colleague.userId, kind: SECTION_PREVIEW_KIND, name: SECTION_PREVIEW_ARTIFACT_NAME, mime: DOCX_MIME,
      project_id: project, job_id: jobId,
    }).execute()), '42501');
  });
});

describe('每个用户在每个项目中只保留最近一次', () => {
  it('新的预览完成时替换本人在同一项目中旧的；同事的、其他项目的、同一项目的其他种类不受影响；同一任务重跑时替换自己的结果', async () => {
    const ctx = await newOrg();
    const colleague = await newMember(ctx.orgId);
    const project = await newProject(ctx);
    const other = await newProject(ctx);
    const firstJob = await newJob(ctx, project, 3_000);
    const secondJob = await newJob(ctx, project, 1_000);
    const first = await write(ctx, project, firstJob);
    const theirs = await write(colleague, project, await newJob(colleague, project));
    const elsewhere = await write(ctx, other, await newJob(ctx, other));
    const documentExport = await writeTechnicalPlanExportArtifact(appDb, ctx, store, project, DOCX);
    const second = await write(ctx, project, secondJob);

    expect(await previewsOf(project)).toEqual({ [first.id]: true, [theirs.id]: false, [second.id]: false });
    expect(await previewsOf(other)).toEqual({ [elsewhere.id]: false });
    expect(await findSectionPreview(appDb, ctx, { projectId: project, jobId: firstJob })).toBeNull();
    expect((await findSectionPreview(appDb, ctx, { projectId: project, jobId: secondJob }))?.id).toBe(second.id);
    expect((await findArtifact(appDb, ctx, documentExport.id))?.id).toBe(documentExport.id);
    // 被替换的对象由清理任务删除，这里仍在。
    expect(objects.has(first.storageKey)).toBe(true);

    const again = await write(ctx, project, secondJob);
    expect(await previewsOf(project)).toEqual({ [first.id]: true, [theirs.id]: false, [second.id]: true, [again.id]: false });
    expect((await findSectionPreview(appDb, ctx, { projectId: project, jobId: secondJob }))?.id).toBe(again.id);
  });

  it('较早的任务较晚完成：不替换较新任务的预览，返回 null，不留下对象和登记行', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const older = await newJob(ctx, project, 5_000);
    const newer = await newJob(ctx, project);
    const current = await write(ctx, project, newer);
    expect(await writeSectionPreviewArtifact(appDb, ctx, store, { projectId: project, jobId: older }, DOCX)).toBeNull();
    expect(await previewsOf(project)).toEqual({ [current.id]: false });
    expect((await findSectionPreview(appDb, ctx, { projectId: project, jobId: newer }))?.id).toBe(current.id);
    expect([...objects.keys()].filter((key) => key.startsWith(`org/${ctx.orgId}/`))).toEqual([current.storageKey]);
  });

  it('至多一个当前的预览由数据库保证：不经替换直接完成第二个时违反唯一索引（23505）', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const jobId = await newJob(ctx, project);
    await write(ctx, project, jobId);
    await expectSqlError(withTenant(appDb, ctx, async (trx) => {
      const { id } = await trx.insertInto('artifacts').values({
        org_id: ctx.orgId, created_by: ctx.userId, kind: SECTION_PREVIEW_KIND, name: SECTION_PREVIEW_ARTIFACT_NAME, mime: DOCX_MIME,
        project_id: project, job_id: jobId,
      }).returning('id').executeTakeFirstOrThrow();
      await trx.updateTable('artifacts').set({ status: 'ready', size_bytes: 1, sha256: Buffer.alloc(32) }).where('id', '=', id).execute();
    }), '23505');
  });

  it('并发完成：当前的始终是最新任务的预览，较早任务的要么被替换、要么不保存', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const jobs: string[] = [];
    for (const age of [4_000, 3_000, 2_000, 0]) jobs.push(await newJob(ctx, project, age));
    const records = await Promise.all(jobs.map((jobId) => writeSectionPreviewArtifact(appDb, ctx, store, { projectId: project, jobId }, DOCX)));
    const latest = records.at(-1)!;
    const rows = await previewsOf(project);
    expect(Object.entries(rows).filter(([, superseded]) => !superseded).map(([id]) => id)).toEqual([latest.id]);
    expect(Object.keys(rows).sort()).toEqual(records.flatMap((record) => (record ? [record.id] : [])).sort());
    expect((await findSectionPreview(appDb, ctx, { projectId: project, jobId: jobs.at(-1)! }))?.id).toBe(latest.id);
  });
});

describe('有效期', () => {
  it('按任务查找只返回 24 小时内的预览', async () => {
    const ctx = await newOrg();
    const project = await newProject(ctx);
    const jobId = await newJob(ctx, project);
    const record = await write(ctx, project, jobId);
    await backdateArtifact(record.id, 24 * HOUR - 60_000);
    expect((await findSectionPreview(appDb, ctx, { projectId: project, jobId }))?.id).toBe(record.id);
    await backdateArtifact(record.id, 2 * 60_000);
    expect(await findSectionPreview(appDb, ctx, { projectId: project, jobId })).toBeNull();
  });
});
