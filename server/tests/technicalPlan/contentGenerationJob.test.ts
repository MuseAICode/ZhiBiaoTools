// 技术方案正文生成的基础编排阶段（路线图第 8 步 8.10b1，src/technicalPlan/contentGenerationJob.ts、contentPlanning.ts）与桌面版
// contentGenerationTask.cjs（runContentGenerationTask 的基础编排：preparePlanning、createContentPlanningStage、persistContentPlans）、
// contentGenerationAgent.cjs（基础编排阶段的 runTask 请求）的对照：Store 换成内存实现（vi.mock），Agent 换成脚本化的假 AgentRun（记下放入
// 工作区的文件、阶段的请求与检查点，按脚本给出 正文编排结果.json），桌面版的 agentService.runTask 用同一份文件调用它自己的
// validateOutput / continueTask，在进入正文写作阶段（取模板）时停下。比较开始时的检查、日志、放入的材料、提示词、预置 Schema、工具、
// 结果文件、提交校验的问题清单、保存的编排与运行进度（字数分配、表格与配图选择、复用、目录变更后的新增小节、全文重新生成）。另覆盖：
// 续跑、输入已变化、编排已保存后的续跑、会话的续用与丢弃、进入小节 Word 转换（CONVERSION_REACHED；转换本身见文末“小节 Word 转换”一组）、失败后重试（8.10b2，与桌面版 retryFailedSections 的
// continuingPlanning 对照；8.10c3c2 写作阶段失败后的重试，与 continuingBody 对照）。编排之后进入正文写作阶段（8.10c3c1）：本文件的编排用例让假 AgentRun 在写作阶段停下（WRITING_REACHED），
// 写作阶段本身见文末“正文写作阶段”一组。数据库与接口见 tests/db/technicalPlanContentGeneration.test.ts。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentOpenOptions, AgentRun, AgentStageOptions, JobAgent } from '../../src/agent/execution.ts';
import { JobError, type JobContext, type JobTypeDefinition } from '../../src/jobs/definitions.ts';

const fake = vi.hoisted(() => ({
  state: null as unknown as Record<string, any>,
  signature: 'sig-1',
  writeSignature: null as string | null,
  saved: [] as { input: any; signature: string }[],
  knowledge: [] as { documentId: string; itemId: string; title: string; resume: string; content: string }[],
  discarded: [] as unknown[],
  continuable: null as unknown,
  continuationQueries: 0,
  retry: null as unknown,
  retryQueries: 0,
  runtimes: [] as unknown[],
  writingSignature: null as string | null,
  writingError: null as unknown,
  writingSaved: [] as { input: any; signature: string }[],
  supersededImages: 0,
  /** 本项目已随正文入库的配图（8.10d5c，listSavedSectionImages）。 */
  savedImages: [] as { artifactId: string; sha256: string; size: number }[],
  /** 平台的默认生图模型（8.10d5c，resolveDefaultImageModel）。 */
  imageModel: { provider: 'openai', model: 'image-test' } as unknown,
  model: { provider: 'openai', model: 'gpt-test' } as unknown,
  signatureAfterPlanning: null as string | null,
  /** 一致性审计的台账核对（8.10f4）：各次请求的步骤键与回复（默认各节没有问题与事实）。 */
  consistencyCalls: [] as string[],
  consistencyReply: null as null | ((request: { stepKey: string; messages: { content: string }[] }) => string),
  /**
   * 小节 Word 转换（8.10g3）：'stop' 时进入转换即以 CONVERSION_REACHED 停下（之前各阶段的用例），'real' 时执行真实的转换阶段（沙箱中的
   * 转换换成 fake.render）。calls 记下进入转换时的输入。
   */
  conversion: 'stop' as 'stop' | 'real',
  conversionCalls: [] as { targetIds: readonly string[]; conversion: unknown }[],
  /** 假 AgentRun 最近一次检查点的任务状态（findJob 读出的任务记录中的 checkpoint 用它）。 */
  lastTask: null as Record<string, unknown> | null,
  sectionBodies: {} as Record<string, { html: string; imageArtifactIds: string[] }>,
  exportFormat: { page: {} } as unknown,
  images: [] as { id: string; mime: string; size: number; storageKey: string }[],
  conversionSaved: [] as { successIds: string[]; runtime: any; signature: string }[],
  conversionSignature: null as string | null,
  rendered: [] as { html: string; exportFormat: unknown; assets: unknown }[],
  render: null as null | ((input: { html: string }) => Promise<{ imageWarnings: string[] }>),
  /**
   * 格式自检（8.10h4）：自检 Word 的导出与测量（inspectContentLayout）换成按脚本给出留白（依次取，用完后为没有留白）；inspections 记下
   * 每次的输入（各 AI 叶子的正文、快照、模板与本轮目标）。
   */
  layoutGaps: [] as (unknown[] | Error)[],
  layoutInspections: [] as { sections: Map<string, string | null>; snapshot: unknown; exportFormat: unknown; targetIds: string[]; images: Record<string, string | undefined> }[],
}));

vi.mock('../../src/technicalPlan/store.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/technicalPlan/store.ts')>();
  return {
    ...original,
    contentGenerationInputSignature: async () => fake.signature,
    loadTechnicalPlan: async () => structuredClone(fake.state),
    readGlobalFactsKnowledgeItems: async () => structuredClone(fake.knowledge),
    contentGenerationRetrySource: async () => {
      fake.retryQueries += 1;
      return structuredClone(fake.retry);
    },
    saveContentPlanningResult: async (_db: unknown, _context: unknown, _projectId: string, input: any, signature: string) => {
      if (signature !== (fake.writeSignature ?? fake.signature)) return false;
      fake.saved.push({ input: structuredClone(input), signature });
      if (fake.signatureAfterPlanning) fake.signature = fake.signatureAfterPlanning;
      // 与 Store 相同：之后读出的状态带上保存的编排与运行进度（写作阶段据此生成材料）。
      fake.state = { ...fake.state, contentGenerationPlans: structuredClone(input.plans), contentGenerationRuntime: structuredClone(input.runtime) };
      return true;
    },
    readContentWritingSources: async () => ({ template: structuredClone(TEMPLATE), knowledgeDocuments: structuredClone(KNOWLEDGE_DOCUMENTS) }),
    saveContentGenerationRuntime: async (_db: unknown, _context: unknown, _projectId: string, runtime: unknown) => {
      fake.runtimes.push(structuredClone(runtime));
    },
    saveContentWritingResult: async (_db: unknown, _context: unknown, _projectId: string, input: unknown, signature: string) => {
      if (fake.writingError) throw fake.writingError;
      if (signature !== (fake.writingSignature ?? fake.signature)) return false;
      fake.writingSaved.push({ input: structuredClone(input), signature });
      return { supersededImages: fake.supersededImages };
    },
    listSavedSectionImages: async () => structuredClone(fake.savedImages),
    getSectionBody: async (_db: unknown, _context: unknown, _projectId: string, nodeId: string) => {
      const body = fake.sectionBodies[nodeId];
      if (body === undefined) return null;
      return { nodeId, html: body.html, imageArtifactIds: [...body.imageArtifactIds], updatedAt: new Date() };
    },
    readContentExportFormat: async () => structuredClone(fake.exportFormat),
    saveContentWordConversion: async (_db: unknown, _context: unknown, _projectId: string, input: any, signature: string) => {
      if (signature !== (fake.conversionSignature ?? fake.signature)) return false;
      fake.conversionSaved.push({ ...structuredClone(input), successIds: [...input.successIds], signature });
      fake.state = { ...fake.state, contentGenerationRuntime: structuredClone(input.runtime) };
      return true;
    },
  };
});

vi.mock('../../src/technicalPlan/contentWordConversionStage.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/technicalPlan/contentWordConversionStage.ts')>();
  return {
    ...original,
    runContentWordConversionStage: async (input: Parameters<typeof original.runContentWordConversionStage>[0]) => {
      fake.conversionCalls.push({ targetIds: [...input.targetIds], conversion: structuredClone(input.conversion) });
      if (fake.conversion === 'stop') throw new JobError('TEST_CONVERSION_REACHED', 'conversion reached');
      return original.runContentWordConversionStage(input);
    },
  };
});

vi.mock('../../src/technicalPlan/contentLayoutInspection.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/technicalPlan/contentLayoutInspection.ts')>();
  return {
    ...original,
    inspectContentLayout: async (_context: unknown, input: Parameters<typeof original.inspectContentLayout>[1]) => {
      const refs = [...input.layoutCheck.sections.values()].flatMap((html) => [...(html ?? '').matchAll(/data-app-asset-ref="([^"]+)"/g)].map((match) => match[1]!));
      const images = Object.fromEntries([...refs, 'http://x/a.png'].map((ref) => [ref, input.layoutCheck.imageArtifactId(ref)]));
      fake.layoutInspections.push({ sections: new Map(input.layoutCheck.sections), snapshot: input.snapshot, exportFormat: input.exportFormat, targetIds: [...input.targetIds], images });
      const next = fake.layoutGaps.shift() ?? [];
      if (next instanceof Error) throw next;
      return structuredClone(next);
    },
  };
});

vi.mock('../../src/jobs/store.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/jobs/store.ts')>()),
  // 任务记录中最近一次的 checkpoint：假 AgentRun 最后一次检查点（Agent 的现场以占位对象代替）。
  findJob: async (_db: unknown, _context: unknown, jobId: string) => ({ id: jobId, checkpoint: fake.lastTask ? { agent: { fake: 'agent' }, task: structuredClone(fake.lastTask) } : null }),
}));

vi.mock('../../src/export/section.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/export/section.ts')>()),
  renderContentSectionDocx: async (_context: unknown, _store: unknown, input: { html: string; exportFormat: unknown; assets: unknown }) => {
    fake.rendered.push(structuredClone(input));
    const result = fake.render ? await fake.render(input) : { imageWarnings: [] };
    return { docx: Buffer.from('docx'), blockCount: 1, ...result };
  },
}));

vi.mock('../../src/export/documentStore.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/export/documentStore.ts')>()),
  listTechnicalPlanExportImages: async (_db: unknown, _context: unknown, _projectId: string, ids: readonly string[]) =>
    structuredClone(fake.images.filter((image) => ids.includes(image.id))),
}));

vi.mock('../../src/jobs/chat.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/jobs/chat.ts')>();
  return {
    ...original,
    // 与桌面版测试中 aiService.getConfig 的 concurrency_limit 相同。
    resolveJobConcurrencyLimit: async () => 10,
    resolveJobModel: async () => {
      if (fake.model instanceof Error) throw fake.model;
      return structuredClone(fake.model);
    },
    resolveDefaultImageModel: async () => structuredClone(fake.imageModel),
  };
});

vi.mock('../../src/agent/workspaceJob.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/agent/workspaceJob.ts')>();
  return {
    ...original,
    discardAgentWorkspaceSnapshots: async (_db: unknown, _context: unknown, _store: unknown, projectId: string, kinds: unknown) => {
      fake.discarded.push({ projectId, kinds });
    },
  };
});

vi.mock('../../src/agent/continuation.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/agent/continuation.ts')>();
  return {
    ...original,
    findContinuableAgentSession: async () => {
      fake.continuationQueries += 1;
      return fake.continuable;
    },
  };
});

// 预热之后的等待（1.5 秒）不影响各阶段的结果，测试中不等待。
vi.mock('../../src/technicalPlan/contentSectionGeneration.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/technicalPlan/contentSectionGeneration.ts')>()),
  CONTENT_PREFIX_WARMUP_SETTLE_MS: 0,
}));

const { createTechnicalPlanJobs, CONTENT_GENERATION_JOB_TYPE } = await import('../../src/technicalPlan/jobs.ts');
const { CONTENT_PLANNING_JSON_SCHEMA, validateContentPlanningOutput } = await import('../../src/technicalPlan/contentPlanning.ts');
const writingStage = await import('../../src/technicalPlan/contentWritingStage.ts');
const { CONTENT_IMAGE_NOT_GENERATED_MESSAGE } = await import('../../src/technicalPlan/contentImageArtifacts.ts');
const imageProtectionModule = await import('../../src/technicalPlan/contentImageProtection.ts');
const writingModule = await import('../../src/technicalPlan/contentWriting.ts');
const tableModule = await import('../../src/technicalPlan/contentTableCleanup.ts');
const tableStage = await import('../../src/technicalPlan/contentTableCleanupStage.ts');
const submissionModule = await import('../../src/technicalPlan/contentSubmission.ts');
const conversionStage = await import('../../src/technicalPlan/contentWordConversionStage.ts');
const { SECTION_IMAGE_NOT_AVAILABLE_REASON, SECTION_IMAGE_NOT_EMBEDDABLE_REASON } = await import('../../src/export/section.ts');

// 桌面版依赖 client/ 的 ajv、cheerio 等（CI 的 server 任务不安装 client/ 的依赖）：ajv 换成 server/ 中同一版本（8.20.0）的，只在基础编排之后
// 的阶段用到的 cheerio、docx、electron、image-size、mime-types 换成桩（任意属性与调用都返回桩本身，模块加载时读取的常量不报错），
// 其余模块用桌面版原文件。
const require = createRequire(import.meta.url);
const STUBBED = new Set(['cheerio', 'docx', 'electron', 'image-size', 'mime-types']);
const stub: unknown = new Proxy(function stubbed() {}, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : stub),
  apply: () => stub,
  construct: () => stub as object,
});
function loadDesktop(path: string): any {
  const Module = require('node:module') as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
  const original = Module._load;
  const ajv = require('ajv') as unknown;
  Module._load = function load(request: string, parent: unknown, isMain: boolean) {
    if (request === 'ajv') return ajv;
    if (STUBBED.has(request)) return stub;
    return original.call(this, request, parent, isMain);
  };
  try {
    return require(path);
  } finally {
    Module._load = original;
  }
}
const desktop = loadDesktop('../../../client/electron/services/contentGenerationTask.cjs') as {
  runContentGenerationTask(options: Record<string, unknown>): Promise<void>;
};

// ---- 输入 ----

const ROOT_A = '00000000-0000-4000-8000-00000000000a';
const ROOT_B = '00000000-0000-4000-8000-00000000000b';
const LEAF = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const MANUAL = '00000000-0000-4000-8000-0000000000ff';
const AI_LEAVES = [LEAF(1), LEAF(2), LEAF(3), LEAF(4), LEAF(5), LEAF(6)];

const OUTLINE = [
  {
    id: ROOT_A,
    number: '1',
    title: '总体设计',
    description: '总体',
    children: [
      { id: LEAF(1), number: '1.1', title: '建设目标', description: '目标', content_mode: 'ai-generate' },
      { id: LEAF(2), number: '1.2', title: '总体架构', description: '', content_mode: 'ai-generate', content_mode_note: ' 结合现状 ' },
      { id: MANUAL, number: '1.3', title: '资质证书', description: '证书', content_mode: 'manual-fill' },
    ],
  },
  {
    id: ROOT_B,
    number: '2',
    title: '实施方案',
    description: '实施',
    children: [
      { id: LEAF(3), number: '2.1', title: '实施计划', description: '计划', content_mode: 'ai-generate' },
      { id: LEAF(4), number: '2.2', title: '质量保障', description: '质量', content_mode: 'ai-generate' },
      { id: LEAF(5), number: '2.3', title: '培训方案', description: '培训', content_mode: 'ai-generate' },
      { id: LEAF(6), number: '2.4', title: '售后服务', description: '售后', content_mode: 'ai-generate' },
    ],
  },
];

const OPTIONS = {
  imageQuantity: 50,
  useAiImages: true,
  useMermaidImages: true,
  useHtmlImages: true,
  htmlImageOptimization: false,
  wordCountRepair: false,
  layoutCheck: false,
  useSingleImageLayout: true,
  useImageTextLayout: true,
  useThreeImagesLayout: true,
  useFourImagesLayout: true,
  htmlImageTypes: '流程图',
  tableRequirement: 'light',
};

function baseState(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    projectOverview: '解析出的项目概述',
    bidAnalysisTasks: {
      projectInfo: { id: 'projectInfo', status: 'success', content: '项目名称：智慧水务' },
      partAInfo: { id: 'partAInfo', status: 'error', content: '失败的不放入' },
      deliveryAndServiceRequirements: { id: 'deliveryAndServiceRequirements', status: 'success', content: '工期 90 天' },
    },
    originalPlanFile: null,
    outlineData: { outline: structuredClone(OUTLINE), project_overview: '目录中的项目概述' },
    outlineWordControlSnapshot: { minimumWords: 30000, maximumWords: 50000, sectionWords: 3000 },
    globalFacts: [{ id: 'g1', title: '项目团队', content: '项目经理 1 名' }],
    globalFactsMode: 'fabricate',
    referenceKnowledgeDocumentIds: ['doc-1'],
    contentGenerationOptions: { ...OPTIONS },
    contentGenerationSections: {},
    contentGenerationPlans: {},
    contentGenerationRuntime: null,
    exportTemplateId: '00000000-0000-4000-8000-0000000000ee',
    ...overrides,
  };
}

const TEMPLATE = {
  id: '00000000-0000-4000-8000-0000000000ee',
  name: '标准投标',
  isSystem: true,
  config: { body: { fontSize: 12 } },
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
  updatedAt: new Date('2026-11-02T00:00:00.000Z'),
};
const KNOWLEDGE_DOCUMENTS = [
  {
    documentId: 'doc-1',
    fileName: '运维手册.pdf',
    status: 'success',
    itemCount: 3,
    markdown: '# 运维手册\n\n7×24 运维',
    items: [{ itemId: 'K000001', title: '运维体系', resume: '7×24 运维' }],
  },
];

const KNOWLEDGE = [
  { documentId: 'doc-1', itemId: 'K000001', title: '运维体系', resume: '7×24 运维', content: '正文' },
  { documentId: 'doc-1', itemId: 'K000002', title: '培训', resume: '', content: '没有简介的不用' },
  { documentId: 'doc-1', itemId: 'K000003', title: '质量管理', resume: 'ISO 9001', content: '正文' },
];

/** 桌面版 storedPlan（与 baseState 同一份输入）。 */
function storedPlanOf(state: Record<string, any>): Record<string, unknown> {
  return {
    projectOverview: state.projectOverview,
    bidAnalysisTasks: state.bidAnalysisTasks,
    outlineData: state.outlineData,
    outlineWordControlSnapshot: state.outlineWordControlSnapshot,
    globalFacts: state.globalFacts,
    globalFactsTask: { status: 'success' },
    referenceKnowledgeDocumentIds: state.referenceKnowledgeDocumentIds,
    contentGenerationOptions: state.contentGenerationOptions,
    contentGenerationSections: state.contentGenerationSections,
    contentGenerationPlans: state.contentGenerationPlans,
    contentGenerationRuntime: state.contentGenerationRuntime ?? undefined,
    // 桌面版的任务记录（失败后重试读取其中上次扫描到的已有正文，8.10c3c2）；Web 版状态中没有。
    contentGenerationTask: state.desktopContentGenerationTask,
  };
}

/** Agent 写出的编排：目标按 ids，第 n 个的字数为 (n + 1) × 1000，配图评分与表格按 spec。 */
function planningOutput(ids: readonly string[], spec: (id: string, index: number) => Record<string, unknown> = () => ({})): string {
  return JSON.stringify({
    plans: ids.map((id, index) => ({
      id,
      content_plan: {
        writing_focus: `  第 ${index + 1} 节的\n写作重点 `,
        target_words: (index + 1) * 1000,
        image_suitability_score: [8, 0, 5, 9, 5, 3][index % 6],
        knowledge: { item_ids: index % 2 ? ['doc-1::K000001'] : [] },
        table: index % 2 ? { needed: true, purpose: ' 对比各项措施 ' } : { needed: false, purpose: '' },
        ...spec(id, index),
      },
    })),
  });
}

// ---- 桌面版 ----

const TEMPLATE_REACHED = 'desktop reached content generation';
const workspaces: string[] = [];
afterAll(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
});

interface DesktopRun {
  payload: Record<string, any> | null;
  report: { value: unknown; issues: { severity: string; message: string }[] } | null;
  logs: string[];
  plans: Record<string, any> | null;
  runtime: Record<string, any> | null;
  reachedGeneration: boolean;
  error: unknown;
}

/** 运行桌面版：基础编排阶段用给出的结果文件调用它自己的 validateOutput / continueTask；进入正文写作（取模板）时停下。 */
async function runDesktop(state: Record<string, any>, output: string | null, payload: Record<string, unknown> = {}, session: Record<string, unknown> | null = null): Promise<DesktopRun> {
  const result: DesktopRun = { payload: null, report: null, logs: [], plans: null, runtime: null, reachedGeneration: false, error: null };
  const workspace = mkdtempSync(join(tmpdir(), 'content-planning-'));
  workspaces.push(workspace);
  const record = (partial: Record<string, any>, workspacePartial: Record<string, any> = {}) => {
    if (Array.isArray(partial.logs) && partial.logs.length >= result.logs.length) result.logs = [...partial.logs];
    if (workspacePartial.contentGenerationPlans) result.plans = structuredClone(workspacePartial.contentGenerationPlans);
    const runtime = workspacePartial.contentGenerationRuntime;
    if (runtime?.completed_stages?.includes('planning') && runtime.phase === 'planning') result.runtime = structuredClone(runtime);
    return { task: partial };
  };
  const agentService = {
    hasPersistentTaskSession: () => session !== null,
    loadPersistentTask: () => (session ? { state: structuredClone(session), paths: { workspaceDir: workspace } } : null),
    updatePersistentTask() {},
    async runTask(request: Record<string, any>) {
      if (request.initial_stage !== 'content-planning') {
        // 没有编排目标时直接进入正文写作：取模板时停下。
        await request.create_tools?.({ workspaceDir: workspace, baseline: null, setActiveTools() {} });
        throw new Error('unexpected desktop stage');
      }
      result.payload = request;
      if (output !== null) writeFileSync(join(workspace, request.output_file === '正文生成结果.json' ? '正文编排结果.json' : request.output_file), output);
      const report = request.validateOutput({}, { workspace_dir: workspace });
      result.report = report;
      if (report.issues.length) throw Object.assign(new Error('submission blocked'), { report });
      return request.continueTask({}, { workspace_dir: workspace, validation_result: report.value, writeFiles: async () => {} });
    },
  };
  try {
    await desktop.runContentGenerationTask({
      aiService: { getConfig: () => ({ concurrency_limit: 10 }), isDeveloperMode: () => false },
      agentService,
      workspaceStore: { loadTechnicalPlan: () => structuredClone(storedPlanOf(state)) },
      knowledgeBaseService: {
        readReferences: (ids: string[]) =>
          ids.map((id) => ({
            document: { id, status: 'success' },
            items: fake.knowledge.filter((item) => item.documentId === id).map((item) => ({ id: item.itemId, title: item.title, resume: item.resume })),
          })),
      },
      templateStore: {
        getTemplate: () => {
          result.reachedGeneration = true;
          throw new Error(TEMPLATE_REACHED);
        },
      },
      openXmlHelperService: null,
      updateTask: (partial: Record<string, any>, workspacePartial?: Record<string, any>) => record(partial, workspacePartial),
      checkpointTask: (partial: Record<string, any>, workspacePartial?: Record<string, any>) => record(partial, workspacePartial),
      taskControl: { signal: new AbortController().signal, isPauseRequested: () => false },
      payload,
      previousState: {},
    });
  } catch (error) {
    result.error = error;
  }
  return result;
}

/** 桌面版保存的编排去掉时间（Web 版由数据库写入）。 */
function withoutTimes(plans: Record<string, any> | null): Record<string, any> | null {
  if (!plans) return null;
  return Object.fromEntries(Object.entries(plans).map(([id, { updated_at: _time, ...plan }]) => [id, plan]));
}

// ---- 服务端（假 AgentRun） ----

interface FakeRun {
  opened: AgentOpenOptions[];
  written: { group: string; files: { path: string; content: string }[]; options: unknown }[];
  released: { group: string; paths: readonly string[] }[];
  stages: AgentStageOptions<unknown>[];
  reports: { value: unknown; issues: readonly { severity: string; message: string }[] }[];
  checkpoints: { after: Record<string, unknown> | null; explicit: { task: Record<string, unknown> | null; progress?: number }[] };
  /** 写作阶段的提交修复说明（repairPrompt 的返回值）。 */
  repairs: string[];
  /** 经 writeFiles 写入、经 removeFiles 删除的文件。 */
  files: { path: string; content: string }[];
  removed: string[][];
  /** 工作区（readFiles 读取；baseline.write、writeFiles 写入）。 */
  workspace: Map<string, string>;
  /** 字数校正阶段中 adjust-word-count、去表格阶段中 remove-section-tables 的结果（8.10e5a / 8.10e5b）。 */
  toolResults: unknown[];
  /** 一致性审计阶段中各工具的调用与结果（8.10f4；交回 Agent 的为 { rejected: 说明 }）。 */
  consistencyResults: { tool: string; result: unknown }[];
  /** 交接压缩（run.compact）的请求。 */
  compactions: { stage: string; instructions: string; optional?: boolean }[];
}

/** 一致性审计阶段一条提示词中 Agent 依次调用的工具。 */
type ConsistencyCall = { tool: string; args: Record<string, unknown> };
/** 默认：直接提交结论（没有矛盾）。 */
const SUBMIT_CONSISTENCY: ConsistencyCall = { tool: 'complete-consistency-round', args: { summary: '未发现矛盾', remaining_issues: [] } };
/** 已结束的一致性审计（8.10f4；去表格等之后阶段的用例从这里开始）。 */
const AUDITED = {
  audit: { status: 'completed', extract_completed: 6, extract_total: 6, remaining_issues: [], failed_sections: [], summary: '未发现矛盾', submission: null },
  ledger: { checks: {}, warmups: 0 },
  saved: true,
};

/** 编排用例的写作阶段：到写作阶段即停下（写作阶段本身见“正文写作阶段”一组）。 */
const WRITING_REACHED = { code: 'TEST_WRITING_REACHED' };
/** haltAtProgress 停下时的错误。 */
const HALTED = { code: 'TEST_HALTED' };

function fakeAgent(
  options: {
    output?: string | null;
    resumed?: boolean;
    promptedStage?: string | null;
    unavailable?: string[];
    /** 会话停在的阶段与会话文件（续跑、接着另一个任务的会话）。 */
    stage?: string | null;
    session?: string | null;
    /** 工作区中已有的文件。 */
    files?: Record<string, string>;
    /** 写作阶段：stop（默认）到此停下；validate 提交一次（不通过时调用 repairPrompt 后失败）。 */
    writing?: 'stop' | 'validate';
    /** 写作阶段提交之前 Agent 写出的文件。 */
    writingFiles?: Record<string, string>;
    /** 续跑时仍可用的受保护文件的原件（baseline.original）。 */
    originals?: Record<string, string>;
    /** 字数校正阶段每条提示词是否调用 adjust-word-count（依次取，用完后为调用；8.10e5a）。 */
    wordAdjustCalls?: boolean[];
    /** 去表格阶段每条提示词是否调用 remove-section-tables（依次取，用完后为调用；8.10e5b）。 */
    tableCleanupCalls?: boolean[];
    /** 去表格阶段调用工具之后、提交之前 Agent 写出的文件（8.10e5b）。 */
    afterTableCleanup?: Record<string, string>;
    /** 一致性审计阶段每条提示词中调用的工具（依次取，用完后为直接提交结论；8.10f4）。 */
    consistencyCalls?: ConsistencyCall[][];
    /** 一致性审计阶段每条提示词开始时 Agent 对工作区的改动（originals 只用于对照组：模拟同样的内容是平台保存的原件）。 */
    duringAudit?: (files: { workspace: Map<string, string>; originals: Map<string, Buffer> }) => void;
    /** 格式补写阶段每条提示词是否调用 supplement-layout-sections（依次取，用完后为调用；8.10h4）。 */
    layoutCalls?: boolean[];
    /** 交接压缩的结果（依次取，用完后为 compacted；failed 时登记留在 compactionPending 中）。 */
    compactions?: ('compacted' | 'noop' | 'failed')[];
    /** 保存了该进度的检查点之后停下（只看某一阶段的用例，例如写作入库后为 85）。 */
    haltAtProgress?: number;
  } = {},
): { agent: JobAgent; record: FakeRun } {
  const workspace = new Map(Object.entries(options.files ?? {}));
  if (options.output !== null && options.output !== undefined) workspace.set('正文编排结果.json', options.output);
  const record: FakeRun = {
    opened: [],
    written: [],
    released: [],
    stages: [],
    reports: [],
    checkpoints: { after: null, explicit: [] },
    repairs: [],
    files: [],
    removed: [],
    workspace,
    toolResults: [],
    consistencyResults: [],
    compactions: [],
  };
  const consistencyCalls = [...(options.consistencyCalls ?? [])];
  const compactions = [...(options.compactions ?? [])];
  const wordAdjustCalls = [...(options.wordAdjustCalls ?? [])];
  const tableCleanupCalls = [...(options.tableCleanupCalls ?? [])];
  const layoutCalls = [...(options.layoutCalls ?? [])];
  const resumed = options.resumed ?? false;
  const originals = new Map(Object.entries(options.originals ?? {}).map(([path, content]) => [path, Buffer.from(content, 'utf8')]));
  const run = {
    sandbox: { id: 'sandbox-1' },
    resumed,
    // 与执行者相同：给出 continueFrom 时为接着另一个任务的会话。
    continued: false,
    unavailableProtectedFiles: options.unavailable ?? [],
    taskCheckpoint: null,
    stage: options.stage ?? null,
    session: options.session ?? null,
    wasPrompted: (stage: string) => options.promptedStage === stage,
    compactionPending: null as { stage: string; instructions: string; optional: boolean } | null,
    async compact(input: { stage: string; instructions: string; optional?: boolean }) {
      record.compactions.push(structuredClone(input));
      const result = compactions.shift() ?? 'compacted';
      run.compactionPending = result === 'failed' ? { stage: input.stage, instructions: input.instructions, optional: input.optional === true } : null;
      return result;
    },
    baseline: {
      async write(_sandbox: unknown, group: string, files: { path: string; data: Buffer }[], writeOptions: unknown) {
        record.written.push({ group, files: files.map((file) => ({ path: file.path, content: file.data.toString('utf8') })), options: writeOptions });
        // 编排的结果文件预置为空：工作区中保留 Agent 写出的结果（用例直接给出）。
        for (const file of files) if (group !== 'content-planning-output') workspace.set(file.path, file.data.toString('utf8'));
        for (const file of files) originals.set(file.path, Buffer.from(file.data));
      },
      original: (path: string) => originals.get(path) ?? null,
      release(group: string, paths: readonly string[]) {
        record.released.push({ group, paths: [...paths] });
        return [...paths];
      },
    },
    async readFiles(paths: readonly string[], readOptions?: { maxFileBytes?: number }) {
      const result = new Map<string, { size: number; data: Buffer | null }>();
      for (const path of paths) {
        const content = workspace.get(path);
        if (content === undefined) continue;
        const data = Buffer.from(content, 'utf8');
        result.set(path, { size: data.length, data: readOptions?.maxFileBytes === 0 ? null : data });
      }
      return result;
    },
    async writeFiles(files: { path: string; data: Buffer }[]) {
      for (const file of files) {
        record.files.push({ path: file.path, content: file.data.toString('utf8') });
        workspace.set(file.path, file.data.toString('utf8'));
      }
    },
    async removeFiles(paths: readonly string[]) {
      record.removed.push([...paths]);
      for (const path of paths) workspace.delete(path);
    },
    async runStage(stage: AgentStageOptions<unknown>) {
      record.stages.push(stage);
      run.stage = stage.stage;
      // 与沙箱入口相同（entry.ts 的 jsonSchemasField）：只在开放 json-validation 时接受预置 Schema。
      if (stage.jsonSchemas && Object.keys(stage.jsonSchemas).length > 0 && !stage.tools.includes('json-validation')) throw new TypeError('invalid agent json schemas');
      if (stage.stage === 'generating' && (options.writing ?? 'stop') === 'stop') throw new JobError(WRITING_REACHED.code, 'writing reached');
      if (stage.stage === 'generating') for (const [path, content] of Object.entries(options.writingFiles ?? {})) workspace.set(path, content);
      if (stage.stage === 'word-adjusting' && (wordAdjustCalls.shift() ?? true)) {
        record.toolResults.push(await stage.longTools!['adjust-word-count']!({ requestId: `req-${record.stages.length}`, args: {}, signal: new AbortController().signal }));
      }
      if (stage.stage === 'table-cleaning' && (tableCleanupCalls.shift() ?? true)) {
        record.toolResults.push(await stage.longTools!['remove-section-tables']!({ requestId: `req-${record.stages.length}`, args: {}, signal: new AbortController().signal }));
        for (const [path, content] of Object.entries(options.afterTableCleanup ?? {})) workspace.set(path, content);
      }
      if (stage.stage === 'layout-checking' && (layoutCalls.shift() ?? true)) {
        record.toolResults.push(await stage.longTools!['supplement-layout-sections']!({ requestId: `req-${record.stages.length}`, args: {}, signal: new AbortController().signal }));
      }
      if (stage.stage === 'auditing') {
        options.duringAudit?.({ workspace, originals });
        for (const call of consistencyCalls.shift() ?? [SUBMIT_CONSISTENCY]) {
          try {
            record.consistencyResults.push({
              tool: call.tool,
              result: await stage.longTools![call.tool]!({ requestId: `req-${record.stages.length}`, args: structuredClone(call.args), signal: new AbortController().signal }),
            });
          } catch (error) {
            if (!(error instanceof Error) || error.name !== 'AgentToolRequestRejection') throw error;
            record.consistencyResults.push({ tool: call.tool, result: { rejected: error.message } });
          }
        }
      }
      record.checkpoints.after = stage.checkpointAfterPrompt?.() ?? null;
      const report = await stage.validate({ attempt: 1, restored: [] });
      record.reports.push(report as FakeRun['reports'][number]);
      if (report.issues.some((issue) => issue.severity === 'blocking')) {
        if (stage.stage === 'generating') record.repairs.push(await stage.repairPrompt!({ report, mode: 'normal', attempt: 1 }));
        throw new JobError('AGENT_SUBMISSION_FAILED', 'blocked');
      }
      return { value: report.value, acceptedIssues: report.issues, repairs: 0, executionRetries: 0 };
    },
    async checkpoint(task: Record<string, unknown> | null, progress?: number) {
      record.checkpoints.explicit.push({ task: structuredClone(task), ...(progress !== undefined ? { progress } : {}) });
      fake.lastTask = structuredClone(task);
      if (progress !== undefined && progress === options.haltAtProgress) throw new JobError(HALTED.code, 'halted');
    },
    async close() {},
  };
  return {
    agent: {
      template: 'agent',
      resuming: resumed,
      open: async (openOptions?: AgentOpenOptions) => {
        record.opened.push(openOptions ?? {});
        run.continued = openOptions?.continueFrom !== undefined;
        if (run.continued && options.session === undefined) run.session = 'previous.jsonl';
        return run as unknown as AgentRun;
      },
    },
    record,
  };
}

/** 基础编排阶段的放入（不含写作阶段的分组）。 */
const planningWrites = (record: FakeRun) => record.written.filter((item) => item.group.startsWith('content-planning'));
const planningReleases = (record: FakeRun) => record.released.filter((item) => item.group.startsWith('content-planning'));
/** 编排阶段的日志（去掉 Web 版写作阶段开始时的一条，桌面版没有）。 */
const planningLogs = (logs: readonly string[]) => logs.filter((line) => !line.startsWith('正文 Agent 开始写作'));

const job = createTechnicalPlanJobs().find((item) => item.type === CONTENT_GENERATION_JOB_TYPE)! as JobTypeDefinition<any>;

async function runServer(
  agent: JobAgent | null,
  options: { checkpoint?: Record<string, unknown> | null; regenerate?: boolean; retryOf?: string; ai?: unknown; objectStore?: unknown } = {},
) {
  const logs: string[] = [];
  const savedCheckpoints: Record<string, unknown>[] = [];
  const progress: number[] = [];
  const context: JobContext<any> = {
    jobId: 'job-1',
    projectId: 'project-1',
    type: job.type,
    attempt: 1,
    params: job.parseParams({ regenerate: options.regenerate ?? false, ...(options.retryOf ? { retryOf: options.retryOf } : {}) }),
    checkpoint: options.checkpoint ?? null,
    tenant: { orgId: 'org-1', userId: 'user-1', role: 'owner' },
    db: null as never,
    signal: new AbortController().signal,
    async setProgress(value) {
      progress.push(value);
    },
    async saveCheckpoint(checkpoint, value) {
      savedCheckpoints.push(structuredClone(checkpoint));
      if (value !== undefined) progress.push(value);
    },
    async log(message) {
      logs.push(message);
    },
    ai: consistencyAi(options.ai as { chat(request: any, chatOptions?: unknown): Promise<unknown> } | undefined) as never,
    objectStore: (options.objectStore ?? null) as never,
    sandbox: null,
    agentWorkspace: null,
    agent,
  };
  try {
    await job.run(context);
    return { logs, savedCheckpoints, progress, error: null as unknown };
  } catch (error) {
    return { logs, savedCheckpoints, progress, error };
  }
}

/** 进入小节 Word 转换（fake.conversion 为 'stop' 时，8.10g3）。 */
const CONVERSION_REACHED = { code: 'TEST_CONVERSION_REACHED' };

/** 一致性审计的台账核对（步骤键 content-consistency-*）按 fake.consistencyReply 回复，其余请求交给用例给出的 AI（没有时为程序错误）。 */
function consistencyAi(given: { chat(request: any, chatOptions?: unknown): Promise<unknown> } | undefined) {
  const chat = async (request: { stepKey: string; messages: { content: string }[] }, chatOptions?: unknown) => {
    if (request.stepKey.startsWith('content-consistency-')) {
      fake.consistencyCalls.push(request.stepKey);
      const content = fake.consistencyReply ? fake.consistencyReply(request) : JSON.stringify({ issues: [], facts: [] });
      return { requestId: 'r', content, reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {}, billing: { status: 'billed', amount: 0n } };
    }
    if (!given) throw new TypeError(`unexpected model call: ${request.stepKey}`);
    return given.chat(request, chatOptions);
  };
  // 其余方法（生图等）原样交给用例给出的 AI。
  return new Proxy(given ?? {}, {
    get: (target, key) => {
      if (key === 'chat') return chat;
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** 两边各运行一次，比较基础编排的全部可见结果。 */
async function compare(output: string, payload: Record<string, unknown> = {}) {
  const desktopRun = await runDesktop(fake.state, output, payload);
  expect(desktopRun.reachedGeneration).toBe(true);
  const { agent, record } = fakeAgent({ output });
  const server = await runServer(agent, { regenerate: payload.regenerate === true });
  expect(server.error).toMatchObject(WRITING_REACHED);
  const request = desktopRun.payload!;
  // 材料：桌面版的 files 中预置的空结果文件，Web 版另写在交给 Agent 的分组中（解除登记）。
  expect(record.written[0]).toMatchObject({ group: 'content-planning-inputs', options: { replace: true } });
  expect(record.written[0]!.files).toEqual(request.files.filter((file: { path: string }) => file.path !== '正文编排结果.json'));
  expect(request.files.find((file: { path: string }) => file.path === '正文编排结果.json')).toEqual({ path: '正文编排结果.json', content: '' });
  expect(record.written[1]).toMatchObject({ group: 'content-planning-output', files: [{ path: '正文编排结果.json', content: '' }] });
  expect(planningReleases(record)).toEqual([{ group: 'content-planning-output', paths: ['正文编排结果.json'] }]);
  expect(request.prepare_output_files).toEqual(['正文编排结果.json']);
  const stage = record.stages[0]!;
  expect(stage.stage).toBe(request.initial_stage);
  expect(stage.prompt).toBe(request.prompt);
  expect(stage.outputFile).toBe('正文编排结果.json');
  expect(stage.jsonSchemas).toEqual({ '正文编排结果.json': request.json_validation_schemas['正文编排结果.json'] });
  // 顶层任务的 report-failure 是需用户确认的 request-termination（与 8.7 各任务相同）。
  expect(stage.tools).toEqual(request.active_tools.map((tool: string) => (tool === 'report-failure' ? 'request-termination' : tool)));
  expect(stage.maxExecutionRetries).toBe(request.max_retries);
  expect(await stage.retryPrompt!({ reason: 'x', attempt: 1, maxRetries: 1 })).toBe(request.buildRetryPrompt({ kind: 'execution' }, {}));
  expect(record.reports[0]!.issues).toEqual([]);
  expect(fake.saved).toHaveLength(1);
  expect(fake.saved[0]!.input.plans).toEqual(withoutTimes(desktopRun.plans));
  const { updated_at: _serverTime, ...serverRuntime } = fake.saved[0]!.input.runtime;
  const { updated_at: _desktopTime, ...desktopRuntime } = desktopRun.runtime!;
  expect(serverRuntime).toEqual(JSON.parse(JSON.stringify(desktopRuntime)));
  const logs = planningLogs(server.logs);
  expect(desktopRun.logs.slice(0, logs.length)).toEqual(logs);
  return { desktopRun, server, record };
}

beforeEach(() => {
  fake.state = baseState();
  fake.signature = 'sig-1';
  fake.writeSignature = null;
  fake.saved = [];
  fake.knowledge = structuredClone(KNOWLEDGE);
  fake.discarded = [];
  fake.continuable = null;
  fake.continuationQueries = 0;
  fake.retry = null;
  fake.retryQueries = 0;
  fake.runtimes = [];
  fake.writingSignature = null;
  fake.writingError = null;
  fake.writingSaved = [];
  fake.supersededImages = 0;
  fake.model = { provider: 'openai', model: 'gpt-test' };
  fake.savedImages = [];
  fake.imageModel = { provider: 'openai', model: 'image-test' };
  fake.signatureAfterPlanning = null;
  fake.consistencyCalls = [];
  fake.consistencyReply = null;
  fake.conversion = 'stop';
  fake.conversionCalls = [];
  fake.lastTask = null;
  fake.sectionBodies = {};
  fake.exportFormat = { page: {} };
  fake.images = [];
  fake.conversionSaved = [];
  fake.conversionSignature = null;
  fake.rendered = [];
  fake.render = null;
  fake.layoutGaps = [];
  fake.layoutInspections = [];
});

describe('正文生成：基础编排（与桌面版 runContentGenerationTask 对照）', () => {
  it('首次生成（全文字数目标、表格“少量”、配图 50%、知识库）：材料、提示词、Schema、工具、日志、字数分配、表格与配图选择、保存的编排与运行进度和桌面版相同', async () => {
    const { server, record } = await compare(planningOutput(AI_LEAVES));
    // 字数按比例校正到本次合计（全文基准 40000 字）；表格上限 floor(6 × 0.2) = 1，从 3 个候选中均匀选 1 个；配图名额 3 个。
    const plans = fake.saved[0]!.input.plans;
    expect(AI_LEAVES.reduce((sum, id) => sum + plans[id].plan.target_words, 0)).toBe(40000);
    expect(AI_LEAVES.filter((id) => plans[id].plan.table.needed)).toEqual([LEAF(4)]);
    expect(AI_LEAVES.filter((id) => plans[id].plan.image_needed)).toEqual([LEAF(1), LEAF(3), LEAF(4)]);
    expect(Object.values(plans).every((plan: any) => plan.plan_version === 6 && plan.table_requirement === 'light')).toBe(true);
    expect(plans[LEAF(2)].plan.writing_focus).toBe('第 2 节的 写作重点');
    // 只有标题与简介都不为空的知识库条目。
    expect(JSON.parse(record.written[0]!.files[0]!.content)).toEqual([
      { id: 'doc-1::K000001', title: '运维体系', resume: '7×24 运维' },
      { id: 'doc-1::K000003', title: '质量管理', resume: 'ISO 9001' },
    ]);
    expect(server.logs).toContain('正文编排已读取 2 条知识库轻量条目。');
    expect(record.checkpoints.after).toEqual({ signature: 'sig-1', planningTargetIds: AI_LEAVES });
    expect(record.checkpoints.explicit[0]).toEqual({ task: { signature: 'sig-1', planningTargetIds: AI_LEAVES, planned: true, targetIds: AI_LEAVES }, progress: 15 });
    expect(record.opened).toEqual([{}]);
    // 桌面版的“文本模型并发上限”一条（8.10c3c1 起 Web 版取组织设置）。
    expect(server.logs[1]).toBe('文本模型并发上限：10。');
  });

  it('提交校验的问题清单与桌面版相同（不是合法 JSON 时不附解析器的错误信息）', async () => {
    const cases: string[] = [
      '{"plans": [',
      JSON.stringify({ plans: [{ id: LEAF(1) }] }),
      JSON.stringify({ outline: [] }),
      planningOutput([...AI_LEAVES, MANUAL]),
      planningOutput([...AI_LEAVES, LEAF(1)]),
      planningOutput(AI_LEAVES.slice(1)),
      planningOutput(AI_LEAVES, (_id, index) => (index === 2 ? { knowledge: { item_ids: ['doc-1::K000002'] } } : {})),
      planningOutput(AI_LEAVES, (_id, index) => (index === 3 ? { table: { needed: true, purpose: '   ' } } : {})),
      planningOutput(AI_LEAVES, (_id, index) => (index === 0 ? { table: { needed: false, purpose: '多余' } } : {})),
      planningOutput(AI_LEAVES, (_id, index) => (index === 4 ? { target_words: 0 } : {})),
      planningOutput(AI_LEAVES, (_id, index) => (index === 4 ? { writing_focus: '   ' } : {})),
      planningOutput(AI_LEAVES, () => ({ image_suitability_score: 11, extra: true })),
    ];
    for (const output of cases) {
      const desktopRun = await runDesktop(fake.state, output);
      expect(desktopRun.report?.issues.length).toBeGreaterThan(0);
      const { agent, record } = fakeAgent({ output });
      const server = await runServer(agent);
      expect(server.error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
      const desktopIssues = desktopRun.report!.issues.map(({ severity, message }) => ({ severity, message: message.replace(/^(正文编排结果\.json不是合法 JSON)：.*$/s, '$1') }));
      expect(record.reports[0]!.issues).toEqual(desktopIssues);
      expect(fake.saved).toEqual([]);
    }
    // 结果文件还不存在。
    const report = validateContentPlanningOutput(null, { outline: OUTLINE as never, allowedKnowledgeItemIds: new Set(), targetItemIds: AI_LEAVES, wordControl: { minimumWords: 0, maximumWords: 0, sectionWords: 0 }, totalSections: 6, isIncremental: false });
    expect(report.issues).toEqual([{ severity: 'blocking', message: '正文编排结果.json 尚未生成，请按本阶段要求保存结果。' }]);
  });

  it('全文目标字数不足以分配时为阻塞问题（与桌面版相同）', async () => {
    fake.state = baseState({ outlineWordControlSnapshot: { minimumWords: 3, maximumWords: 0, sectionWords: 0 } });
    const output = planningOutput(AI_LEAVES);
    const desktopRun = await runDesktop(fake.state, output);
    const { agent, record } = fakeAgent({ output });
    await runServer(agent);
    expect(record.reports[0]!.issues).toEqual(desktopRun.report!.issues.map(({ severity, message }) => ({ severity, message })));
    expect(record.reports[0]!.issues[0]!.message).toContain('正文目标字数不足');
  });

  it('没有全文字数目标：每节按建议字数；表格“大量”保持候选；无知识库；招标关键信息与桌面版相同', async () => {
    fake.state = baseState({
      outlineWordControlSnapshot: { minimumWords: 0, maximumWords: 0, sectionWords: 2500 },
      contentGenerationOptions: { ...OPTIONS, tableRequirement: 'heavy', imageQuantity: 0 },
      referenceKnowledgeDocumentIds: [],
      bidAnalysisTasks: {},
      outlineData: { outline: structuredClone(OUTLINE) },
      projectOverview: '',
    });
    const { server, record } = await compare(planningOutput(AI_LEAVES, () => ({ knowledge: { item_ids: [] } })));
    const plans = fake.saved[0]!.input.plans;
    expect(AI_LEAVES.every((id) => plans[id].plan.target_words === 2500 && plans[id].plan.image_needed === false)).toBe(true);
    expect(AI_LEAVES.filter((id) => plans[id].plan.table.needed)).toEqual([LEAF(2), LEAF(4), LEAF(6)]);
    expect(record.written[0]!.files[1]).toEqual({ path: '招标文件关键信息.md', content: '未提供' });
    expect(server.logs).toContain('本次正文编排未选择参考知识库。');
  });

  it('表格“不要”：Agent 给出的表格一律清除；表格“适中”的上限', async () => {
    fake.state = baseState({ contentGenerationOptions: { ...OPTIONS, tableRequirement: 'none' } });
    // Agent 不按要求给出表格：程序清除。
    await compare(planningOutput(AI_LEAVES, () => ({ table: { needed: true, purpose: '表格' } })));
    expect(Object.values(fake.saved[0]!.input.plans).some((plan: any) => plan.plan.table.needed || plan.plan.table.purpose)).toBe(false);
    fake.saved = [];
    fake.state = baseState({ contentGenerationOptions: { ...OPTIONS, tableRequirement: 'moderate' } });
    await compare(planningOutput(AI_LEAVES, () => ({ table: { needed: true, purpose: '表格' } })));
    expect(AI_LEAVES.filter((id) => fake.saved[0]!.input.plans[id].plan.table.needed)).toHaveLength(2);
  });

  it('复用已保存的编排：只编排缺少的小节，已保留的表格计入上限，配图按全文评分选择；版本或表格需求不同的不复用', async () => {
    const stored = (score: number, table: boolean, extra: Record<string, unknown> = {}) => ({
      plan_version: 6,
      plan: {
        writing_focus: '已有重点',
        target_words: 5000,
        image_suitability_score: score,
        knowledge: { item_ids: ['doc-1::K000003', 'doc-1::gone'] },
        table: { needed: table, purpose: table ? '已有表格' : '' },
        original_material: { restored: false, optimized: false, source_hash: '', source_ranges: [], restored_words: 0 },
      },
      table_requirement: 'light',
      updated_at: '2026-11-01T00:00:00.000Z',
      ...extra,
    });
    fake.state = baseState({
      contentGenerationPlans: {
        [LEAF(1)]: stored(10, true),
        [LEAF(2)]: stored(9, false, { plan_version: 5 }),
        [LEAF(3)]: stored(9, false, { table_requirement: 'heavy' }),
        [MANUAL]: stored(9, false),
      },
    });
    const targets = [LEAF(2), LEAF(3), LEAF(4), LEAF(5), LEAF(6)];
    const { server, record } = await compare(planningOutput(targets));
    expect(JSON.parse(record.written[0]!.files[3]!.content)).toEqual({ target_ids: targets });
    expect(server.logs).toContain('继续整体编排决策，共 6 个小节，复用 1 个历史编排。');
    // 与桌面版相同：本次目标中复用的编排（LEAF(1)）不计入“已保留”，上限 1 照常从候选中再选 1 个。
    expect(AI_LEAVES.filter((id) => fake.saved[0]!.input.plans[id].plan.table.needed)).toEqual([LEAF(1), LEAF(5)]);
    // 与桌面版相同：复用的编排不是本次编排的目标，按已保存的原样写回。
    expect(fake.saved[0]!.input.plans[LEAF(1)].plan.knowledge.item_ids).toEqual(['doc-1::K000003', 'doc-1::gone']);
    expect(fake.saved[0]!.input.plans[MANUAL]).toBeUndefined();
  });

  it('全部可以复用：不交给 Agent 编排，整理后保存（与桌面版相同），接着在同一次执行中进入写作阶段', async () => {
    const plans = Object.fromEntries(
      AI_LEAVES.map((id, index) => [
        id,
        { plan_version: 6, plan: { writing_focus: '重点', target_words: 1000, image_suitability_score: index, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } }, table_requirement: 'light' },
      ]),
    );
    fake.state = baseState({ contentGenerationPlans: plans });
    const desktopRun = await runDesktop(fake.state, null);
    expect(desktopRun.payload).toBeNull();
    expect(desktopRun.reachedGeneration).toBe(true);
    const { agent, record } = fakeAgent();
    const server = await runServer(agent);
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(record.opened).toEqual([{}]);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['generating']);
    expect(fake.saved[0]!.input.plans).toEqual(withoutTimes(desktopRun.plans));
    const logs = planningLogs(server.logs);
    expect(desktopRun.logs.slice(0, logs.length)).toEqual(logs);
    expect(server.savedCheckpoints).toEqual([]);
    expect(record.checkpoints.explicit[0]).toEqual({ task: { signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: AI_LEAVES }, progress: 15 });
  });

  it('没有待生成的小节：不编排、不保存、不转换，任务成功（与桌面版相同）', async () => {
    const sections = Object.fromEntries(AI_LEAVES.map((id) => [id, { id, title: 't', status: 'success', content: '<p>正文</p>', error: null }]));
    const runtime = { generation_started: true, section_words: Object.fromEntries(AI_LEAVES.map((id) => [id, 100])) };
    fake.state = baseState({ contentGenerationSections: sections, contentGenerationRuntime: runtime });
    const desktopRun = await runDesktop(fake.state, null);
    expect(desktopRun.payload).toBeNull();
    const { agent, record } = fakeAgent();
    const server = await runServer(agent);
    expect(server.error).toBeNull();
    expect(record.opened).toEqual([]);
    expect(fake.saved).toEqual([]);
    expect(fake.conversionCalls).toEqual([]);
    expect(server.logs.at(-1)).toBe('本次没有待生成的 AI 小节。');
    expect(desktopRun.logs.slice(0, server.logs.length)).toEqual(server.logs);
  });

  it('目录变更后新增的小节：只编排待生成小节，固定 3000 字（增量提示词），其他小节的字数记录与待生成清单保留', async () => {
    const sections = Object.fromEntries(AI_LEAVES.map((id) => [id, { id, title: 't', status: 'success', content: '<p>正文</p>', error: null }]));
    const runtime = {
      generation_started: true,
      // LEAF(4) 没有字数记录、但不在待生成清单中：本次不处理。
      section_words: Object.fromEntries(AI_LEAVES.slice(0, 3).map((id) => [id, 100])),
      pending_item_ids: [LEAF(5), LEAF(6)],
      direct_generation_item_ids: [LEAF(6)],
    };
    fake.state = baseState({ contentGenerationSections: sections, contentGenerationRuntime: runtime });
    const { record } = await compare(planningOutput([LEAF(5), LEAF(6)], () => ({ target_words: 7 })));
    expect(record.stages[0]!.prompt).toContain('本次为目录变更后的新增小节编排，每节 target_words 固定填 3000');
    expect([LEAF(5), LEAF(6)].map((id) => fake.saved[0]!.input.plans[id].plan.target_words)).toEqual([3000, 3000]);
    expect(fake.saved[0]!.input.runtime).toMatchObject({ pending_item_ids: [LEAF(5), LEAF(6)], direct_generation_item_ids: [LEAF(6)] });
    // 正文阶段已开始：查找可以续用的正文会话（这里没有，开新会话）。
    expect(fake.continuationQueries).toBe(1);
  });

  it('全文重新生成：全部小节重新编排，不复用编排，丢弃正文的会话，运行进度不沿用之前的', async () => {
    const sections = Object.fromEntries(AI_LEAVES.map((id) => [id, { id, title: 't', status: 'success', content: '<p>正文</p>', error: null }]));
    const plans = Object.fromEntries(
      AI_LEAVES.map((id) => [id, { plan_version: 6, plan: { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } }, table_requirement: 'light' }]),
    );
    const runtime = { generation_started: true, section_words: { [LEAF(1)]: 100 }, pending_item_ids: [LEAF(2)] };
    fake.state = baseState({ contentGenerationSections: sections, contentGenerationPlans: plans, contentGenerationRuntime: runtime });
    await compare(planningOutput(AI_LEAVES), { regenerate: true });
    expect(fake.discarded).toEqual([{ projectId: 'project-1', kinds: ['technical-plan-content-generation'] }]);
    expect(fake.continuationQueries).toBe(0);
    expect(fake.saved[0]!.input.runtime).toMatchObject({ section_words: {}, pending_item_ids: [] });
  });

  it('开始时的检查：文案与桌面版相同', async () => {
    const leafOnly = [{ id: ROOT_A, number: '1', title: '总体', description: '', children: [{ id: LEAF(1), number: '1.1', title: '资质', description: '', content_mode: 'manual-fill' }] }];
    const cases: [Record<string, unknown>, string, string][] = [
      [{ outlineWordControlSnapshot: null }, 'TECHNICAL_PLAN_WORD_CONTROL_REQUIRED', '当前目录没有字数控制生效快照，请重新生成目录'],
      [{ outlineData: null }, 'TECHNICAL_PLAN_OUTLINE_REQUIRED', '请先生成目录，再生成正文'],
      [{ globalFacts: [{ id: 'g', title: '空', content: '  ' }] }, 'TECHNICAL_PLAN_GLOBAL_FACTS_REQUIRED', '请先完成全局事实设定，再生成正文'],
      [{ originalPlanFile: { status: 'error', markdownArtifactId: null } }, 'TECHNICAL_PLAN_ORIGINAL_PLAN_FAILED', '原方案解析失败，请移除后重新上传'],
      [{ originalPlanFile: { status: 'parsing', markdownArtifactId: null } }, 'TECHNICAL_PLAN_ORIGINAL_PLAN_NOT_READY', '原方案尚未解析完成，请稍后再试'],
      [{ outlineData: { outline: leafOnly } }, 'TECHNICAL_PLAN_CONTENT_SECTIONS_REQUIRED', '当前目录没有标记为“AI生成”的正文小节'],
      // 8.10c1：桌面版在页面上开始前、任务在准备写作材料时检查（文案相同，见 tests/technicalPlan/contentWriting.test.ts）。
      [{ exportTemplateId: null }, 'TECHNICAL_PLAN_TEMPLATE_REQUIRED', '请先在“长嘛样”选择有效的正文模板'],
    ];
    for (const [overrides, code, message] of cases) {
      fake.state = baseState(overrides);
      const { agent, record } = fakeAgent();
      const server = await runServer(agent);
      expect(server.error).toMatchObject({ code, message });
      expect(record.opened).toEqual([]);
      if (code === 'TECHNICAL_PLAN_WORD_CONTROL_REQUIRED' || code === 'TECHNICAL_PLAN_TEMPLATE_REQUIRED' || code.startsWith('TECHNICAL_PLAN_ORIGINAL_PLAN')) continue;
      const desktopRun = await runDesktop(fake.state, null);
      expect(desktopRun.error).toMatchObject({ message });
    }
  });
});

describe('正文生成：续跑、会话与输入变化', () => {
  it('续跑（编排要求已发出）：沿用 checkpoint 中的目标，只发“继续之前的任务”，不重新放入材料与结果文件；原件不可用时重新放入', async () => {
    const checkpoint = { agent: {}, task: { signature: 'sig-1', planningTargetIds: [LEAF(1), LEAF(2)] } };
    const { agent, record } = fakeAgent({ output: planningOutput([LEAF(1), LEAF(2)]), resumed: true, promptedStage: 'content-planning' });
    const server = await runServer(agent, { checkpoint });
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(record.stages[0]!.prompt).toBe('继续之前的任务');
    expect(planningWrites(record)).toEqual([]);
    expect(Object.keys(fake.saved[0]!.input.plans).sort()).toEqual([LEAF(1), LEAF(2)]);
    // 日志不重复开始时的说明。
    expect(server.logs.some((line) => line.startsWith('准备生成正文'))).toBe(false);
    const again = fakeAgent({ output: planningOutput([LEAF(1), LEAF(2)]), resumed: true, unavailable: ['正文编排目录.json'] });
    await runServer(again.agent, { checkpoint });
    expect(planningWrites(again.record).map((item) => item.group)).toEqual(['content-planning-inputs']);
    expect(again.record.stages[0]!.prompt).not.toBe('继续之前的任务');
  });

  it('输入已变化：续跑时失败；写入时签名不符也失败，不写入', async () => {
    const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES), resumed: true });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: { signature: 'sig-0', planningTargetIds: AI_LEAVES } } });
    expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    expect(record.opened).toEqual([]);
    fake.writeSignature = 'sig-2';
    const second = fakeAgent({ output: planningOutput(AI_LEAVES) });
    const result = await runServer(second.agent);
    expect(result.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    expect(fake.saved).toEqual([]);
    expect(second.record.checkpoints.explicit).toEqual([]);
  });

  it('编排已保存后续跑：不再编排，直接进入写作阶段；去表格结束后不打开沙箱、进入 Word 转换；checkpoint 形状不对时失败', async () => {
    const { agent, record } = fakeAgent({ resumed: true });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: { signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: [LEAF(2)] } } });
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['generating']);
    expect(fake.saved).toEqual([]);
    // 本轮目标沿用 checkpoint 中的。
    const decisions = JSON.parse(record.workspace.get('正文编排决策.json')!);
    expect(decisions.targets.map((target: { id: string }) => target.id)).toEqual([LEAF(2)]);
    const writing = { targetIds: [LEAF(2)], planningHandoff: false, localRegeneration: false, generate: { attempts: {}, warmups: 0 }, protection: { active: false }, saved: true };
    const done = fakeAgent({ resumed: true });
    const finished = await runServer(done.agent, {
      checkpoint: {
        agent: {},
        task: { signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: [LEAF(2)], writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: null, saved: true } },
      },
    });
    expect(finished.error).toMatchObject(CONVERSION_REACHED);
    expect(done.record.opened).toEqual([]);
    for (const task of [
      { signature: '' },
      { signature: 'sig-1', planningTargetIds: [1] },
      { planned: true },
      { signature: 'sig-1', targetIds: [1] },
      { signature: 'sig-1', writing: { ...writing, saved: false } },
      { signature: 'sig-1', writing: { ...writing, generate: { attempts: { a: -1 }, warmups: 0 } } },
      { signature: 'sig-1', writing: { ...writing, protection: { active: 'yes' } } },
      // 8.10d5b：配图产物的对应关系、生成次数与参与写作的任务。
      { signature: 'sig-1', writing: { ...writing, images: { assets: { '图片/a.png': '00000000-0000-4000-8000-00000000a001' } } } },
      { signature: 'sig-1', writing: { ...writing, imageGeneration: { attempts: { a: 1 } } } },
      { signature: 'sig-1', writing: { ...writing, jobIds: 'job-1' } },
      { signature: 'sig-1', writing: { ...writing, jobIds: [''] } },
      { signature: 'sig-1', writing: { ...writing, jobIds: Array.from({ length: writingStage.CONTENT_WRITING_JOBS_MAX + 1 }, (_, index) => `job-${index}`) } },
      // 8.10e5a：字数校正的状态（只能在正文入库之后；跳过时随即结束；进入时须有字数校正状态）。
      { signature: 'sig-1', writing: { ...writing, saved: undefined }, wordAdjust: { tool: null, saved: true } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null } },
      { signature: 'sig-1', writing, wordAdjust: { tool: { adjust: null, attempts: {}, warmups: 0 } } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true, extra: 1 } },
      { signature: 'sig-1', writing, wordAdjust: 'skipped' },
      // 8.10f4：一致性审计的状态（只能在字数校正结束之后；结束与入库同时记下；计数不合法）。
      { signature: 'sig-1', writing, wordAdjust: { tool: null }, consistency: AUDITED },
      { signature: 'sig-1', writing, consistency: AUDITED },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, saved: undefined } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, audit: { ...AUDITED.audit, status: 'running' } } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, audit: { ...AUDITED.audit, status: 'done' } } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, audit: null } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, ledger: { checks: { a: -1 }, warmups: 0 } } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, extra: 1 } },
      // 8.10e5b：去表格的状态（只能在一致性审计结束之后；跳过时随即结束；进入时须有去表格状态；已结束时去表格已完成）。
      { signature: 'sig-1', writing, wordAdjust: { tool: null }, tableCleanup: { tool: null, saved: true } },
      { signature: 'sig-1', writing, tableCleanup: { tool: null, saved: true } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, tableCleanup: { tool: null, saved: true } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: { ...AUDITED, audit: { ...AUDITED.audit, status: 'running' }, saved: undefined }, tableCleanup: { tool: null, saved: true } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: null } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: { cleanup: null, attempts: {} } } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: { cleanup: { status: 'running' }, attempts: {} } } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: { cleanup: tableModule.createTableCleanupState(), attempts: {} }, saved: true } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: null, saved: true, extra: 1 } },
      // 8.10g3：Word 转换的状态（只能在去表格结束之后；已转换的小节是不重复的节点 id）。
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, wordConversion: { converted: [] } },
      { signature: 'sig-1', writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: { cleanup: tableModule.createTableCleanupState(), attempts: {} } }, wordConversion: { converted: [] } },
      ...[
        { converted: 'all' },
        { converted: ['1.1'] },
        { converted: [LEAF(2), LEAF(2)] },
        { converted: [], saved: false },
        { converted: [], extra: 1 },
        [],
      ].map((wordConversion) => ({ signature: 'sig-1', planned: true, targetIds: [LEAF(2)], writing, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: null, saved: true }, wordConversion })),
    ]) {
      const broken = await runServer(fakeAgent().agent, { checkpoint: { task } });
      expect(broken.error).toMatchObject({ code: 'TECHNICAL_PLAN_FAILED' });
    }
  });

  it('正文阶段已开始且有可以续用的会话时接着它；没有开始时不查找', async () => {
    const state = { version: 1, session: 's.jsonl', snapshot: 'snap-1' };
    fake.continuable = { jobId: 'job-0', state };
    fake.state = baseState({ contentGenerationRuntime: { generation_started: true } });
    const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES) });
    await runServer(agent);
    expect(record.opened).toEqual([{ continueFrom: state }]);
    fake.state = baseState();
    fake.continuationQueries = 0;
    const second = fakeAgent({ output: planningOutput(AI_LEAVES) });
    await runServer(second.agent);
    expect(fake.continuationQueries).toBe(0);
    expect(second.record.opened).toEqual([{}]);
  });

  it('预置 Schema 与桌面版相同；Agent 给出的已知字段之外的内容不保存，写作重点按上限截短', async () => {
    const desktopRun = await runDesktop(fake.state, planningOutput(AI_LEAVES));
    expect(CONTENT_PLANNING_JSON_SCHEMA).toEqual(desktopRun.payload!.json_validation_schemas['正文编排结果.json']);
    const long = planningOutput(AI_LEAVES, (_id, index) => (index === 0 ? { writing_focus: '长'.repeat(5000) } : {}));
    const { agent } = fakeAgent({ output: long });
    await runServer(agent);
    const plan = fake.saved[0]!.input.plans[LEAF(1)].plan;
    expect(plan.writing_focus).toHaveLength(1000);
    expect(Object.keys(plan).sort()).toEqual(['image_needed', 'image_suitability_score', 'knowledge', 'original_material', 'table', 'target_words', 'writing_focus']);
  });
});

describe('正文生成：失败后重试（8.10b2）', () => {
  const FAILED = '00000000-0000-4000-8000-0000000000f1';
  const SOURCE = { version: 1, session: 's.jsonl', stage: 'content-planning', stageIndex: 0, promptedStage: 'content-planning', snapshot: 'snap-1' };
  const retrySource = (task: Record<string, unknown> = { signature: 'sig-1', planningTargetIds: AI_LEAVES }, regenerate = false) => ({
    jobId: FAILED,
    regenerate,
    state: structuredClone(SOURCE),
    task,
  });

  it('基础编排失败后重试：接着失败任务的会话（保留阶段），沿用它的编排目标，重新放入材料、保留结果文件的草稿，只发“继续之前的任务”；与桌面版 continuingPlanning 相同', async () => {
    const output = planningOutput(AI_LEAVES);
    const desktopRun = await runDesktop(fake.state, output, { retryFailedSections: true }, { phase: 'content-planning', prompted_stage: 'content-planning' });
    expect(desktopRun.reachedGeneration).toBe(true);
    fake.retry = retrySource();
    const { agent, record } = fakeAgent({ output, promptedStage: 'content-planning' });
    const server = await runServer(agent, { retryOf: FAILED });
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(record.opened).toEqual([{ continueFrom: SOURCE, retainStages: true }]);
    const request = desktopRun.payload!;
    // 材料重新放入；结果文件不预置（保留草稿），与桌面版相同。
    expect(request.files.some((file: { path: string }) => file.path === '正文编排结果.json')).toBe(false);
    expect(planningWrites(record)).toHaveLength(1);
    expect(record.written[0]).toMatchObject({ group: 'content-planning-inputs', options: { replace: true } });
    expect(record.written[0]!.files).toEqual(request.files);
    expect(planningReleases(record)).toEqual([]);
    expect(request.prompt).toBe('继续之前的任务');
    expect(record.stages[0]!.prompt).toBe('继续之前的任务');
    expect(fake.saved[0]!.input.plans).toEqual(withoutTimes(desktopRun.plans));
    const logs = planningLogs(server.logs);
    expect(desktopRun.logs.slice(0, logs.length)).toEqual(logs);
    expect(server.logs.slice(0, 3)).toEqual(['准备生成正文，共 6 个小节。', '开始重试 6 个失败或未完成正文小节。', '文本模型并发上限：10。']);
    // 不丢弃会话，也不按“正文阶段已开始”另找会话。
    expect(fake.discarded).toEqual([]);
    expect(fake.continuationQueries).toBe(0);
    expect(record.checkpoints.after).toEqual({ signature: 'sig-1', planningTargetIds: AI_LEAVES });
  });

  it('沿用失败任务的编排目标与 regenerate（全文重新生成的重试不丢弃会话）；要求还没有发出时发完整的编排要求', async () => {
    fake.retry = retrySource({ signature: 'sig-1', planningTargetIds: [LEAF(2), LEAF(3)] }, true);
    const { agent, record } = fakeAgent({ output: planningOutput([LEAF(2), LEAF(3)]) });
    const server = await runServer(agent, { retryOf: FAILED, regenerate: true });
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(fake.discarded).toEqual([]);
    expect(Object.keys(fake.saved[0]!.input.plans).sort()).toEqual([LEAF(2), LEAF(3)]);
    expect(JSON.parse(record.written[0]!.files.find((file) => file.path === '正文编排目标.json')!.content)).toEqual({ target_ids: [LEAF(2), LEAF(3)] });
    expect(record.stages[0]!.prompt).not.toBe('继续之前的任务');
    // regenerate 与失败任务不同：不可重试。
    fake.saved = [];
    const mismatch = await runServer(fakeAgent().agent, { retryOf: FAILED, regenerate: false });
    expect(mismatch.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' });
  });

  it('执行时再核对：没有可以重试的任务、不是要重试的那个、编排已保存、checkpoint 不可用、输入已变化时失败，不打开沙箱', async () => {
    const cases: [unknown, Record<string, unknown>][] = [
      [null, { code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' }],
      [{ ...retrySource(), jobId: '00000000-0000-4000-8000-0000000000f2' }, { code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' }],
      [retrySource({ signature: 'sig-1', planningTargetIds: AI_LEAVES, planned: true }), { code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' }],
      [retrySource({ signature: 'sig-1' }), { code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' }],
      [retrySource({ signature: 'sig-1', planningTargetIds: [1] }), { code: 'TECHNICAL_PLAN_FAILED' }],
      [retrySource({ signature: 'sig-0', planningTargetIds: AI_LEAVES }), { code: 'TECHNICAL_PLAN_INPUT_CHANGED' }],
    ];
    for (const [source, error] of cases) {
      fake.retry = source;
      const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES) });
      const server = await runServer(agent, { retryOf: FAILED });
      expect(server.error).toMatchObject(error);
      expect(record.opened).toEqual([]);
    }
    expect(fake.saved).toEqual([]);
  });

  it('重试任务暂停后续跑：用自己的 checkpoint，不再查找失败任务的会话', async () => {
    fake.retry = retrySource();
    const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES), resumed: true, promptedStage: 'content-planning' });
    const server = await runServer(agent, { retryOf: FAILED, checkpoint: { agent: {}, task: { signature: 'sig-1', planningTargetIds: AI_LEAVES } } });
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(fake.retryQueries).toBe(0);
    expect(record.opened).toEqual([{}]);
    expect(planningWrites(record)).toEqual([]);
    expect(record.stages[0]!.prompt).toBe('继续之前的任务');
  });

  it('参数：retryOf 须是 uuid', () => {
    expect(job.parseParams({ regenerate: false, retryOf: FAILED })).toEqual({ regenerate: false, retryOf: FAILED });
    for (const retryOf of ['', 'job-1', 1, null]) expect(() => job.parseParams({ regenerate: false, retryOf })).toThrow(TypeError);
  });
});

describe('正文写作阶段（8.10c3c1）', () => {
  const { contentSectionFile, buildContentWritingFiles, buildContentRunSummary, createContentWritingPrompt, CONTENT_WRITING_INPUT_FILES } = writingModule;
  const sectionHtml = (n: number) => `<!-- app:block -->\n<p id="s_p001">第 ${n} 节说明施工组织安排与责任分工。</p>`;
  const manifest = (ids: readonly string[]) => JSON.stringify({ sections: ids.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
  const writtenFiles = (ids: readonly string[], overrides: Record<string, string> = {}) => ({
    '正文生成结果.json': manifest(ids),
    ...Object.fromEntries(ids.map((id, index) => [contentSectionFile(id), sectionHtml(index + 1)])),
    ...overrides,
  });
  const writingStageOf = (record: FakeRun) => record.stages.find((stage) => stage.stage === 'generating')!;
  const INITIAL_WRITING = { generate: { attempts: {}, warmups: 0 }, protection: { active: false }, images: { assets: {} }, imageGeneration: { attempts: {} }, jobIds: ['job-1'] };
  /** 8.10d5b 之前的检查点没有配图产物的三项：续跑时按空的补上，本任务加入参与写作的任务。 */
  const IMAGE_DEFAULTS = { images: { assets: {} }, imageGeneration: { attempts: {} }, jobIds: ['job-1'] };
  /** 各节按 sectionHtml 写出时的图片保护记录文件（8.10d4）。 */
  const imageRecordFile = (ids: readonly string[], html: (index: number) => string = (index) => sectionHtml(index + 1)) =>
    imageProtectionModule
      .serializeContentImageRecords(imageProtectionModule.captureContentImageRecords(new Map(ids.map((id, index) => [contentSectionFile(id), html(index)]))))!
      .toString('utf8');

  it('编排交接：材料按已保存的编排与生成配置（含配图要求）由服务端生成并登记保护，提示词带编排交接，八个长时工具、版式优化、Schema、运行进度与检查点', async () => {
    const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES) });
    const server = await runServer(agent);
    expect(server.error).toMatchObject(WRITING_REACHED);
    const expected = buildContentWritingFiles({
      outline: fake.state.outlineData.outline,
      targets: AI_LEAVES.map((id) => ({ item: { id } })) as never,
      plans: fake.state.contentGenerationPlans,
      sectionStates: {},
      checkTotalWords: true,
      original: null,
      projectOverview: '目录中的项目概述',
      globalFacts: fake.state.globalFacts,
      globalFactsMode: 'fabricate',
      wordControl: { minimumWords: 30000, maximumWords: 50000, sectionWords: 3000 },
      generationOptions: OPTIONS as never,
      requirement: '',
      template: TEMPLATE,
      documentIds: ['doc-1'],
      knowledgeDocuments: KNOWLEDGE_DOCUMENTS,
    });
    const inputs = record.written.find((item) => item.group === 'content-writing-inputs')!;
    expect(inputs.options).toMatchObject({ replace: true });
    expect(inputs.files).toEqual(expected);
    const decisions = JSON.parse(inputs.files.find((file) => file.path === CONTENT_WRITING_INPUT_FILES.decisions)!.content);
    // 8.10d5c：配图要求按生成配置给出（不再按无图）。
    expect(decisions.image_layout_quota.total_groups).toBe(3);
    expect(decisions.image_requirements.startsWith('配图：')).toBe(true);
    expect(decisions.targets.filter((target: any) => target.content_plan.image_needed).length).toBe(3);
    // 工作区中没有其他小节：保护分组为空，本轮目标解除登记。
    expect(record.written.find((item) => item.group === 'content-sections')!.files).toEqual([]);
    expect(record.released.find((item) => item.group === 'content-sections')!.paths).toEqual(AI_LEAVES.map(contentSectionFile));
    const stage = writingStageOf(record);
    expect(stage.stageIndex).toBe(1);
    expect(stage.prompt).toBe(
      createContentWritingPrompt({
        resuming: false,
        hasKnowledgeBase: true,
        hasOriginalPlan: false,
        runSummary: buildContentRunSummary(JSON.stringify(decisions)),
        planningHandoff: true,
        localRegeneration: false,
      }),
    );
    expect(stage.tools).toEqual(writingStage.CONTENT_WRITING_TOOLS);
    expect(stage.tools).toEqual(expect.arrayContaining(['list-section-images', 'generate-section-images', 'render-html-image', 'render-mermaid-image', 'apply-section-images']));
    expect(Object.keys(stage.longTools!).sort()).toEqual([
      'apply-section-images',
      'check-word-count',
      'fix-submission-issues',
      'generate-section-images',
      'generate-sections',
      'list-section-images',
      'render-html-image',
      'render-mermaid-image',
    ]);
    // 每个长时工具都是本阶段开放的工具。
    expect(Object.keys(stage.longTools!).every((name) => stage.tools.includes(name as never))).toBe(true);
    expect(stage.htmlImageOptimization).toBe(false);
    expect(Object.keys(stage.jsonSchemas!)).toEqual(['正文生成结果.json', ...Object.keys(writingModule.contentTaskFileSchemas())]);
    expect(stage.outputFile).toBe('正文生成结果.json');
    expect(stage.maxExecutionRetries).toBe(1);
    expect(await stage.retryPrompt!({ reason: 'x', attempt: 1, maxRetries: 1 })).toBe('继续之前的任务');
    expect(fake.runtimes).toHaveLength(1);
    expect(fake.runtimes[0]).toMatchObject({ phase: 'generating', completed_stages: ['planning'], generation_started: true });
    expect(record.checkpoints.explicit[1]).toEqual({
      task: {
        signature: 'sig-1',
        planningTargetIds: AI_LEAVES,
        planned: true,
        targetIds: AI_LEAVES,
        writing: { targetIds: AI_LEAVES, planningHandoff: true, localRegeneration: false, ...INITIAL_WRITING },
      },
      progress: 15,
    });
    expect(server.logs).toContain('正文 Agent 开始写作，本次处理 6 个小节。');
    expect(server.logs.some((line) => line.includes('配图功能尚未开放'))).toBe(false);
    expect(record.removed).toEqual([]);
    // 无图设置时配图要求为无图；“HTML 配图版式优化”开启时写进入口的请求。
    fake.state = baseState({ contentGenerationOptions: { ...OPTIONS, imageQuantity: 0, htmlImageOptimization: true } });
    const second = fakeAgent({ output: planningOutput(AI_LEAVES) });
    await runServer(second.agent);
    const secondInputs = second.record.written.find((item) => item.group === 'content-writing-inputs')!;
    expect(JSON.parse(secondInputs.files.find((file) => file.path === CONTENT_WRITING_INPUT_FILES.decisions)!.content).image_requirements.startsWith('无图')).toBe(true);
    expect(writingStageOf(second.record).htmlImageOptimization).toBe(true);
  });

  it('提交通过：以提交校验读到的内容逐节入库（带签名），运行进度写入各节字数；未开启字数修复时跳过字数校正，之后进入 Word 转换', async () => {
    // warning 级的清洗（链接、样式）不拦截，入库时由 Store 去掉。
    const linked = '<!-- app:block -->\n<p id="s_p001" style="color:red">说明<a href="https://example.com">施工组织</a>安排。</p>';
    const files = writtenFiles(AI_LEAVES, { [contentSectionFile(LEAF(3))]: linked });
    const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES), writing: 'validate', writingFiles: files });
    const server = await runServer(agent);
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.reports.at(-1)!.issues).toEqual([]);
    // 写作入库一次；之后的一致性审计（8.10f4）整体重新入库一次。
    expect(fake.writingSaved).toHaveLength(2);
    const saved = fake.writingSaved[0]!;
    expect(saved.signature).toBe('sig-1');
    expect(saved.input.bodies).toEqual(AI_LEAVES.map((id) => ({ nodeId: id, html: files[contentSectionFile(id) as keyof typeof files] })));
    const words = (record.reports.at(-1)!.value as { sections: { section_id: string; words: number }[] }).sections;
    expect(saved.input.runtime.section_words).toEqual(Object.fromEntries(words.map((section) => [section.section_id, section.words])));
    expect(saved.input.runtime).toMatchObject({ phase: 'generating', completed_stages: ['planning'] });
    const total = words.reduce((sum, section) => sum + section.words, 0);
    const written = server.logs.indexOf(`正文写作完成，6 个小节的正文已保存，共 ${total} 字。`);
    expect(written).toBeGreaterThan(0);
    // 8.10e5a：未开启字数修复，不进入字数校正（日志与桌面版相同），本阶段随即结束；不再打开字数校正阶段、不再入库。
    expect(server.logs[written + 1]).toMatch(new RegExp(`^首次正文生成：本轮目标 \\d+ 字，实际 ${total} 字；未开启字数修复，进入一致性审计。$`));
    expect(record.checkpoints.explicit.find((item) => item.progress === 85)).toMatchObject({ task: { writing: { saved: true } } });
    expect(record.checkpoints.explicit.find((item) => item.progress === 86)).toMatchObject({ task: { writing: { saved: true }, wordAdjust: { tool: null, saved: true } } });
    // 8.10f4：之后进入一致性审计；8.10e5b：表格需求不是“不要”，不进入去表格（与桌面版 finishConsistency 相同），本阶段随即结束。
    expect(record.checkpoints.explicit.at(-1)).toMatchObject({ task: { wordAdjust: { tool: null, saved: true }, consistency: { saved: true }, tableCleanup: { tool: null, saved: true } }, progress: 90 });
    expect(record.stages.map((stage) => stage.stage)).toEqual(['content-planning', 'generating', 'auditing']);
    // 8.10d5b：作废的范围是本任务记下的配图产物（这里没有）与参与写作的任务创建的图片；作废了配图时写一条日志。
    expect(saved.input.images).toEqual({ artifactIds: [], jobIds: ['job-1'] });
    fake.supersededImages = 2;
    const again = await runServer(fakeAgent({ output: planningOutput(AI_LEAVES), writing: 'validate', writingFiles: files }).agent);
    const againWritten = again.logs.indexOf(`正文写作完成，6 个小节的正文已保存，共 ${total} 字。`);
    expect(again.logs[againWritten + 1]).toBe('本次生成、未被正文引用的 2 张配图已作废。');
  });

  it('配图产物（8.10d5b）：正文引用的工作区图片不是配图工具写入的为阻塞问题（不交给修复子任务）；对应关系中有的不报', async () => {
    const IMAGE = `图片/${'2'.repeat(8)}-2222-4222-8222-${'2'.repeat(12)}.png`;
    const withImage = `<!-- app:block -->\n<p id="s_p001">正文</p>\n<!-- app:block -->\n<figure id="s_f001" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="系统架构" data-app-asset-ref="${IMAGE}"><figcaption>图 1</figcaption></figure>`;
    const writingFiles = { ...writtenFiles([LEAF(1), LEAF(2)], { [contentSectionFile(LEAF(2))]: withImage }), [IMAGE]: 'png' };
    const writing = { targetIds: [LEAF(1), LEAF(2)], planningHandoff: true, localRegeneration: false, generate: { attempts: {}, warmups: 0 }, protection: { active: false } };
    const checkpoint = (images: Record<string, string>) => ({
      agent: {},
      task: { signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: [LEAF(1), LEAF(2)], writing: { ...writing, images: { assets: images } } },
    });
    const unbound = fakeAgent({ resumed: true, promptedStage: 'generating', writing: 'validate', writingFiles });
    expect((await runServer(unbound.agent, { checkpoint: checkpoint({}) })).error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
    const issues = unbound.record.reports.at(-1)!.issues;
    const listed = JSON.parse(unbound.record.files.find((file) => file.path === '程序清单/提交校验问题.json')!.content).issues;
    const notGenerated = listed.filter((issue: { type: string }) => issue.type === 'image-ref');
    expect(notGenerated).toEqual([
      expect.objectContaining({ section_id: LEAF(2), severity: 'blocking', fixable: false, message: `${CONTENT_IMAGE_NOT_GENERATED_MESSAGE}：${IMAGE}` }),
    ]);
    expect(issues.some((issue) => issue.message.includes('无图'))).toBe(false);
    const bound = fakeAgent({ resumed: true, promptedStage: 'generating', writing: 'validate', writingFiles });
    // 对应关系中有的不报，配图开放后（8.10d5c）带图的小节可以入库，引用换成产物 id。
    expect((await runServer(bound.agent, { checkpoint: checkpoint({ [IMAGE]: '00000000-0000-4000-8000-00000000a002' }) })).error).toMatchObject(CONVERSION_REACHED);
    expect(bound.record.reports.at(-1)!.issues).toEqual([]);
    expect(fake.writingSaved).toHaveLength(2);
    expect(fake.writingSaved[0]!.input.bodies[1].html).toContain('data-app-asset-ref="00000000-0000-4000-8000-00000000a002"');
    expect(fake.writingSaved[0]!.input.images.artifactIds).toEqual(['00000000-0000-4000-8000-00000000a002']);
  });

  it('提交不通过：修复说明按完整问题清单给出，小节问题写进 程序清单/提交校验问题.json；不入库', async () => {
    const withImage = '<!-- app:block -->\n<p id="s_p001">正文</p>\n<!-- app:block -->\n<figure id="s_f001"><img alt="系统架构"></figure>';
    const { agent, record } = fakeAgent({
      output: planningOutput(AI_LEAVES),
      writing: 'validate',
      writingFiles: writtenFiles(AI_LEAVES, { [contentSectionFile(LEAF(2))]: withImage }),
    });
    const server = await runServer(agent);
    expect(server.error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
    const messages = record.reports.at(-1)!.issues.map((issue) => issue.message);
    expect(messages.some((message) => message.includes('无图'))).toBe(false);
    expect(messages).toContain('图片尚未生成或未填写 data-app-asset-ref：系统架构');
    const issuesFile = record.files.find((file) => file.path === '程序清单/提交校验问题.json')!;
    const listed = JSON.parse(issuesFile.content).issues;
    expect(listed.every((issue: { section_id: string }) => issue.section_id === LEAF(2))).toBe(true);
    expect(listed.map((issue: { message: string }) => issue.message)).toEqual(expect.arrayContaining(['图片尚未生成或未填写 data-app-asset-ref：系统架构']));
    expect(record.repairs[0]).toContain('完整小节问题见 程序清单/提交校验问题.json');
    expect(fake.writingSaved).toEqual([]);
  });

  it('续跑（写作要求已发出）：只发“继续之前的任务”，不重新准备；generate-sections 的计数与图片保护沿用 checkpoint；原件不可用时重新放入材料', async () => {
    const writing = { targetIds: [LEAF(1), LEAF(2)], planningHandoff: true, localRegeneration: false, generate: { attempts: { [LEAF(1)]: 2 }, warmups: 1 }, protection: { active: true } };
    const checkpoint = { agent: {}, task: { signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: [LEAF(1), LEAF(2)], writing } };
    // 图片保护的记录（8.10d4）：登记的原件可用时直接使用，不重新登记。
    const originals = { [imageProtectionModule.CONTENT_IMAGE_RECORD_FILE]: imageRecordFile([LEAF(1), LEAF(2)]) };
    const { agent, record } = fakeAgent({ resumed: true, promptedStage: 'generating', writing: 'validate', writingFiles: writtenFiles([LEAF(1)]), originals });
    const server = await runServer(agent, { checkpoint });
    expect(server.error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
    const stage = writingStageOf(record);
    expect(stage.prompt).toBe('继续之前的任务');
    expect(record.written).toEqual([]);
    expect(fake.runtimes).toEqual([]);
    expect(record.checkpoints.explicit).toEqual([]);
    expect((record.checkpoints.after as any).writing).toEqual({ ...writing, ...IMAGE_DEFAULTS });
    // 保护已进入：修复说明不再建议重新生成。
    expect(record.repairs[0]).not.toContain('regenerate');
    expect(server.logs.some((line) => line.startsWith('正文 Agent 开始写作'))).toBe(false);
    const again = fakeAgent({ resumed: true, promptedStage: 'generating', unavailable: ['正文编排决策.json'], originals });
    await runServer(again.agent, { checkpoint });
    expect(again.record.written.map((item) => item.group)).toEqual(['content-writing-inputs']);
    // 写作要求还没有发出：按记下的交接方式发完整的要求。
    const fresh = fakeAgent({ resumed: true, originals });
    await runServer(fresh.agent, { checkpoint });
    expect(writingStageOf(fresh.record).prompt).toContain('基础编排已由程序处理并保存');
  });

  describe('图片保护的图片块（8.10d4）', () => {
    const FIGURE = '<!-- app:block -->\n<figure id="s_f001" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图" data-app-asset-ref="图片/a.png"><figcaption>图 1</figcaption></figure>';
    const writing = { targetIds: [LEAF(1), LEAF(2)], planningHandoff: true, localRegeneration: false, generate: { attempts: {}, warmups: 0 }, protection: { active: true } };
    const checkpoint = { agent: {}, task: { signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: [LEAF(1), LEAF(2)], writing } };
    const recordWrites = (record: FakeRun) => record.written.filter((item) => item.group === writingStage.CONTENT_IMAGE_RECORD_GROUP);

    it('保护开始后提交校验比对图片块：与记录不同的小节为阻塞问题，问题清单附原始图片块', async () => {
      // 保护开始时第 1 节有一张图，之后被删掉。
      const originals = { [imageProtectionModule.CONTENT_IMAGE_RECORD_FILE]: imageRecordFile([LEAF(1), LEAF(2)], (index) => (index === 0 ? `${sectionHtml(1)}\n${FIGURE}` : sectionHtml(2))) };
      const { agent, record } = fakeAgent({ resumed: true, promptedStage: 'generating', writing: 'validate', writingFiles: writtenFiles([LEAF(1), LEAF(2)]), originals });
      const server = await runServer(agent, { checkpoint });
      expect(server.error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
      expect(recordWrites(record)).toEqual([]);
      expect(record.reports[0]!.issues.map((issue) => issue.message)).toEqual([(await import('../../src/technicalPlan/contentSubmission.ts')).CONTENT_IMAGE_BLOCK_MESSAGE]);
      const listed = JSON.parse(record.files.find((file) => file.path === '程序清单/提交校验问题.json')!.content).issues;
      expect(listed).toEqual([expect.objectContaining({ section_id: LEAF(1), type: 'image-block', original_image_blocks: imageProtectionModule.imageBlocks(FIGURE) })]);
    });

    it('续跑后记录的原件不可用：按当前文件补建并重新登记，之后按补建的记录比对', async () => {
      const files = writtenFiles([LEAF(1), LEAF(2)]);
      const { agent, record } = fakeAgent({ resumed: true, promptedStage: 'generating', files, writing: 'validate', writingFiles: files });
      await runServer(agent, { checkpoint });
      expect(recordWrites(record)).toEqual([
        { group: writingStage.CONTENT_IMAGE_RECORD_GROUP, files: [{ path: imageProtectionModule.CONTENT_IMAGE_RECORD_FILE, content: imageRecordFile([LEAF(1), LEAF(2)]) }], options: expect.objectContaining({ replace: true }) },
      ]);
      expect(record.reports[0]!.issues).toEqual([]);
    });

    it('未进入保护时不读取、不登记记录，提交校验不比对图片块', async () => {
      const inactive = { ...checkpoint, task: { ...checkpoint.task, writing: { ...writing, protection: { active: false } } } };
      const { agent, record } = fakeAgent({ resumed: true, promptedStage: 'generating', writing: 'validate', haltAtProgress: 85, writingFiles: writtenFiles([LEAF(1), LEAF(2)]) });
      await runServer(agent, { checkpoint: inactive });
      expect(recordWrites(record)).toEqual([]);
      expect(record.reports[0]!.issues).toEqual([]);
    });

    it('check-word-count 进入保护时把记录写进工作区并登记为受保护文件；保护状态随检查点保存', async () => {
      const inactive = { ...checkpoint, task: { ...checkpoint.task, writing: { ...writing, protection: { active: false } } } };
      const files = writtenFiles([LEAF(1), LEAF(2)]);
      const { agent, record } = fakeAgent({ resumed: true, promptedStage: 'generating', files, writing: 'validate', haltAtProgress: 85, writingFiles: files });
      await runServer(agent, { checkpoint: inactive });
      const stage = writingStageOf(record);
      await stage.longTools!['check-word-count']!({ requestId: 'r', args: {}, signal: new AbortController().signal });
      expect(recordWrites(record)).toEqual([
        { group: writingStage.CONTENT_IMAGE_RECORD_GROUP, files: [{ path: imageProtectionModule.CONTENT_IMAGE_RECORD_FILE, content: imageRecordFile([LEAF(1), LEAF(2)]) }], options: expect.objectContaining({ replace: true }) },
      ]);
      expect((stage.checkpointAfterPrompt!() as any).writing.protection).toEqual({ active: true });
      // 新一轮清空任务文件时一并删除上一轮的记录。
      expect(writingStage.CONTENT_TASK_ARTIFACT_FILES).toContain(imageProtectionModule.CONTENT_IMAGE_RECORD_FILE);
    });
  });

  it('接着上一次正文生成的会话、编排全部复用：局部生成（清空任务文件与程序清单，已有的其他小节登记为受保护文件），提示词带局部生成的前缀', async () => {
    const done = AI_LEAVES.slice(0, 4);
    const sections = Object.fromEntries(done.map((id) => [id, { id, title: 't', status: 'success', content: '', error: null }]));
    const plan = { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
    const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'light' }]));
    const runtime = { generation_started: true, section_words: Object.fromEntries(done.map((id) => [id, 100])), pending_item_ids: [LEAF(5), LEAF(6)] };
    fake.state = baseState({ contentGenerationSections: sections, contentGenerationPlans: plans, contentGenerationRuntime: runtime });
    fake.continuable = { jobId: 'job-0', state: { version: 1, session: 's.jsonl', snapshot: 'snap-1' } };
    const existing = sectionHtml(1);
    const { agent, record } = fakeAgent({ files: { [contentSectionFile(LEAF(1))]: existing, '任务/正文生成.json': '{}' } });
    const server = await runServer(agent);
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['generating']);
    expect(record.removed).toEqual([writingStage.CONTENT_TASK_ARTIFACT_FILES]);
    expect(record.workspace.has('任务/正文生成.json')).toBe(false);
    expect(record.written.find((item) => item.group === 'content-sections')!.files).toEqual([{ path: contentSectionFile(LEAF(1)), content: existing }]);
    expect(record.released.find((item) => item.group === 'content-sections')!.paths).toEqual([LEAF(5), LEAF(6)].map(contentSectionFile));
    const stage = writingStageOf(record);
    expect(stage.prompt.startsWith('本次为目录变更后的局部生成任务')).toBe(true);
    expect(stage.prompt).not.toContain('基础编排已由程序处理并保存');
    expect((record.checkpoints.explicit[1]!.task as any).writing).toMatchObject({ targetIds: [LEAF(5), LEAF(6)], planningHandoff: false, localRegeneration: true });
  });

  describe('从已保存的正文恢复配图的对应关系（8.10d5c，#141 用户决定 2）', () => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    const sha = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
    const OLD = `图片/${'a'.repeat(8)}-aaaa-4aaa-8aaa-${'a'.repeat(12)}.png`;
    const CHANGED = `图片/${'b'.repeat(8)}-bbbb-4bbb-8bbb-${'b'.repeat(12)}.png`;
    const OLD_ARTIFACT = '00000000-0000-4000-8000-0000000000a1';
    const CHANGED_ARTIFACT = '00000000-0000-4000-8000-0000000000b1';
    const figure = (path: string, index: number) =>
      `<!-- app:block -->\n<figure id="s_f00${index}" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">现场</template><img alt="现场${index}" data-app-asset-ref="${path}"><figcaption>图 ${index}</figcaption></figure>`;
    const withImages = (...paths: string[]) => `<!-- app:block -->\n<p id="s_p001">第 5 节说明施工组织安排与责任分工。</p>\n${paths.map((path, index) => figure(path, index + 1)).join('\n')}`;

    /** 目录变更后的局部生成：LEAF(1)～LEAF(4) 已入库，本轮目标 LEAF(5)、LEAF(6)；LEAF(5) 的正文是上一次任务写入、已随正文入库的。 */
    function localRegeneration(targetHtml: string, workspaceImages: Record<string, string>) {
      const done = [LEAF(1), LEAF(2), LEAF(3), LEAF(4)];
      const sections = Object.fromEntries(done.map((id) => [id, { id, title: 't', status: 'success', content: '', error: null }]));
      const plan = { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
      const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'light' }]));
      const runtime = { generation_started: true, section_words: Object.fromEntries(done.map((id) => [id, 100])), pending_item_ids: [LEAF(5), LEAF(6)] };
      fake.state = baseState({ contentGenerationSections: sections, contentGenerationPlans: plans, contentGenerationRuntime: runtime });
      fake.continuable = { jobId: 'job-0', state: { version: 1, session: 's.jsonl', snapshot: 'snap-1' } };
      const files = { [contentSectionFile(LEAF(5))]: targetHtml, ...workspaceImages };
      return fakeAgent({ files, writing: 'validate', writingFiles: { ...writtenFiles([LEAF(5), LEAF(6)]), [contentSectionFile(LEAF(5))]: targetHtml } });
    }

    it('内容与已入库的配图相同的恢复到对应关系：提交校验通过、入库换回同一个产物 id，generate-section-images 跳过该图、不调用模型', async () => {
      fake.savedImages = [{ artifactId: OLD_ARTIFACT, sha256: sha('old-png'), size: Buffer.byteLength('old-png') }];
      const chat = vi.fn();
      const generateImages = vi.fn();
      const { agent, record } = localRegeneration(withImages(OLD), { [OLD]: 'old-png' });
      const server = await runServer(agent, { ai: { chat, generateImages } });
      expect(server.error).toMatchObject(CONVERSION_REACHED);
      expect(server.logs).toContain('已从保存的正文中恢复 1 张配图，未改动的配图直接复用，不再重新生成。');
      // 首次进入写作的检查点已带上恢复的对应关系（续跑与失败后重试沿用）。
      expect((record.checkpoints.explicit[1]!.task as any).writing.images).toEqual({ assets: { [OLD]: OLD_ARTIFACT } });
      expect(record.reports.at(-1)!.issues).toEqual([]);
      const saved = fake.writingSaved[0]!.input;
      expect(saved.bodies[0].html).toContain(`data-app-asset-ref="${OLD_ARTIFACT}"`);
      expect(saved.bodies[0].html).not.toContain(OLD);
      expect(saved.images.artifactIds).toEqual([OLD_ARTIFACT]);
      // 再次提交生成该图：已有有效图片，跳过；不调用生图或文本模型（不重复收费）。
      record.workspace.set('任务/配图生成.json', JSON.stringify({ images: [{ image_id: `${LEAF(5)}/s_f001`, kind: 'ai', prompt: '现场', size: '1536x1024', style: 'realistic_photo' }] }));
      const result = await writingStageOf(record).longTools!['generate-section-images']!({ requestId: 'r1', args: {}, signal: new AbortController().signal });
      expect(result).toMatchObject({ total: 1, applied: 0, skipped: 1 });
      expect(generateImages).not.toHaveBeenCalled();
      expect(chat).not.toHaveBeenCalled();
      expect((writingStageOf(record).checkpointAfterPrompt!() as any).writing.imageGeneration).toEqual({ attempts: {} });
    });

    it('内容被改动的不恢复（仍要求重新生成）；对照：没有已入库的配图时同一张图按阻塞问题交回 Agent', async () => {
      fake.savedImages = [
        { artifactId: OLD_ARTIFACT, sha256: sha('old-png'), size: Buffer.byteLength('old-png') },
        { artifactId: CHANGED_ARTIFACT, sha256: sha('original-png'), size: Buffer.byteLength('original-png') },
      ];
      const changed = localRegeneration(withImages(OLD, CHANGED), { [OLD]: 'old-png', [CHANGED]: 'tampered-png' });
      expect((await runServer(changed.agent)).error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
      expect((changed.record.checkpoints.explicit[1]!.task as any).writing.images).toEqual({ assets: { [OLD]: OLD_ARTIFACT } });
      const listed = JSON.parse(changed.record.files.find((file) => file.path === '程序清单/提交校验问题.json')!.content).issues;
      expect(listed.filter((issue: { type: string }) => issue.type === 'image-ref').map((issue: { message: string }) => issue.message)).toEqual([`${CONTENT_IMAGE_NOT_GENERATED_MESSAGE}：${CHANGED}`]);
      expect(fake.writingSaved).toEqual([]);

      // 对照：没有已入库的配图时不恢复，同一张未改动的图片也要重新生成。
      fake.savedImages = [];
      const control = localRegeneration(withImages(OLD), { [OLD]: 'old-png' });
      expect((await runServer(control.agent)).error).toMatchObject({ code: 'AGENT_SUBMISSION_FAILED' });
      expect((control.record.checkpoints.explicit[1]!.task as any).writing.images).toEqual({ assets: {} });
      expect(control.record.reports.at(-1)!.issues.map((issue) => issue.message)).toContain(`${CONTENT_IMAGE_NOT_GENERATED_MESSAGE}：${OLD}`);
      expect(fake.writingSaved).toEqual([]);
    });
  });

  it('generate-section-images 用平台的默认生图模型：未指定时 AI 图逐张失败并在任务日志写明平台配置原因；生图达到任务上限时整个工具抛出（任务暂停）', async () => {
    const { JobTaskLimitError } = await import('../../src/jobs/definitions.ts');
    const pendingFigure = `<!-- app:block -->\n<p id="s_p001">第 2 节说明施工组织安排与责任分工。</p>\n<!-- app:block -->\n<figure id="s_f001" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">现场</template><img alt="现场"><figcaption>图 1</figcaption></figure>`;
    const task = JSON.stringify({ images: [{ image_id: `${LEAF(2)}/s_f001`, kind: 'ai', prompt: '现场', size: '1536x1024', style: 'realistic_photo' }] });
    const files = { [contentSectionFile(LEAF(2))]: pendingFigure, '任务/配图生成.json': task };
    const call = (record: FakeRun) => writingStageOf(record).longTools!['generate-section-images']!({ requestId: 'r1', args: {}, signal: new AbortController().signal });

    fake.imageModel = null;
    const generateImages = vi.fn();
    const missing = fakeAgent({ output: planningOutput(AI_LEAVES), files });
    const server = await runServer(missing.agent, { ai: { chat: vi.fn(), generateImages } });
    const result = (await call(missing.record)) as { unresolved: { status: string; error: string }[] };
    expect(result.unresolved).toEqual([expect.objectContaining({ status: 'error', error: '平台尚未配置生图模型，AI 图片暂不能生成' })]);
    expect(generateImages).not.toHaveBeenCalled();
    expect(server.logs.at(-1)).toMatch(/^AI 配图有 1 张未能生成：.*这是平台配置原因，不是本任务的问题/);

    // 指定了默认生图模型：按它调用（同一任务、带步骤键）；网关报告达到任务上限时不按单张失败，整个工具抛出、任务暂停。
    fake.imageModel = { provider: 'qwen', model: 'image-default' };
    const limited = vi.fn(async () => {
      throw new JobTaskLimitError('task_turn_limit');
    });
    const capped = fakeAgent({ output: planningOutput(AI_LEAVES), files });
    await runServer(capped.agent, { ai: { chat: vi.fn(), generateImages: limited } });
    await expect(call(capped.record)).rejects.toBeInstanceOf(JobTaskLimitError);
    expect(limited).toHaveBeenCalledTimes(1);
    expect((limited.mock.calls[0] as unknown[])[0]).toMatchObject({ provider: 'qwen', model: 'image-default', count: 1, stepKey: expect.stringMatching(/^content-image:[0-9a-f]{32}:1$/) });
  });

  it('模型未选择时暂停；编排保存后输入变化、入库时签名不符时失败；超出存储配额时暂停', async () => {
    const { JobModelUnavailableError, JobStorageQuotaError } = await import('../../src/jobs/definitions.ts');
    const { AppError } = await import('../../src/errors.ts');
    fake.model = new JobError('AI_MODEL_NOT_CONFIGURED', '尚未选择文本模型，请先在设置中选择模型');
    const paused = await runServer(fakeAgent({ output: planningOutput(AI_LEAVES) }).agent);
    expect(paused.error).toBeInstanceOf(JobModelUnavailableError);
    fake.model = { provider: 'openai', model: 'gpt-test' };

    fake.state = baseState();
    fake.signatureAfterPlanning = 'sig-2';
    const changed = fakeAgent({ output: planningOutput(AI_LEAVES) });
    expect((await runServer(changed.agent)).error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    expect(changed.record.stages.map((stage) => stage.stage)).toEqual(['content-planning']);
    fake.signatureAfterPlanning = null;
    fake.signature = 'sig-1';

    fake.state = baseState();
    fake.writingSignature = 'sig-2';
    const mismatch = await runServer(fakeAgent({ output: planningOutput(AI_LEAVES), writing: 'validate', writingFiles: writtenFiles(AI_LEAVES) }).agent);
    expect(mismatch.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    expect(fake.writingSaved).toEqual([]);

    fake.state = baseState();
    fake.writingSignature = null;
    fake.writingError = new AppError(413, 'STORAGE_QUOTA_EXCEEDED', '组织存储空间已满');
    const quota = await runServer(fakeAgent({ output: planningOutput(AI_LEAVES), writing: 'validate', writingFiles: writtenFiles(AI_LEAVES) }).agent);
    expect(quota.error).toBeInstanceOf(JobStorageQuotaError);
  });

  it('generate-sections 写回一节后写日志与进度；运行进度的整理', async () => {
    const chat = vi.fn(async () => ({ content: sectionHtml(1), finishReason: 'stop', aborted: false }));
    const { agent, record } = fakeAgent({ output: planningOutput(AI_LEAVES), files: { '任务/正文生成.json': JSON.stringify({ sections: [{ section_id: LEAF(2), instructions: '写清分工', references: '' }] }) } });
    const server = await runServer(agent, { ai: { chat } });
    const stage = writingStageOf(record);
    const result = await stage.longTools!['generate-sections']!({ requestId: 'r1', args: {}, signal: new AbortController().signal });
    expect(result).toMatchObject({ total: 1, success: 1 });
    expect(record.files.map((file) => file.path)).toEqual([contentSectionFile(LEAF(2))]);
    expect(server.logs.at(-1)).toMatch(new RegExp(`^正文文件已保存：${LEAF(2)}，\\d+ 字（1/6）。$`));
    // 计数随下一次检查点保存。
    expect((stage.checkpointAfterPrompt!() as any).writing.generate).toEqual({ attempts: { [LEAF(2)]: 1 }, warmups: 0 });
    expect(
      writingStage.contentRuntimeAfterWriting({ section_words: { a: 1, b: 2 }, phase: 'planning' }, [{ section_id: 'b', title: '', file: '', words: 5 }], new Date(0)),
    ).toEqual({ section_words: { a: 1, b: 5 }, phase: 'generating', updated_at: '1970-01-01T00:00:00.000Z' });
  });
});

describe('正文写作中失败后重试（8.10c3c2）', () => {
  const { contentSectionFile } = writingModule;
  const FAILED = '00000000-0000-4000-8000-0000000000f1';
  const SOURCE = { version: 1, session: 's.jsonl', stage: 'generating', stageIndex: 1, promptedStage: 'generating', snapshot: 'snap-1' };
  const sectionHtml = (n: number) => `<!-- app:block -->\n<p id="s_p001">第 ${n} 节说明施工组织安排与责任分工。</p>`;
  const plan = { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
  const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'light' }]));
  const runtime = { generation_started: true, phase: 'generating', completed_stages: ['planning'], section_words: {}, pending_item_ids: [] };
  const writing = {
    targetIds: AI_LEAVES,
    planningHandoff: true,
    localRegeneration: false,
    generate: { attempts: { [LEAF(1)]: 1, [LEAF(2)]: 1 }, warmups: 1 },
    protection: { active: false },
    // 8.10d5b：失败任务记下的配图产物与生成次数沿用，本任务加入参与写作的任务。
    images: { assets: { [`图片/${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}.png`]: '00000000-0000-4000-8000-00000000a001' } },
    imageGeneration: { attempts: { ['a'.repeat(32)]: 2 } },
    jobIds: [FAILED],
  };
  const failedTask = (overrides: Record<string, unknown> = {}) => ({ signature: 'sig-1', planningTargetIds: AI_LEAVES, planned: true, targetIds: AI_LEAVES, writing, ...overrides });
  const retrySource = (task: Record<string, unknown> = failedTask()) => ({ jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task });
  // 失败任务写出的正文：第 1、2 节已写出，第 3 节为空白（与 generate-sections 的跳过规则相同，不算已有正文）。
  const existing = { [contentSectionFile(LEAF(1))]: sectionHtml(1), [contentSectionFile(LEAF(2))]: sectionHtml(2), [contentSectionFile(LEAF(3))]: '  \n' };
  const manifest = JSON.stringify({ sections: AI_LEAVES.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
  const completed = { ...Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), sectionHtml(index + 1)])), '正文生成结果.json': manifest };

  it('接着失败任务的会话（保留阶段）：不再编排，沿用本轮目标与写作状态，材料不重新放入、不清空任务文件，只发“继续之前的任务”；日志与桌面版 continuingBody 相同；通过后入库', async () => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime });
    // 桌面版：上次扫描到的非空正文为第 1、2 节。
    const desktopRun = await runDesktop(
      { ...fake.state, desktopContentGenerationTask: { status: 'error', stats: { content: { preview_ready_section_ids: [LEAF(1), LEAF(2)] } } } },
      null,
      { retryFailedSections: true },
      { phase: 'generating', prompted_stage: 'generating' },
    );
    fake.retry = retrySource();
    // 写作入库后停下（之后的阶段见各自的一组）。
    const { agent, record } = fakeAgent({ stage: 'generating', promptedStage: 'generating', files: { ...existing, '任务/正文生成.json': '{}' }, writing: 'validate', writingFiles: completed, haltAtProgress: 85 });
    const server = await runServer(agent, { retryOf: FAILED });
    expect(server.error).toMatchObject(HALTED);
    expect(record.opened).toEqual([{ continueFrom: SOURCE, retainStages: true }]);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['generating']);
    expect(record.stages[0]!.prompt).toBe('继续之前的任务');
    expect(record.written).toEqual([]);
    expect(record.released).toEqual([]);
    expect(record.removed).toEqual([]);
    expect(fake.saved).toEqual([]);
    expect(fake.runtimes).toEqual([]);
    expect(fake.discarded).toEqual([]);
    expect(fake.continuationQueries).toBe(0);
    // 开始日志与桌面版逐条相同（桌面版在此之后进入写作；Web 版没有“正文 Agent 开始写作”一条）。
    expect(server.logs.slice(0, 2)).toEqual(['继续正文任务，共 6 个小节。', '已有正文 2 节保留，不重新生成；本次补齐 4 节。']);
    const startLogs = server.logs.slice(0, server.logs.indexOf('全文一致性审计为必做阶段，正文扩写完成后将使用 Agent 检查并修复事实冲突。') + 1);
    expect(startLogs.length).toBeGreaterThan(3);
    expect(desktopRun.logs.slice(0, startLogs.length)).toEqual(startLogs);
    expect(server.logs.some((line) => line.startsWith('正文 Agent 开始') || line.includes('编排'))).toBe(false);
    // 写作状态沿用（generate-sections 的计数、交接方式、配图产物），本任务加入参与写作的任务；提交通过后入库，作废的范围含失败任务。
    expect((record.checkpoints.after as any).writing).toEqual({ ...writing, jobIds: [FAILED, 'job-1'] });
    expect(fake.writingSaved).toHaveLength(1);
    expect(fake.writingSaved[0]!.input.bodies.map((body: { nodeId: string }) => body.nodeId)).toEqual(AI_LEAVES);
    expect(fake.writingSaved[0]!.input.images).toEqual({ artifactIds: ['00000000-0000-4000-8000-00000000a001'], jobIds: [FAILED, 'job-1'] });
    expect(record.checkpoints.explicit.at(-1)).toMatchObject({ task: { planned: true, targetIds: AI_LEAVES, writing: { saved: true } }, progress: 85 });
    expect(record.workspace.get('任务/正文生成.json')).toBe('{}');
  });

  it('写作要求还没有发出（失败在写作状态保存之前）：按编排交接进入写作，放入材料并登记保护', async () => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime });
    fake.retry = retrySource(failedTask({ writing: undefined }));
    const { agent, record } = fakeAgent({ stage: 'content-planning', promptedStage: 'content-planning' });
    const server = await runServer(agent, { retryOf: FAILED });
    expect(server.error).toMatchObject(WRITING_REACHED);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['generating']);
    expect(record.stages[0]!.prompt).toContain('基础编排已由程序处理并保存');
    expect(record.written.map((item) => item.group)).toEqual(['content-writing-inputs', 'content-sections']);
    expect(server.logs.slice(0, 2)).toEqual(['继续正文任务，共 6 个小节。', '已有正文 0 节保留，不重新生成；本次补齐 6 节。']);
    expect((record.checkpoints.explicit[0]!.task as any).writing).toMatchObject({ targetIds: AI_LEAVES, planningHandoff: true, localRegeneration: false });
  });

  it('不能续接：去表格已结束（8.10e5b）、没有本轮目标时失败，不打开沙箱', async () => {
    for (const task of [
      failedTask({ writing: { ...writing, saved: true }, wordAdjust: { tool: null, saved: true }, consistency: AUDITED, tableCleanup: { tool: null, saved: true } }),
      failedTask({ targetIds: [] }),
      failedTask({ targetIds: undefined }),
    ]) {
      fake.retry = retrySource(task);
      const { agent, record } = fakeAgent();
      const server = await runServer(agent, { retryOf: FAILED });
      expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' });
      expect(record.opened).toEqual([]);
    }
  });

  it('已有正文的计数：非空白的目标小节（超过读取上限的按非空计）', async () => {
    const files = new Map<string, { size: number; data: Buffer | null }>([
      [contentSectionFile(LEAF(1)), { size: 3, data: Buffer.from('<p>') }],
      [contentSectionFile(LEAF(2)), { size: 2, data: Buffer.from(' \n') }],
      [contentSectionFile(LEAF(3)), { size: 10_000_000, data: null }],
    ]);
    const run = { readFiles: async (paths: readonly string[]) => new Map(paths.flatMap((path) => (files.has(path) ? [[path, files.get(path)!] as const] : []))) };
    expect(await writingStage.countWrittenSections(run as never, AI_LEAVES)).toBe(2);
    expect(await writingStage.countWrittenSections(run as never, [])).toBe(0);
  });
});

const wordModule = await import('../../src/technicalPlan/contentWordAdjust.ts');
const wordStage = await import('../../src/technicalPlan/contentWordAdjustStage.ts');
const { countHtmlWords } = await import('../../src/technicalPlan/readableWords.ts');

describe('字数校正阶段（8.10e5a）', () => {
  const { contentSectionFile } = writingModule;
  // 桌面版的阶段工具（顶层任务的 report-failure 即 request-termination）。
  const desktopWordTools = loadDesktop('../../../client/electron/services/contentGenerationWordTools.cjs') as { WORD_ADJUST_TOOLS: string[] };
  const plan = { writing_focus: '重点', target_words: 6000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
  const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'light' }]));
  const runtime = { generation_started: true, phase: 'generating', completed_stages: ['planning'], section_words: {}, pending_item_ids: [] };
  // 各节 600 字，全文 3600 字，低于 30000 字的下限：分配到全部 6 节扩写。
  const sectionHtml = (n: number) => `<!-- app:block -->\n<p id="s_p001">第${n}节${'施工组织安排与责任分工落实'.repeat(50)}</p>`;
  const manifest = JSON.stringify({ sections: AI_LEAVES.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
  const files = { ...Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), sectionHtml(index + 1)])), '正文生成结果.json': manifest };
  const writing = {
    targetIds: AI_LEAVES,
    planningHandoff: true,
    localRegeneration: false,
    generate: { attempts: {}, warmups: 0 },
    protection: { active: false },
    images: { assets: {} },
    imageGeneration: { attempts: {} },
    jobIds: ['job-1'],
    saved: true,
  };
  const task = (overrides: Record<string, unknown> = {}) => ({ signature: 'sig-1', planningTargetIds: [], planned: true, targetIds: AI_LEAVES, writing, ...overrides });
  /** 改写结果一律不可用（各节失败、保留原文），用于走完整个阶段；改写本身见 tests/technicalPlan/contentWordAdjustTool.test.ts。 */
  const unusable = () => {
    const calls: string[] = [];
    const ai = {
      async chat(request: { stepKey: string }) {
        calls.push(request.stepKey);
        return { requestId: 'r', content: '无法改写', reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {}, billing: { status: 'billed', amount: 0n } };
      },
    };
    return { ai, calls };
  };
  const stagesOf = (record: FakeRun) => record.stages.filter((stage) => stage.stage === 'word-adjusting');

  beforeEach(() => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime, contentGenerationOptions: { ...OPTIONS, wordCountRepair: true } });
  });

  it('进入：按“字数修复”分配，写进入日志，进入图片保护并保存状态；阶段的提示词、工具与桌面版相同，adjust-word-count 由执行者执行；完成后写完成日志、整体重新入库', async () => {
    const { ai, calls } = unusable();
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    // 不再写作。
    expect(record.stages.map((stage) => stage.stage)).toEqual(['word-adjusting', 'auditing']);
    // 进入：分配与日志（与桌面版写作阶段结束时的消息相同，wordAdjustEntryLog 的对照见 8.10e1）；续跑时材料原件可用，不重新放入。
    expect(record.written.filter((item) => item.group === 'content-writing-inputs')).toEqual([]);
    const total = AI_LEAVES.reduce((sum, _id, index) => sum + countHtmlWords(sectionHtml(index + 1)), 0);
    expect(server.logs[0]).toBe(`首次正文生成：本轮目标 36000 字，实际 ${total} 字；进入字数校正，按字数要求改写 6 个小节。`);
    // 进入图片保护（没有图片：记录为空，不登记）；状态随检查点保存。
    const entered = record.checkpoints.explicit[0]!;
    expect(entered.progress).toBe(86);
    expect((entered.task as any).writing.protection).toEqual({ active: true });
    const adjust = (entered.task as any).wordAdjust.tool;
    expect(adjust).toMatchObject({ attempts: {}, warmups: 0, adjust: { status: 'running', round: 1, direction: 'expand', planned_count: 6 } });
    // 阶段：与桌面版 word-adjusting 相同。
    const stage = stagesOf(record)[0]!;
    expect(stage.stageIndex).toBe(2);
    expect(stage.prompt).toBe(wordModule.buildWordAdjustPrompt(adjust.adjust));
    expect(stage.tools).toEqual(desktopWordTools.WORD_ADJUST_TOOLS.map((tool) => (tool === 'report-failure' ? 'request-termination' : tool)));
    expect(stage.tools).toEqual(wordStage.CONTENT_WORD_ADJUST_TOOLS);
    // 工具没有 json-validation：不预置 Schema（执行者只在开放 json-validation 时接受 jsonSchemas，否则沙箱入口拒绝整条提示词）。
    expect(stage.tools).not.toContain('json-validation');
    expect(stage.jsonSchemas).toBeUndefined();
    expect(Object.keys(stage.longTools!)).toEqual(['adjust-word-count']);
    expect(stage.outputFile).toBe('正文生成结果.json');
    expect(stage.maxExecutionRetries).toBe(1);
    expect(await stage.retryPrompt!({ reason: 'x', attempt: 1, maxRetries: 1 })).toBe('继续之前的任务');
    // 工具执行：多于一节时预热，每节同一对话两次请求；结果不可用时各节失败、保留原文，第 2 轮不再分配失败的小节，随即完成。
    expect(calls.filter((key) => key.startsWith('content-word-adjust-prefix:'))).toEqual(['content-word-adjust-prefix:1']);
    expect(calls.filter((key) => key.startsWith('content-word-adjust:'))).toHaveLength(6 * 2);
    expect(record.toolResults).toHaveLength(1);
    expect(record.toolResults[0]).toMatchObject({ rewritten: 0, in_range: false });
    // 提示词之后的检查点带上工具的状态（续跑时据此重算步骤键）。
    expect((record.checkpoints.after as any).wordAdjust.tool.adjust.status).toBe('completed');
    expect((record.checkpoints.after as any).wordAdjust.tool.attempts[LEAF(1)]).toBe(1);
    // 完成：完成日志，整体重新入库（提交校验读到的内容），运行进度写入字数。
    const final = (record.checkpoints.after as any).wordAdjust.tool.adjust;
    expect(server.logs).toContain(wordModule.wordAdjustCompletedLog(final));
    expect(fake.writingSaved).toHaveLength(2);
    const saved = fake.writingSaved[0]!;
    expect(saved.signature).toBe('sig-1');
    expect(saved.input.bodies).toEqual(AI_LEAVES.map((id, index) => ({ nodeId: id, html: sectionHtml(index + 1) })));
    expect(saved.input.images).toEqual({ artifactIds: [], jobIds: ['job-1'] });
    expect(Object.keys(saved.input.runtime.section_words)).toEqual(AI_LEAVES);
    expect(saved.input.runtime.phase).toBe('generating');
    expect(server.logs).toContainEqual(expect.stringMatching(/^字数校正后的正文已保存，6 个小节，共 \d+ 字。$/));
    expect(record.checkpoints.explicit.find((item) => item.progress === 88)).toMatchObject({ task: { writing: { saved: true }, wordAdjust: { tool: { adjust: { status: 'completed' } }, saved: true } }, progress: 88 });
  });

  it('Agent 没有调用工具就结束：重发阶段提示词（与桌面版 continueTask 相同），调用后完成', async () => {
    const { ai } = unusable();
    const { agent, record } = fakeAgent({ resumed: true, files, wordAdjustCalls: [false, false, true] });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    const stages = stagesOf(record);
    expect(stages).toHaveLength(3);
    expect(stages[1]!.prompt).toBe(stages[0]!.prompt);
    expect(stages[2]!.prompt).toBe(stages[0]!.prompt);
    expect(fake.writingSaved).toHaveLength(2);
  });

  it('续跑（要求已发出）：只发“继续之前的任务”，不再分配、不写进入日志，工具状态沿用 checkpoint（已完成时不再调用模型）', async () => {
    const first = await (async () => {
      const { ai } = unusable();
      const { agent, record } = fakeAgent({ resumed: true, files });
      await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
      return record;
    })();
    const completedTool = (first.checkpoints.after as any).wordAdjust.tool;
    fake.writingSaved = [];
    const { ai, calls } = unusable();
    const { agent, record } = fakeAgent({ resumed: true, files, promptedStage: 'word-adjusting' });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task({ writing: { ...writing, protection: { active: true } }, wordAdjust: { tool: completedTool } }) }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(stagesOf(record)[0]!.prompt).toBe('继续之前的任务');
    expect(server.logs.some((line) => line.startsWith('首次正文生成'))).toBe(false);
    expect(calls).toEqual([]);
    expect(record.toolResults[0]).toEqual(wordModule.wordAdjustResult(completedTool.adjust));
    expect(fake.writingSaved).toHaveLength(2);
  });

  it('不需要调整：字数已在范围内或没有可调整的小节时不进入（日志与桌面版相同），本阶段随即结束；未开启字数修复时不读取各节分配', async () => {
    fake.state = baseState({
      contentGenerationPlans: plans,
      contentGenerationRuntime: runtime,
      contentGenerationOptions: { ...OPTIONS, wordCountRepair: true },
      outlineWordControlSnapshot: { minimumWords: 0, maximumWords: 0, sectionWords: 0 },
    });
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(server.logs.find((line) => line.startsWith('首次正文生成'))).toMatch(/^首次正文生成：本轮目标 36000 字，实际 \d+ 字；进入一致性审计。$/);
    expect(stagesOf(record)).toEqual([]);
    // 字数校正不入库；之后的一致性审计整体重新入库一次。
    expect(fake.writingSaved).toHaveLength(1);
    expect(server.logs).toContainEqual(expect.stringMatching(/^一致性审计后的正文已保存/));
    expect(record.checkpoints.explicit.filter((item) => item.progress === 86 || item.progress === 90).map((item) => ({ ...item, task: { ...item.task, consistency: undefined } }))).toEqual([
      { task: task({ wordAdjust: { tool: null, saved: true }, consistency: undefined }), progress: 86 },
      { task: task({ writing: { ...writing, protection: { active: true } }, wordAdjust: { tool: null, saved: true }, consistency: undefined }), progress: 90 },
      { task: task({ writing: { ...writing, protection: { active: true } }, wordAdjust: { tool: null, saved: true }, tableCleanup: { tool: null, saved: true }, consistency: undefined }), progress: 90 },
    ]);
    // 各节都不足 100 字：没有可调整的小节。
    const short = Object.fromEntries(AI_LEAVES.map((id) => [contentSectionFile(id), '<p id="s_p001">短</p>']));
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime, contentGenerationOptions: { ...OPTIONS, wordCountRepair: true } });
    const none = await runServer(fakeAgent({ resumed: true, files: { ...files, ...short } }).agent, { checkpoint: { agent: {}, task: task() } });
    expect(none.logs.find((line) => line.startsWith('首次正文生成'))).toBe('首次正文生成：本轮目标 36000 字，实际 6 字；没有可调整的小节，保留字数偏差，进入一致性审计。');
  });

  it('进入图片保护时记录过大（之前没有进入保护）：按任务失败结束，不打开阶段、不入库', async () => {
    const figure = `<figure id="s_f001"><img src="图片/a.png" alt="${'图'.repeat(400_000)}" /></figure>`;
    const large = Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), `${sectionHtml(index + 1)}\n<!-- app:block -->\n${figure}`]));
    const { agent, record } = fakeAgent({ resumed: true, files: { ...files, ...large } });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai: unusable().ai });
    expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_INVALID', message: imageProtectionModule.CONTENT_IMAGE_RECORD_TOO_LARGE_MESSAGE });
    expect(stagesOf(record)).toEqual([]);
    expect(fake.writingSaved).toEqual([]);
  });

  it('入库时签名不符失败；模型未选择时暂停', async () => {
    const { ai } = unusable();
    fake.writingSignature = 'other';
    const changed = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(changed.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    fake.writingSignature = null;
    const { JobModelUnavailableError } = await import('../../src/jobs/definitions.ts');
    fake.model = new JobError('AI_MODEL_NOT_CONFIGURED', '尚未选择文本模型，请先在设置中选择模型');
    const paused = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(paused.error).toBeInstanceOf(JobModelUnavailableError);
    expect(fake.writingSaved).toEqual([]);
  });

  describe('字数校正中失败后重试（与桌面版 continuingBody 相同）', () => {
    const FAILED = '00000000-0000-4000-8000-0000000000f1';
    const SOURCE = { version: 1, session: 's.jsonl', stage: 'word-adjusting', stageIndex: 2, promptedStage: 'word-adjusting', snapshot: 'snap-1' };

    it('接着失败任务的会话（保留阶段）：不再写作，沿用字数校正的状态，只发“继续之前的任务”；开始日志与写作中失败相同；完成后入库', async () => {
      const first = fakeAgent({ resumed: true, files });
      await runServer(first.agent, { checkpoint: { agent: {}, task: task() }, ai: unusable().ai });
      const entered = first.record.checkpoints.explicit[0]!.task as Record<string, unknown>;
      fake.writingSaved = [];
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task: entered };
      const { ai } = unusable();
      const { agent, record } = fakeAgent({ stage: 'word-adjusting', promptedStage: 'word-adjusting', files });
      const server = await runServer(agent, { retryOf: FAILED, ai });
      expect(server.error).toMatchObject(CONVERSION_REACHED);
      expect(record.opened).toEqual([{ continueFrom: SOURCE, retainStages: true }]);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['word-adjusting', 'auditing']);
      expect(record.stages[0]!.prompt).toBe('继续之前的任务');
      expect(server.logs.slice(0, 2)).toEqual(['继续正文任务，共 6 个小节。', '已有正文 6 节保留，不重新生成；本次补齐 0 节。']);
      expect(server.logs.some((line) => line.startsWith('首次正文生成'))).toBe(false);
      expect(fake.writingSaved).toHaveLength(2);
    });

    it('正文已入库、字数校正状态还没有保存（进入时失败）：重试时进入字数校正', async () => {
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone({ ...SOURCE, stage: 'generating', stageIndex: 1, promptedStage: 'generating' }), task: task() };
      const { agent, record } = fakeAgent({ stage: 'generating', promptedStage: 'generating', files });
      const server = await runServer(agent, { retryOf: FAILED, ai: unusable().ai });
      expect(server.error).toMatchObject(CONVERSION_REACHED);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['word-adjusting', 'auditing']);
      expect(record.stages[0]!.prompt).toContain('现在执行字数校正');
    });
  });
});

describe('去表格阶段（8.10e5b）', () => {
  const { contentSectionFile } = writingModule;
  // 桌面版的阶段工具（顶层任务的 report-failure 即 request-termination）。
  const desktopTableTools = loadDesktop('../../../client/electron/services/contentGenerationTableTools.cjs') as { TABLE_CLEANUP_TOOLS: string[] };
  const plan = { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
  const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'none' }]));
  const runtime = { generation_started: true, phase: 'generating', completed_stages: ['planning'], section_words: {}, pending_item_ids: [] };
  const paragraph = (n: number) => `<!-- app:block -->\n<p id="s_p001">第 ${n} 节说明施工组织安排与责任分工。</p>`;
  const table = (days: number) =>
    `<!-- app:block -->\n<table id="s_t001" data-app-preset="headerRow"><caption>工期安排</caption><thead><tr><th scope="col">项目</th><th scope="col">天数</th></tr></thead><tbody><tr><td>工期</td><td>${days}</td></tr></tbody></table>`;
  // 第 1、2 节各有一个数据表格（工期 31、32 天），其余没有表格。
  const sectionHtml = (n: number) => (n <= 2 ? `${paragraph(n)}\n\n${table(30 + n)}` : paragraph(n));
  const manifest = JSON.stringify({ sections: AI_LEAVES.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
  const files = { ...Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), sectionHtml(index + 1)])), '正文生成结果.json': manifest };
  const writing = {
    targetIds: AI_LEAVES,
    planningHandoff: true,
    localRegeneration: false,
    generate: { attempts: {}, warmups: 0 },
    protection: { active: false },
    images: { assets: {} },
    imageGeneration: { attempts: {} },
    jobIds: ['job-1'],
    saved: true,
  };
  const task = (overrides: Record<string, unknown> = {}) => ({
    signature: 'sig-1',
    planningTargetIds: [],
    planned: true,
    targetIds: AI_LEAVES,
    writing,
    wordAdjust: { tool: null, saved: true },
    consistency: AUDITED,
    ...overrides,
  });
  /** 转换的回复：按原表的天数写成段落（fail 中的天数给出不可用的回复，两次都不可用即本表失败、保留原表）。 */
  const converter = (fail: readonly number[] = []) => {
    const calls: string[] = [];
    const ai = {
      async chat(request: { stepKey: string; messages: { content: string }[] }) {
        calls.push(request.stepKey);
        const days = Number(/<td>(\d+)<\/td>/.exec(request.messages.map((message) => message.content).join('\n'))![1]);
        const content = fail.includes(days) ? '无法转换' : `<p>工期 ${days} 天</p>`;
        return { requestId: 'r', content, reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {}, billing: { status: 'billed', amount: 0n } };
      },
    };
    return { ai, calls };
  };
  const stagesOf = (record: FakeRun) => record.stages.filter((stage) => stage.stage === 'table-cleaning');

  beforeEach(() => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime, contentGenerationOptions: { ...OPTIONS, tableRequirement: 'none' } });
  });

  it('进入：表格需求为“不要”时进入图片保护并保存状态；阶段的提示词、工具与桌面版相同，remove-section-tables 由执行者执行；完成后写完成日志、整体重新入库', async () => {
    const { ai, calls } = converter();
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    // 不再写作、不再字数校正。
    expect(record.stages.map((stage) => stage.stage)).toEqual(['table-cleaning']);
    expect(record.written.filter((item) => item.group === 'content-writing-inputs')).toEqual([]);
    // 进入：图片保护（没有图片：记录为空，不登记）与去表格的初始状态随检查点保存（桌面版进入时没有日志）。
    const entered = record.checkpoints.explicit[0]!;
    expect(entered.progress).toBe(90);
    expect((entered.task as any).writing.protection).toEqual({ active: true });
    expect((entered.task as any).wordAdjust).toEqual({ tool: null, saved: true });
    expect((entered.task as any).consistency).toEqual(AUDITED);
    expect((entered.task as any).tableCleanup).toEqual({ tool: { cleanup: tableModule.createTableCleanupState(), attempts: {} } });
    // 阶段：与桌面版 table-cleaning 相同。
    const stage = stagesOf(record)[0]!;
    expect(stage.stageIndex).toBe(4);
    expect(stage.prompt).toBe(tableModule.buildTableCleanupPrompt(tableModule.createTableCleanupState()));
    expect(stage.tools).toEqual(desktopTableTools.TABLE_CLEANUP_TOOLS.map((tool) => (tool === 'report-failure' ? 'request-termination' : tool)));
    expect(stage.tools).toEqual(tableStage.CONTENT_TABLE_CLEANUP_TOOLS);
    // 工具没有 json-validation：不预置 Schema（执行者只在开放 json-validation 时接受 jsonSchemas，否则沙箱入口拒绝整条提示词）。
    expect(stage.tools).not.toContain('json-validation');
    expect(stage.jsonSchemas).toBeUndefined();
    expect(Object.keys(stage.longTools!)).toEqual(['remove-section-tables']);
    expect(stage.outputFile).toBe('正文生成结果.json');
    expect(stage.maxExecutionRetries).toBe(1);
    expect(await stage.retryPrompt!({ reason: 'x', attempt: 1, maxRetries: 1 })).toBe('继续之前的任务');
    // 工具执行：两个表格各一次请求，写回工作区；提示词之后的检查点带上工具的状态（已提交、待完成）。
    expect(calls).toHaveLength(2);
    expect(record.toolResults).toEqual([{ sections: 2, converted: 2, remaining: [] }]);
    const after = (record.checkpoints.after as any).tableCleanup.tool;
    expect(after.cleanup).toMatchObject({ status: 'running', submission: {}, completed_section_ids: [LEAF(1), LEAF(2)] });
    expect(Object.values(after.attempts)).toEqual([1, 1]);
    // 提交校验：工具已提交，没有残留表格。
    expect(record.reports.at(-1)!.issues).toEqual([]);
    // 完成：完成日志与桌面版 onTableCleanupProgress 相同，整体重新入库（转换后的内容）。
    expect(server.logs).toContain('去表格完成，已处理 2 个小节，图片表格保留。');
    expect(fake.writingSaved).toHaveLength(1);
    const saved = fake.writingSaved[0]!;
    expect(saved.signature).toBe('sig-1');
    expect(saved.input.bodies.map((body: { nodeId: string }) => body.nodeId)).toEqual(AI_LEAVES);
    for (const [index, body] of (saved.input.bodies as { html: string }[]).entries()) {
      expect(body.html).toBe(record.workspace.get(contentSectionFile(AI_LEAVES[index]!)));
      expect(body.html).not.toContain('<table');
    }
    expect(saved.input.bodies[0].html).toContain('工期 31 天');
    expect(saved.input.images).toEqual({ artifactIds: [], jobIds: ['job-1'] });
    expect(saved.input.runtime.phase).toBe('generating');
    expect(server.logs.at(-1)).toMatch(/^去表格后的正文已保存，6 个小节，共 \d+ 字。$/);
    expect(record.checkpoints.explicit.at(-1)).toMatchObject({
      task: { writing: { saved: true, protection: { active: true } }, wordAdjust: { saved: true }, consistency: AUDITED, tableCleanup: { tool: { cleanup: { status: 'completed', submission: null } }, saved: true } },
      progress: 92,
    });
  });

  it('表格需求不是“不要”：不进入（与桌面版 finishConsistency 相同），本阶段随即结束，不读取各节、不进入图片保护', async () => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime, contentGenerationOptions: { ...OPTIONS, tableRequirement: 'light' } });
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.stages).toEqual([]);
    expect(fake.writingSaved).toEqual([]);
    expect(record.checkpoints.explicit).toEqual([{ task: task({ tableCleanup: { tool: null, saved: true } }), progress: 90 }]);
  });

  it('Agent 没有调用工具就结束：不检查残留表格，重发阶段提示词（与桌面版 continueTask 相同），调用后完成', async () => {
    const { ai } = converter();
    const { agent, record } = fakeAgent({ resumed: true, files, tableCleanupCalls: [false, false, true] });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    const stages = stagesOf(record);
    expect(stages).toHaveLength(3);
    expect(stages[1]!.prompt).toBe(stages[0]!.prompt);
    expect(stages[2]!.prompt).toBe(stages[0]!.prompt);
    // 工具提交之前各节仍有表格，但不报残留表格（与桌面版 validateContentStageSubmission 相同）。
    expect(record.reports[0]!.issues).toEqual([]);
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('提交校验的残留数据表格（与桌面版 collectTableSubmissionIssues 相同）：工具提交后仍有表格的小节为 quality 问题，复查后保留表格的小节豁免；问题清单含 table 类型', async () => {
    // 第 2 节转换失败（保留原表，复查后记为保留表格的小节）；工具返回后 Agent 又在第 3 节写入一个表格。
    const { ai } = converter([32]);
    const third = `${paragraph(3)}\n\n${table(33)}`;
    const { agent, record } = fakeAgent({ resumed: true, files, afterTableCleanup: { [contentSectionFile(LEAF(3))]: third } });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.toolResults[0]).toMatchObject({ sections: 2, converted: 1, remaining: [{ title: expect.any(String), reason: '没有输出段落或列表' }] });
    const issues = record.reports.at(-1)!.issues;
    expect(issues).toEqual([{ severity: 'quality', message: tableModule.CONTENT_TABLE_ISSUE_MESSAGE }]);
    // 只有 quality 问题时提交校验给出结果，提交策略放行后照常入库。
    expect(record.reports.at(-1)!.value).toMatchObject({ sections: expect.any(Array) });
    expect(fake.writingSaved).toHaveLength(1);
    // quality 问题不阻塞（提交策略按次数放行，见 src/agent/submission.ts），完成日志列出保留表格的小节。
    const final = (record.checkpoints.explicit.at(-1)!.task as any).tableCleanup.tool.cleanup;
    expect(server.logs).toContain(tableModule.tableCleanupCompletedLog(final));
    expect(server.logs.find((line) => line.startsWith('去表格结束'))).toMatch(/^去表格结束：转换 1 节，1 节保留表格——/);
    // 问题清单（修复说明）中的残留表格与桌面版 contentSubmissionInstructions 相同，归入小节问题。
    const inspected = { section: { section_id: LEAF(3), title: '第三节', file: contentSectionFile(LEAF(3)), words: 10 }, facts: tableModule.contentSectionFacts(third) };
    const repair = submissionModule.contentSubmissionRepair(tableModule.collectTableSubmissionIssues([inspected]), { mode: 'normal', protectionActive: true });
    expect(JSON.parse(repair.issuesFile!.content).issues).toEqual([{ ...inspected.section, type: 'table', severity: 'quality', message: tableModule.CONTENT_TABLE_ISSUE_MESSAGE, fixable: true }]);
    expect(repair.prompt).toContain('由你直接修改对应小节');
    // 最低目标修复只列阻塞问题（与桌面版相同）。
    expect(submissionModule.contentSubmissionRepair(tableModule.collectTableSubmissionIssues([inspected]), { mode: 'minimum', protectionActive: true }).issuesFile).toBeNull();
  });

  it('续跑（要求已发出）：只发“继续之前的任务”，不再进入，工具状态沿用 checkpoint（已提交时不再调用模型）', async () => {
    const first = fakeAgent({ resumed: true, files });
    await runServer(first.agent, { checkpoint: { agent: {}, task: task() }, ai: converter().ai });
    const submitted = (first.record.checkpoints.after as any).tableCleanup.tool;
    fake.writingSaved = [];
    const { ai, calls } = converter();
    const { agent, record } = fakeAgent({ resumed: true, files: Object.fromEntries(first.record.workspace), promptedStage: 'table-cleaning' });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task({ writing: { ...writing, protection: { active: true } }, tableCleanup: { tool: submitted } }) }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(stagesOf(record)[0]!.prompt).toBe('继续之前的任务');
    expect(record.checkpoints.explicit.filter((item) => item.progress === 90)).toEqual([]);
    expect(calls).toEqual([]);
    expect(record.toolResults[0]).toEqual(tableModule.tableCleanupResult(submitted.cleanup));
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('接在一致性审计之后：图片保护沿用审计（或字数校正）进入时的状态（不重新记录）', async () => {
    const { ai } = converter();
    const { agent, record } = fakeAgent({ resumed: true, files });
    const protectedWriting = { ...writing, protection: { active: true } };
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task({ writing: protectedWriting }) }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect((record.checkpoints.explicit[0]!.task as any).writing).toEqual(protectedWriting);
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('入库时签名不符失败；模型未选择时暂停', async () => {
    fake.writingSignature = 'other';
    const changed = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task() }, ai: converter().ai });
    expect(changed.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    fake.writingSignature = null;
    const { JobModelUnavailableError } = await import('../../src/jobs/definitions.ts');
    fake.model = new JobError('AI_MODEL_NOT_CONFIGURED', '尚未选择文本模型，请先在设置中选择模型');
    const paused = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task() }, ai: converter().ai });
    expect(paused.error).toBeInstanceOf(JobModelUnavailableError);
    expect(fake.writingSaved).toEqual([]);
  });

  describe('去表格中失败后重试（与桌面版 continuingTableCleanup 相同）', () => {
    const FAILED = '00000000-0000-4000-8000-0000000000f1';
    const SOURCE = { version: 1, session: 's.jsonl', stage: 'table-cleaning', stageIndex: 4, promptedStage: 'table-cleaning', snapshot: 'snap-1' };

    it('接着失败任务的会话（保留阶段）：不再写作与字数校正，沿用去表格的状态，只发“继续之前的任务”；开始日志与桌面版相同（不数已有正文）；完成后入库', async () => {
      const entered = task({ writing: { ...writing, protection: { active: true } }, tableCleanup: { tool: { cleanup: tableModule.createTableCleanupState(), attempts: {} } } });
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task: entered };
      const desktopRun = await runDesktop(
        // 桌面版按运行进度的阶段判断（进入去表格时为 table-cleaning）。
        { ...fake.state, contentGenerationRuntime: { ...runtime, phase: 'table-cleaning' }, desktopContentGenerationTask: { status: 'error', stats: { content: {} } } },
        null,
        { retryFailedSections: true },
        { phase: 'table-cleaning', prompted_stage: 'table-cleaning' },
      );
      const { agent, record } = fakeAgent({ stage: 'table-cleaning', promptedStage: 'table-cleaning', files });
      const server = await runServer(agent, { retryOf: FAILED, ai: converter().ai });
      expect(server.error).toMatchObject(CONVERSION_REACHED);
      expect(record.opened).toEqual([{ continueFrom: SOURCE, retainStages: true }]);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['table-cleaning']);
      expect(record.stages[0]!.prompt).toBe('继续之前的任务');
      const startLogs = server.logs.slice(0, server.logs.indexOf('全文一致性审计为必做阶段，正文扩写完成后将使用 Agent 检查并修复事实冲突。') + 1);
      expect(startLogs[0]).toBe('继续正文任务，共 6 个小节。');
      expect(startLogs[1]).toMatch(/^文本模型并发上限：/);
      expect(desktopRun.logs.slice(0, startLogs.length)).toEqual(startLogs);
      expect(fake.writingSaved).toHaveLength(1);
    });

    it('一致性审计已结束、去表格状态还没有保存（进入时失败）：重试时进入去表格', async () => {
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone({ ...SOURCE, stage: 'auditing', stageIndex: 3, promptedStage: 'auditing' }), task: task() };
      const { agent, record } = fakeAgent({ stage: 'auditing', promptedStage: 'auditing', files });
      const server = await runServer(agent, { retryOf: FAILED, ai: converter().ai });
      expect(server.error).toMatchObject(CONVERSION_REACHED);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['table-cleaning']);
      expect(record.stages[0]!.prompt).toContain('现在执行去表格');
      // 已进入一致性审计（桌面版运行进度的阶段为 auditing，continuingConsistency）：开始日志不数已有正文。
      expect(server.logs[0]).toBe('继续正文任务，共 6 个小节。');
      expect(server.logs[1]).toMatch(/^文本模型并发上限：/);
    });
  });
});

const consistencyModule = await import('../../src/technicalPlan/contentConsistency.ts');
const consistencyStage = await import('../../src/technicalPlan/contentConsistencyStage.ts');

describe('一致性审计阶段（8.10f4）', () => {
  const { contentSectionFile } = writingModule;
  const desktopConsistencyTools = loadDesktop('../../../client/electron/services/contentGenerationConsistencyTools.cjs') as { CONSISTENCY_TOOLS: string[] };
  const plan = { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
  const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'light' }]));
  const runtime = { generation_started: true, phase: 'generating', completed_stages: ['planning'], section_words: {}, pending_item_ids: [] };
  const sectionHtml = (n: number) => `<!-- app:block -->\n<p id="s_p001">第 ${n} 节说明施工组织安排与责任分工，项目经理 1 名。</p>`;
  const manifest = JSON.stringify({ sections: AI_LEAVES.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
  const files = { ...Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), sectionHtml(index + 1)])), '正文生成结果.json': manifest };
  const writing = {
    targetIds: AI_LEAVES,
    planningHandoff: true,
    localRegeneration: false,
    generate: { attempts: {}, warmups: 0 },
    protection: { active: false },
    images: { assets: {} },
    imageGeneration: { attempts: {} },
    jobIds: ['job-1'],
    saved: true,
  };
  const task = (overrides: Record<string, unknown> = {}) => ({
    signature: 'sig-1',
    planningTargetIds: [],
    planned: true,
    targetIds: AI_LEAVES,
    writing,
    wordAdjust: { tool: null, saved: true },
    ...overrides,
  });
  const stagesOf = (record: FakeRun) => record.stages.filter((stage) => stage.stage === 'auditing');
  const checks = () => fake.consistencyCalls.filter((key) => key.startsWith('content-consistency-check:'));

  beforeEach(() => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime });
  });

  it('进入：进入图片保护并保存状态，台账提取与交接压缩并行；阶段的提示词、工具与桌面版相同；结论接受后写完成日志、整体重新入库，再进入去表格', async () => {
    const { agent, record } = fakeAgent({ resumed: true, files, haltAtProgress: 90 });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(HALTED);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['auditing']);
    // 进入：图片保护（没有图片：记录为空，不登记）与审计的初始状态随检查点保存。
    const entered = record.checkpoints.explicit[0]!;
    expect(entered.progress).toBe(89);
    expect((entered.task as any).writing.protection).toEqual({ active: true });
    expect((entered.task as any).consistency).toEqual({ audit: consistencyModule.createConsistencyState(), ledger: { checks: {}, warmups: 0 } });
    // 交接压缩：与桌面版 compactionInstructions('一致性审计') 逐字相同，可选。
    const desktopSource = readFileSync(new URL('../../../client/electron/services/contentGenerationAgent.cjs', import.meta.url), 'utf8');
    const template = /return `(请用简体中文总结，供下一阶段「\$\{nextStageName\}」[^`]*)`/.exec(desktopSource)![1]!;
    expect(consistencyStage.CONSISTENCY_COMPACTION_INSTRUCTIONS).toBe(template.replace('${nextStageName}', '一致性审计'));
    expect(record.compactions).toEqual([{ stage: 'auditing', instructions: consistencyStage.CONSISTENCY_COMPACTION_INSTRUCTIONS, optional: true }]);
    // 台账提取：预热一次，每节一次核对；台账 JSON 与 Markdown 写进受保护分组。
    expect(fake.consistencyCalls.filter((key) => key.startsWith('content-consistency-prefix:'))).toEqual(['content-consistency-prefix:1']);
    expect(checks()).toHaveLength(6);
    const ledgerWrites = record.written.filter((item) => item.group === 'content-consistency-ledger');
    expect(ledgerWrites.at(-1)!.files.map((file) => file.path)).toEqual(['正文一致性事实台账.json', '正文一致性事实台账.md']);
    // 台账提取后进入比对修复，计数随检查点保存。
    const running = record.checkpoints.explicit[1]!;
    expect(running.progress).toBe(89);
    expect((running.task as any).consistency.audit).toMatchObject({ status: 'running', extract_completed: 6, extract_total: 6 });
    expect(Object.values((running.task as any).consistency.ledger.checks)).toEqual([1, 1, 1, 1, 1, 1]);
    expect((running.task as any).consistency.ledger.warmups).toBe(1);
    // 阶段：与桌面版 auditing 相同。
    const stage = stagesOf(record)[0]!;
    expect(stage.stageIndex).toBe(3);
    expect(stage.prompt).toBe(consistencyModule.buildConsistencyPrompt({ status: 'running' }, { hasKnowledgeBase: true, incremental: false }));
    expect(stage.tools).toEqual(desktopConsistencyTools.CONSISTENCY_TOOLS.map((tool) => (tool === 'report-failure' ? 'request-termination' : tool)));
    expect(stage.tools).toEqual(consistencyStage.CONTENT_CONSISTENCY_TOOLS);
    // 工具没有 json-validation：不预置 Schema（执行者只在开放 json-validation 时接受 jsonSchemas，否则沙箱入口拒绝整条提示词）。
    expect(stage.tools).not.toContain('json-validation');
    expect(stage.jsonSchemas).toBeUndefined();
    expect(Object.keys(stage.longTools!).sort()).toEqual(['complete-consistency-round', 'fix-submission-issues', 'recheck-sections', 'repair-sections', 'search-sections'].sort());
    expect(stage.outputFile).toBe('正文生成结果.json');
    expect(stage.maxExecutionRetries).toBe(1);
    expect(await stage.retryPrompt!({ reason: 'x', attempt: 1, maxRetries: 1 })).toBe('继续之前的任务');
    // 结论提交：提示词之后的检查点带上已提交的结论；提交校验没有问题。
    expect((record.checkpoints.after as any).consistency.audit.submission).toEqual({ summary: '未发现矛盾', remaining_issues: [] });
    expect(record.reports.at(-1)!.issues).toEqual([]);
    // 完成：完成日志与桌面版相同，整体重新入库，检查点记下结束（进度 90）。
    expect(server.logs).toContain('本次目标小节一致性审计及修复完成，未发现尚未解决的矛盾。');
    expect(server.logs).toContainEqual(expect.stringMatching(/^一致性审计后的正文已保存，6 个小节，共 \d+ 字。$/));
    expect(fake.writingSaved).toHaveLength(1);
    expect(fake.writingSaved[0]!.input.bodies).toEqual(AI_LEAVES.map((id, index) => ({ nodeId: id, html: sectionHtml(index + 1) })));
    const done = record.checkpoints.explicit.find((item) => item.progress === 90)!;
    expect((done.task as any).consistency).toMatchObject({ audit: { status: 'completed', summary: '未发现矛盾', remaining_issues: [], submission: null }, saved: true });
    expect(consistencyStage.parseContentConsistencyStageState((done.task as any).consistency)).not.toBeNull();
  });

  it('之后按表格需求进入去表格（“少量”时跳过，之后进入 Word 转换）', async () => {
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['auditing']);
    expect(record.checkpoints.explicit.at(-1)!.task).toMatchObject({ consistency: { saved: true }, tableCleanup: { tool: null, saved: true } });
  });

  it('Agent 没有提交结论就结束：只发“继续之前的任务”，提交后完成；接受的问题并入遗留问题', async () => {
    const { agent, record } = fakeAgent({
      resumed: true,
      files,
      haltAtProgress: 90,
      consistencyCalls: [[], [{ tool: 'complete-consistency-round', args: { summary: '已处理', remaining_issues: ['服务期限无法统一'] } }]],
    });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(HALTED);
    expect(stagesOf(record).map((stage) => stage.prompt)).toEqual([
      consistencyModule.buildConsistencyPrompt({ status: 'running' }, { hasKnowledgeBase: true, incremental: false }),
      '继续之前的任务',
    ]);
    expect(server.logs).toContain('一致性审计结束，保留 1 项未解决问题：服务期限无法统一');
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('交接压缩被台账提取挤占而失败：台账提取结束后补做一次', async () => {
    const { agent, record } = fakeAgent({ resumed: true, files, haltAtProgress: 90, compactions: ['failed', 'compacted'] });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(HALTED);
    expect(record.compactions).toHaveLength(2);
    expect(record.compactions[1]).toEqual(record.compactions[0]);
  });

  it('个别小节核对失败：写失败日志，失败原因写入台账，审计继续', async () => {
    fake.consistencyReply = (request) => (request.stepKey.includes(LEAF(2)) ? '无法核对' : JSON.stringify({ issues: [], facts: [] }));
    const { agent, record } = fakeAgent({ resumed: true, files, haltAtProgress: 90 });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject(HALTED);
    expect(server.logs).toContain(consistencyModule.consistencyLedgerFailureLog(1));
    const ledger = JSON.parse(record.written.filter((item) => item.group === 'content-consistency-ledger').at(-1)!.files[0]!.content);
    expect(Object.keys(ledger.failures)).toEqual([LEAF(2)]);
    expect(stagesOf(record)).toHaveLength(1);
  });

  describe('台账只取平台保存的原件：Agent 改动工作区中的副本不影响审计', () => {
    const LEDGER = '正文一致性事实台账.json';
    /** 伪造的台账：给没有核对结果的小节补上一条“核对结果”，清掉失败原因。 */
    const forge = (content: string, sectionId: string) => {
      const ledger = JSON.parse(content);
      return JSON.stringify({ ...ledger, sections: { ...ledger.sections, [sectionId]: { version: ledger.version, hash: '0'.repeat(64), issues: [], facts: [] } }, failures: {} });
    };
    /** 提交校验报出的“尚无核对结果”（报告只带说明：按说明的写法取出小节编号）。 */
    const missingChecks = (record: FakeRun) =>
      record.reports.flatMap((report) => report.issues).flatMap((issue) => /^小节 (\S+) .+ 尚无核对结果；/.exec(issue.message)?.[1] ?? []);

    it('提交校验：副本中伪造的核对结果不算数，没有核对结果的小节仍报出；对照：同样的内容是平台保存的原件时不报', async () => {
      const run = async (forgeOriginal: boolean) => {
        fake.consistencyCalls = [];
        fake.consistencyReply = (request) => (request.stepKey.includes(LEAF(2)) ? '无法核对' : JSON.stringify({ issues: [], facts: [] }));
        const forged: string[] = [];
        const { agent, record } = fakeAgent({
          resumed: true,
          files,
          haltAtProgress: 90,
          duringAudit: ({ workspace, originals }) => {
            const content = forge(workspace.get(LEDGER)!, LEAF(2));
            workspace.set(LEDGER, content);
            if (forgeOriginal) originals.set(LEDGER, Buffer.from(content, 'utf8'));
            forged.push(content);
          },
        });
        const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
        expect(server.error).toMatchObject(HALTED);
        // 平台保存的台账确实没有 LEAF(2) 的核对结果，Agent 的副本确实伪造了一条（两组相同）。
        const saved = JSON.parse(record.written.filter((item) => item.group === 'content-consistency-ledger').at(-1)!.files[0]!.content);
        expect(saved.sections[LEAF(2)]).toBeUndefined();
        expect(forged).toHaveLength(1);
        expect(JSON.parse(forged[0]!).sections[LEAF(2)]).toBeDefined();
        return missingChecks(record);
      };
      expect(await run(false)).toEqual(['1.2']);
      // 对照组：只有原件也是伪造的内容时，该问题才会消失——说明上面的结果取决于读取的是原件。
      expect(await run(true)).toEqual([]);
    });

    it('recheck-sections：副本中伪造的核对结果不算数，没有核对结果的小节照常重新核对；对照：同样的内容是平台保存的原件时按“已有核对结果”跳过', async () => {
      const run = async (forgeOriginal: boolean) => {
        fake.consistencyCalls = [];
        // 台账提取时 LEAF(2) 核对失败；Agent 改动副本之后的重新核对成功。
        let extracting = true;
        let before = 0;
        fake.consistencyReply = (request) => (extracting && request.stepKey.includes(LEAF(2)) ? '无法核对' : JSON.stringify({ issues: [], facts: [] }));
        const { agent, record } = fakeAgent({
          resumed: true,
          files,
          haltAtProgress: 90,
          consistencyCalls: [[{ tool: 'recheck-sections', args: { section_ids: [LEAF(2)] } }, SUBMIT_CONSISTENCY]],
          duringAudit: ({ workspace, originals }) => {
            extracting = false;
            before = checks().length;
            const content = forge(workspace.get(LEDGER)!, LEAF(2));
            workspace.set(LEDGER, content);
            if (forgeOriginal) originals.set(LEDGER, Buffer.from(content, 'utf8'));
          },
        });
        const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
        expect(server.error).toMatchObject(HALTED);
        return { result: record.consistencyResults.find((item) => item.tool === 'recheck-sections')!.result, rechecked: checks().slice(before) };
      };
      const original = await run(false);
      expect(original.result).toEqual({ total: 1, success: 1, unresolved: [] });
      expect(original.rechecked).toEqual([expect.stringContaining(LEAF(2))]);
      // 对照组：只有原件也是伪造的内容时才会跳过、不再核对——说明上面的结果取决于读取的是原件。
      const control = await run(true);
      expect(control.result).toEqual({ total: 1, success: 0, unresolved: [{ section_id: LEAF(2), status: 'error', error: '未执行：该小节已有核对结果，无需重新核对。' }] });
      expect(control.rechecked).toEqual([]);
    });

    it('续跑时的台账沿用：副本被清空时仍按原件沿用、不重新核对、不重写台账；对照：原件为同样内容时重新核对全部小节', async () => {
      const first = fakeAgent({ resumed: true, files, consistencyCalls: [[]], haltAtProgress: 90 });
      await runServer(first.agent, { checkpoint: { agent: {}, task: task() } });
      const running = first.record.checkpoints.explicit[1]!.task as Record<string, unknown>;
      const ledgerFiles = Object.fromEntries(first.record.written.filter((item) => item.group === 'content-consistency-ledger').at(-1)!.files.map((file) => [file.path, file.content]));
      const emptied = JSON.stringify({ version: JSON.parse(ledgerFiles[LEDGER]!).version, sections: {}, failures: {} });
      const resume = async (originals: Record<string, string>) => {
        fake.consistencyCalls = [];
        fake.writingSaved = [];
        const { agent, record } = fakeAgent({ resumed: true, files: { ...files, ...ledgerFiles, [LEDGER]: emptied }, originals, promptedStage: 'auditing', stage: 'auditing', haltAtProgress: 90 });
        const server = await runServer(agent, { checkpoint: { agent: {}, task: structuredClone(running) } });
        expect(server.error).toMatchObject(HALTED);
        expect(stagesOf(record)[0]!.prompt).toBe('继续之前的任务');
        return { record, checks: checks(), rewritten: record.written.filter((item) => item.group === 'content-consistency-ledger').length };
      };
      const kept = await resume(ledgerFiles);
      expect(kept.checks).toEqual([]);
      expect(kept.rewritten).toBe(0);
      expect(missingChecks(kept.record)).toEqual([]);
      // 对照组：原件本身为空时，全部 6 节重新核对并重写台账——说明上面的沿用取决于读取的是原件。
      const control = await resume({ ...ledgerFiles, [LEDGER]: emptied });
      expect(control.checks).toHaveLength(6);
      expect(control.rewritten).toBe(1);
    });
  });

  it('审计范围中的小节文件不存在：按任务失败结束，不发出阶段要求', async () => {
    const missing = { ...files };
    delete (missing as Record<string, string>)[contentSectionFile(LEAF(3))];
    const { agent, record } = fakeAgent({ resumed: true, files: missing });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() } });
    expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_INVALID' });
    expect(stagesOf(record)).toEqual([]);
    expect(fake.writingSaved).toEqual([]);
  });

  it('比对修复中续跑：不再压缩，台账未变化时沿用、不重新核对，只发“继续之前的任务”', async () => {
    const first = fakeAgent({ resumed: true, files, consistencyCalls: [[]], haltAtProgress: 90 });
    fake.consistencyReply = null;
    // 第一次：提交前停在阶段中（不提交结论，第二条提示词起由用例停下）。
    const firstRun = await runServer(first.agent, { checkpoint: { agent: {}, task: task() } });
    expect(firstRun.error).toMatchObject(HALTED);
    const running = first.record.checkpoints.explicit[1]!.task as Record<string, unknown>;
    expect((running as any).consistency.audit.status).toBe('running');
    const ledgerFiles = Object.fromEntries(first.record.written.filter((item) => item.group === 'content-consistency-ledger').at(-1)!.files.map((file) => [file.path, file.content]));
    fake.consistencyCalls = [];
    fake.writingSaved = [];
    const { agent, record } = fakeAgent({ resumed: true, files: { ...files, ...ledgerFiles }, originals: ledgerFiles, promptedStage: 'auditing', stage: 'auditing', haltAtProgress: 90 });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: running } });
    expect(server.error).toMatchObject(HALTED);
    expect(record.compactions).toEqual([]);
    expect(fake.consistencyCalls).toEqual([]);
    expect(stagesOf(record)[0]!.prompt).toBe('继续之前的任务');
    // 状态没有变化：不再保存进入比对修复的检查点。
    expect(record.checkpoints.explicit.filter((item) => item.progress === 89)).toEqual([]);
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('台账提取中续跑（要求还没有发出）：重新并行执行台账提取与交接压缩', async () => {
    const extracting = task({
      writing: { ...writing, protection: { active: true } },
      consistency: { audit: consistencyModule.createConsistencyState(), ledger: { checks: {}, warmups: 0 } },
    });
    const { agent, record } = fakeAgent({ resumed: true, files, haltAtProgress: 90 });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: extracting } });
    expect(server.error).toMatchObject(HALTED);
    expect(record.compactions).toHaveLength(1);
    expect(checks()).toHaveLength(6);
    // 已进入：不再写进入的检查点，台账提取后进入比对修复。
    expect((record.checkpoints.explicit[0]!.task as any).consistency.audit.status).toBe('running');
    expect(stagesOf(record)[0]!.prompt).toContain('现在执行全文一致性审计');
  });

  it('检查点中的审计状态形状不对、或结束与入库不一致：任务失败', async () => {
    for (const consistency of [
      { audit: { status: 'bad' }, ledger: { checks: {}, warmups: 0 } },
      { audit: AUDITED.audit, ledger: AUDITED.ledger },
      { ...AUDITED, extra: 1 },
      { audit: consistencyModule.createConsistencyState(), ledger: { checks: {}, warmups: 0 }, saved: true },
    ]) {
      const server = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task({ consistency }) } });
      expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_FAILED', message: '正文生成的检查点不可用，请重新开始' });
    }
    // 字数校正还没有结束时不能有审计状态。
    const early = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task({ wordAdjust: { tool: null }, consistency: AUDITED }) } });
    expect(early.error).toMatchObject({ code: 'TECHNICAL_PLAN_FAILED' });
  });

  describe('一致性审计中失败后重试（与桌面版 continuingConsistency 相同）', () => {
    const FAILED = '00000000-0000-4000-8000-0000000000f1';
    const SOURCE = { version: 1, session: 's.jsonl', stage: 'auditing', stageIndex: 3, promptedStage: 'auditing', snapshot: 'snap-1' };

    it('接着失败任务的会话（保留阶段）：不再写作与字数校正，沿用审计状态，只发“继续之前的任务”；开始日志与桌面版相同（不数已有正文）', async () => {
      const first = fakeAgent({ resumed: true, files, consistencyCalls: [[]], haltAtProgress: 90 });
      await runServer(first.agent, { checkpoint: { agent: {}, task: task() } });
      const running = first.record.checkpoints.explicit[1]!.task as Record<string, unknown>;
      const ledgerFiles = Object.fromEntries(first.record.written.filter((item) => item.group === 'content-consistency-ledger').at(-1)!.files.map((file) => [file.path, file.content]));
      fake.writingSaved = [];
      fake.consistencyCalls = [];
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task: running };
      const desktopRun = await runDesktop(
        { ...fake.state, contentGenerationRuntime: { ...runtime, phase: 'auditing' }, desktopContentGenerationTask: { status: 'error', stats: { content: {} } } },
        null,
        { retryFailedSections: true },
        { phase: 'auditing', prompted_stage: 'auditing' },
      );
      const { agent, record } = fakeAgent({ stage: 'auditing', promptedStage: 'auditing', files: { ...files, ...ledgerFiles }, originals: ledgerFiles, haltAtProgress: 90 });
      const server = await runServer(agent, { retryOf: FAILED });
      expect(server.error).toMatchObject(HALTED);
      expect(record.opened).toEqual([{ continueFrom: SOURCE, retainStages: true }]);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['auditing']);
      expect(record.stages[0]!.prompt).toBe('继续之前的任务');
      expect(record.compactions).toEqual([]);
      const startLogs = server.logs.slice(0, server.logs.indexOf('全文一致性审计为必做阶段，正文扩写完成后将使用 Agent 检查并修复事实冲突。') + 1);
      expect(startLogs[0]).toBe('继续正文任务，共 6 个小节。');
      expect(desktopRun.logs.slice(0, startLogs.length)).toEqual(startLogs);
      expect(fake.writingSaved).toHaveLength(1);
    });

    it('字数校正已结束、审计状态还没有保存（进入时失败）：重试时进入一致性审计', async () => {
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone({ ...SOURCE, stage: 'word-adjusting', stageIndex: 2, promptedStage: 'word-adjusting' }), task: task() };
      const { agent, record } = fakeAgent({ stage: 'word-adjusting', promptedStage: 'word-adjusting', files, haltAtProgress: 90 });
      const server = await runServer(agent, { retryOf: FAILED });
      expect(server.error).toMatchObject(HALTED);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['auditing']);
      expect(record.compactions).toHaveLength(1);
      expect(record.stages[0]!.prompt).toContain('现在执行全文一致性审计');
    });
  });
});

describe('小节 Word 转换（8.10g3）', () => {
  const { contentSectionFile } = writingModule;
  const repairFixture = JSON.parse(readFileSync(new URL('./fixtures/htmlStructureRepairCases.json', import.meta.url), 'utf8')) as {
    cases: { name: string; html: string }[];
    expected: Record<string, { convert: { html: string; logs: string[] } }>;
  };
  const STORE = { get: async () => { throw new TypeError('not used'); } };
  const OTHER = '00000000-0000-4000-8000-0000000000c1';
  const IMAGE_A = '00000000-0000-4000-8000-00000000a00a';
  const IMAGE_B = '00000000-0000-4000-8000-00000000a00b';
  const writing = {
    targetIds: AI_LEAVES,
    planningHandoff: false,
    localRegeneration: false,
    generate: { attempts: {}, warmups: 0 },
    protection: { active: false },
    images: { assets: {} },
    imageGeneration: { attempts: {} },
    jobIds: [],
    saved: true,
  };
  const cleaned = (overrides: Record<string, unknown> = {}) => ({
    signature: 'sig-1',
    planningTargetIds: [],
    planned: true,
    targetIds: AI_LEAVES,
    writing,
    wordAdjust: { tool: null, saved: true },
    consistency: AUDITED,
    tableCleanup: { tool: null, saved: true },
    ...overrides,
  });
  // 运行进度：本轮目标之外有一节已转换的（OTHER），LEAF(1) 上一轮的转换记录在本轮重新转换；LEAF(2) 在待生成清单中。
  const runtime = {
    generation_started: true,
    phase: 'generating',
    completed_stages: ['planning'],
    section_words: Object.fromEntries(AI_LEAVES.map((id) => [id, 100])),
    pending_item_ids: [LEAF(2)],
    html_output: { word_sections: [{ section_id: OTHER }, { section_id: LEAF(1) }] },
  };
  const NUMBERS = ['1.1', '1.2', '2.1', '2.2', '2.3', '2.4'];
  const TITLES = ['建设目标', '总体架构', '实施计划', '质量保障', '培训方案', '售后服务'];
  const label = (index: number) => `${NUMBERS[index]} ${TITLES[index]}`;
  const bodyOf = (n: number) => ({ html: `<p id="s_p001">第 ${n} 节正文</p>`, imageArtifactIds: [] as string[] });

  beforeEach(() => {
    fake.conversion = 'real';
    fake.sectionBodies = Object.fromEntries(AI_LEAVES.map((id, index) => [id, bodyOf(index + 1)]));
    fake.state = baseState({ contentGenerationRuntime: structuredClone(runtime) });
  });

  it('续跑（去表格已结束）：不打开沙箱，逐节读入库正文转换（每节一次、模板配置与可见配图），写日志、小节成功状态与转换记录、进度与检查点；全部完成后任务成功', async () => {
    const { agent, record } = fakeAgent({ resumed: true });
    fake.exportFormat = { page: { header_text: '页眉' } };
    const base = { agent: { session: 's.jsonl' }, task: cleaned() };
    const server = await runServer(agent, { checkpoint: base, objectStore: STORE });
    expect(server.error).toBeNull();
    expect(record.opened).toEqual([]);
    // 每节一次转换：入库正文（结构完整时原样），所选模板的配置，没有配图。
    expect(fake.rendered).toEqual(AI_LEAVES.map((_, index) => ({ html: bodyOf(index + 1).html, exportFormat: { page: { header_text: '页眉' } }, assets: [] })));
    expect(server.logs).toEqual([
      '小节全部完成，共 6 节。',
      '开始批量转换 Word，每个小节单独转换（只检查能否转换，不保存文件）。',
      ...AI_LEAVES.map((_, index) => `Word 已转换：${label(index)}（${index + 1}/6）。`),
      '转换完成，共 6 个小节。',
    ]);
    // 进入时写运行进度（本轮目标的旧转换记录去掉），每节写成功状态与转换记录，完成时阶段为 word-completed。
    expect(fake.conversionSaved.map((item) => item.successIds)).toEqual([[], ...AI_LEAVES.map((id) => [id]), []]);
    expect(fake.conversionSaved.every((item) => item.signature === 'sig-1')).toBe(true);
    const entered = fake.conversionSaved[0]!.runtime;
    expect(entered).toMatchObject({ phase: 'word-converting', html_output: { word_sections: [{ section_id: OTHER }] }, pending_item_ids: [LEAF(2)], section_words: runtime.section_words });
    expect(fake.conversionSaved[2]!.runtime).toMatchObject({ phase: 'word-converting', pending_item_ids: [], html_output: { word_sections: [{ section_id: OTHER }, { section_id: LEAF(1) }, { section_id: LEAF(2) }] } });
    const { updated_at: _time, ...completed } = fake.conversionSaved.at(-1)!.runtime;
    expect(completed).toEqual({
      ...runtime,
      phase: 'word-completed',
      pending_item_ids: [],
      html_output: { word_sections: [{ section_id: OTHER }, ...AI_LEAVES.map((id) => ({ section_id: id }))] },
    });
    // 检查点：原 checkpoint（Agent 的现场与其他阶段的状态）只更新 wordConversion；进度 93 → 99。
    expect(server.savedCheckpoints).toEqual([
      { ...base, task: cleaned({ wordConversion: { converted: [] } }) },
      ...AI_LEAVES.map((_, index) => ({ ...base, task: cleaned({ wordConversion: { converted: AI_LEAVES.slice(0, index + 1) } }) })),
      { ...base, task: cleaned({ wordConversion: { converted: AI_LEAVES, saved: true } }) },
    ]);
    expect(server.progress).toEqual([93, 94, 95, 96, 97, 98, 98, 99]);
    expect(fake.conversionCalls).toEqual([{ targetIds: AI_LEAVES, conversion: null }]);
  });

  it('去表格之后在同一次执行中进入：关闭沙箱后转换，检查点带上任务记录中最近一次的 Agent 现场与任务状态', async () => {
    fake.state = baseState({ contentGenerationRuntime: structuredClone(runtime), contentGenerationOptions: { ...OPTIONS, tableRequirement: 'light' } });
    const manifest = JSON.stringify({ sections: AI_LEAVES.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
    const files = { ...Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), `<p>第 ${index + 1} 节</p>`])), '正文生成结果.json': manifest };
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: cleaned({ tableCleanup: undefined }) }, objectStore: STORE });
    expect(server.error).toBeNull();
    // 去表格跳过（表格需求不是“不要”）的检查点之后进入转换。
    expect(record.checkpoints.explicit).toEqual([{ task: cleaned(), progress: 90 }]);
    expect(fake.rendered).toHaveLength(6);
    expect(server.savedCheckpoints[0]).toEqual({ agent: { fake: 'agent' }, task: cleaned({ wordConversion: { converted: [] } }) });
    expect(server.savedCheckpoints.at(-1)).toEqual({ agent: { fake: 'agent' }, task: cleaned({ wordConversion: { converted: AI_LEAVES, saved: true } }) });
    expect(server.logs.slice(-2)).toEqual([`Word 已转换：${label(5)}（6/6）。`, '转换完成，共 6 个小节。']);
  });

  it('转换中续跑：跳过已转换的小节，不再写“小节全部完成”；全部已转换时直接完成', async () => {
    const base = { agent: {}, task: cleaned({ wordConversion: { converted: [LEAF(1), LEAF(2)] } }) };
    const server = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: base, objectStore: STORE });
    expect(server.error).toBeNull();
    expect(fake.rendered.map((item) => item.html)).toEqual([3, 4, 5, 6].map((n) => bodyOf(n).html));
    expect(server.logs).toEqual([
      '开始批量转换 Word，每个小节单独转换（只检查能否转换，不保存文件）。',
      ...[2, 3, 4, 5].map((index) => `Word 已转换：${label(index)}（${index + 1}/6）。`),
      '转换完成，共 6 个小节。',
    ]);
    expect(fake.conversionSaved.map((item) => item.successIds)).toEqual([[], [LEAF(3)], [LEAF(4)], [LEAF(5)], [LEAF(6)], []]);
    expect(fake.conversionSaved[0]!.runtime.html_output.word_sections).toEqual([{ section_id: OTHER }, { section_id: LEAF(1) }, { section_id: LEAF(2) }]);
    // 没有“进入”的检查点。
    expect(server.savedCheckpoints[0]).toEqual({ ...base, task: cleaned({ wordConversion: { converted: [LEAF(1), LEAF(2), LEAF(3)] } }) });

    fake.rendered = [];
    fake.conversionSaved = [];
    const all = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned({ wordConversion: { converted: [...AI_LEAVES].reverse() } }) }, objectStore: STORE });
    expect(all.error).toBeNull();
    expect(fake.rendered).toEqual([]);
    expect(all.logs).toEqual(['开始批量转换 Word，每个小节单独转换（只检查能否转换，不保存文件）。', '转换完成，共 6 个小节。']);
    // 本阶段已结束时不再转换（完成后的续跑）。
    fake.conversionSaved = [];
    const done = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned({ wordConversion: { converted: AI_LEAVES, saved: true } }) }, objectStore: STORE });
    expect(done.error).toBeNull();
    expect(done.logs).toEqual([]);
    expect(fake.conversionSaved).toEqual([]);
  });

  it('转换副本与日志：有结构问题的正文按 repairHtmlStructure 修复副本（与桌面版相同），无法写入的配图按服务端的事实写原因；只放入本项目可见的配图', async () => {
    const broken = repairFixture.cases.find((item) => item.name === '修复：figure 没有图片被移除')!;
    fake.sectionBodies[LEAF(1)] = { html: broken.html, imageArtifactIds: [] };
    fake.sectionBodies[LEAF(2)] = { html: '<p>有图</p>', imageArtifactIds: [IMAGE_A, IMAGE_B] };
    fake.images = [{ id: IMAGE_A, mime: 'image/png', size: 10, storageKey: `org/x/artifacts/${IMAGE_A}` }];
    fake.render = async (input) => ({ imageWarnings: input.html === '<p>有图</p>' ? [IMAGE_A, IMAGE_B, IMAGE_A] : [] });
    const server = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned() }, objectStore: STORE });
    expect(server.error).toBeNull();
    expect(fake.rendered[0]!.html).toBe(repairFixture.expected[broken.name]!.convert.html);
    expect(fake.rendered[1]!.assets).toEqual(fake.images);
    expect(server.logs.slice(2, 7)).toEqual([
      `小节 ${label(0)} 正文结构不完整（1 处），已在转换副本中自动修复：移除缺少图片的 figure#f1。`,
      `Word 已转换：${label(0)}（1/6）。`,
      `小节 ${label(1)} 有 3 张图片无法写入 Word，已在原位置用文字标出：${IMAGE_A}（${SECTION_IMAGE_NOT_EMBEDDABLE_REASON}）；${IMAGE_B}（${SECTION_IMAGE_NOT_AVAILABLE_REASON}）。`,
      `Word 已转换：${label(1)}（2/6）。`,
      `Word 已转换：${label(2)}（3/6）。`,
    ]);
    // 入库正文不回写（转换阶段只写状态与运行进度）。
    expect(fake.writingSaved).toEqual([]);
  });

  it('一节转换失败即任务失败：说明带上小节（代码不变），已转换的保留；正文不存在时同样失败', async () => {
    fake.render = async (input) => {
      if (input.html === bodyOf(3).html) throw new JobError('EXPORT_FAILED', '导出失败，请检查正文内容后重试');
      return { imageWarnings: [] };
    };
    const server = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned() }, objectStore: STORE });
    expect(server.error).toMatchObject({ code: 'EXPORT_FAILED', message: `小节 ${label(2)} 转 Word 失败：导出失败，请检查正文内容后重试` });
    expect(fake.conversionSaved.map((item) => item.successIds)).toEqual([[], [LEAF(1)], [LEAF(2)]]);
    expect((server.savedCheckpoints.at(-1)!.task as any).wordConversion).toEqual({ converted: [LEAF(1), LEAF(2)] });

    fake.render = null;
    delete fake.sectionBodies[LEAF(1)];
    const missing = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned() }, objectStore: STORE });
    expect(missing.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_INVALID', message: `小节 ${label(0)} 转 Word 失败：正文不存在` });
  });

  it('没有模板、导出服务不可用、签名不符、已转换的小节不在本轮目标中时失败', async () => {
    fake.exportFormat = null;
    const template = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned() }, objectStore: STORE });
    expect(template.error).toMatchObject({ code: 'TECHNICAL_PLAN_TEMPLATE_REQUIRED' });
    fake.exportFormat = { page: {} };

    const unavailable = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned() } });
    expect(unavailable.error).toMatchObject({ code: 'EXPORT_UNAVAILABLE' });

    fake.conversionSignature = 'other';
    const changed = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned() }, objectStore: STORE });
    expect(changed.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    fake.conversionSignature = null;

    const foreign = await runServer(fakeAgent({ resumed: true }).agent, { checkpoint: { agent: {}, task: cleaned({ wordConversion: { converted: [OTHER] } }) }, objectStore: STORE });
    expect(foreign.error).toMatchObject({ code: 'TECHNICAL_PLAN_FAILED' });
    expect(fake.rendered).toEqual([]);
  });

  describe('Word 转换中失败后重试（与桌面版 continuingConversion 相同）', () => {
    const FAILED = '00000000-0000-4000-8000-0000000000f1';
    const SOURCE = { version: 1, session: 's.jsonl', stage: 'auditing', stageIndex: 3, promptedStage: 'auditing', snapshot: 'snap-1' };

    it('不打开沙箱，接着转换（跳过已转换的小节）；开始日志与桌面版相同；检查点带上失败任务的 Agent 现场', async () => {
      const failedTask = cleaned({ wordConversion: { converted: [LEAF(1)] } });
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task: structuredClone(failedTask) };
      // 已转换的 LEAF(1) 为成功，其余还不是（桌面版 tasksToRun 为没有成功的小节）。
      const sections = { [LEAF(1)]: { id: LEAF(1), title: 't', status: 'success', content: '', error: null } };
      const converting = { ...runtime, phase: 'word-converting', html_output: { word_sections: [{ section_id: OTHER }, { section_id: LEAF(1) }] }, pending_item_ids: [] };
      fake.state = baseState({ contentGenerationRuntime: structuredClone(converting), contentGenerationSections: sections });
      const desktopRun = await runDesktop(
        { ...fake.state, contentGenerationRuntime: { ...converting, html_output: { workspace_dir: '/nonexistent', word_output_dir: '/nonexistent', word_sections: [] } } },
        null,
        { retryFailedSections: true },
      );
      const { agent, record } = fakeAgent();
      const server = await runServer(agent, { retryOf: FAILED, objectStore: STORE });
      expect(server.error).toBeNull();
      expect(record.opened).toEqual([]);
      expect(fake.rendered).toHaveLength(5);
      const startLogs = server.logs.slice(0, server.logs.indexOf('全文一致性审计为必做阶段，正文扩写完成后将使用 Agent 检查并修复事实冲突。') + 1);
      expect(startLogs.slice(0, 2)).toEqual(['准备生成正文，共 6 个小节。', '开始重试 5 个失败或未完成正文小节。']);
      expect(desktopRun.logs.slice(0, startLogs.length)).toEqual(startLogs);
      expect(server.logs.slice(startLogs.length, startLogs.length + 2)).toEqual(['开始批量转换 Word，每个小节单独转换（只检查能否转换，不保存文件）。', `Word 已转换：${label(1)}（2/6）。`]);
      expect(server.savedCheckpoints[0]).toEqual({ agent: SOURCE, task: cleaned({ wordConversion: { converted: [LEAF(1), LEAF(2)] } }) });
    });

    it('去表格已结束、还没有开始转换（格式自检没有打开）或转换已结束：不能重试', async () => {
      for (const task of [cleaned(), cleaned({ wordConversion: { converted: AI_LEAVES, saved: true } })]) {
        fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task };
        const server = await runServer(fakeAgent().agent, { retryOf: FAILED, objectStore: STORE });
        expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' });
      }
      expect(fake.rendered).toEqual([]);
    });
  });

  it('运行进度（contentRuntimeForWordConversion）：没有运行进度或 Word 输出不合法时按空处理', () => {
    const now = new Date('2026-12-08T00:00:00.000Z');
    expect(conversionStage.contentRuntimeForWordConversion(null, { targetIds: [LEAF(1)], convertedIds: [LEAF(1)], phase: 'word-converting', now })).toEqual({
      html_output: { word_sections: [{ section_id: LEAF(1) }] },
      pending_item_ids: [],
      phase: 'word-converting',
      updated_at: now.toISOString(),
    });
    expect(
      conversionStage.contentRuntimeForWordConversion(
        { html_output: { workspace_dir: 'w', word_sections: ['bad', { section_id: 1 }, { section_id: OTHER, file: 'a.docx' }] }, pending_item_ids: [LEAF(1), 2] },
        { targetIds: [LEAF(1)], convertedIds: [], phase: 'word-completed', now },
      ),
    ).toEqual({ html_output: { word_sections: [{ section_id: OTHER, file: 'a.docx' }] }, pending_item_ids: [LEAF(1)], phase: 'word-completed', updated_at: now.toISOString() });
  });
});

const layoutCheckModule = await import('../../src/technicalPlan/contentLayoutCheck.ts');
const layoutStage = await import('../../src/technicalPlan/contentLayoutStage.ts');

describe('格式自检阶段（8.10h4）', () => {
  const { contentSectionFile } = writingModule;
  // 桌面版的阶段工具与提示词（顶层任务的 report-failure 即 request-termination）。
  const desktopLayoutTools = loadDesktop('../../../client/electron/services/contentGenerationLayoutTools.cjs') as {
    LAYOUT_TOOLS: string[];
    buildLayoutPrompt(state: unknown): string;
  };
  const IMAGE_ARTIFACT = '00000000-0000-4000-8000-00000000a001';
  const IMAGE_PATH = `图片/${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}.png`;
  const FIGURE = `<!-- app:block -->\n<figure id="s_f001" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图" data-app-asset-ref="${IMAGE_PATH}"><figcaption>图 1 施工组织</figcaption></figure>`;
  const plan = { writing_focus: '重点', target_words: 1000, image_suitability_score: 1, knowledge: { item_ids: [] }, table: { needed: false, purpose: '' } };
  const plans = Object.fromEntries(AI_LEAVES.map((id) => [id, { plan_version: 6, plan, table_requirement: 'light' }]));
  const runtime = { generation_started: true, phase: 'generating', completed_stages: ['planning'], section_words: {}, pending_item_ids: [] };
  const paragraph = (n: number) => `<!-- app:block -->\n<p id="s_p001">第 ${n} 节说明施工组织安排与责任分工。</p>`;
  // 第 1 节在段落之后有一张图（留白在它之前），其余只有段落。
  const sectionHtml = (n: number) => (n === 1 ? `${paragraph(n)}\n${FIGURE}` : paragraph(n));
  const manifest = JSON.stringify({ sections: AI_LEAVES.map((id) => ({ section_id: id, file: contentSectionFile(id), words: 10 })) });
  const files = { ...Object.fromEntries(AI_LEAVES.map((id, index) => [contentSectionFile(id), sectionHtml(index + 1)])), '正文生成结果.json': manifest, [IMAGE_PATH]: 'png' };
  const writing = {
    targetIds: AI_LEAVES,
    planningHandoff: true,
    localRegeneration: false,
    generate: { attempts: {}, warmups: 0 },
    protection: { active: false },
    images: { assets: { [IMAGE_PATH]: IMAGE_ARTIFACT } },
    imageGeneration: { attempts: {} },
    jobIds: ['job-1'],
    saved: true,
  };
  const task = (overrides: Record<string, unknown> = {}) => ({
    signature: 'sig-1',
    planningTargetIds: [],
    planned: true,
    targetIds: AI_LEAVES,
    writing,
    wordAdjust: { tool: null, saved: true },
    consistency: AUDITED,
    tableCleanup: { tool: null, saved: true },
    ...overrides,
  });
  const GAP = {
    section_id: LEAF(1),
    file: contentSectionFile(LEAF(1)),
    block_index: 1,
    figure_ids: ['s_f001'],
    target_text: '图 1 施工组织',
    page: 2,
    column: 1,
    gap_cm: 6.5,
    suggested_words: 20,
    preceding_text: '第 1 节说明施工组织安排与责任分工。',
  };
  const REMAINING = { ...GAP, page: 3, gap_cm: 4.2 };
  const SUPPLEMENT_TEXT = '下图展示了施工组织与责任分工的安排';
  /** 补写的回复（预热之外按 reply 回复）；calls 记下步骤键。 */
  const supplementAi = (reply: (stepKey: string) => string = () => SUPPLEMENT_TEXT) => {
    const calls: string[] = [];
    const ai = {
      async chat(request: { stepKey: string }) {
        calls.push(request.stepKey);
        const content = request.stepKey.startsWith('content-layout-supplement-prefix:') ? '' : reply(request.stepKey);
        return { requestId: 'r', content, reasoningContent: '', toolCalls: [], finishReason: 'stop', aborted: false, reused: false, usage: {}, billing: { status: 'billed', amount: 0n } };
      },
    };
    return { ai, calls };
  };
  const stagesOf = (record: FakeRun) => record.stages.filter((stage) => stage.stage === 'layout-checking');
  const lead = `<!-- app:block -->\n<p id="s_f001_lead">${SUPPLEMENT_TEXT}</p>\n\n`;
  const layoutOf = (entry: { task: Record<string, unknown> | null }) => (entry.task as any).layout;

  beforeEach(() => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime, contentGenerationOptions: { ...OPTIONS, layoutCheck: true } });
    fake.exportFormat = { page: { orientation: 'portrait' } };
  });

  it('进入：图片保护并保存状态；检测（全部 AI 叶子的工作区正文、所选模板、本轮目标）发现留白后交给正文会话补写，阶段的提示词与工具与桌面版相同；提交后复查（同一份快照与模板）、写完成日志、整体重新入库，再转换 Word', async () => {
    fake.layoutGaps = [[GAP], []];
    const { ai, calls } = supplementAi();
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.stages.map((stage) => stage.stage)).toEqual(['layout-checking']);
    // 进入：图片保护（已进入时不变）与格式自检的初始状态随检查点保存。
    const entered = record.checkpoints.explicit[0]!;
    expect(entered.progress).toBe(92);
    expect((entered.task as any).writing.protection).toEqual({ active: true });
    expect((entered.task as any).tableCleanup).toEqual({ tool: null, saved: true });
    expect(layoutOf(entered)).toEqual({ tool: { layout: layoutCheckModule.createLayoutCheckState(), attempts: {}, warmups: 0 } });
    // 检测：全部 AI 叶子的工作区正文，配图按配图工具的对应关系换成产物 id，所选模板与本轮目标；之后进入补写（随检查点保存）。
    const first = fake.layoutInspections[0]!;
    expect([...first.sections.keys()]).toEqual(AI_LEAVES);
    expect(first.sections.get(LEAF(1))).toBe(sectionHtml(1));
    expect(first.images[IMAGE_PATH]).toBe(IMAGE_ARTIFACT);
    expect(first.images['http://x/a.png']).toBeUndefined();
    expect(first.exportFormat).toEqual({ page: { orientation: 'portrait' } });
    expect(first.snapshot).toEqual({ projectName: null, exportTemplateScope: undefined, outline: OUTLINE });
    expect(first.targetIds).toEqual(AI_LEAVES);
    const inspected = layoutOf(record.checkpoints.explicit[1]!).tool.layout;
    expect(inspected).toMatchObject({ status: 'supplementing', jobs: [{ section_id: LEAF(1), file: contentSectionFile(LEAF(1)), gaps: [GAP] }] });
    // 阶段：与桌面版 layout-checking 相同。
    const stage = stagesOf(record)[0]!;
    expect(stage.stageIndex).toBe(5);
    expect(stage.prompt).toBe(desktopLayoutTools.buildLayoutPrompt(inspected));
    expect(stage.prompt).toBe(layoutCheckModule.buildLayoutPrompt(inspected));
    expect(stage.tools).toEqual(desktopLayoutTools.LAYOUT_TOOLS.map((tool) => (tool === 'report-failure' ? 'request-termination' : tool)));
    expect(stage.tools).toEqual(layoutStage.CONTENT_LAYOUT_TOOLS);
    expect(stage.jsonSchemas).toBeUndefined();
    expect(Object.keys(stage.longTools!)).toEqual(['supplement-layout-sections']);
    expect(stage.outputFile).toBe('正文生成结果.json');
    expect(stage.maxExecutionRetries).toBe(1);
    expect(await stage.retryPrompt!({ reason: 'x', attempt: 1, maxRetries: 1 })).toBe('继续之前的任务');
    // 工具执行：一处一次请求（不预热），补写段落插在图片块之前；提示词之后的检查点带上工具的状态（已提交）。
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(new RegExp(`^content-layout-supplement:${LEAF(1)}:[0-9a-f]{16}:1:1$`));
    expect(record.toolResults).toEqual([{ sections: 1, completed: 1, failed: [] }]);
    expect(record.workspace.get(contentSectionFile(LEAF(1)))).toBe(`${paragraph(1)}\n${lead}${FIGURE}`);
    expect((record.checkpoints.after as any).layout.tool.layout).toMatchObject({ status: 'supplementing', submission: {}, completed_section_ids: [LEAF(1)] });
    // 提交后待复查（随检查点保存），复查用同一份快照与模板、读补写后的正文。
    const submitted = layoutOf(record.checkpoints.explicit.find((item) => layoutOf(item)?.tool.layout.status === 'rechecking')!);
    expect(submitted.tool.layout.submission).toBeNull();
    expect(fake.layoutInspections).toHaveLength(2);
    expect(fake.layoutInspections[1]!.snapshot).toBe(first.snapshot);
    expect(fake.layoutInspections[1]!.exportFormat).toBe(first.exportFormat);
    expect(fake.layoutInspections[1]!.sections.get(LEAF(1))).toBe(`${paragraph(1)}\n${lead}${FIGURE}`);
    // 完成：完成日志与桌面版 onLayoutProgress 相同，补写后的正文整体重新入库（配图换成产物 id）。
    expect(server.logs).toContain('格式补写：补写 1 处。复查未发现需要补写的明显页栏留白。');
    expect(fake.writingSaved).toHaveLength(1);
    const saved = fake.writingSaved[0]!;
    expect(saved.signature).toBe('sig-1');
    expect(saved.input.bodies.map((body: { nodeId: string }) => body.nodeId)).toEqual(AI_LEAVES);
    expect(saved.input.bodies[0].html).toContain(`<p id="s_f001_lead">${SUPPLEMENT_TEXT}</p>`);
    expect(saved.input.bodies[0].html).toContain(`data-app-asset-ref="${IMAGE_ARTIFACT}"`);
    expect(saved.input.images).toEqual({ artifactIds: [IMAGE_ARTIFACT], jobIds: ['job-1'] });
    expect(server.logs.at(-1)).toMatch(/^格式自检后的正文已保存，6 个小节，共 \d+ 字。$/);
    expect(record.checkpoints.explicit.at(-1)).toMatchObject({
      task: { tableCleanup: { tool: null, saved: true }, layout: { tool: { layout: { status: 'completed', remaining_gaps: [] } }, saved: true } },
      progress: 92,
    });
    // 之后进入小节 Word 转换。
    expect(fake.conversionCalls).toEqual([{ targetIds: AI_LEAVES, conversion: null }]);
  });

  it('没有留白：直接完成（与桌面版相同的日志），不发提示词、不请求模型、不重新入库', async () => {
    const { ai, calls } = supplementAi();
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.stages).toEqual([]);
    expect(calls).toEqual([]);
    expect(fake.layoutInspections).toHaveLength(1);
    expect(server.logs).toEqual(['格式自检完成，未发现本次目标小节中需要补写的明显页栏留白。']);
    expect(fake.writingSaved).toEqual([]);
    expect(layoutOf(record.checkpoints.explicit.at(-1)!)).toEqual({
      tool: { layout: { ...layoutCheckModule.createLayoutCheckState(), status: 'completed' }, attempts: {}, warmups: 0 },
      saved: true,
    });
  });

  it('生成配置没有打开格式自检：去表格之后直接转换 Word（与桌面版不传检测入口相同），检查点中没有格式自检的状态', async () => {
    fake.state = baseState({ contentGenerationPlans: plans, contentGenerationRuntime: runtime });
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task({ tableCleanup: undefined }) } });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(fake.layoutInspections).toEqual([]);
    expect(record.checkpoints.explicit.every((item) => !('layout' in (item.task ?? {})))).toBe(true);
    expect(fake.conversionCalls).toHaveLength(1);
  });

  it('Agent 没有调用工具就结束：重发阶段提示词（与桌面版 continueTask 相同），调用后复查完成；复查后仍有留白时写进完成日志', async () => {
    fake.layoutGaps = [[GAP], [REMAINING]];
    const { agent, record } = fakeAgent({ resumed: true, files, layoutCalls: [false, true] });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai: supplementAi().ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    const stages = stagesOf(record);
    expect(stages).toHaveLength(2);
    expect(stages[1]!.prompt).toBe(stages[0]!.prompt);
    expect(server.logs).toContain('格式补写：补写 1 处。格式自检补写后仍有 1 处明显留白，本轮不再补写：第3页第1栏约4.2cm');
    expect(layoutOf(record.checkpoints.explicit.at(-1)!).tool.layout.remaining_gaps).toEqual([REMAINING]);
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('补写失败的位置记入完成日志（与桌面版相同）；正文未变时仍按补写任务重新入库', async () => {
    fake.layoutGaps = [[GAP], []];
    const { agent, record } = fakeAgent({ resumed: true, files });
    const server = await runServer(agent, { checkpoint: { agent: {}, task: task() }, ai: supplementAi(() => '<p>不可用</p>').ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    expect(record.toolResults).toEqual([{ sections: 1, completed: 0, failed: [{ number: '1.1', title: '建设目标', figure_id: 's_f001', reason: '只输出一段纯文本，不使用 HTML 标签' }] }]);
    expect(server.logs).toContain('格式补写：补写 0 处，1 处未补写——1.1 建设目标 图 s_f001 前（只输出一段纯文本，不使用 HTML 标签）。复查未发现需要补写的明显页栏留白。');
    expect(record.workspace.get(contentSectionFile(LEAF(1)))).toBe(sectionHtml(1));
    expect(fake.writingSaved).toHaveLength(1);
  });

  it('补写结果的注入样本：带 HTML 标签（含事件属性）的回复两次都不可用时本处失败、不写回；实体与引号按纯文本转义写回，不产生新元素', async () => {
    fake.layoutGaps = [[GAP], []];
    const tagged = fakeAgent({ resumed: true, files });
    const injected = supplementAi(() => '<img src=x onerror=alert(1)>下图展示了施工组织与责任分工的安排');
    const rejected = await runServer(tagged.agent, { checkpoint: { agent: {}, task: task() }, ai: injected.ai });
    expect(rejected.error).toMatchObject(CONVERSION_REACHED);
    expect(injected.calls).toHaveLength(2);
    expect(tagged.record.toolResults).toEqual([{ sections: 1, completed: 0, failed: [expect.objectContaining({ reason: '只输出一段纯文本，不使用 HTML 标签' })] }]);
    expect(tagged.record.workspace.get(contentSectionFile(LEAF(1)))).toBe(sectionHtml(1));
    // 日志只写固定的原因，不写模型输出。
    expect(rejected.logs.join('\n')).not.toContain('onerror');

    fake.layoutGaps = [[GAP], []];
    fake.writingSaved = [];
    const escaped = fakeAgent({ resumed: true, files });
    const text = '下图&lt;b&gt;展示了施工组织与责任分工的"安排"';
    const server = await runServer(escaped.agent, { checkpoint: { agent: {}, task: task() }, ai: supplementAi(() => text).ai });
    expect(server.error).toMatchObject(CONVERSION_REACHED);
    const html = escaped.record.workspace.get(contentSectionFile(LEAF(1)))!;
    expect(html).toBe(`${paragraph(1)}\n<!-- app:block -->\n<p id="s_f001_lead">下图&amp;lt;b&amp;gt;展示了施工组织与责任分工的"安排"</p>\n\n${FIGURE}`);
    expect(fake.writingSaved[0]!.input.bodies[0].html).not.toContain('<b>');
  });

  it('提交校验：去表格已完成时检查残留数据表格（复查后保留表格的小节豁免），与桌面版 validateContentStageSubmission 相同；去表格没有进入时不检查', async () => {
    const table = '<!-- app:block -->\n<table id="s_t001" data-app-preset="headerRow"><caption>工期</caption><thead><tr><th scope="col">项目</th><th scope="col">天数</th></tr></thead><tbody><tr><td>工期</td><td>30</td></tr></tbody></table>';
    const withTables = { ...files, [contentSectionFile(LEAF(2))]: `${paragraph(2)}\n\n${table}`, [contentSectionFile(LEAF(3))]: `${paragraph(3)}\n\n${table}` };
    const cleanup = { ...tableModule.completeTableCleanup({ ...tableModule.createTableCleanupState(), submission: {} }), remaining_section_ids: [LEAF(3)] };
    fake.layoutGaps = [[GAP], []];
    const cleaned = await runServer(fakeAgent({ resumed: true, files: withTables }).agent, {
      checkpoint: { agent: {}, task: task({ tableCleanup: { tool: { cleanup, attempts: {} }, saved: true } }) },
      ai: supplementAi().ai,
    });
    expect(cleaned.error).toMatchObject(CONVERSION_REACHED);
    // 只有第 2 节报残留表格（第 3 节在复查后保留表格的小节中）。
    const { agent, record } = fakeAgent({ resumed: true, files: withTables });
    fake.layoutGaps = [[GAP], []];
    await runServer(agent, { checkpoint: { agent: {}, task: task({ tableCleanup: { tool: { cleanup, attempts: {} }, saved: true } }) }, ai: supplementAi().ai });
    expect(record.reports.at(-1)!.issues).toEqual([{ severity: 'quality', message: tableModule.CONTENT_TABLE_ISSUE_MESSAGE }]);
    const skipped = fakeAgent({ resumed: true, files: withTables });
    fake.layoutGaps = [[GAP], []];
    await runServer(skipped.agent, { checkpoint: { agent: {}, task: task() }, ai: supplementAi().ai });
    expect(skipped.record.reports.at(-1)!.issues).toEqual([]);
  });

  it('续跑：检测或复查中暂停后先继续程序工作（不发提示词）；补写要求已发出时只发“继续之前的任务”，已提交时不再请求模型', async () => {
    // 检测前暂停（状态为 checking）：重新检测，没有留白时直接完成。
    const checking = await runServer(fakeAgent({ resumed: true, files }).agent, {
      checkpoint: { agent: {}, task: task({ writing: { ...writing, protection: { active: true } }, layout: { tool: { layout: layoutCheckModule.createLayoutCheckState(), attempts: {}, warmups: 0 } } }) },
    });
    expect(checking.error).toMatchObject(CONVERSION_REACHED);
    expect(fake.layoutInspections).toHaveLength(1);

    // 提交后、复查前暂停（rechecking）：只复查，不发提示词、不再请求模型；补写已写进正文，重新入库。
    fake.layoutInspections = [];
    const supplemented = { ...files, [contentSectionFile(LEAF(1))]: `${paragraph(1)}\n${lead}${FIGURE}` };
    const rechecking = {
      ...layoutCheckModule.createLayoutCheckState(),
      status: 'rechecking',
      jobs: [{ section_id: LEAF(1), file: contentSectionFile(LEAF(1)), original_words: 10, gaps: [GAP] }],
      completed_section_ids: [LEAF(1)],
      submission: null,
    };
    const recheckRun = fakeAgent({ resumed: true, files: supplemented, promptedStage: 'layout-checking' });
    const { ai, calls } = supplementAi();
    const recheck = await runServer(recheckRun.agent, {
      checkpoint: { agent: {}, task: task({ writing: { ...writing, protection: { active: true } }, layout: { tool: { layout: rechecking, attempts: {}, warmups: 0 } } }) },
      ai,
    });
    expect(recheck.error).toMatchObject(CONVERSION_REACHED);
    expect(recheckRun.record.stages).toEqual([]);
    expect(calls).toEqual([]);
    expect(fake.layoutInspections).toHaveLength(1);
    expect(recheck.logs[0]).toBe('格式补写：补写 1 处。复查未发现需要补写的明显页栏留白。');
    expect(fake.writingSaved).toHaveLength(1);

    // 补写中暂停（要求已发出、工具已提交）：只发“继续之前的任务”，工具直接返回保存的结果。
    fake.writingSaved = [];
    fake.layoutInspections = [];
    const submitted = { ...rechecking, status: 'supplementing', submission: {}, failed_gaps: [] };
    const resumedRun = fakeAgent({ resumed: true, files: supplemented, promptedStage: 'layout-checking' });
    const again = supplementAi();
    const resumed = await runServer(resumedRun.agent, {
      checkpoint: { agent: {}, task: task({ writing: { ...writing, protection: { active: true } }, layout: { tool: { layout: submitted, attempts: { x: 1 }, warmups: 0 } } }) },
      ai: again.ai,
    });
    expect(resumed.error).toMatchObject(CONVERSION_REACHED);
    expect(stagesOf(resumedRun.record).map((stage) => stage.prompt)).toEqual(['继续之前的任务']);
    expect(again.calls).toEqual([]);
    expect(resumedRun.record.toolResults).toEqual([{ sections: 1, completed: 1, failed: [] }]);
    expect(fake.layoutInspections).toHaveLength(1);
    expect(fake.writingSaved).toHaveLength(1);

    // 已结束：续跑直接转换 Word，不打开沙箱。
    fake.conversionCalls = [];
    const done = fakeAgent({ resumed: true });
    const finished = { tool: { layout: { ...rechecking, status: 'completed', remaining_gaps: [] }, attempts: {}, warmups: 0 }, saved: true };
    const after = await runServer(done.agent, { checkpoint: { agent: {}, task: task({ layout: finished }) } });
    expect(after.error).toMatchObject(CONVERSION_REACHED);
    expect(done.record.opened).toEqual([]);
    expect(fake.conversionCalls).toHaveLength(1);
  });

  it('自检失败即任务失败（代码与原因来自导出与测量）；正文文件过大时按自检失败处理；没有模板、签名不符时失败', async () => {
    fake.layoutGaps = [new JobError('RENDER_LAYOUT_FAILED', '版式测量失败')];
    const failed = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task() } });
    expect(failed.error).toMatchObject({ code: 'RENDER_LAYOUT_FAILED', message: '版式测量失败' });

    // 自检读取全部 AI 叶子：任一节过大时自检失败（从已进入的检查点开始，进入时的读取不在其中）。
    const { agent } = fakeAgent({ resumed: true, files });
    const run = await agent.open();
    const readFiles = run.readFiles.bind(run);
    (run as any).readFiles = async (paths: readonly string[], options?: { maxFileBytes?: number }) => {
      const result = new Map(await readFiles(paths, options));
      const big = contentSectionFile(LEAF(6));
      if (result.has(big) && paths.length > 1) result.set(big, { size: 10 * 1024 * 1024, data: null });
      return result;
    };
    const entered = { tool: { layout: layoutCheckModule.createLayoutCheckState(), attempts: {}, warmups: 0 } };
    const tooLarge = await runServer(agent, { checkpoint: { agent: {}, task: task({ writing: { ...writing, protection: { active: true } }, layout: entered }) } });
    expect(tooLarge.error).toMatchObject({ code: 'EXPORT_LAYOUT_SECTION_INVALID', message: `格式自检失败：${contentSectionFile(LEAF(6))} 过大，无法读取` });

    fake.exportFormat = null;
    const template = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: task() } });
    expect(template.error).toMatchObject({ code: 'TECHNICAL_PLAN_TEMPLATE_REQUIRED' });
    fake.exportFormat = { page: {} };

    // 进入之后输入变化：读取快照前核对签名。
    const changing = fakeAgent({ resumed: true, files });
    const changingRun = await changing.agent.open();
    const checkpoint = changingRun.checkpoint.bind(changingRun);
    (changingRun as any).checkpoint = async (...args: Parameters<typeof checkpoint>) => {
      await checkpoint(...args);
      fake.signature = 'sig-2';
    };
    const changed = await runServer(changing.agent, { checkpoint: { agent: {}, task: task() } });
    fake.signature = 'sig-1';
    expect(changed.error).toMatchObject({ code: 'TECHNICAL_PLAN_INPUT_CHANGED' });
    expect(fake.layoutInspections).toHaveLength(1);
  });

  it('检查点：格式自检的状态在去表格结束之前、转换已开始而格式自检没有结束、打开格式自检而没有格式自检的状态时都不可用', async () => {
    const entered = { tool: { layout: layoutCheckModule.createLayoutCheckState(), attempts: {}, warmups: 0 } };
    for (const bad of [
      task({ tableCleanup: undefined, layout: entered }),
      task({ layout: entered, wordConversion: { converted: [] } }),
      task({ wordConversion: { converted: [] } }),
      task({ layout: { tool: entered.tool, saved: true } }),
      task({ layout: { tool: null } }),
      task({ layout: { tool: entered.tool, extra: 1 } }),
    ]) {
      const server = await runServer(fakeAgent({ resumed: true, files }).agent, { checkpoint: { agent: {}, task: bad } });
      expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_FAILED', message: '正文生成的检查点不可用，请重新开始' });
    }
    expect(layoutStage.parseContentLayoutStageState(undefined)).toBeNull();
    expect(fake.conversionCalls).toEqual([]);
  });

  describe('格式自检中失败后重试（与桌面版 continuingLayout 相同）', () => {
    const FAILED = '00000000-0000-4000-8000-0000000000f1';
    const SOURCE = { version: 1, session: 's.jsonl', stage: 'layout-checking', stageIndex: 5, promptedStage: 'layout-checking', snapshot: 'snap-1' };

    it('接着失败任务的会话（保留阶段）：不再写作与之前的阶段，沿用格式自检的状态，只发“继续之前的任务”；开始日志与桌面版相同（不数已有正文）；完成后入库并转换', async () => {
      const supplementing = {
        ...layoutCheckModule.createLayoutCheckState(),
        status: 'supplementing',
        jobs: [{ section_id: LEAF(1), file: contentSectionFile(LEAF(1)), original_words: 10, gaps: [GAP] }],
      };
      const failedTask = task({ writing: { ...writing, protection: { active: true } }, layout: { tool: { layout: supplementing, attempts: {}, warmups: 0 } } });
      fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task: failedTask };
      fake.layoutGaps = [[]];
      const desktopRun = await runDesktop(
        // 桌面版按运行进度的阶段判断（进入格式自检时为 layout-checking）。
        { ...fake.state, contentGenerationRuntime: { ...runtime, phase: 'layout-checking' }, desktopContentGenerationTask: { status: 'error', stats: { content: {} } } },
        null,
        { retryFailedSections: true },
        { phase: 'layout-checking', prompted_stage: 'layout-checking', layout_check: supplementing },
      );
      const { agent, record } = fakeAgent({ stage: 'layout-checking', promptedStage: 'layout-checking', files });
      const server = await runServer(agent, { retryOf: FAILED, ai: supplementAi().ai });
      expect(server.error).toMatchObject(CONVERSION_REACHED);
      expect(record.opened).toEqual([{ continueFrom: SOURCE, retainStages: true }]);
      expect(record.stages.map((stage) => stage.stage)).toEqual(['layout-checking']);
      expect(record.stages[0]!.prompt).toBe('继续之前的任务');
      const startLogs = server.logs.slice(0, server.logs.indexOf('全文一致性审计为必做阶段，正文扩写完成后将使用 Agent 检查并修复事实冲突。') + 1);
      expect(startLogs[0]).toBe('继续正文任务，共 6 个小节。');
      expect(startLogs[1]).toMatch(/^文本模型并发上限：/);
      expect(desktopRun.logs.slice(0, startLogs.length)).toEqual(startLogs);
      expect(fake.writingSaved).toHaveLength(1);
      expect(fake.conversionCalls).toHaveLength(1);
    });

    it('去表格已结束、格式自检没有进入，或格式自检已结束而转换没有开始：不能重试', async () => {
      const finished = { tool: { layout: { ...layoutCheckModule.createLayoutCheckState(), status: 'completed' }, attempts: {}, warmups: 0 }, saved: true };
      for (const failedTask of [task(), task({ layout: finished })]) {
        fake.retry = { jobId: FAILED, regenerate: false, state: structuredClone(SOURCE), task: failedTask };
        const server = await runServer(fakeAgent().agent, { retryOf: FAILED });
        expect(server.error).toMatchObject({ code: 'TECHNICAL_PLAN_CONTENT_RETRY_UNAVAILABLE' });
      }
      expect(fake.layoutInspections).toEqual([]);
    });
  });
});
