// agent 沙箱入口的业务工具桩（server/sandbox/agent/tools.mjs，路线图第 8 步 8.6c1）：
// - 桩的参数 schema 与 worker 登记的相同（去掉 description 后逐项比较），面向模型的名字与桌面版相同；
// - callBusinessTool：只发 POST /v1/tools/call、令牌只在 Authorization 中、请求体只有 { name, arguments }；
//   200 取 result；401 / 409 JOB_NOT_RUNNING 为 fatal（TOKEN_INVALID / RUN_ENDED）；其他 4xx 带 worker 的说明（截短）；
//   5xx、响应不合法、过大、无限长、不响应、连不上、中止只给固定说明，不带出响应正文；
// - 桩的行为：pending 时以相同参数再次调用；报告失败 / 用户选择终止时结束会话；fatal 时结束会话；选择继续时把 instruction 交给模型；
// - generate-sections（8.10c2b2）：名称、标签与说明和桌面版 contentGenerationAgent.cjs 相同（有无知识库两种说明），长时调用的 pending
//   以相同参数再次调用并给出进度提示，结果按紧凑的 JSON 交给模型；
// - check-word-count（8.10c3b1）：名称、标签与说明和桌面版 contentGenerationWordTools.cjs 相同，长时调用的处理与 generate-sections 相同；
// - fix-submission-issues（8.10c3b3）：名称、标签与说明和桌面版 contentGenerationEditTools.cjs 相同，长时调用的处理与 generate-sections 相同；
// - list-section-images、apply-section-images（8.10d2）：名称、标签与说明和桌面版 contentGenerationImageTools.cjs 及 worker 一侧
//   （sectionImageToolDescriptions）相同，清单与任务文件的路径相同，长时调用的处理与 generate-sections 相同；
// - render-html-image、render-mermaid-image（8.10d3a）：名称、标签与说明和桌面版及 worker 一侧相同（HTML 配图版式优化开启与关闭），
//   任务文件的路径相同；有未成功或未回填的项时为错误结果（isError，与桌面版相同）；
// - generate-section-images（8.10d3b）：同上（含 AI 生图风格的选项与 HTML 配图版式优化开启与关闭）；
// - adjust-word-count（8.10e2）：名称、标签与说明和桌面版及 worker 一侧（contentWordAdjust.ts）相同，长时调用的处理与 check-word-count 相同；
// - remove-section-tables（8.10e4）：名称、标签与说明和桌面版及 worker 一侧（contentTableCleanup.ts）相同，长时调用的处理与 adjust-word-count 相同；
// - recheck-sections（8.10f2）：名称、标签、说明与参数和桌面版 contentGenerationConsistencyTools.cjs 及 worker 一侧（contentConsistency.ts）
//   相同（参数另限定长度与项数），长时调用的处理与 adjust-word-count 相同；
// - search-sections、repair-sections、complete-consistency-round（8.10f3）：同上（search-sections 改为 sequential，参数另封闭并限定长度与
//   项数），长时调用的处理与 recheck-sections 相同；
// - supplement-layout-sections（8.10h3）：名称、标签与说明和桌面版 contentGenerationLayoutTools.cjs 及 worker 一侧（contentLayoutCheck.ts）
//   相同，长时调用的处理与 remove-section-tables 相同。
// 真实的 Pi 经真实路由调用桩的流程见 tests/agent/piBusinessTools.test.ts。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { askUserTool } from '../../src/agent/askUserTool.ts';
import { reportFailureTool } from '../../src/agent/reportFailureTool.ts';
import { requestTerminationTool } from '../../src/agent/requestTerminationTool.ts';
import { generateAgentToken } from '../../src/agent/token.ts';
import { agentToolRegistry } from '../../src/agent/toolRegistry.ts';
import { generateSectionsTool } from '../../src/technicalPlan/contentSectionGeneration.ts';
import { checkWordCountTool } from '../../src/technicalPlan/contentWordCount.ts';
import { submissionFixTool } from '../../src/technicalPlan/contentSubmissionFix.ts';
import { applySectionImagesTool, listSectionImagesTool } from '../../src/technicalPlan/contentSectionImageTools.ts';
import { renderHtmlImageTool, renderMermaidImageTool } from '../../src/technicalPlan/contentSectionImageRender.ts';
import { generateSectionImagesTool } from '../../src/technicalPlan/contentSectionImageGeneration.ts';
import { ADJUST_WORD_COUNT_TOOL_DESCRIPTION, ADJUST_WORD_COUNT_TOOL_LABEL } from '../../src/technicalPlan/contentWordAdjust.ts';
import { adjustWordCountTool } from '../../src/technicalPlan/contentWordAdjustTool.ts';
import { REMOVE_SECTION_TABLES_TOOL_DESCRIPTION, REMOVE_SECTION_TABLES_TOOL_LABEL } from '../../src/technicalPlan/contentTableCleanup.ts';
import { removeSectionTablesTool } from '../../src/technicalPlan/contentTableCleanupTool.ts';
import { RECHECK_SECTIONS_TOOL_DESCRIPTION, RECHECK_SECTIONS_TOOL_LABEL } from '../../src/technicalPlan/contentConsistency.ts';
import { recheckSectionsTool } from '../../src/technicalPlan/contentConsistencyLedger.ts';
import {
  COMPLETE_CONSISTENCY_ROUND_TOOL_DESCRIPTION,
  COMPLETE_CONSISTENCY_ROUND_TOOL_LABEL,
  REPAIR_SECTIONS_TOOL_DESCRIPTION,
  REPAIR_SECTIONS_TOOL_LABEL,
  SEARCH_SECTIONS_TOOL_DESCRIPTION,
  SEARCH_SECTIONS_TOOL_LABEL,
} from '../../src/technicalPlan/contentConsistency.ts';
import { completeConsistencyRoundTool, repairSectionsTool, searchSectionsTool } from '../../src/technicalPlan/contentConsistencyTools.ts';
import { SUPPLEMENT_LAYOUT_SECTIONS_TOOL_DESCRIPTION, SUPPLEMENT_LAYOUT_SECTIONS_TOOL_LABEL } from '../../src/technicalPlan/contentLayoutCheck.ts';
import { supplementLayoutSectionsTool } from '../../src/technicalPlan/contentLayoutSupplementTool.ts';
import { CONTENT_IMAGES_LIST_FILE as SERVER_IMAGES_LIST_FILE, SECTION_IMAGE_TOOL_LABELS, sectionImageToolDescriptions } from '../../src/technicalPlan/contentSectionImages.ts';
import { CONTENT_SUBMISSION_ISSUES_FILE as SERVER_ISSUES_FILE } from '../../src/technicalPlan/contentSubmission.ts';
import { CONTENT_SECTIONS_TASK_FILE as SERVER_TASK_FILE } from '../../src/technicalPlan/contentSectionWriting.ts';
import { CONTENT_WRITING_KNOWLEDGE_INDEX_FILE, SECTION_MODIFICATION_IMAGE_TASK_DIRS, taskFilePath } from '../../src/technicalPlan/contentWriting.ts';
import { BUSINESS_TOOLS } from '../../sandbox/agent/protocol.mjs';
import {
  callBusinessTool,
  CONTENT_IMAGES_LIST_FILE as SANDBOX_IMAGES_LIST_FILE,
  CONTENT_SECTIONS_TASK_FILE,
  CONTENT_SUBMISSION_ISSUES_FILE as SANDBOX_ISSUES_FILE,
  createBusinessToolStubs,
  KNOWLEDGE_INDEX_FILE,
  MAX_TOOL_ERROR_CHARS,
  MAX_TOOL_RESPONSE_BYTES,
  modelToolName,
  ToolCallError,
} from '../../sandbox/agent/tools.mjs';

const TOKEN = generateAgentToken();
// TypeBox 在 sandbox/agent/node_modules 中（CI 在单元测试前安装，类型检查时尚未安装），运行时按路径加载。
const TYPEBOX_URL = new URL('../../sandbox/agent/node_modules/typebox/build/index.mjs', import.meta.url).href;
const { Type } = (await import(TYPEBOX_URL)) as { Type: unknown };

/** 去掉 description，只比较约束。 */
function constraints(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(constraints);
  if (typeof schema !== 'object' || schema === null) return schema;
  const entries = Object.entries(JSON.parse(JSON.stringify(schema)) as Record<string, unknown>)
    .filter(([key]) => key !== 'description')
    .map(([key, value]) => [key, key === 'required' && Array.isArray(value) ? [...value].sort() : constraints(value)]);
  return Object.fromEntries(entries.sort(([a], [b]) => String(a).localeCompare(String(b))));
}

const noop = async () => ({});

// 桌面版的工具定义（加载方式与 tests/technicalPlan/contentSectionWriting.test.ts 相同：前端依赖换成桩）。
const require = createRequire(import.meta.url);
const desktopStub: unknown = new Proxy(function stubbed() {}, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : desktopStub),
  apply: () => desktopStub,
  construct: () => desktopStub as object,
});
function loadDesktop(path: string): any {
  const Module = require('node:module') as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
  const original = Module._load;
  const ajv = require('ajv') as unknown;
  Module._load = function load(request: string, parent: unknown, isMain: boolean) {
    if (request === 'ajv') return ajv;
    if (['cheerio', 'docx', 'electron', 'image-size', 'mime-types'].includes(request)) return desktopStub;
    return original.call(this, request, parent, isMain);
  };
  try {
    return require(path);
  } finally {
    Module._load = original;
  }
}
const desktopConsistency = loadDesktop('../../../client/electron/services/contentGenerationConsistencyTools.cjs') as {
  createContentGenerationConsistencyTools(options: Record<string, unknown>, context: Record<string, unknown>): { name: string; label: string; description: string; executionMode: string; parameters: unknown }[];
};
const desktopLayout = loadDesktop('../../../client/electron/services/contentGenerationLayoutTools.cjs') as {
  createContentGenerationLayoutTools(options: Record<string, unknown>, context: Record<string, unknown>): { name: string; label: string; description: string; executionMode: string; parameters: unknown }[];
};
const desktopAgent = loadDesktop('../../../client/electron/services/contentGenerationAgent.cjs') as {
  createContentGenerationTools(options: Record<string, unknown>, context: Record<string, unknown>): { name: string; label: string; description: string; executionMode: string }[];
};
const workspaces: string[] = [];
afterAll(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
});
function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'business-tools-'));
  workspaces.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content, 'utf8');
  }
  return dir;
}

describe('桩的定义', () => {
  it('参数 schema 与 worker 登记的相同；面向模型的名字：request-termination 为 report-failure', () => {
    const stubs = createBusinessToolStubs({ Type, names: [...BUSINESS_TOOLS], call: noop, end: () => {} });
    const server = { 'ask-user': askUserTool, 'report-failure': reportFailureTool, 'request-termination': requestTerminationTool, 'generate-sections': generateSectionsTool, 'check-word-count': checkWordCountTool, 'fix-submission-issues': submissionFixTool, 'list-section-images': listSectionImagesTool, 'apply-section-images': applySectionImagesTool, 'generate-section-images': generateSectionImagesTool, 'render-html-image': renderHtmlImageTool, 'render-mermaid-image': renderMermaidImageTool, 'adjust-word-count': adjustWordCountTool, 'remove-section-tables': removeSectionTablesTool, 'recheck-sections': recheckSectionsTool, 'search-sections': searchSectionsTool, 'repair-sections': repairSectionsTool, 'complete-consistency-round': completeConsistencyRoundTool, 'supplement-layout-sections': supplementLayoutSectionsTool } as const;
    BUSINESS_TOOLS.forEach((name, index) => {
      expect(constraints(stubs[index]!.parameters)).toEqual(constraints(server[name].argumentsSchema));
      expect(stubs[index]!.name).toBe(modelToolName(name));
      // 生产登记中有同名的工具。
      expect(agentToolRegistry.get(name)).toBeDefined();
    });
    expect(stubs.map((stub) => stub.name)).toEqual(['ask-user', 'report-failure', 'report-failure', 'generate-sections', 'check-word-count', 'fix-submission-issues', 'list-section-images', 'apply-section-images', 'generate-section-images', 'render-html-image', 'render-mermaid-image', 'adjust-word-count', 'remove-section-tables', 'recheck-sections', 'search-sections', 'repair-sections', 'complete-consistency-round', 'supplement-layout-sections']);
    expect(stubs[2]!.label).toBe('请求终止任务');
    // 问题按纯文本显示（#84）：提示中不要求 Markdown。
    expect(stubs[0]!.promptGuidelines!.join('\n')).toContain('不要使用 Markdown');
    expect(() => createBusinessToolStubs({ Type, names: ['openxml'], call: noop, end: () => {} })).toThrow();
  });

  it('generate-sections：名称、标签与说明与桌面版相同（有无知识库），任务文件与知识库索引的路径与服务端相同', () => {
    expect(CONTENT_SECTIONS_TASK_FILE).toBe(SERVER_TASK_FILE);
    expect(KNOWLEDGE_INDEX_FILE).toBe(CONTENT_WRITING_KNOWLEDGE_INDEX_FILE);
    for (const hasKnowledgeBase of [false, true]) {
      const dir = workspace(hasKnowledgeBase ? { [KNOWLEDGE_INDEX_FILE]: '[]' } : {});
      const [stub] = createBusinessToolStubs({ Type, names: ['generate-sections'], call: noop, end: () => {}, workspaceDir: dir });
      const desktop = desktopAgent.createContentGenerationTools({ hasKnowledgeBase }, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null }).find((tool) => tool.name === 'generate-sections')!;
      expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
        name: desktop.name,
        label: desktop.label,
        description: desktop.description,
        executionMode: desktop.executionMode,
      });
      expect(stub!.description.includes('知识库等')).toBe(hasKnowledgeBase);
    }
  });

  it('check-word-count：名称、标签与说明与桌面版相同', () => {
    const dir = workspace({});
    const [stub] = createBusinessToolStubs({ Type, names: ['check-word-count'], call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopAgent.createContentGenerationTools({}, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null }).find((tool) => tool.name === 'check-word-count')!;
    expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
      name: desktop.name,
      label: desktop.label,
      description: desktop.description,
      executionMode: desktop.executionMode,
    });
  });

  it('adjust-word-count：名称、标签与说明与桌面版及 worker 一侧相同', () => {
    const dir = workspace({});
    const [stub] = createBusinessToolStubs({ Type, names: ['adjust-word-count'], call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopAgent.createContentGenerationTools({}, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null }).find((tool) => tool.name === 'adjust-word-count')!;
    expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
      name: desktop.name,
      label: desktop.label,
      description: desktop.description,
      executionMode: desktop.executionMode,
    });
    expect({ label: stub!.label, description: stub!.description }).toEqual({ label: ADJUST_WORD_COUNT_TOOL_LABEL, description: ADJUST_WORD_COUNT_TOOL_DESCRIPTION });
  });

  it('remove-section-tables：名称、标签与说明与桌面版及 worker 一侧相同', () => {
    const dir = workspace({});
    const [stub] = createBusinessToolStubs({ Type, names: ['remove-section-tables'], call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopAgent.createContentGenerationTools({}, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null }).find((tool) => tool.name === 'remove-section-tables')!;
    expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
      name: desktop.name,
      label: desktop.label,
      description: desktop.description,
      executionMode: desktop.executionMode,
    });
    expect({ label: stub!.label, description: stub!.description }).toEqual({ label: REMOVE_SECTION_TABLES_TOOL_LABEL, description: REMOVE_SECTION_TABLES_TOOL_DESCRIPTION });
  });

  it('supplement-layout-sections：名称、标签与说明与桌面版及 worker 一侧相同', () => {
    const dir = workspace({});
    const [stub] = createBusinessToolStubs({ Type, names: ['supplement-layout-sections'], call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopLayout.createContentGenerationLayoutTools({ layout: { get: () => null } }, { Type, workspaceDir: dir }).find((tool) => tool.name === 'supplement-layout-sections')!;
    expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
      name: desktop.name,
      label: desktop.label,
      description: desktop.description,
      executionMode: desktop.executionMode,
    });
    expect({ label: stub!.label, description: stub!.description }).toEqual({ label: SUPPLEMENT_LAYOUT_SECTIONS_TOOL_LABEL, description: SUPPLEMENT_LAYOUT_SECTIONS_TOOL_DESCRIPTION });
    expect(constraints(stub!.parameters)).toEqual(constraints(desktop.parameters));
  });

  it('recheck-sections：名称、标签、说明与参数与桌面版及 worker 一侧相同（服务端另限定每项长度与项数）', () => {
    const dir = workspace({});
    const [stub] = createBusinessToolStubs({ Type, names: ['recheck-sections'], call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopConsistency.createContentGenerationConsistencyTools({}, { Type, workspaceDir: dir }).find((tool) => tool.name === 'recheck-sections')!;
    expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
      name: desktop.name,
      label: desktop.label,
      description: desktop.description,
      executionMode: desktop.executionMode,
    });
    expect({ label: stub!.label, description: stub!.description }).toEqual({ label: RECHECK_SECTIONS_TOOL_LABEL, description: RECHECK_SECTIONS_TOOL_DESCRIPTION });
    // 参数的说明相同；约束只多出每项长度与项数的上限。
    expect(JSON.parse(JSON.stringify(stub!.parameters)).properties.section_ids.description).toBe((desktop.parameters as any).properties.section_ids.description);
    const relaxed = JSON.parse(JSON.stringify(stub!.parameters));
    delete relaxed.properties.section_ids.maxItems;
    delete relaxed.properties.section_ids.items.maxLength;
    expect(constraints(relaxed)).toEqual(constraints(desktop.parameters));
  });

  it('search-sections、repair-sections、complete-consistency-round：名称、标签、说明与参数说明与桌面版及 worker 一侧相同（参数另封闭并限定长度与项数）', () => {
    const dir = workspace({});
    const names = ['search-sections', 'repair-sections', 'complete-consistency-round'];
    const stubs = createBusinessToolStubs({ Type, names, call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopConsistency.createContentGenerationConsistencyTools({}, { Type, workspaceDir: dir });
    const server = {
      'search-sections': { label: SEARCH_SECTIONS_TOOL_LABEL, description: SEARCH_SECTIONS_TOOL_DESCRIPTION },
      'repair-sections': { label: REPAIR_SECTIONS_TOOL_LABEL, description: REPAIR_SECTIONS_TOOL_DESCRIPTION },
      'complete-consistency-round': { label: COMPLETE_CONSISTENCY_ROUND_TOOL_LABEL, description: COMPLETE_CONSISTENCY_ROUND_TOOL_DESCRIPTION },
    } as const;
    /** 去掉 Web 版另加的上限与封闭（additionalProperties、maxItems、maxLength）。 */
    const relax = (schema: unknown): unknown => {
      if (Array.isArray(schema)) return schema.map(relax);
      if (typeof schema !== 'object' || schema === null) return schema;
      return Object.fromEntries(Object.entries(schema).filter(([key]) => !['additionalProperties', 'maxItems', 'maxLength'].includes(key)).map(([key, value]) => [key, relax(value)]));
    };
    const descriptions = (schema: unknown) => Object.fromEntries(Object.entries((JSON.parse(JSON.stringify(schema)) as { properties: Record<string, { description?: string }> }).properties).map(([key, value]) => [key, value.description]));
    names.forEach((name, index) => {
      const stub = stubs[index]!;
      const tool = desktop.find((item) => item.name === name)!;
      expect({ name: stub.name, label: stub.label, description: stub.description }).toEqual({ name: tool.name, label: tool.label, description: tool.description });
      expect({ label: stub.label, description: stub.description }).toEqual(server[name as keyof typeof server]);
      // 桌面版 search-sections 为并行执行，这里与其他长时工具相同为 sequential。
      expect(stub.executionMode).toBe('sequential');
      expect(tool.executionMode).toBe(name === 'search-sections' ? undefined : 'sequential');
      expect(descriptions(stub.parameters)).toEqual(descriptions(tool.parameters));
      expect(constraints(relax(JSON.parse(JSON.stringify(stub.parameters))))).toEqual(constraints(relax(JSON.parse(JSON.stringify(tool.parameters)))));
    });
  });

  it('fix-submission-issues：名称、标签与说明与桌面版相同；问题清单路径与 worker 一侧相同', () => {
    const dir = workspace({});
    const [stub] = createBusinessToolStubs({ Type, names: ['fix-submission-issues'], call: noop, end: () => {}, workspaceDir: dir });
    const desktop = desktopAgent.createContentGenerationTools({}, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null }).find((tool) => tool.name === 'fix-submission-issues')!;
    expect({ name: stub!.name, label: stub!.label, description: stub!.description, executionMode: stub!.executionMode }).toEqual({
      name: desktop.name,
      label: desktop.label,
      description: desktop.description,
      executionMode: desktop.executionMode,
    });
    expect(SANDBOX_ISSUES_FILE).toBe(SERVER_ISSUES_FILE);
  });

  it('list-section-images、apply-section-images：名称、标签与说明与桌面版及 worker 一侧相同（HTML 配图版式优化不影响这两个工具）', () => {
    const dir = workspace({});
    const stubs = createBusinessToolStubs({ Type, names: ['list-section-images', 'apply-section-images'], call: noop, end: () => {}, workspaceDir: dir });
    for (const htmlImageOptimization of [false, true]) {
      const tools = desktopAgent.createContentGenerationTools({ generationOptions: { htmlImageOptimization } }, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null });
      for (const stub of stubs) {
        const desktop = tools.find((tool) => tool.name === stub.name)!;
        expect({ name: stub.name, label: stub.label, description: stub.description, executionMode: stub.executionMode }).toEqual({
          name: desktop.name,
          label: desktop.label,
          description: desktop.description,
          executionMode: desktop.executionMode,
        });
        expect(stub.label).toBe(SECTION_IMAGE_TOOL_LABELS[stub.name]);
        expect(stub.description).toBe(sectionImageToolDescriptions(htmlImageOptimization)[stub.name]);
      }
    }
    expect(SANDBOX_IMAGES_LIST_FILE).toBe(SERVER_IMAGES_LIST_FILE);
  });

  it('generate-section-images、render-html-image、render-mermaid-image：名称、标签与说明与桌面版及 worker 一侧相同（HTML 配图版式优化开启与关闭），任务文件路径相同', () => {
    const dir = workspace({});
    const taskKey = { 'generate-section-images': 'images', 'render-html-image': 'renderHtml', 'render-mermaid-image': 'renderMermaid' } as const;
    for (const htmlImageOptimization of [false, true]) {
      const stubs = createBusinessToolStubs({ Type, names: ['generate-section-images', 'render-html-image', 'render-mermaid-image'], call: noop, end: () => {}, workspaceDir: dir, htmlImageOptimization });
      const tools = desktopAgent.createContentGenerationTools({ generationOptions: { htmlImageOptimization } }, { Type: desktopStub, workspaceDir: dir, setActiveTools: () => {}, baseline: null });
      for (const stub of stubs) {
        const desktop = tools.find((tool) => tool.name === stub.name)!;
        expect({ name: stub.name, label: stub.label, description: stub.description, executionMode: stub.executionMode }).toEqual({
          name: desktop.name,
          label: desktop.label,
          description: desktop.description,
          executionMode: desktop.executionMode,
        });
        expect(stub.label).toBe(SECTION_IMAGE_TOOL_LABELS[stub.name]);
        expect(stub.description).toBe(sectionImageToolDescriptions(htmlImageOptimization)[stub.name]);
        expect(stub.description).toContain(taskFilePath(taskKey[stub.name as keyof typeof taskKey]));
      }
    }
    // 不传时按关闭给出（入口的请求随 8.10d5 带上设置）。
    for (const stub of createBusinessToolStubs({ Type, names: ['generate-section-images', 'render-html-image'], call: noop, end: () => {}, workspaceDir: dir })) {
      expect(stub.description).toBe(sectionImageToolDescriptions(false)[stub.name]);
    }
    // 生图风格的选项（沙箱中单独写出）与服务端相同；版式优化开启时说明不同。
    expect(sectionImageToolDescriptions(true)['generate-section-images']).not.toBe(sectionImageToolDescriptions(false)['generate-section-images']);
  });

  it('章节重写（8.11d1，sectionModification）：五个配图工具的说明与 worker 一侧的单节修改子目录相同（与桌面版的对照见 contentSectionImages.test.ts）', () => {
    const dir = workspace({});
    const names = ['list-section-images', 'apply-section-images', 'generate-section-images', 'render-html-image', 'render-mermaid-image'] as const;
    const taskKey = { 'apply-section-images': 'applyImages', 'generate-section-images': 'images', 'render-html-image': 'renderHtml', 'render-mermaid-image': 'renderMermaid' } as const;
    for (const htmlImageOptimization of [false, true]) {
      const stubs = createBusinessToolStubs({ Type, names: [...names], call: noop, end: () => {}, workspaceDir: dir, htmlImageOptimization, sectionModification: true });
      const plain = createBusinessToolStubs({ Type, names: [...names], call: noop, end: () => {}, workspaceDir: dir, htmlImageOptimization });
      for (const stub of stubs) {
        expect(stub.description).toBe(sectionImageToolDescriptions(htmlImageOptimization, SECTION_MODIFICATION_IMAGE_TASK_DIRS)[stub.name]);
        // 对照组：不是章节重写时为正文生成的目录，两者不同。
        expect(plain.find((tool) => tool.name === stub.name)!.description).toBe(sectionImageToolDescriptions(htmlImageOptimization)[stub.name]);
        expect(stub.description).not.toBe(plain.find((tool) => tool.name === stub.name)!.description);
        if (stub.name in taskKey) {
          const key = taskKey[stub.name as keyof typeof taskKey];
          expect(stub.description).toContain(taskFilePath(key, SECTION_MODIFICATION_IMAGE_TASK_DIRS.taskDir));
          expect(stub.description).not.toContain(taskFilePath(key));
        } else {
          expect(stub.description).toContain('程序清单/单节修改/正文图片清单.json');
        }
      }
    }
  });
});

describe('callBusinessTool', () => {
  type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;
  let server: Server;
  let baseUrl: string;
  let handler: Handler;
  const received: Array<{ method: string | undefined; url: string | undefined; headers: IncomingMessage['headers']; body: string }> = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ method: request.method, url: request.url, headers: request.headers, body });
        handler(request, response, body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    received.length = 0;
  });

  const json = (status: number, value: unknown): Handler => (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  const call = (options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    callBusinessTool({ baseUrl, token: TOKEN, name: 'ask-user', args: { question: '选哪个', options: [] }, ...options });
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolCallError);
    return error as ToolCallError;
  };

  it('只发 POST /v1/tools/call，令牌只在 Authorization 中，请求体只有 name 与 arguments；200 取 result', async () => {
    handler = json(200, { result: { answered: true, answer: '甲' } });
    expect(await call()).toEqual({ answered: true, answer: '甲' });
    expect(received).toHaveLength(1);
    const [entry] = received;
    expect([entry!.method, entry!.url]).toEqual(['POST', '/v1/tools/call']);
    expect(entry!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(entry!.body)).toEqual({ name: 'ask-user', arguments: { question: '选哪个', options: [] } });
    expect(entry!.body).not.toContain(TOKEN);
    handler = json(200, { result: null });
    expect(await call()).toBeNull();
  });

  it('401 → TOKEN_INVALID；409 JOB_NOT_RUNNING → RUN_ENDED；其他 4xx 带 worker 的说明（截短），不是 fatal', async () => {
    handler = json(401, { error: { code: 'AGENT_TOKEN_INVALID', message: '令牌无效' } });
    expect((await failure(call())).fatalCode).toBe('TOKEN_INVALID');
    handler = json(409, { error: { code: 'JOB_NOT_RUNNING', message: '任务不在执行中' } });
    expect((await failure(call())).fatalCode).toBe('RUN_ENDED');
    for (const [status, code, message] of [
      [400, 'AGENT_TOOL_INVALID_ARGUMENTS', '工具参数不合法：/options must NOT have fewer than 2 items'],
      [403, 'AGENT_TOOL_NOT_IN_STAGE', '当前阶段不能调用 ask-user，请只使用当前阶段说明的工具。'],
      [404, 'AGENT_TOOL_NOT_FOUND', '工具不存在或本任务不能使用'],
      [409, 'AGENT_QUESTION_PENDING', '已有一个问题在等待用户回答'],
      [429, 'AGENT_TOOL_RATE_LIMIT', '调用工具 ask-user 过于频繁，请稍后再试'],
    ] as const) {
      handler = json(status, { error: { code, message } });
      const error = await failure(call());
      expect(error.fatalCode).toBeNull();
      expect(error.message).toBe(message);
    }
    handler = json(400, { error: { code: 'X', message: '长'.repeat(MAX_TOOL_ERROR_CHARS + 100) } });
    expect(Array.from((await failure(call())).message)).toHaveLength(MAX_TOOL_ERROR_CHARS);
  });

  it('5xx、响应不合法、过大、无限长、不响应、连不上、中止：固定说明，不带出响应正文', async () => {
    const generic = '平台暂时无法执行该工具，请稍后重试';
    const cases: Handler[] = [
      json(500, { error: { code: 'INTERNAL', message: 'database password is hunter2' } }),
      json(502, { error: { message: 'upstream secret' } }),
      (_request, response) => response.end('not json'),
      json(200, { notResult: 'secret' }),
      json(200, ['secret']),
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(`{"result":"${'x'.repeat(MAX_TOOL_RESPONSE_BYTES)}"}`);
      },
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        const timer = setInterval(() => response.write('x'.repeat(64 * 1024)), 1);
        response.on('close', () => clearInterval(timer));
      },
      (_request, response) => response.writeHead(302, { location: 'http://example.com/' }).end(),
      json(400, { error: { code: 'X', message: '   ' } }),
    ];
    for (const next of cases) {
      handler = next;
      const error = await failure(call());
      expect(error.fatalCode).toBeNull();
      expect(error.message).toBe(generic);
    }
    handler = () => {};
    expect((await failure(call({ timeoutMs: 200 }))).message).toBe(generic);
    const controller = new AbortController();
    const pending = call({ signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect((await failure(pending)).message).toBe('工具调用已中止');
    expect((await failure(callBusinessTool({ baseUrl: 'http://127.0.0.1:1', token: TOKEN, name: 'ask-user', args: {} }))).message).toBe(generic);
  });
});

describe('桩的行为', () => {
  const question = { question: '选哪个', options: [{ label: '甲', custom: false }, { label: '乙', custom: false }] };

  function stubs(responses: Array<unknown | ToolCallError>, names: readonly string[] = ['ask-user', 'report-failure']) {
    const calls: Array<{ name: string; args: unknown }> = [];
    const ended: string[] = [];
    const list = createBusinessToolStubs({
      Type,
      names,
      call: async (name, args) => {
        calls.push({ name, args: structuredClone(args) });
        const next = responses.shift();
        if (next instanceof ToolCallError) throw next;
        return next;
      },
      end: (code) => ended.push(code),
    });
    return { list, calls, ended };
  }

  it('ask-user：pending 时以完全相同的参数再次调用，不交给模型；回答后把结果交给模型', async () => {
    const answer = { answered: true, answer: '甲', selected_option: '甲', is_custom: false };
    const { list, calls, ended } = stubs([{ answered: false, pending: true, message: 'm' }, { answered: false, pending: true, message: 'm' }, answer]);
    const result = await list[0]!.execute('call-1', question);
    expect(calls).toEqual([0, 1, 2].map(() => ({ name: 'ask-user', args: question })));
    expect(JSON.parse(result.content[0]!.text)).toEqual(answer);
    expect(ended).toEqual([]);
  });

  it('report-failure：报告成功后结束会话（REPORTED_FAILURE）', async () => {
    const { list, calls, ended } = stubs([{ reported: true }]);
    await list[1]!.execute('call-1', { reason: '缺少评分表' });
    expect(calls).toEqual([{ name: 'report-failure', args: { reason: '缺少评分表' } }]);
    expect(ended).toEqual(['REPORTED_FAILURE']);
  });

  it('request-termination：pending 再次调用；终止时结束会话；继续时把 instruction 交给模型、不结束；结果不合法时报工具错误', async () => {
    const names = ['request-termination'];
    let run = stubs([{ answered: false, pending: true, message: 'm' }, { terminated: true, reason: 'r' }], names);
    await run.list[0]!.execute('c', { reason: 'r' });
    expect(run.calls.map((item) => item.name)).toEqual(['request-termination', 'request-termination']);
    expect(run.ended).toEqual(['REPORTED_FAILURE']);

    run = stubs([{ terminated: false, selected_option: '补充处理要求', user_reply: '先做第一章', instruction: '用户选择不终止任务，要求继续执行。' }], names);
    const result = await run.list[0]!.execute('c', { reason: 'r' });
    expect(result.content[0]!.text).toBe('用户选择不终止任务，要求继续执行。');
    expect(result.details).toEqual({ terminated: false, selected_option: '补充处理要求', user_reply: '先做第一章' });
    expect(run.ended).toEqual([]);

    run = stubs([{ unexpected: true }], names);
    await expect(run.list[0]!.execute('c', { reason: 'r' })).rejects.toThrow('平台暂时无法执行该工具，请稍后重试');
    expect(run.ended).toEqual([]);
  });

  it('generate-sections：pending 时以相同参数再次调用并给出进度提示，不交给模型；结果按紧凑的 JSON 交给模型；中止时报工具错误', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { total: 2, success: 1, skipped: 0, unresolved: [{ section_id: 'a', status: 'error', error: '失败' }] };
    const run = stubs([pending, pending, done], ['generate-sections']);
    const updates: unknown[] = [];
    const result = await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1, 2].map(() => ({ name: 'generate-sections', args: {} })));
    expect(updates).toHaveLength(2);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
    // ask-user 的 pending 形状（answered: false）不是长时工具的 pending：原样交给模型。
    const other = stubs([{ answered: false, pending: true }], ['generate-sections']);
    expect((await other.list[0]!.execute('c', {})).details).toEqual({ answered: false, pending: true });
    const controller = new AbortController();
    const aborted = stubs([pending, done], ['generate-sections']);
    const call = aborted.list[0]!.execute('c', {}, controller.signal, () => controller.abort());
    await expect(call).rejects.toThrow('工具调用已中止');
    expect(aborted.calls).toHaveLength(1);
  });

  it('check-word-count：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { complete: true, total_words: 10, section_count: 1, missing_count: 0 };
    const run = stubs([pending, done], ['check-word-count']);
    const updates: unknown[] = [];
    const result = await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1].map(() => ({ name: 'check-word-count', args: {} })));
    expect(updates).toHaveLength(1);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it('adjust-word-count：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { initial_words: 1400, final_words: 900, minimum_words: 0, maximum_words: 1000, in_range: true, rewritten: 2, failed: [] };
    const run = stubs([pending, pending, done], ['adjust-word-count']);
    const updates: unknown[] = [];
    const result = await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1, 2].map(() => ({ name: 'adjust-word-count', args: {} })));
    expect(updates).toHaveLength(2);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it('remove-section-tables：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { sections: 2, converted: 1, remaining: [{ number: '1.2', title: '第 2 节', reason: '表格不在顶层' }] };
    const run = stubs([pending, pending, done], ['remove-section-tables']);
    const updates: unknown[] = [];
    const result = await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1, 2].map(() => ({ name: 'remove-section-tables', args: {} })));
    expect(updates).toHaveLength(2);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it('recheck-sections：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { total: 2, success: 1, unresolved: [{ section_id: 's2', status: 'error', error: 'e' }] };
    const run = stubs([pending, pending, done], ['recheck-sections']);
    const updates: unknown[] = [];
    const args = { section_ids: ['s1', 's2'] };
    const result = await run.list[0]!.execute('c', args, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1, 2].map(() => ({ name: 'recheck-sections', args })));
    expect(updates).toHaveLength(2);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it.each(['search-sections', 'repair-sections', 'complete-consistency-round'])('%s：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async (name) => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { total: 1, success: 1, unresolved: [] };
    const run = stubs([pending, done], [name]);
    const updates: unknown[] = [];
    const args = { keywords: ['k'] };
    const result = await run.list[0]!.execute('c', args, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1].map(() => ({ name, args })));
    expect(updates).toHaveLength(1);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it('supplement-layout-sections：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { sections: 2, completed: 1, failed: [{ number: '1.2', title: '第 2 节', figure_id: 'fig-2', reason: '未找到对应的图片块' }] };
    const run = stubs([pending, pending, done], ['supplement-layout-sections']);
    const updates: unknown[] = [];
    const result = await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1, 2].map(() => ({ name: 'supplement-layout-sections', args: {} })));
    expect(updates).toHaveLength(2);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it('fix-submission-issues：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { total: 6, success: 5, skipped: 0, unresolved: [{ section_id: 's6', status: 'error', error: 'e' }] };
    const run = stubs([pending, pending, done], ['fix-submission-issues']);
    const updates: unknown[] = [];
    const result = await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update));
    expect(run.calls).toEqual([0, 1, 2].map(() => ({ name: 'fix-submission-issues', args: {} })));
    expect(updates).toHaveLength(2);
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(run.ended).toEqual([]);
  });

  it('list-section-images、apply-section-images：pending 时以相同参数再次调用并给出进度提示；结果按紧凑的 JSON 交给模型', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const listed = { summary: { new_images: 0 }, results: [] };
    const applied = { total: 1, success: 1, skipped: 0, unresolved: [] };
    const run = stubs([pending, listed, applied], ['list-section-images', 'apply-section-images']);
    const updates: unknown[] = [];
    const args = { section_ids: ['s1'] };
    expect(await run.list[0]!.execute('c', args, undefined, (update) => updates.push(update))).toEqual({ content: [{ type: 'text', text: JSON.stringify(listed) }], details: listed });
    expect(await run.list[1]!.execute('c', {}, undefined, (update) => updates.push(update))).toEqual({ content: [{ type: 'text', text: JSON.stringify(applied) }], details: applied });
    expect(run.calls).toEqual([
      { name: 'list-section-images', args },
      { name: 'list-section-images', args },
      { name: 'apply-section-images', args: {} },
    ]);
    expect(updates).toHaveLength(1);
    expect(run.ended).toEqual([]);
  });

  it('generate-section-images、render-html-image、render-mermaid-image：pending 时以相同参数再次调用；有未成功、未回填或被省略的项时为错误结果', async () => {
    const pending = { completed: false, pending: true, message: 'm' };
    const done = { total: 1, applied: 1, skipped: 0, unresolved: [] };
    const failed = { total: 1, applied: 0, skipped: 0, unresolved: [{ image_id: 'a/b', status: 'error', error: 'e' }] };
    const omitted = { total: 3, applied: 0, skipped: 0, unresolved: [], omitted_unresolved: 3 };
    const generate = stubs([pending, failed, done], ['generate-section-images']);
    const generateUpdates: unknown[] = [];
    expect(await generate.list[0]!.execute('c', {}, undefined, (update) => generateUpdates.push(update))).toEqual({ content: [{ type: 'text', text: JSON.stringify(failed) }], details: failed, isError: true });
    expect(await generate.list[0]!.execute('c', {})).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(generate.calls).toEqual([
      { name: 'generate-section-images', args: {} },
      { name: 'generate-section-images', args: {} },
      { name: 'generate-section-images', args: {} },
    ]);
    expect(generateUpdates).toHaveLength(1);
    expect(generate.ended).toEqual([]);
    const run = stubs([pending, done, failed, omitted], ['render-html-image', 'render-mermaid-image']);
    const updates: unknown[] = [];
    expect(await run.list[0]!.execute('c', {}, undefined, (update) => updates.push(update))).toEqual({ content: [{ type: 'text', text: JSON.stringify(done) }], details: done });
    expect(await run.list[1]!.execute('c', {})).toEqual({ content: [{ type: 'text', text: JSON.stringify(failed) }], details: failed, isError: true });
    expect(await run.list[0]!.execute('c', {})).toEqual({ content: [{ type: 'text', text: JSON.stringify(omitted) }], details: omitted, isError: true });
    expect(run.calls).toEqual([
      { name: 'render-html-image', args: {} },
      { name: 'render-html-image', args: {} },
      { name: 'render-mermaid-image', args: {} },
      { name: 'render-html-image', args: {} },
    ]);
    expect(updates).toHaveLength(1);
    expect(run.ended).toEqual([]);
  });

  it('fatal 错误结束会话（TOKEN_INVALID / RUN_ENDED）并作为工具错误交给模型；其他错误只交给模型', async () => {
    let run = stubs([new ToolCallError('x', 'TOKEN_INVALID')]);
    await expect(run.list[0]!.execute('c', question)).rejects.toThrow();
    expect(run.ended).toEqual(['TOKEN_INVALID']);
    run = stubs([new ToolCallError('x', 'RUN_ENDED')]);
    await expect(run.list[1]!.execute('c', { reason: 'r' })).rejects.toThrow();
    expect(run.ended).toEqual(['RUN_ENDED']);
    run = stubs([new ToolCallError('当前阶段不能调用 ask-user，请只使用当前阶段说明的工具。')]);
    await expect(run.list[0]!.execute('c', question)).rejects.toThrow('当前阶段不能调用 ask-user，请只使用当前阶段说明的工具。');
    expect(run.ended).toEqual([]);
  });
});
