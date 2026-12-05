// 一致性审计的业务工具 search-sections、repair-sections、complete-consistency-round 的执行（src/technicalPlan/contentConsistencyTools.ts，
// 路线图第 8 步 8.10f3）。工作区与子会话换成内存中的替身（经 agent-gw 与真实数据库的长时调用交接见 tests/db/consistencyTools.test.ts）：
// - 8.10f1 对照数据（fixtures/contentConsistencyCases.json，桌面版 cheerio 1.2.0 预先生成）中 search-sections 的 5 次、repair-sections 的
//   4 次与 complete-consistency-round 经执行函数执行：检索结果、子会话的提示词（逐字）、派发时已登记的待完成项、各次保存的状态、交给模型的
//   结果、程序清单与各节文件都与桌面版相同（各节的 facts 不给出，差异第 5 项）；
// - Web 版的差异：任务文件不存在 / 过大 / 不是 JSON / 格式错误 / 项数与 id 长度上限，小节文件不存在或过大，已完成小节的文件不存在时
//   不是参考小节，图片块与派发前的当前文件比对，上次的清单不可用时重新累积、超过上限时只写本批，检索结果超过上限时截去命中；
// - 致命错误按原因抛出（只保存了派发前的登记）、中止、还有编辑批次未结束时不能提交结论。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentChildPromptInput, AgentChildPromptOutcome, AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { AgentToolRequestRejection } from '../../src/agent/toolRequests.ts';
import { agentToolRegistry } from '../../src/agent/toolRegistry.ts';
import { JobInterruptedError, JobTaskLimitError } from '../../src/jobs/definitions.ts';
import {
  COMPLETE_CONSISTENCY_ROUND_TOOL,
  CONSISTENCY_NOT_RUNNING_MESSAGE,
  CONSISTENCY_PENDING_MESSAGE,
  CONSISTENCY_REPAIR_LIST_FILE,
  CONSISTENCY_REPAIR_TITLE,
  planConsistencyRepair,
  REPAIR_SECTIONS_TOOL,
  SEARCH_SECTIONS_TOOL,
  type ConsistencyOutlineItem,
  type ConsistencyRepairResult,
  type ConsistencyRepairTask,
  type ConsistencySearchMatch,
  type ConsistencyState,
  type ConsistencySubmission,
} from '../../src/technicalPlan/contentConsistency.ts';
import {
  boundSearchResult,
  completeConsistencyRoundTool,
  CONSISTENCY_REPAIR_TASK_FILE,
  CONSISTENCY_REPAIR_TASK_MAX_BYTES,
  consistencyRepairListContent,
  createCompleteConsistencyRoundExecutor,
  createRepairSectionsExecutor,
  createSearchSectionsExecutor,
  parseConsistencyRepairList,
  repairSectionsTool,
  searchSectionsTool,
  type ConsistencyStateAccess,
  type RepairSectionsOptions,
} from '../../src/technicalPlan/contentConsistencyTools.ts';
import { CONTENT_IMAGE_BLOCK_MESSAGE } from '../../src/technicalPlan/contentSubmission.ts';
import { contentSectionEditPrompt, createContentSectionEditActivity, type ContentSectionEditActivity } from '../../src/technicalPlan/contentSectionEditing.ts';
import type { ContentWritingTarget } from '../../src/technicalPlan/contentSectionWriting.ts';
import { CONTENT_SECTION_READ_MAX_BYTES } from '../../src/technicalPlan/contentWordCount.ts';

interface Workspace {
  name: string;
  targets: ContentWritingTarget[];
  completed?: ContentWritingTarget[];
  outline?: ConsistencyOutlineItem[];
  files: Record<string, string>;
}
interface RepairCase extends Workspace {
  task: ConsistencyRepairTask;
  list?: unknown;
  edits: Record<string, { html?: string; status: string; error?: string }>;
  editing: string[];
  restored: string[];
  state: ConsistencyState;
  expected: {
    received: { jobs: { section_id: string; instructions: string }[]; instructions: string; failedBefore: string[]; title: string; preloadInput: boolean }[];
    saves: unknown[];
    response?: Record<string, unknown>;
    error?: string;
    list: { results: Record<string, unknown>[] } | undefined;
    files: Record<string, string | null>;
  };
}
interface Cases {
  search: Workspace & { cases: { name: string; params: { keywords: string[]; section_ids?: string[] }; expected: unknown }[] };
  repair: RepairCase[];
  complete: { params: ConsistencySubmission; result: unknown; state: unknown; pendingError: string; notRunningError: string };
}
const cases = JSON.parse(readFileSync(new URL('./fixtures/contentConsistencyCases.json', import.meta.url), 'utf8')) as Cases;

const RULES = '受限 HTML 生成规范全文';
const FACTS_REQUIREMENTS = '缺失事实用占位符';
const SESSION = '2026-12-04T10-00-00-000Z_01a1e18b-3a01-73ab-8e86-dcac529abd40.jsonl';
const done = (fields: Partial<AgentChildPromptOutcome> = {}): AgentChildPromptOutcome => ({ status: 'completed', session: SESSION, turns: 2, reason: null, ...fields });

type Child = (input: AgentChildPromptInput, store: Map<string, Buffer>) => Promise<AgentChildPromptOutcome> | AgentChildPromptOutcome;

/** 内存中的工作区：readFiles 的单个与合计上限与执行者相同（超过的只有大小）。 */
function memoryRun(files: Record<string, string | Buffer>, child: Child = () => done()) {
  const store = new Map(Object.entries(files).map(([path, data]) => [path, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')]));
  const prompts: AgentChildPromptInput[] = [];
  const writes: string[][] = [];
  const run: RepairSectionsOptions['run'] = {
    async readFiles(paths, limits = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      const result = new Map<string, AgentWorkspaceFile>();
      let total = 0;
      for (const path of paths) {
        const data = store.get(path);
        if (!data) continue;
        const keep = data.length <= (limits.maxFileBytes ?? Infinity) && total + data.length <= (limits.maxTotalBytes ?? Infinity);
        if (keep) total += data.length;
        result.set(path, { size: data.length, data: keep ? data : null });
      }
      return result;
    },
    async writeFiles(list) {
      writes.push(list.map((file) => file.path));
      for (const file of list) store.set(file.path, file.data);
    },
    async removeFiles(paths) {
      for (const path of paths) store.delete(path);
    },
    async childPrompt(input) {
      prompts.push(input);
      return child(input, store);
    },
  };
  return { run, store, prompts, writes };
}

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
  return { access, saves, current: () => current };
}

const materialsOf = (workspace: Workspace) => ({
  targets: workspace.targets,
  completedSections: workspace.completed ?? [],
  outline: workspace.outline ?? [],
  rules: RULES,
  factsRequirements: FACTS_REQUIREMENTS,
});
const request = (args: Record<string, unknown> = {}, signal = new AbortController().signal) => ({ requestId: 'r', args, signal });
const sectionOf = (prompt: string, targets: readonly ContentWritingTarget[]) => targets.find((target) => prompt.includes(`文件为 ${target.file}。`))!;
const rejection = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AgentToolRequestRejection);
  return (error as Error).message;
};
/** 桌面版结果中各节的 facts（has_data_tables）Web 版不给出（差异第 5 项）。 */
const withoutFacts = <T extends Record<string, unknown>>(item: T): Omit<T, 'facts'> => {
  const { facts: _facts, ...rest } = item;
  return rest;
};

describe('与桌面版相同（8.10f1 对照数据）', () => {
  it.each(cases.search.cases)('search-sections：$name', async ({ params, expected }) => {
    const { run } = memoryRun(cases.search.files);
    expect(await createSearchSectionsExecutor({ run, materials: materialsOf(cases.search) })(request(params))).toEqual(expected);
  });

  it.each(cases.repair)('repair-sections：$name', async (item) => {
    const activity = createContentSectionEditActivity();
    for (const id of item.editing) activity.editing.add(id);
    const consistency = stateAccess(item.state);
    const failedAtDispatch: string[][] = [];
    // 子会话替身：按对照数据写出本节（失败的报告原因）；第一个子会话另外改动 restored 中的本批以外小节，结束后应被还原。
    let first = true;
    const { run, store, prompts } = memoryRun(
      { ...item.files, [CONSISTENCY_REPAIR_TASK_FILE]: JSON.stringify(item.task), ...(item.list ? { [CONSISTENCY_REPAIR_LIST_FILE]: JSON.stringify(item.list, null, 2) } : {}) },
      (input, files) => {
        failedAtDispatch.push([...consistency.current()!.failed_sections]);
        const section = sectionOf(input.prompt, item.targets);
        const edit = item.edits[section.id]!;
        if (first) for (const path of item.restored) files.set(path, Buffer.from('<!-- app:block -->\n<p id="x">被改动</p>', 'utf8'));
        first = false;
        if (edit.html !== undefined) files.set(section.file, Buffer.from(edit.html, 'utf8'));
        return edit.status === 'success' ? done() : done({ status: 'reported', reason: edit.error ?? null });
      },
    );
    const execute = createRepairSectionsExecutor({ run, materials: materialsOf(item), activity, consistency: consistency.access });
    if (item.expected.error !== undefined) {
      expect(await rejection(execute(request()))).toBe(item.expected.error);
      expect(consistency.saves).toEqual([]);
      expect(prompts).toEqual([]);
      return;
    }
    expect(await execute(request())).toEqual(item.expected.response);
    expect(consistency.saves).toEqual(item.expected.saves);
    // 子会话收到的任务与要求（提示词逐字相同：同批要求、本节要求、规范与本节启动时的 HTML），派发时待完成项已登记。
    const [received] = item.expected.received;
    if (received) {
      expect(received).toMatchObject({ title: CONSISTENCY_REPAIR_TITLE, preloadInput: true });
      const targets = new Map(item.targets.map((target) => [target.id, target]));
      expect(Object.fromEntries(prompts.map((input) => [sectionOf(input.prompt, item.targets).id, input.prompt]))).toEqual(
        Object.fromEntries(
          received.jobs.map((job) => [
            job.section_id,
            contentSectionEditPrompt({
              title: CONSISTENCY_REPAIR_TITLE,
              section: targets.get(job.section_id)!,
              job,
              factsRequirements: FACTS_REQUIREMENTS,
              instructions: received.instructions,
              preserveDataTables: true,
              preload: { rules: RULES, html: item.files[targets.get(job.section_id)!.file]! },
            }),
          ]),
        ),
      );
      expect(failedAtDispatch).toEqual(received.jobs.map(() => received.failedBefore));
    } else {
      expect(prompts).toEqual([]);
    }
    const list = JSON.parse(store.get(CONSISTENCY_REPAIR_LIST_FILE)!.toString('utf8')) as { results: Record<string, unknown>[] };
    expect(list).toEqual({ ...item.expected.list, results: item.expected.list!.results.map(withoutFacts) });
    // 清单与桌面版相同的缩进写法。
    expect(store.get(CONSISTENCY_REPAIR_LIST_FILE)!.toString('utf8')).toBe(JSON.stringify(list, null, 2));
    for (const [path, content] of Object.entries(item.expected.files)) expect(store.get(path)?.toString('utf8') ?? null).toBe(content);
  });

  it('complete-consistency-round：只登记结论；还有编辑批次未结束、不在比对修复中时交回 Agent', async () => {
    const base = { status: 'running', failed_sections: [], remaining_issues: [], summary: '' } as unknown as ConsistencyState;
    const consistency = stateAccess(base);
    const activity = createContentSectionEditActivity();
    const execute = createCompleteConsistencyRoundExecutor({ activity, consistency: consistency.access });
    expect(await execute(request({ ...cases.complete.params }))).toEqual(cases.complete.result);
    expect(consistency.saves).toEqual([cases.complete.state]);

    activity.editing.add('sec-1');
    expect(await rejection(execute(request({ ...cases.complete.params })))).toBe(cases.complete.pendingError);
    activity.editing.clear();
    activity.running.add(new Set());
    expect(await rejection(execute(request({ ...cases.complete.params })))).toBe(CONSISTENCY_PENDING_MESSAGE);
    activity.running.clear();

    for (const state of [null, { ...base, status: 'extracting' }, { ...base, status: 'completed' }] as (ConsistencyState | null)[]) {
      const other = stateAccess(state);
      expect(await rejection(createCompleteConsistencyRoundExecutor({ activity, consistency: other.access })(request({ ...cases.complete.params })))).toBe(cases.complete.notRunningError);
      expect(other.saves).toEqual([]);
    }
  });

  it('complete-consistency-round：没有 manually_checked_section_ids 时不写入', async () => {
    const base = { status: 'running', failed_sections: [], remaining_issues: [], summary: '', submission: null } as unknown as ConsistencyState;
    const consistency = stateAccess(base);
    await createCompleteConsistencyRoundExecutor({ activity: createContentSectionEditActivity(), consistency: consistency.access })(request({ summary: 's', remaining_issues: [] }));
    expect(consistency.saves).toEqual([{ ...base, submission: { summary: 's', remaining_issues: [] } }]);
  });
});

describe('工具登记', () => {
  it('生产登记的三个工具；参数封闭且有上限，次数与频率上限与 recheck-sections 相同', () => {
    for (const [name, tool] of [
      [SEARCH_SECTIONS_TOOL, searchSectionsTool],
      [REPAIR_SECTIONS_TOOL, repairSectionsTool],
      [COMPLETE_CONSISTENCY_ROUND_TOOL, completeConsistencyRoundTool],
    ] as const) {
      const registered = agentToolRegistry.get(name)!;
      for (const key of ['name', 'argumentsSchema', 'maxArgumentBytes', 'maxCallsPerJob', 'maxCallsPerMinute'] as const) expect(registered[key]).toEqual(tool[key]);
      expect(registered).toMatchObject({ maxCallsPerJob: 2_000, maxCallsPerMinute: 20 });
    }
    expect(repairSectionsTool.argumentsSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});

// ---- Web 版的差异 ----

const BASE = cases.repair[0]!;
const running = (fields: Partial<ConsistencyState> = {}): ConsistencyState => ({
  status: 'running',
  extract_completed: 0,
  extract_total: 0,
  remaining_issues: [],
  failed_sections: [],
  summary: '',
  submission: null,
  ...fields,
});

function repairRun(files: Record<string, string | Buffer>, child?: Child, activity: ContentSectionEditActivity = createContentSectionEditActivity()) {
  const workspace = memoryRun(files, child);
  const consistency = stateAccess(running());
  const execute = createRepairSectionsExecutor({ run: workspace.run, materials: materialsOf(BASE), activity, consistency: consistency.access });
  return { ...workspace, consistency, execute: (signal?: AbortSignal) => execute(request({}, signal)) };
}
const task = (value: unknown) => ({ [CONSISTENCY_REPAIR_TASK_FILE]: typeof value === 'string' ? value : JSON.stringify(value) });

describe('任务文件（差异第 3 项）', () => {
  const reject = async (files: Record<string, string | Buffer>) => {
    const { execute, consistency, prompts } = repairRun({ ...BASE.files, ...files });
    const message = await rejection(execute());
    expect(consistency.saves).toEqual([]);
    expect(prompts).toEqual([]);
    return message;
  };

  it('不存在、过大、不是 JSON（不带出文件内容）、格式错误', async () => {
    expect(await reject({})).toBe(`请先将任务写入 ${CONSISTENCY_REPAIR_TASK_FILE}，再调用本工具提交`);
    expect(await reject({ [CONSISTENCY_REPAIR_TASK_FILE]: Buffer.alloc(CONSISTENCY_REPAIR_TASK_MAX_BYTES + 1, 0x20) })).toBe(`${CONSISTENCY_REPAIR_TASK_FILE} 过大，请精简修复要求后再次提交`);
    expect(await reject(task('{"sections": [机密片段'))).toBe(`${CONSISTENCY_REPAIR_TASK_FILE} 不是有效 JSON，请修正后再次提交`);
    expect(await reject(task({ sections: [] }))).toBe(`${CONSISTENCY_REPAIR_TASK_FILE} 格式错误：${CONSISTENCY_REPAIR_TASK_FILE}/sections must NOT have fewer than 1 items`);
    expect(await reject(task({ sections: [{ section_id: 'sec-1' }] }))).toContain(`${CONSISTENCY_REPAIR_TASK_FILE} 格式错误：`);
  });

  it('BOM 开头的文件照常读取', async () => {
    const { execute, prompts } = repairRun({ ...BASE.files, ...task(`﻿${JSON.stringify({ sections: [{ section_id: 'sec-1', instructions: '改' }] })}`) });
    expect(await execute()).toMatchObject({ total: 1, success: 1 });
    expect(prompts).toHaveLength(1);
  });

  it('sections 至多 2000 项、section_id 至多 64 个字符', async () => {
    const many = Array.from({ length: 2001 }, (_, index) => ({ section_id: `s${index}`, instructions: 'x' }));
    expect(await reject(task({ sections: many }))).toBe(`${CONSISTENCY_REPAIR_TASK_FILE} 格式错误：sections 至多 2000 项`);
    expect(await reject(task({ sections: [{ section_id: ` ${'a'.repeat(65)} `, instructions: 'x' }] }))).toBe(
      `${CONSISTENCY_REPAIR_TASK_FILE} 格式错误：section_id 至多 64 个字符，请从台账“小节目录”原样复制小节 ID`,
    );
    // 去掉首尾空白后不超过的照常处理。
    const { execute } = repairRun({ ...BASE.files, ...task({ sections: [{ section_id: ` ${'a'.repeat(64)} `, instructions: 'x' }] }) });
    expect(await execute()).toMatchObject({ total: 1, success: 0 });
  });
});

describe('小节文件与审计范围（差异第 1、2 项）', () => {
  it('派发的小节文件不存在或过大：交回 Agent，不登记、不派发', async () => {
    const files = { ...BASE.files, ...task({ sections: [{ section_id: 'sec-1', instructions: '改' }, { section_id: 'sec-2', instructions: '改' }] }) };
    delete (files as Record<string, string>)['正文/sec-2.html'];
    const missing = repairRun(files);
    expect(await rejection(missing.execute())).toBe('正文/sec-2.html 不存在，无法进行一致性修复');
    expect(missing.consistency.saves).toEqual([]);
    expect(missing.prompts).toEqual([]);
    const large = repairRun({ ...files, '正文/sec-2.html': Buffer.alloc(CONTENT_SECTION_READ_MAX_BYTES + 1, 0x20) });
    expect(await rejection(large.execute())).toBe('正文/sec-2.html 过大，无法读取');
    expect(large.consistency.saves).toEqual([]);
  });

  it('未派发的小节文件不存在不影响修复；文件不存在的已完成小节不是参考小节', async () => {
    const files = { ...BASE.files, ...task({ sections: [{ section_id: 'sec-1', instructions: '改' }, { section_id: 'ref-1', instructions: '改' }] }) };
    delete (files as Record<string, string>)['正文/ref-1.html'];
    delete (files as Record<string, string>)['正文/sec-5.html'];
    const { execute } = repairRun(files);
    expect(await execute()).toEqual({
      total: 2,
      success: 1,
      skipped: 0,
      unresolved: [{ section_id: 'ref-1', status: 'error', error: '未执行：小节 ID 不属于本轮目标：ref-1。请从台账“小节目录”原样复制小节 ID 后重新派发。' }],
      detail_file: CONSISTENCY_REPAIR_LIST_FILE,
    });
  });

  it('search-sections：不存在的已完成小节不检索；要检索的目标小节不存在或过大时交回 Agent', async () => {
    const files = { ...cases.search.files };
    delete (files as Record<string, string>)['正文/ref-1.html'];
    const absent = memoryRun(files);
    const result = (await createSearchSectionsExecutor({ run: absent.run, materials: materialsOf(cases.search) })(request({ keywords: ['服务'] }))) as { matches: ConsistencySearchMatch[] };
    expect(result.matches.some((match) => match.section_id === 'ref-1')).toBe(false);

    const target = cases.search.targets[0]!;
    delete (files as Record<string, string>)[target.file];
    const missing = memoryRun(files);
    const search = createSearchSectionsExecutor({ run: missing.run, materials: materialsOf(cases.search) });
    expect(await rejection(search(request({ keywords: ['服务'] })))).toBe(`${target.file} 不存在，无法进行一致性检索`);
    // 限定的小节不含缺失的目标小节时照常检索。
    const other = cases.search.targets[1]!;
    expect(await search(request({ keywords: ['服务'], section_ids: [other.id] }))).toHaveProperty('matches');
    const large = memoryRun({ ...cases.search.files, [target.file]: Buffer.alloc(CONTENT_SECTION_READ_MAX_BYTES + 1, 0x20) });
    expect(await rejection(createSearchSectionsExecutor({ run: large.run, materials: materialsOf(cases.search) })(request({ keywords: ['服务'] })))).toBe(`${target.file} 过大，无法读取`);
  });

  it('search-sections：结果超过上限时从末尾去掉命中、truncated 为 true（total 不变）', () => {
    const match = (index: number): ConsistencySearchMatch => ({ section_id: 's', number: '1', title: 't', block_id: `b${index}`, text: '甲'.repeat(400) });
    const result = { total: 90, truncated: true, matches: Array.from({ length: 80 }, (_, index) => match(index)) };
    expect(boundSearchResult(result)).toBe(result);
    const bounded = boundSearchResult({ ...result, truncated: false }, 20_000);
    expect(bounded.total).toBe(90);
    expect(bounded.truncated).toBe(true);
    expect(bounded.matches).toEqual(result.matches.slice(0, bounded.matches.length));
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(20_000);
    expect(Buffer.byteLength(JSON.stringify({ ...bounded, matches: result.matches.slice(0, bounded.matches.length + 1) }))).toBeGreaterThan(20_000);
  });
});

describe('图片块与派发前的当前文件比对（#138 登记）', () => {
  const figure = (caption: string) =>
    `<!-- app:block -->\n<figure id="f1" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图" data-app-asset-ref="图片/a.png"><figcaption>${caption}</figcaption></figure>\n<!-- app:block -->\n<p id="p1">服务期两年。</p>`;

  it('子会话改动图片块时本节失败、附原始图片块；只改文字时成功', async () => {
    const files = { ...BASE.files, '图片/a.png': 'PNG', '正文/sec-1.html': figure('原图注'), '正文/sec-2.html': figure('原图注'), ...task({ sections: [{ section_id: 'sec-1', instructions: '改' }, { section_id: 'sec-2', instructions: '改' }] }) };
    const { execute, consistency } = repairRun(files, (input, store) => {
      const section = sectionOf(input.prompt, BASE.targets);
      store.set(section.file, Buffer.from(section.id === 'sec-1' ? figure('新图注') : figure('原图注').replace('两年', '一年'), 'utf8'));
      return done();
    });
    const result = (await execute()) as { unresolved: Record<string, unknown>[] };
    expect(result).toMatchObject({ total: 2, success: 1 });
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0]).toMatchObject({ section_id: 'sec-1', status: 'error', error: CONTENT_IMAGE_BLOCK_MESSAGE });
    expect((result.unresolved[0]!.issues as Record<string, unknown>[])[0]).toMatchObject({ type: 'image-block', original_image_blocks: [expect.stringContaining('原图注')] });
    expect(consistency.current()).toMatchObject({ failed_sections: ['sec-1'], repaired_section_ids: ['sec-2'] });
  });
});

describe('程序清单（差异第 4 项）', () => {
  const batch: ConsistencyRepairResult[] = [{ section_id: 'sec-1', status: 'success', changes: [{ block_id: 'b', before: '甲', after: '乙' }] }];

  it('上次的清单不存在、不是 JSON、不是对象或 results 不合格时按没有上次的清单累积', () => {
    expect(parseConsistencyRepairList(null)).toBeNull();
    for (const content of ['{', '[]', 'null', '{"results": {}}', '{"results": [{"status": "success"}]}', '{"results": [{"section_id": "a"}]}']) {
      expect(parseConsistencyRepairList(Buffer.from(content))).toBeNull();
    }
    expect(parseConsistencyRepairList(Buffer.from('{}'))).toEqual({});
    const previous = { results: [{ section_id: 'sec-1', status: 'success', changes: [{ block_id: 'a', before: '1', after: '2' }] }] };
    expect(parseConsistencyRepairList(Buffer.from(JSON.stringify(previous)))).toEqual(previous);
  });

  it('不合格的上次清单被替换为本批的结果', async () => {
    const files = { ...BASE.files, [CONSISTENCY_REPAIR_LIST_FILE]: '{"results": 机密', ...task({ sections: [{ section_id: 'sec-1', instructions: '改' }] }) };
    const { execute, store } = repairRun(files);
    await execute();
    expect(JSON.parse(store.get(CONSISTENCY_REPAIR_LIST_FILE)!.toString('utf8'))).toEqual({ summary: { repaired: 1, failed: 0 }, results: [{ section_id: 'sec-1', status: 'success', changes: [] }] });
  });

  it('合并后超过上限时只写本批；仍超过时不带改动与问题', () => {
    const previous = { results: [{ section_id: 'sec-0', status: 'success', changes: [{ block_id: 'a', before: '甲'.repeat(200), after: '乙' }] }] } as { results: ConsistencyRepairResult[] };
    const merged = consistencyRepairListContent(previous, batch);
    expect(JSON.parse(merged.toString('utf8')).results).toHaveLength(2);
    const own = consistencyRepairListContent(previous, batch, merged.length - 1);
    expect(JSON.parse(own.toString('utf8'))).toEqual({ summary: { repaired: 1, failed: 0 }, results: batch });
    const bare = consistencyRepairListContent(previous, batch, own.length - 1);
    expect(JSON.parse(bare.toString('utf8'))).toEqual({ summary: { repaired: 1, failed: 0 }, results: [{ section_id: 'sec-1', status: 'success' }] });
  });
});

describe('错误与中止', () => {
  const files = { ...BASE.files, ...task({ sections: [{ section_id: 'sec-1', instructions: '改' }, { section_id: 'sec-2', instructions: '改' }] }) };

  it('不在比对修复中：交回 Agent，不读任务文件', async () => {
    for (const state of [null, running({ status: 'extracting' }), running({ status: 'completed' })]) {
      const { run, prompts } = memoryRun({});
      const consistency = stateAccess(state);
      const execute = createRepairSectionsExecutor({ run, materials: materialsOf(BASE), activity: createContentSectionEditActivity(), consistency: consistency.access });
      expect(await rejection(execute(request()))).toBe(CONSISTENCY_NOT_RUNNING_MESSAGE);
      expect(consistency.saves).toEqual([]);
      expect(prompts).toEqual([]);
    }
  });

  it('致命错误按原因抛出：只保存了派发前的登记（恢复后仍需处理），不写清单', async () => {
    const limit = new JobTaskLimitError('task_turn_limit');
    const { execute, consistency, store } = repairRun(files, () => {
      throw limit;
    });
    await expect(execute()).rejects.toBe(limit);
    expect(consistency.saves).toEqual([running({ failed_sections: ['sec-1', 'sec-2'] })]);
    expect(store.has(CONSISTENCY_REPAIR_LIST_FILE)).toBe(false);
  });

  it('中止：JobInterruptedError', async () => {
    const controller = new AbortController();
    const { execute, consistency } = repairRun(files, () => {
      controller.abort();
      return done();
    });
    await expect(execute(controller.signal)).rejects.toBeInstanceOf(JobInterruptedError);
    expect(consistency.saves).toHaveLength(1);
  });

  it('编辑中的小节不派发（各批共用 activity）', async () => {
    const activity = createContentSectionEditActivity();
    activity.editing.add('sec-2');
    const { execute, prompts } = repairRun(files, undefined, activity);
    expect(await execute()).toMatchObject({ total: 2, success: 1, unresolved: [{ section_id: 'sec-2', error: '未执行：该小节正在其他批次中修复，请等待该批结束后再派发。' }] });
    expect(prompts).toHaveLength(1);
    expect(activity.editing).toEqual(new Set(['sec-2']));
  });

  it('派发计划与 planConsistencyRepair 相同', () => {
    const plan = planConsistencyRepair({ task: BASE.task, targets: BASE.targets, references: BASE.completed ?? [], editing: new Set(BASE.editing) });
    expect(plan.jobs).toEqual(BASE.expected.received[0]!.jobs);
  });
});
