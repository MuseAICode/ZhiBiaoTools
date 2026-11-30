// 业务工具 list-section-images、apply-section-images 的执行函数（路线图第 8 步 8.10d2，src/technicalPlan/contentSectionImageTools.ts）：
// - 与桌面版的对照：8.10d1 的对照数据（fixtures/contentSectionImagesCases.json，桌面版两个工具在临时工作区的结果）逐条经执行函数在
//   替身工作区中执行，交给模型的结果、写回的程序清单与各节正文须相同；桌面版抛出的错误在这里是交回 Agent 的拒绝，说明相同（任务文件
//   不是 JSON 时为固定说明，见模块文件头差异第 2 项）。用到不符合工作区命名规则的路径（含空格、换行、& " < > 等，Web 版的工作区中
//   不能有这样的文件，见模块文件头差异第 6 项）的用例不参与对照，逐个列在 WORKSPACE_NAMING_CASES 中；
// - 替身工作区的 readFiles 与真实的一样拒绝不合法的路径（抛 TypeError），确认 Agent 写出的路径不会交给 readFiles；目录不算文件；
// - 图片保护期间两个工具都交回 Agent；过大的正文、任务文件、清单与结果；回填超过 writeFiles 一次的文件数时分批写入。
// 经 agent-gw 与真实数据库的长时调用交接见 tests/db/sectionImageTools.test.ts。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_WRITE_MAX_FILES, isAgentReadablePath, type AgentWorkspaceFile } from '../../src/agent/execution.ts';
import { AgentToolRequestRejection, type AgentToolRequestExecution } from '../../src/agent/toolRequests.ts';
import { createContentImageProtection } from '../../src/technicalPlan/contentImageProtection.ts';
import {
  APPLY_SECTION_IMAGES_TOOL,
  APPLY_SECTION_IMAGES_TOOL_OPTIONS,
  boundContentImageToolResult,
  CONTENT_IMAGE_TASK_MAX_BYTES,
  CONTENT_IMAGE_TOOL_COMPACT_ERROR_CHARS,
  CONTENT_IMAGE_TOOL_RESULT_MAX_BYTES,
  createApplySectionImagesExecutor,
  createListSectionImagesExecutor,
  LIST_SECTION_IMAGES_TOOL,
  LIST_SECTION_IMAGES_TOOL_OPTIONS,
} from '../../src/technicalPlan/contentSectionImageTools.ts';
import { CONTENT_IMAGES_LIST_FILE, type ContentImageSection } from '../../src/technicalPlan/contentSectionImages.ts';
import { CONTENT_SECTION_READ_MAX_BYTES } from '../../src/technicalPlan/contentWordCount.ts';
import { taskFilePath } from '../../src/technicalPlan/contentWriting.ts';

interface Case {
  name: string;
  tool: 'list' | 'apply' | 'generate' | 'renderHtml' | 'renderMermaid';
  targets: { id: string; file: string; restored?: string[] }[];
  files: Record<string, string>;
  images: string[];
  dirs: string[];
  section_ids?: string[];
  task?: string | null;
}
interface Expected {
  result?: Record<string, unknown>;
  error?: string;
  list_file: string | null;
  files: Record<string, string>;
}
const raw = readFileSync(new URL('./fixtures/contentSectionImagesCases.json', import.meta.url), 'utf8');
// 与 8.10d1 相同的唯一差异：正文文件不存在时的说明。
const fixture = JSON.parse(raw.replace(/ENOENT: no such file or directory, open '<workspace>\/([^']+)'/g, '正文文件不存在：$1')) as { cases: Case[]; expected: Record<string, Expected> };

const APPLY_TASK = taskFilePath('applyImages');

/** 替身工作区：readFiles 与真实的一样拒绝不合法的路径；目录只用来确认它们不算文件。 */
function memoryRun(files: Record<string, string | Buffer>, dirs: readonly string[] = []) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([path, data]) => [path, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')]));
  const reads: string[][] = [];
  const writes: string[][] = [];
  return {
    store,
    reads,
    writes,
    dirs: new Set(dirs),
    async readFiles(paths: readonly string[], limits: { maxFileBytes?: number; maxTotalBytes?: number } = {}): Promise<ReadonlyMap<string, AgentWorkspaceFile>> {
      for (const path of paths) if (!isAgentReadablePath(path)) throw new TypeError(`工作区文件的路径不合法：${path}`);
      reads.push([...paths]);
      let total = 0;
      const result = new Map<string, AgentWorkspaceFile>();
      for (const path of paths) {
        const data = store.get(path);
        if (!data) continue;
        const keep = data.length <= (limits.maxFileBytes ?? Infinity) && total + data.length <= (limits.maxTotalBytes ?? Infinity);
        if (keep) total += data.length;
        result.set(path, { size: data.length, data: keep ? data : null });
      }
      return result;
    },
    async writeFiles(list: readonly { path: string; data: Buffer }[]): Promise<void> {
      if (list.length > AGENT_WRITE_MAX_FILES) throw new TypeError('一次写入的文件过多');
      writes.push(list.map((file) => file.path));
      for (const file of list) store.set(file.path, file.data);
    },
  };
}

const request = (args: Record<string, unknown> = {}): AgentToolRequestExecution => ({ requestId: 'r', args, signal: new AbortController().signal });
const targetsOf = (item: Case): ContentImageSection[] => item.targets.map((target) => ({ id: target.id, file: target.file, ...(target.restored ? { restoredImageRefs: target.restored } : {}) }));

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AgentToolRequestRejection);
  return (error as Error).message;
}

/** 用到不符合工作区命名规则的路径的用例（目标小节的文件名，或引用、回填的图片路径）。 */
const WORKSPACE_NAMING_CASES = ['清单：特殊字符的标识', '回填：特殊字符的标识', '回填：插入、替换与相同引用', '回填：CRLF 中带换行的引用'];

/** 在替身工作区中执行一个用例：执行函数与桌面版的结果（或交回 Agent 的说明）、清单与各节正文。 */
async function runCase(item: Case): Promise<{ actual: unknown; desktop: unknown }> {
  const expected = fixture.expected[item.name]!;
  const images = Object.fromEntries(item.images.filter((path) => isAgentReadablePath(path)).map((path) => [path, Buffer.from('png')]));
  const files = Object.fromEntries(Object.entries(item.files).filter(([path]) => isAgentReadablePath(path)));
  const workspace = memoryRun({ ...files, ...images, ...(item.task !== undefined && item.task !== null ? { [APPLY_TASK]: item.task } : {}) }, item.dirs);
  const options = { run: workspace, targets: targetsOf(item), protection: createContentImageProtection() };
  const execute = item.tool === 'list' ? createListSectionImagesExecutor(options) : createApplySectionImagesExecutor(options);
  let actual: unknown;
  try {
    actual = { result: JSON.parse(JSON.stringify(await execute(request(item.section_ids ? { section_ids: item.section_ids } : {})))) };
  } catch (error) {
    actual = error instanceof AgentToolRequestRejection ? { error: error.message } : { thrown: String(error) };
  }
  const desktopError = expected.error?.startsWith(`${APPLY_TASK} 不是有效 JSON`) ? `${APPLY_TASK} 不是有效 JSON，请修正后再次提交` : expected.error;
  return {
    actual: { ...(actual as object), list_file: workspace.store.get(CONTENT_IMAGES_LIST_FILE)?.toString('utf8') ?? null, files: Object.fromEntries(Object.keys(expected.files).map((path) => [path, workspace.store.get(path)?.toString('utf8')])) },
    desktop: { ...(desktopError !== undefined ? { error: desktopError } : { result: expected.result }), list_file: expected.list_file, files: expected.files },
  };
}

describe('与桌面版的对照（8.10d1 的对照数据经执行函数执行）', () => {
  const cases = fixture.cases.filter((item) => (item.tool === 'list' || item.tool === 'apply') && !WORKSPACE_NAMING_CASES.includes(item.name));

  it('不参与对照的用例确实与桌面版不同（列表只含必须排除的用例），且都含 Web 版工作区中不能有的路径', async () => {
    for (const name of WORKSPACE_NAMING_CASES) {
      const item = fixture.cases.find((candidate) => candidate.name === name)!;
      expect([...item.targets.map((target) => target.file), ...item.images].some((path) => !isAgentReadablePath(path))).toBe(true);
      const { actual, desktop } = await runCase(item);
      expect(actual).not.toEqual(desktop);
    }
  });

  it('覆盖两个工具的成功与出错', () => {
    expect(cases.filter((item) => item.tool === 'list').length).toBeGreaterThan(3);
    expect(cases.filter((item) => item.tool === 'apply').length).toBeGreaterThan(3);
    expect(cases.some((item) => fixture.expected[item.name]!.error !== undefined)).toBe(true);
    expect(cases.some((item) => fixture.expected[item.name]!.list_file !== null)).toBe(true);
  });

  for (const item of cases) {
    it(item.name, async () => {
      const { actual, desktop } = await runCase(item);
      expect(actual).toEqual(desktop);
    });
  }
});

const FIGURE = (id: string, ref = '') =>
  `<!-- app:block -->\n<figure id="${id}" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图"${ref ? ` data-app-asset-ref="${ref}"` : ''}><figcaption>图注</figcaption></figure>`;
const TARGETS: ContentImageSection[] = [
  { id: 'n-1', file: '正文/n-1.html' },
  { id: 'n-2', file: '正文/n-2.html' },
];

describe('执行函数', () => {
  it('参数：section_ids 可选、不重复，有数量与长度上限；apply 为空对象', () => {
    expect(LIST_SECTION_IMAGES_TOOL_OPTIONS.name).toBe(LIST_SECTION_IMAGES_TOOL);
    expect(LIST_SECTION_IMAGES_TOOL_OPTIONS.argumentsSchema).toEqual({
      type: 'object',
      properties: { section_ids: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 2000, uniqueItems: true } },
      additionalProperties: false,
    });
    expect(APPLY_SECTION_IMAGES_TOOL_OPTIONS.name).toBe(APPLY_SECTION_IMAGES_TOOL);
    expect(APPLY_SECTION_IMAGES_TOOL_OPTIONS.argumentsSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });

  it('图片保护期间两个工具都交回 Agent（桌面版 beforeToolCall 的说明），不读写工作区', async () => {
    const workspace = memoryRun({ '正文/n-1.html': FIGURE('f1'), [APPLY_TASK]: '{"images":[]}' });
    const protection = createContentImageProtection({ active: true });
    for (const [name, create] of [
      [LIST_SECTION_IMAGES_TOOL, createListSectionImagesExecutor],
      [APPLY_SECTION_IMAGES_TOOL, createApplySectionImagesExecutor],
    ] as const) {
      expect(await rejection(create({ run: workspace, targets: TARGETS, protection })(request()))).toBe(`正文编辑期间不能调用 ${name}，请只调整文字并保留图片。`);
    }
    expect(workspace.reads).toEqual([]);
    expect(workspace.writes).toEqual([]);
  });

  it('Agent 写出的不合法路径不交给 readFiles，按图片不存在处理；目录不算文件', async () => {
    const refs = ['图片/a\u0001.png', '图片/b.png/', `图片/${'长'.repeat(400)}.png`, '图片/dir.png'];
    const html = refs.map((ref, index) => FIGURE(`f${index}`, ref)).join('\n');
    const workspace = memoryRun({ '正文/n-1.html': html }, ['图片/dir.png']);
    const listed = (await createListSectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() })(request({ section_ids: ['n-1'] }))) as {
      summary: { missing_asset: string[] };
    };
    expect(listed.summary.missing_asset).toEqual(refs.map((_ref, index) => `n-1/f${index}`));
    expect(workspace.reads.flat()).not.toContain(refs[0]);

    workspace.store.set(APPLY_TASK, Buffer.from(JSON.stringify({ images: refs.map((ref, index) => ({ image_id: `n-1/f${index}`, asset_ref: ref, previous_asset_ref: ref })) })));
    const applied = (await createApplySectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() })(request())) as {
      unresolved: { error: string }[];
    };
    // 同一小节任何一项不合格时整节不写（与桌面版相同），各项都是第一项的说明。
    expect(applied.unresolved.map((item) => item.error)).toEqual(refs.map(() => `图片文件不存在：${refs[0]}`));
    expect(workspace.writes).toEqual([]);
  });

  it('正文超过读取上限：该节按“小节 HTML 文件过大，无法读取”报告，其他小节照常', async () => {
    const workspace = memoryRun({ '正文/n-1.html': Buffer.alloc(CONTENT_SECTION_READ_MAX_BYTES + 1, 0x61), '正文/n-2.html': FIGURE('f1', '图片/a.png'), '图片/a.png': 'png' });
    const result = (await createListSectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() })(request())) as Record<string, any>;
    expect(result.errors).toEqual([{ section_id: 'n-1', status: 'error', error: '小节 HTML 文件过大，无法读取：正文/n-1.html' }]);
    expect(result.summary).toMatchObject({ new_images: 1, missing_asset_count: 0 });
  });

  it('只读取请求中的目标小节；非目标小节按桌面版报错', async () => {
    const workspace = memoryRun({ '正文/n-1.html': FIGURE('f1'), '正文/n-2.html': FIGURE('f1') });
    const result = (await createListSectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() })(request({ section_ids: ['n-2', 'x'] }))) as Record<string, any>;
    expect(result.results.map((item: { section_id: string; status: string }) => [item.section_id, item.status])).toEqual([
      ['n-2', 'success'],
      ['x', 'error'],
    ]);
    expect(workspace.reads[0]).toEqual(['正文/n-2.html']);
    expect(workspace.store.has(CONTENT_IMAGES_LIST_FILE)).toBe(false);
  });

  it('传 section_ids 的明细超过结果上限时交回 Agent；完整清单照常写入、只交回统计', async () => {
    const prompt = '很长的提示词'.repeat(20_000);
    const html = `<!-- app:block -->\n<figure id="f1" data-app-generation="aiImage" data-app-size="wide"><template data-app-role="prompt">${prompt}</template><img alt="图"><figcaption>图注</figcaption></figure>`;
    const workspace = memoryRun({ '正文/n-1.html': html, '正文/n-2.html': html });
    const execute = createListSectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() });
    expect(await rejection(execute(request({ section_ids: ['n-1', 'n-2'] })))).toContain('请减少 section_ids');
    const full = (await execute(request())) as Record<string, any>;
    expect(full.file).toBe(CONTENT_IMAGES_LIST_FILE);
    expect(JSON.parse(workspace.store.get(CONTENT_IMAGES_LIST_FILE)!.toString('utf8')).results).toHaveLength(2);
  });

  it('回填任务文件：不存在、过大、不是 JSON、image_id 重复时交回 Agent，不写正文', async () => {
    const workspace = memoryRun({ '正文/n-1.html': FIGURE('f1') });
    const execute = createApplySectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() });
    expect(await rejection(execute(request()))).toBe(`请先将任务写入 ${APPLY_TASK}，再调用本工具提交`);
    workspace.store.set(APPLY_TASK, Buffer.alloc(CONTENT_IMAGE_TASK_MAX_BYTES + 1, 0x20));
    expect(await rejection(execute(request()))).toBe(`${APPLY_TASK} 过大，请分批写入回填项后再次提交`);
    workspace.store.set(APPLY_TASK, Buffer.from('{"images": [ 机密片段'));
    expect(await rejection(execute(request()))).toBe(`${APPLY_TASK} 不是有效 JSON，请修正后再次提交`);
    const item = { image_id: 'n-1/f1', asset_ref: '图片/a.png', previous_asset_ref: '' };
    workspace.store.set(APPLY_TASK, Buffer.from(JSON.stringify({ images: [item, item] })));
    expect(await rejection(execute(request()))).toBe('同一任务文件中回填的 image_id 不能重复');
    expect(workspace.writes).toEqual([]);
  });

  it('回填成功：只改 img 的引用并写回；标识不合格（含不能解码的）逐项报告', async () => {
    const workspace = memoryRun({ '正文/n-1.html': FIGURE('f1'), '图片/a.png': 'png' });
    workspace.store.set(
      APPLY_TASK,
      Buffer.from(
        JSON.stringify({
          images: [
            { image_id: 'n-1/f1', asset_ref: '图片/a.png', previous_asset_ref: '' },
            { image_id: '%E0%A4%A/f1', asset_ref: '图片/a.png', previous_asset_ref: '' },
          ],
        }),
      ),
    );
    const result = (await createApplySectionImagesExecutor({ run: workspace, targets: TARGETS, protection: createContentImageProtection() })(request())) as Record<string, any>;
    expect(result).toMatchObject({ total: 2, success: 1 });
    // 与桌面版相同：decodeURIComponent 的说明。
    expect(result.unresolved).toEqual([{ image_id: '%E0%A4%A/f1', status: 'error', error: 'URI malformed' }]);
    expect(workspace.store.get('正文/n-1.html')!.toString('utf8')).toBe(FIGURE('f1', '图片/a.png'));
    expect(workspace.writes).toEqual([['正文/n-1.html']]);
  });

  it('有修改的小节超过 writeFiles 一次的文件数时分批写入', async () => {
    const count = AGENT_WRITE_MAX_FILES + 3;
    const targets = Array.from({ length: count }, (_value, index) => ({ id: `n-${index}`, file: `正文/n-${index}.html` }));
    const files: Record<string, string> = { '图片/a.png': 'png' };
    for (const target of targets) files[target.file] = FIGURE('f1');
    files[APPLY_TASK] = JSON.stringify({ images: targets.map((target) => ({ image_id: `${target.id}/f1`, asset_ref: '图片/a.png', previous_asset_ref: '' })) });
    const workspace = memoryRun(files);
    const result = await createApplySectionImagesExecutor({ run: workspace, targets, protection: createContentImageProtection() })(request());
    expect(result).toEqual({ total: count, success: count, skipped: 0, unresolved: [] });
    expect(workspace.writes.map((batch) => batch.length)).toEqual([AGENT_WRITE_MAX_FILES, 3]);
    for (const target of targets) expect(workspace.store.get(target.file)!.toString('utf8')).toBe(FIGURE('f1', '图片/a.png'));
  });

  it('结果超过上限时精简：说明截短，仍超过时从末尾省略并给出省略数；不超过时原样返回', () => {
    const small = { total: 1, unresolved: [{ image_id: 'a', status: 'error', error: 'e' }] };
    expect(boundContentImageToolResult(small, 'unresolved', 'omitted_unresolved')).toBe(small);
    const long = 'x'.repeat(10_000);
    const items = Array.from({ length: 100 }, (_value, index) => ({ image_id: `n-${index}/f`, status: 'error', error: long }));
    const truncated = boundContentImageToolResult({ total: 100, unresolved: items }, 'unresolved', 'omitted_unresolved') as { unresolved: { error: string }[] };
    expect(truncated.unresolved).toHaveLength(100);
    expect(Array.from(truncated.unresolved[0]!.error)).toHaveLength(CONTENT_IMAGE_TOOL_COMPACT_ERROR_CHARS + 1);
    const many = Array.from({ length: 2_000 }, (_value, index) => ({ image_id: `${'长'.repeat(200)}-${index}`, status: 'error', error: long }));
    const omitted = boundContentImageToolResult({ total: 2_000, unresolved: many }, 'unresolved', 'omitted_unresolved') as { unresolved: unknown[]; omitted_unresolved: number };
    expect(Buffer.byteLength(JSON.stringify(omitted))).toBeLessThanOrEqual(CONTENT_IMAGE_TOOL_RESULT_MAX_BYTES);
    expect(omitted.omitted_unresolved).toBeGreaterThan(0);
    expect(omitted.unresolved.length + omitted.omitted_unresolved).toBe(2_000);
  });
});
