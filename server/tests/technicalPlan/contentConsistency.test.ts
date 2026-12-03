// 一致性审计的纯逻辑（src/technicalPlan/contentConsistency.ts，路线图第 8 步 8.10f1）。与桌面版逐条核对：
// - fixtures/contentConsistencyCases.json 由 fixtures/generateContentConsistencyExpected.mjs 用桌面版（cheerio 1.2.0）预先生成并提交：
//   审计用的段落文本、阶段提示词、工具的名称与说明、提交校验的问题、完成日志；
// - extract / recheck：桌面版 extractConsistencyLedger 与 recheck-sections 在临时工作区中的执行（模型为按脚本回复的替身）。这里用本模块的
//   审计范围、台账复用、核对请求与结果整理、台账记录按同样的顺序重放，每次请求（含预热）、台账与台账文件都与桌面版相同；
// - search / repair / complete：search-sections 的结果，repair-sections 的派发计划（交给子会话的任务与要求）、各次保存的状态、各节结果
//   （含改动的段落）、程序清单与交给模型的结果，complete-consistency-round 登记的结论都与桌面版相同。
//   工具的执行（计费、步骤键、读写工作区、子会话）随 8.10f2 / 8.10f3，那时的执行函数另有测试。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/ai/gateway.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import {
  auditBlocks,
  blockChanges,
  buildConsistencyPrompt,
  buildLedgerMarkdown,
  collectConsistencySubmissionIssues,
  COMPLETE_CONSISTENCY_ROUND_TOOL,
  COMPLETE_CONSISTENCY_ROUND_TOOL_DESCRIPTION,
  COMPLETE_CONSISTENCY_ROUND_TOOL_LABEL,
  completeConsistencyAudit,
  CONSISTENCY_LEDGER_FILE,
  CONSISTENCY_LEDGER_JSON,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  CONSISTENCY_PENDING_MESSAGE,
  CONSISTENCY_REPAIR_TITLE,
  CONSISTENCY_TOOLS,
  CONSISTENCY_WARMUP_LOG_TITLE,
  consistencyAuditScope,
  consistencyCompletedLog,
  consistencyExtractionRequest,
  consistencyExtractionWarmupMessages,
  ConsistencyExtractionOutputError,
  consistencyHtmlHash,
  consistencyLedgerFailureLog,
  consistencyLedgerJson,
  consistencyRecheckResult,
  consistencyRepairResponse,
  consistencyRepairResults,
  createConsistencyState,
  mergeConsistencyRepairResults,
  parseConsistencyLedger,
  parseConsistencyState,
  planConsistencyRecheck,
  planConsistencyRepair,
  recordExtractionProgress,
  recordLedgerFailure,
  recordLedgerSuccess,
  RECHECK_SECTIONS_TOOL,
  RECHECK_SECTIONS_TOOL_DESCRIPTION,
  RECHECK_SECTIONS_TOOL_LABEL,
  registerConsistencyRepair,
  REPAIR_SECTIONS_TOOL,
  REPAIR_SECTIONS_TOOL_DESCRIPTION,
  REPAIR_SECTIONS_TOOL_LABEL,
  reuseConsistencyLedger,
  SEARCH_SECTIONS_TOOL,
  SEARCH_SECTIONS_TOOL_DESCRIPTION,
  SEARCH_SECTIONS_TOOL_LABEL,
  searchConsistencySections,
  searchScopeSections,
  sectionAuditText,
  settleConsistencyRepair,
  startConsistencyRepair,
  submitConsistencyRound,
  type ConsistencyAuditScope,
  type ConsistencyLedger,
  type ConsistencyOutlineItem,
  type ConsistencyRepairTask,
  type ConsistencyState,
  type ConsistencySubmission,
} from '../../src/technicalPlan/contentConsistency.ts';

interface Workspace {
  name: string;
  targets: ContentWritingTarget[];
  completed?: ContentWritingTarget[];
  outline?: ConsistencyOutlineItem[];
  facts?: string;
  files: Record<string, string>;
  ledger?: ConsistencyLedger;
}
interface RecordedCall {
  kind: 'warmup' | 'json';
  logTitle: string;
  attempt?: number;
  progressLabel?: string;
  failureMessage?: string;
  messages: ChatMessage[];
  reply?: unknown;
  error?: string;
}
type Replies = Record<string, unknown>;
interface Cases {
  tools: { stage_tools: string[]; ledger_json: string; ledger_file: string; entries: { name: string; label: string; description: string; executionMode: string | null }[] };
  auditText: { name: string; html: string; expected: string }[];
  extract: (Workspace & { replies: Replies; checkChanges: boolean; expected: { calls: RecordedCall[]; ledger?: ConsistencyLedger; error?: string; ledgerJson: unknown; ledgerMarkdown: string | null } })[];
  prompt: { name: string; state: { status: ConsistencyState['status'] }; hasKnowledgeBase: boolean; completed: ContentWritingTarget[]; expected: string }[];
  search: Workspace & { cases: { name: string; params: { keywords: string[]; section_ids?: string[] }; expected: unknown }[] };
  recheck: (Workspace & {
    state: Partial<ConsistencyState>;
    params: { section_ids: string[] };
    replies: Replies;
    expected: { calls: RecordedCall[]; result?: unknown; error?: string; protectedCount: number; ledgerJson: unknown; ledgerMarkdown: string | null };
  })[];
  repair: (Workspace & {
    task: ConsistencyRepairTask;
    list?: unknown;
    edits: Record<string, { html?: string; status: string; error?: string; [key: string]: unknown }>;
    editing: string[];
    restored: string[];
    state: ConsistencyState;
    expected: {
      received: { jobs: unknown; targets: string[]; title: string; preloadInput: boolean; instructions: string; failedBefore: string[] }[];
      saves: unknown[];
      response?: unknown;
      details?: { results: unknown; restored: string[] };
      error?: string;
      list: unknown;
      files: Record<string, string | null>;
    };
  })[];
  submission: (Workspace & { state: ConsistencyState; expected: unknown })[];
  complete: { params: ConsistencySubmission; result: unknown; state: unknown; pendingError: string; notRunningError: string };
  completedLog: { remaining_issues: string[]; expected: string }[];
}

const cases = JSON.parse(readFileSync(new URL('./fixtures/contentConsistencyCases.json', import.meta.url), 'utf8')) as Cases;
const DEFAULT_FACTS = '## 项目\n服务期一年，项目经理 1 名。';

const scopeOf = (workspace: Workspace): ConsistencyAuditScope =>
  consistencyAuditScope({
    targets: workspace.targets,
    completedSections: workspace.completed ?? [],
    outline: workspace.outline ?? [],
    existingFiles: new Set(Object.keys(workspace.files)),
  });
const htmlOf = (workspace: Workspace) => new Map(Object.entries(workspace.files));

// 按脚本取回同一回复（与生成脚本相同：“日志标题#第几次”或日志标题，没有时为空结果）。
function scripted(replies: Replies) {
  const counts = new Map<string, number>();
  return (logTitle: string): unknown => {
    const attempt = (counts.get(logTitle) ?? 0) + 1;
    counts.set(logTitle, attempt);
    return replies[`${logTitle}#${attempt}`] ?? replies[logTitle] ?? { issues: [], facts: [] };
  };
}

// 桌面版 checkLedgerSections 的重放：多于一节时先预热，各节依次发出请求（并发提交，记录顺序即发出顺序），成功写入结果、失败记下原因。
function replayChecks(input: { ledger: ConsistencyLedger; pending: ContentWritingTarget[]; files: Map<string, string>; facts: string; replies: Replies; calls: RecordedCall[] }): ConsistencyLedger {
  const { pending, files, facts, calls } = input;
  let ledger = input.ledger;
  let index = 0;
  if (pending.length > 1) {
    expect(calls[index]).toEqual({ kind: 'warmup', logTitle: CONSISTENCY_WARMUP_LOG_TITLE, messages: consistencyExtractionWarmupMessages(facts) });
    index += 1;
  }
  const reply = scripted(input.replies);
  for (const section of pending) {
    const html = files.get(section.file)!;
    const request = consistencyExtractionRequest(section, html, facts);
    const call = calls[index]!;
    index += 1;
    expect({ logTitle: call.logTitle, progressLabel: call.progressLabel, failureMessage: call.failureMessage, messages: call.messages }).toEqual({
      logTitle: request.logTitle,
      progressLabel: request.progressLabel,
      failureMessage: request.failureMessage,
      messages: request.messages,
    });
    const output = reply(request.logTitle);
    expect(call.reply).toEqual(output);
    if (output === 'ai-error') {
      ledger = recordLedgerFailure(ledger, section.id, '模型服务暂时不可用');
      continue;
    }
    try {
      ledger = recordLedgerSuccess(ledger, section, html, request.parse(output));
      expect(call.error).toBeUndefined();
    } catch (error) {
      expect(error).toBeInstanceOf(ConsistencyExtractionOutputError);
      expect((error as Error).message).toBe(call.error);
      ledger = recordLedgerFailure(ledger, section.id, (error as Error).message);
    }
  }
  expect(calls).toHaveLength(index);
  return ledger;
}

describe('审计用的段落（与桌面版 sectionAuditText 相同）', () => {
  it.each(cases.auditText)('$name', ({ html, expected }) => {
    expect(sectionAuditText(html)).toBe(expected);
  });

  it('块内 id 与没有文字的块', () => {
    expect(auditBlocks('<p>前</p><p></p><div id="d"><p id="a">甲</p><figure id="f"><img alt="x"></figure><template><p id="t">模板</p></template></div>')).toEqual([
      { id: '第1块', text: '前', ids: ['第1块'] },
      { id: 'd', text: '甲', ids: ['d', 'a', 'f'] },
    ]);
  });

  it('修复前后改动的段落：变化、新增在前，删去的在后', () => {
    const before = '<p id="a">甲</p><p id="b">乙</p><p id="c">丙</p>';
    const after = '<p id="a">甲</p><p id="n">新</p><p id="c">丙改</p>';
    expect(blockChanges(before, after)).toEqual([
      { block_id: 'n', before: '', after: '新' },
      { block_id: 'c', before: '丙', after: '丙改' },
      { block_id: 'b', before: '乙', after: '' },
    ]);
    expect(blockChanges(before, before)).toEqual([]);
  });
});

describe('台账提取（与桌面版 extractConsistencyLedger 的执行相同）', () => {
  it.each(cases.extract)('$name', (run) => {
    const scope = scopeOf(run);
    const files = htmlOf(run);
    const stored = parseConsistencyLedger(run.ledger ?? null);
    const { ledger: start, pending, unchanged } = reuseConsistencyLedger({ sections: scope.sections, stored, html: files, checkChanges: run.checkChanges });
    expect(run.expected.error).toBeUndefined();
    if (unchanged) {
      // 沿用台账、不重写文件（桌面版返回新建的台账对象，内容为沿用的结果）。
      expect(run.expected.calls).toEqual([]);
      expect(start).toEqual(run.expected.ledger);
      expect(run.expected.ledgerJson).toEqual(run.ledger);
      expect(run.expected.ledgerMarkdown).toBeNull();
      return;
    }
    const ledger = replayChecks({ ledger: start, pending, files, facts: run.facts ?? DEFAULT_FACTS, replies: run.replies, calls: run.expected.calls });
    expect(ledger).toEqual(run.expected.ledger);
    expect(JSON.parse(consistencyLedgerJson(ledger))).toEqual(run.expected.ledgerJson);
    expect(buildLedgerMarkdown(scope.sections, ledger)).toBe(run.expected.ledgerMarkdown);
    expect(parseConsistencyLedger(JSON.parse(consistencyLedgerJson(ledger)))).toEqual(ledger);
  });

  it('核对失败的说明', () => {
    expect(consistencyLedgerFailureLog(2)).toBe('2 个小节一致性核对失败，已写入台账交由主 Agent 重新核对或自行核对。');
  });

  it('需要比对正文时缺少小节的 HTML 是程序错误', () => {
    const section = { id: 's', number: '1', title: 't', file: 'a.html' };
    const stored: ConsistencyLedger = { version: 2, sections: { s: { version: 2, hash: 'h', issues: [], facts: [] } }, failures: {} };
    expect(() => reuseConsistencyLedger({ sections: [section], stored, html: new Map(), checkChanges: true })).toThrow(TypeError);
    expect(reuseConsistencyLedger({ sections: [section], stored, html: new Map(), checkChanges: false }).unchanged).toBe(true);
  });

  it('问题或事实不是数组时不可用（桌面版为 V8 的 TypeError，见差异第 3 项）', () => {
    const request = consistencyExtractionRequest({ id: 's', number: '1', title: 't', file: 'a.html' }, '<p id="a">文</p>', '事实');
    expect(() => request.parse({ issues: 'x', facts: [] })).toThrow(ConsistencyExtractionOutputError);
    expect(() => request.parse({ issues: [], facts: { a: 1 } })).toThrow(ConsistencyExtractionOutputError);
    expect(request.parse(null)).toEqual({ issues: [], facts: [] });
    expect(request.parse(['x'])).toEqual({ issues: [], facts: [] });
  });

  it('台账的形状校验', () => {
    expect(parseConsistencyLedger(null)).toBeNull();
    const entry = { version: 2, hash: 'h', issues: [{ block_id: '', type: 't', problem: 'p', evidence: '', suggestion: '' }], facts: [{ block_id: '', category: 'c', subject: 's', value: 'v', quote: '' }] };
    expect(parseConsistencyLedger({ version: 2, sections: { a: entry }, failures: { b: '原因' } })).not.toBeNull();
    for (const bad of [
      { version: 2, sections: {}, failures: { b: 1 } },
      { version: 2, sections: { a: { ...entry, reference: false } }, failures: {} },
      { version: 2, sections: { a: { ...entry, facts: [{ subject: 's' }] } }, failures: {} },
      { version: 2, sections: [], failures: {} },
      { sections: {}, failures: {} },
      'x',
    ]) {
      expect(() => parseConsistencyLedger(bad)).toThrow('一致性台账不合法');
    }
    expect(consistencyHtmlHash('a')).toBe('ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
  });
});

describe('阶段提示词（与桌面版 buildConsistencyPrompt 相同）', () => {
  it.each(cases.prompt)('$name', ({ state, hasKnowledgeBase, completed, expected }) => {
    const scope = scopeOf({ name: '', targets: [{ id: 'sec-1', number: '1.1', title: '第 1 节', file: '正文/sec-1.html' }], completed, files: { '正文/sec-1.html': '', '正文/ref-1.html': '' } });
    expect(buildConsistencyPrompt(state, { hasKnowledgeBase, incremental: scope.references.length > 0 })).toBe(expected);
  });
});

describe('工具（与桌面版相同）', () => {
  it('阶段工具、台账文件与各工具的名称、标签与说明', () => {
    expect(CONSISTENCY_TOOLS).toEqual(cases.tools.stage_tools);
    expect(CONSISTENCY_LEDGER_JSON).toBe(cases.tools.ledger_json);
    expect(CONSISTENCY_LEDGER_FILE).toBe(cases.tools.ledger_file);
    expect(cases.tools.entries).toEqual([
      { name: SEARCH_SECTIONS_TOOL, label: SEARCH_SECTIONS_TOOL_LABEL, description: SEARCH_SECTIONS_TOOL_DESCRIPTION, executionMode: null },
      { name: RECHECK_SECTIONS_TOOL, label: RECHECK_SECTIONS_TOOL_LABEL, description: RECHECK_SECTIONS_TOOL_DESCRIPTION, executionMode: 'sequential' },
      { name: REPAIR_SECTIONS_TOOL, label: REPAIR_SECTIONS_TOOL_LABEL, description: REPAIR_SECTIONS_TOOL_DESCRIPTION, executionMode: 'sequential' },
      { name: COMPLETE_CONSISTENCY_ROUND_TOOL, label: COMPLETE_CONSISTENCY_ROUND_TOOL_LABEL, description: COMPLETE_CONSISTENCY_ROUND_TOOL_DESCRIPTION, executionMode: 'sequential' },
    ]);
  });

  it.each(cases.search.cases)('search-sections：$name', ({ params, expected }) => {
    const scope = scopeOf(cases.search);
    const files = htmlOf(cases.search);
    const sections = searchScopeSections(scope.sections, params.section_ids).map((section) => ({ section, html: files.get(section.file)! }));
    expect(searchConsistencySections(sections, params)).toEqual(expected);
    // 交给检索的小节已按 section_ids 筛选时结果相同。
    expect(searchConsistencySections(scope.sections.map((section) => ({ section, html: files.get(section.file)! })), params)).toEqual(expected);
  });

  it.each(cases.recheck)('recheck-sections：$name', (run) => {
    if (run.state.status !== 'running') {
      expect(run.expected.error).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
      return;
    }
    const scope = scopeOf(run);
    const files = htmlOf(run);
    const stored = parseConsistencyLedger(run.ledger ?? null) ?? { version: 2, sections: {}, failures: {} };
    const { pending, skipped } = planConsistencyRecheck(run.params.section_ids, scope.sections, stored);
    const ledger = replayChecks({ ledger: stored, pending, files, facts: run.facts ?? DEFAULT_FACTS, replies: run.replies, calls: run.expected.calls });
    expect(consistencyRecheckResult(run.params.section_ids, skipped, ledger)).toEqual(run.expected.result);
    expect(JSON.parse(consistencyLedgerJson(ledger))).toEqual(run.expected.ledgerJson ?? JSON.parse(consistencyLedgerJson(stored)));
    expect(buildLedgerMarkdown(scope.sections, ledger)).toBe(run.expected.ledgerMarkdown);
    expect(run.expected.protectedCount).toBe(1);
  });

  it.each(cases.repair)('repair-sections：$name', (run) => {
    if (run.state.status !== 'running') {
      expect(run.expected.error).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
      return;
    }
    const scope = scopeOf(run);
    const plan = planConsistencyRepair({ task: run.task, targets: scope.targets, references: scope.references, editing: new Set(run.editing) });
    const ids = plan.jobs.map((job) => job.section_id);
    const registered = registerConsistencyRepair(run.state, ids);
    if (plan.jobs.length) {
      expect(run.expected.received).toEqual([
        { jobs: plan.jobs, targets: scope.targets.map((section) => section.id), title: CONSISTENCY_REPAIR_TITLE, preloadInput: true, instructions: plan.instructions, failedBefore: registered.failed_sections },
      ]);
    } else {
      expect(run.expected.received).toEqual([]);
    }
    const edited = plan.jobs.map((job) => {
      const { html: _html, ...result } = run.edits[job.section_id]!;
      return { section_id: job.section_id, ...result };
    });
    const byFile = (map: Record<string, string | null>) => new Map(scope.targets.map((section) => [section.id, map[section.file] ?? '']));
    const results = consistencyRepairResults({ order: plan.order, edited, skipped: plan.skipped, before: byFile(run.files), after: byFile(run.expected.files) });
    const settled = settleConsistencyRepair(registered, edited.filter((item) => item.status === 'success').map((item) => item.section_id));
    expect(run.expected.saves).toEqual([registered, settled]);
    expect(run.expected.details).toEqual({ results, restored: plan.jobs.length ? run.restored : [] });
    expect(mergeConsistencyRepairResults((run.list ?? null) as Parameters<typeof mergeConsistencyRepairResults>[0], results)).toEqual(run.expected.list);
    expect(consistencyRepairResponse(results, plan.jobs.length ? run.restored : [])).toEqual(run.expected.response);
  });

  it('complete-consistency-round：只登记结论', () => {
    const state = { status: 'running', failed_sections: [], remaining_issues: [], summary: '' } as unknown as ConsistencyState;
    expect(submitConsistencyRound(state, cases.complete.params)).toEqual(cases.complete.state);
    expect(cases.complete.result).toEqual({ submitted: true });
    expect(cases.complete.pendingError).toBe(CONSISTENCY_PENDING_MESSAGE);
    expect(cases.complete.notRunningError).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
  });
});

describe('提交校验与状态', () => {
  it.each(cases.submission)('提交校验：$name', (run) => {
    const scope = scopeOf(run);
    expect(collectConsistencySubmissionIssues(run.state, scope.sections, parseConsistencyLedger(run.ledger ?? null))).toEqual(run.expected);
  });

  it('待完成项不在审计范围中是程序错误', () => {
    const state = { ...createConsistencyState(), failed_sections: ['x'], submission: { summary: '', remaining_issues: [] } };
    expect(() => collectConsistencySubmissionIssues(state, [], null)).toThrow(TypeError);
  });

  it.each(cases.completedLog)('完成日志 $remaining_issues', ({ remaining_issues, expected }) => {
    expect(consistencyCompletedLog({ remaining_issues })).toBe(expected);
  });

  it('进入、核对进度、比对修复与提交通过后结束', () => {
    const created = createConsistencyState();
    expect(created).toEqual({ status: 'extracting', extract_completed: 0, extract_total: 0, remaining_issues: [], failed_sections: [], summary: '', submission: null });
    const running = startConsistencyRepair(recordExtractionProgress(created, 2, 3));
    expect(running).toMatchObject({ status: 'running', extract_completed: 2, extract_total: 3 });
    expect(() => completeConsistencyAudit(running, [])).toThrow(TypeError);
    const submitted = submitConsistencyRound(settleConsistencyRepair(registerConsistencyRepair(running, ['a', 'b']), ['a']), {
      summary: '已统一',
      remaining_issues: ['甲'],
      manually_checked_section_ids: ['c'],
    });
    const completed = completeConsistencyAudit(submitted, ['按次数放行的问题']);
    expect(completed).toEqual({
      ...submitted,
      status: 'completed',
      summary: '已统一',
      manually_checked_section_ids: ['c'],
      remaining_issues: ['甲', '按次数放行的问题'],
      failed_sections: ['b'],
      repaired_section_ids: ['a'],
      submission: null,
    });
    for (const state of [created, running, submitted, completed]) expect(parseConsistencyState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(parseConsistencyState(undefined)).toBeNull();
    for (const bad of [
      { ...created, status: 'done' },
      { ...created, extract_total: -1 },
      { ...created, failed_sections: [1] },
      { ...created, repaired_section_ids: 'a' },
      { ...created, submission: { summary: '', remaining_issues: [1] } },
      { ...created, submission: { summary: '', remaining_issues: [], manually_checked_section_ids: 'x' } },
      [],
    ]) {
      expect(() => parseConsistencyState(bad)).toThrow('一致性审计状态不合法');
    }
  });
});
