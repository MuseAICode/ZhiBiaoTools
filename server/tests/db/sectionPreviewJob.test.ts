// 小节 Word 预览任务（路线图第 8 步 8.12c，src/export/sectionPreviewJob.ts）的数据库测试：
// 1. 入队：项目级 export 任务、参数只有小节编号；取消本人排队中的旧预览，执行中的、同事的、其他类型的不动；
// 2. 执行：读执行时已入库的正文与当前模板，只放入本项目可见的配图，缺图显示“图片生成中”；结果只有发起人能取到；
// 3. 没有正文、没有模板、项目不符、没有对象存储、超出配额、中止、被较新的预览取代、续跑时的处理。沙箱用桩（真实沙箱见
//    tests/sandbox/docker/exportSection.test.ts）。
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findArtifact, supersedeArtifactsById, writeArtifact } from '../../src/artifacts/store.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/schema.ts';
import type { TenantContext } from '../../src/db/tenant.ts';
import {
  createSectionPreviewJob,
  enqueueSectionPreview,
  SECTION_PREVIEW_EMPTY_MESSAGE,
  SECTION_PREVIEW_JOB_TYPE,
  type SectionPreviewParams,
} from '../../src/export/sectionPreviewJob.ts';
import { findSectionPreview } from '../../src/export/sectionPreviewStore.ts';
import type { ObjectStore } from '../../src/files/objectStore.ts';
import { DOCUMENT_MAX_BYTES, ORG_STORAGE_QUOTA_BYTES } from '../../src/files/policy.ts';
import { storageUsage } from '../../src/files/store.ts';
import { JobInterruptedError, type JobContext } from '../../src/jobs/definitions.ts';
import { jobTypeRegistry } from '../../src/jobs/registry.ts';
import { enqueueJobSuperseding, type JobServiceDependencies } from '../../src/jobs/service.ts';
import { createArchiveStream, readArchive, type SandboxFile, type SandboxInputFile } from '../../src/sandbox/archive.ts';
import type { SandboxDriver } from '../../src/sandbox/driver.ts';
import { SANDBOX_TEMPLATES } from '../../src/sandbox/templates.ts';
import { saveOutline, saveSectionBody } from '../../src/technicalPlan/store.ts';
import { defaultExportFormat } from '../../src/templates/exportFormat.ts';
import { RESTRICTED_HTML_BLOCK_MARKER } from '../../src/templates/restrictedHtml.ts';
import { createTemplate } from '../../src/templates/store.ts';
import { buildZip } from '../sandbox/zipFixtures.ts';
import { connect, createTestDatabase, type TestDatabase } from './harness.ts';

const LIMITS = SANDBOX_TEMPLATES['export-section'].input;
const DOCX = buildZip([
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
  { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
]);
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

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

const deps = (): JobServiceDependencies => ({ db: appDb, registry: jobTypeRegistry, dispatcher: null, log: { warn() {} } });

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

const block = (html: string) => `${RESTRICTED_HTML_BLOCK_MARKER}\n${html}`;
const figure = (id: string, ref: string | null, caption: string) =>
  block(`<figure id="${id}" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示词</template><img alt="说明"${ref ? ` data-app-asset-ref="${ref}"` : ''}><figcaption>${caption}</figcaption></figure>`);

/** 一个技术方案项目：一个 AI 小节，已选模板；body 不为 null 时写入正文。 */
async function setup(ctx: TenantContext, options: { body?: string | null; template?: boolean } = {}) {
  const projectId = (await superuser.insertInto('projects').values({ org_id: ctx.orgId, kind: 'technical-plan', name: '项目', created_by: ctx.userId })
    .returning('id').executeTakeFirstOrThrow()).id as string;
  const sectionId = randomUUID();
  await saveOutline(appDb, ctx, projectId, {
    reason: 'replace',
    outlineData: { project_name: '项目', outline: [{ id: sectionId, title: 'AI 小节', content_mode: 'ai-generate' }] },
  });
  if (options.template ?? true) {
    const template = await createTemplate(appDb, ctx, { ...defaultExportFormat(), template_name: `模板${randomUUID().slice(0, 8)}` });
    await superuser.insertInto('technical_plan_generation_config').values({ org_id: ctx.orgId, project_id: projectId, export_template_id: template.id })
      .onConflict((oc) => oc.column('project_id').doUpdateSet({ export_template_id: template.id })).execute();
  }
  const body = options.body === undefined ? block('<p id="p1">正文</p>') : options.body;
  if (body !== null) await saveSectionBody(appDb, ctx, projectId, sectionId, body);
  return { projectId, sectionId };
}

const image = async (ctx: TenantContext, projectId: string) =>
  (await writeArtifact(appDb, ctx, store, { kind: 'image', name: 'image-001.png', mime: 'image/png', projectId }, PNG)).id;

async function fillUsage(orgId: string, bytes: number) {
  for (let left = bytes; left > 0; left -= DOCUMENT_MAX_BYTES) {
    await superuser.insertInto('files').values({
      org_id: orgId, purpose: 'tender', display_name: 'filler.pdf', extension: 'pdf', status: 'uploaded', mime: 'application/pdf',
      size_bytes: Math.min(left, DOCUMENT_MAX_BYTES), sha256: Buffer.alloc(32), created_by: randomUUID(), uploaded_at: new Date(),
    }).execute();
  }
}

/** 按真实规则生成并读回归档的沙箱桩。 */
function fakeSandbox(options: { onExec?: () => void | Promise<void> } = {}) {
  const calls: string[] = [];
  let copied: SandboxFile[] = [];
  const driver: SandboxDriver = {
    async create(templateName, { jobId }) {
      calls.push(`create:${templateName}`);
      return { id: randomUUID(), template: templateName, jobId, expiresAt: new Date(Date.now() + 60_000) };
    },
    async copyIn(_ref, files: readonly SandboxInputFile[]) {
      calls.push('copyIn');
      copied = await readArchive(createArchiveStream(files, LIMITS).chunks, LIMITS);
    },
    async exec() {
      calls.push('exec');
      await options.onExec?.();
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false };
    },
    async copyOut() {
      calls.push('copyOut');
      return [
        { path: 'document.docx', data: DOCX },
        { path: 'result.json', data: Buffer.from(JSON.stringify({ version: 1, blockCount: 3, imageWarnings: [] })) },
      ];
    },
    async destroy() {
      calls.push('destroy');
    },
  };
  return {
    driver, calls,
    paths: () => copied.map((file) => file.path).sort(),
    request: () => JSON.parse(copied.find((file) => file.path === 'request.json')!.data.toString('utf8')) as { html: string; export_format: Record<string, unknown> },
  };
}

const job = createSectionPreviewJob({ createRetryDelaysMs: [5] });

interface RunOptions {
  sandbox?: ReturnType<typeof fakeSandbox>;
  objectStore?: ObjectStore | null;
  controller?: AbortController;
  projectId?: string | null;
}

/** 以给定的上下文直接执行（不经队列）。 */
async function run(ctx: TenantContext, target: { projectId: string; sectionId: string }, jobId: string, options: RunOptions = {}) {
  const logs: unknown[] = [];
  const sandbox = options.sandbox ?? fakeSandbox();
  const jobContext: JobContext<SectionPreviewParams> = {
    jobId, projectId: options.projectId === undefined ? target.projectId : options.projectId, type: SECTION_PREVIEW_JOB_TYPE, attempt: 1,
    params: job.parseParams({ sectionId: target.sectionId }), checkpoint: null, tenant: ctx, db: appDb,
    signal: (options.controller ?? new AbortController()).signal,
    async setProgress() {},
    async saveCheckpoint() {},
    async log(message, data) {
      logs.push(data ? [message, data] : message);
    },
    ai: {
      async chat() {
        throw new Error('section previews do not call models');
      },
    },
    objectStore: options.objectStore === undefined ? store : options.objectStore,
    sandbox: sandbox.driver, agentWorkspace: null, agent: null,
  };
  // 只使用已入库的正文：访问检查点、工作区或 agent 沙箱即失败。
  for (const key of ['checkpoint', 'agentWorkspace', 'agent'] as const) {
    Object.defineProperty(jobContext, key, { get() { throw new Error(`section previews must not access ${key}`); } });
  }
  const error = await job.run(jobContext).then(() => null, (caught: unknown) => caught);
  return { error, logs, sandbox };
}

/** 直接入队（不经 enqueueSectionPreview 的入队前核对），用来测试任务执行时的核对。 */
const enqueue = async (ctx: TenantContext, target: { projectId: string; sectionId: string }) =>
  (await enqueueJobSuperseding(deps(), ctx, { type: SECTION_PREVIEW_JOB_TYPE, projectId: target.projectId, lockKey: null, params: { sectionId: target.sectionId }, supersedeQueued: true })).job.id;
const markRunning = (jobId: string) => superuser.updateTable('jobs')
  .set({ status: 'running', run_id: randomUUID(), lease_expires_at: sql`now() + interval '1 minute'`, attempt: 1, started_at: sql`now()` }).where('id', '=', jobId).execute();

beforeAll(async () => {
  testDb = await createTestDatabase();
  const owner = connect(testDb.ownerConfig);
  try {
    expect((await migrateToLatest(owner)).error).toBeUndefined();
  } finally {
    await owner.destroy();
  }
  superuser = testDb.admin;
  appDb = connect<Database>(testDb.appConfig, 10);
});

afterAll(async () => {
  await appDb?.destroy();
  await testDb?.drop();
});

describe('入队', () => {
  it('参数只有小写 uuid 的小节编号', () => {
    const id = randomUUID();
    expect(job.parseParams({ sectionId: id })).toEqual({ sectionId: id });
    for (const bad of [null, [], {}, { sectionId: '../x' }, { sectionId: id.toUpperCase() }, { sectionId: id, html: '<p>x</p>' }, { sectionId: 1 }]) {
      expect(() => job.parseParams(bad)).toThrow(TypeError);
    }
  });

  it('取消本人排队中的旧预览；执行中的、同事的、样张任务不动', async () => {
    const ctx = await newOrg();
    const colleague = await newMember(ctx.orgId);
    const target = await setup(ctx);
    const running = await enqueue(ctx, target);
    await markRunning(running);
    const older = await enqueue(ctx, target);
    const theirs = await enqueue(colleague, target);
    const template = (await superuser.insertInto('jobs').values({ org_id: ctx.orgId, user_id: ctx.userId, type: 'template-preview', params: '{}' }).returning('id').executeTakeFirstOrThrow()).id;
    const { job: latest, superseded } = await enqueueSectionPreview(deps(), ctx, target);
    expect(latest).toMatchObject({ type: SECTION_PREVIEW_JOB_TYPE, status: 'queued', projectId: target.projectId, lockKey: null, userId: ctx.userId, params: { sectionId: target.sectionId } });
    expect(superseded.map((item) => item.id)).toEqual([older]);
    const rows = await superuser.selectFrom('jobs').select(['id', 'status']).where('org_id', '=', ctx.orgId).execute();
    expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({
      [running]: 'running', [older]: 'cancelled', [theirs]: 'queued', [template]: 'queued', [latest.id]: 'queued',
    });
  });
});

describe('入队前的核对', () => {
  it('没有正文、没有有效模板：不入队，也不取消排队中的旧预览', async () => {
    const ctx = await newOrg();
    const target = await setup(ctx);
    const queued = (await enqueueSectionPreview(deps(), ctx, target)).job.id;
    const empty = await setup(ctx, { body: null });
    await expect(enqueueSectionPreview(deps(), ctx, empty)).rejects.toMatchObject({ statusCode: 404, code: 'SECTION_PREVIEW_EMPTY', message: SECTION_PREVIEW_EMPTY_MESSAGE });
    await expect(enqueueSectionPreview(deps(), ctx, { projectId: empty.projectId, sectionId: target.sectionId })).rejects.toMatchObject({ code: 'SECTION_PREVIEW_EMPTY' });
    await expect(enqueueSectionPreview(deps(), ctx, await setup(ctx, { template: false }))).rejects.toMatchObject({ statusCode: 400, code: 'TECHNICAL_PLAN_TEMPLATE_REQUIRED' });
    const rows = await superuser.selectFrom('jobs').select(['id', 'status']).where('org_id', '=', ctx.orgId).execute();
    expect(rows).toEqual([{ id: queued, status: 'queued' }]);
  });
});

describe('执行', () => {
  it('在 export-section 沙箱中转换入库的正文：只放入本项目可见的配图，缺图显示“图片生成中”；结果按任务取得，只有发起人可见', async () => {
    const ctx = await newOrg();
    const colleague = await newMember(ctx.orgId);
    const target = await setup(ctx);
    const good = await image(ctx, target.projectId);
    const replaced = await image(ctx, target.projectId);
    await saveSectionBody(appDb, ctx, target.projectId, target.sectionId,
      [block('<p id="p1">第一段</p>'), figure('f1', good, '可用的图'), figure('f2', replaced, '被替换的图'), figure('f3', null, '未生成的图')].join('\n'));
    await supersedeArtifactsById(appDb, ctx, [replaced]);
    const jobId = await enqueue(ctx, target);
    const { error, logs, sandbox } = await run(ctx, target, jobId);
    expect(error).toBeNull();
    expect(sandbox.calls).toEqual(['create:export-section', 'copyIn', 'exec', 'copyOut', 'destroy']);
    expect(sandbox.paths()).toEqual([`assets/${good}`, 'request.json']);
    const { html, export_format: format } = sandbox.request();
    expect(format.template_name).toMatch(/^模板/);
    for (const expected of ['第一段', good, '<p>图片生成中：被替换的图</p>', '<p>图片生成中：未生成的图</p>']) expect(html).toContain(expected);
    expect(html).not.toContain(replaced);
    expect(logs).toEqual([['开始生成小节预览', { imageCount: 1, pendingImageCount: 2 }], ['小节预览已生成', { blockCount: 3, imageWarnings: 0 }]]);

    const artifact = await findSectionPreview(appDb, ctx, { projectId: target.projectId, jobId });
    expect(artifact).toMatchObject({ kind: SECTION_PREVIEW_JOB_TYPE, createdBy: ctx.userId, size: DOCX.length });
    expect(objects.get(artifact!.storageKey)?.equals(DOCX)).toBe(true);
    expect(await findSectionPreview(appDb, colleague, { projectId: target.projectId, jobId })).toBeNull();
    expect(await findArtifact(appDb, colleague, artifact!.id)).toBeNull();

    // 续跑（产物已写入、任务尚未结束时崩溃）：直接结束，不再转换。
    const again = await run(ctx, target, jobId);
    expect([again.error, again.sandbox.calls, again.logs]).toEqual([null, [], ['小节预览已生成']]);
  });

  it('读执行时的正文与模板，不是入队时的', async () => {
    const ctx = await newOrg();
    const target = await setup(ctx);
    const jobId = await enqueue(ctx, target);
    await saveSectionBody(appDb, ctx, target.projectId, target.sectionId, block('<p id="p1">改写后的正文</p>'));
    const { error, sandbox } = await run(ctx, target, jobId);
    expect(error).toBeNull();
    expect(sandbox.request().html).toContain('改写后的正文');
  });

  it('其他项目的图片即使被引用也不放入（绕过入库规则写入的正文）', async () => {
    const ctx = await newOrg();
    const target = await setup(ctx);
    const foreign = await image(ctx, (await setup(ctx)).projectId);
    await superuser.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.org_id', ${ctx.orgId}, true), set_config('app.user_id', ${ctx.userId}, true)`.execute(trx);
      await trx.updateTable('technical_plan_section_bodies').set({ html: figure('f1', foreign, '别的项目') }).where('project_id', '=', target.projectId).execute();
    });
    const { error, sandbox } = await run(ctx, target, await enqueue(ctx, target));
    expect(error).toBeNull();
    expect(sandbox.paths()).toEqual(['request.json']);
    expect(sandbox.request().html).not.toContain(foreign);
    expect(sandbox.request().html).toContain('图片生成中：别的项目');
  });

  it('没有正文、小节不在本项目或本组织、没有有效模板、没有对象存储：不创建沙箱', async () => {
    const ctx = await newOrg();
    const outsider = await newOrg();
    const empty = await setup(ctx, { body: null });
    const other = await setup(ctx);
    const foreign = await setup(outsider);
    const cases = [
      [empty, {}, 'SECTION_PREVIEW_EMPTY', SECTION_PREVIEW_EMPTY_MESSAGE],
      [{ projectId: empty.projectId, sectionId: other.sectionId }, {}, 'SECTION_PREVIEW_EMPTY', SECTION_PREVIEW_EMPTY_MESSAGE],
      [{ projectId: empty.projectId, sectionId: foreign.sectionId }, {}, 'SECTION_PREVIEW_EMPTY', SECTION_PREVIEW_EMPTY_MESSAGE],
      [await setup(ctx, { template: false }), {}, 'TECHNICAL_PLAN_TEMPLATE_REQUIRED', '请先在“长嘛样”选择有效的正文模板'],
      [other, { objectStore: null }, 'EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试'],
      [other, { projectId: null }, 'TECHNICAL_PLAN_FAILED', '小节预览任务没有所属项目'],
    ] as const;
    for (const [target, options, code, message] of cases) {
      const { error, sandbox } = await run(ctx, target, await enqueue(ctx, target), options);
      expect(error).toMatchObject({ code, message });
      expect(sandbox.calls).toEqual([]);
    }
    // 其他组织的用户即使拿到项目与小节编号也读不到正文。
    const { error } = await run(outsider, other, randomUUID());
    expect(error).toMatchObject({ code: 'SECTION_PREVIEW_EMPTY' });
  });

  it('执行中的旧任务较晚完成：较新的预览保留，旧任务的结果不保存', async () => {
    const ctx = await newOrg();
    const target = await setup(ctx);
    const older = await enqueue(ctx, target);
    await markRunning(older);
    let newer = '';
    const slow = fakeSandbox({
      async onExec() {
        newer = await enqueue(ctx, target);
        expect((await run(ctx, target, newer)).error).toBeNull();
      },
    });
    const { error } = await run(ctx, target, older, { sandbox: slow });
    expect(error).toMatchObject({ code: 'SECTION_PREVIEW_SUPERSEDED', message: '已有更新的预览，本次结果未保存' });
    expect(slow.calls.at(-1)).toBe('destroy');
    expect(await findSectionPreview(appDb, ctx, { projectId: target.projectId, jobId: newer })).not.toBeNull();
    expect(await findSectionPreview(appDb, ctx, { projectId: target.projectId, jobId: older })).toBeNull();
  });

  it('超出存储配额与执行中取消：不留下预览，沙箱照常销毁', async () => {
    const ctx = await newOrg();
    const target = await setup(ctx);
    const controller = new AbortController();
    const cancelled = await run(ctx, target, await enqueue(ctx, target), { controller, sandbox: fakeSandbox({ onExec: () => controller.abort() }) });
    expect(cancelled.error).toBeInstanceOf(JobInterruptedError);
    expect(cancelled.sandbox.calls.at(-1)).toBe('destroy');
    await fillUsage(ctx.orgId, Number(ORG_STORAGE_QUOTA_BYTES) - (await storageUsage(appDb, ctx)).used - 1);
    const full = await run(ctx, target, await enqueue(ctx, target));
    expect(full.error).toMatchObject({ code: 'STORAGE_QUOTA_EXCEEDED' });
    expect(full.sandbox.calls.at(-1)).toBe('destroy');
    expect(await superuser.selectFrom('artifacts').select('id').where('org_id', '=', ctx.orgId).execute()).toEqual([]);
  });
});
