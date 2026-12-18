// 章节重写（路线图第 8 步 8.11d1，src/technicalPlan/contentSectionRewriteJob.ts）的纯逻辑与桌面版 contentSectionRegenerationTask.cjs 的对照：
// - 提示词：从桌面版源码取出 modificationPrompt（server/ 不安装 client 依赖，只取这一个函数，taskFilePath 与 TASK_FILE_WRITING 按桌面版
//   contentGenerationTaskFiles.cjs 的源码给出），逐字比较；
// - 参数、检查点、来源任务的对应关系、运行进度（与桌面版相同的字段）与提交校验（顺序、Web 版另加的检查）。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createSectionRewritePrompt,
  inheritedImageAssets,
  inspectSectionRewrite,
  parseContentSectionRewriteParams,
  parseSectionRewriteTaskState,
  SECTION_REWRITE_DEFAULT_REQUIREMENT,
  SECTION_REWRITE_REQUIREMENT_MAX,
  SECTION_REWRITE_TASK_ARTIFACT_FILES,
  SECTION_REWRITE_TOOLS,
  sectionRewriteRuntime,
} from '../../src/technicalPlan/contentSectionRewriteJob.ts';
import { createContentImageAssets } from '../../src/technicalPlan/contentSectionImageRender.ts';
import { contentTaskFileSchemas, SECTION_MODIFICATION_IMAGE_TASK_DIRS } from '../../src/technicalPlan/contentWriting.ts';
import { JobError } from '../../src/jobs/definitions.ts';

const DESKTOP_DIR = new URL('../../../client/electron/services/', import.meta.url);
const desktopSource = (name: string) => readFileSync(new URL(name, DESKTOP_DIR), 'utf8');

/** 桌面版 modificationPrompt（源码中取出，依赖按桌面版 contentGenerationTaskFiles.cjs 的源码给出）。 */
function desktopModificationPrompt(): (section: object, file: string, requirement: string) => string {
  const source = desktopSource('contentSectionRegenerationTask.cjs');
  const start = source.indexOf('function modificationPrompt(');
  const end = source.indexOf('\n}\n', start) + 2;
  const files = desktopSource('contentGenerationTaskFiles.cjs');
  const taskFiles = new Function(`${files.slice(files.indexOf('const TASK_FILES = {'), files.indexOf('};', files.indexOf('const TASK_FILES = {')) + 2)} return TASK_FILES;`)();
  const writing = /const TASK_FILE_WRITING = '([^']+)';/.exec(files)![1]!;
  const taskDir = /const TASK_DIR = '([^']+)';/.exec(files)![1]!;
  const subdir = /const SECTION_MODIFICATION_SUBDIR = '([^']+)';/.exec(files)![1]!;
  return new Function(
    'TASK_FILES',
    'TASK_FILE_WRITING',
    'TASK_SUBDIR',
    `const taskFilePath = (key, dir) => \`\${dir}/\${TASK_FILES[key]}\`; ${source.slice(start, end)} return modificationPrompt;`,
  )(taskFiles, writing, `${taskDir}/${subdir}`) as (section: object, file: string, requirement: string) => string;
}

const NODE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ASSET = '33333333-3333-4333-8333-333333333333';
const IMAGE = '图片/44444444-4444-4444-8444-444444444444.png';

describe('章节重写的提示词与工具（与桌面版相同）', () => {
  const desktop = desktopModificationPrompt();
  const section = { id: NODE, number: '2.1', title: '施工<组织> & 安排' };
  const file = `正文/${NODE}.html`;

  it.each([
    ['修改要求', '把第二段改为三条要点，并补一张施工流程图'],
    ['空要求（默认要求）', ''],
    ['要求中带模板占位与反引号', '保留 ${file} 与 `代码` 原样'],
  ])('%s：与桌面版 modificationPrompt 逐字相同', (_name, requirement) => {
    expect(createSectionRewritePrompt(section, file, requirement)).toBe(desktop(section, file, requirement));
  });

  it('空要求用桌面版的默认要求；任务文件在单节修改子目录', () => {
    const prompt = createSectionRewritePrompt(section, file, '');
    expect(prompt.endsWith(`用户修改要求：\n${SECTION_REWRITE_DEFAULT_REQUIREMENT}`)).toBe(true);
    expect(prompt).toContain('任务/单节修改/配图生成.json');
    expect(prompt).toContain('任务/单节修改/HTML转图.json');
    expect(prompt).not.toContain('写入 任务/配图生成.json');
  });

  it('工具：原生工具、json-validation、ask-user、report-failure 与五个配图工具；预置 Schema 只登记四个配图任务文件', () => {
    expect(SECTION_REWRITE_TOOLS).toEqual([
      'read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'json-validation', 'ask-user', 'request-termination',
      'list-section-images', 'apply-section-images', 'generate-section-images', 'render-html-image', 'render-mermaid-image',
    ]);
    expect(SECTION_REWRITE_TOOLS).not.toContain('generate-sections');
    expect(Object.keys(contentTaskFileSchemas(SECTION_MODIFICATION_IMAGE_TASK_DIRS.taskDir, ['images', 'renderHtml', 'renderMermaid', 'applyImages']))).toEqual([
      '任务/单节修改/配图生成.json',
      '任务/单节修改/HTML转图.json',
      '任务/单节修改/Mermaid转图.json',
      '任务/单节修改/图片回填.json',
    ]);
    expect(SECTION_REWRITE_TASK_ARTIFACT_FILES).toEqual([
      '任务/单节修改/配图生成.json',
      '任务/单节修改/HTML转图.json',
      '任务/单节修改/Mermaid转图.json',
      '任务/单节修改/图片回填.json',
      '程序清单/单节修改/正文图片清单.json',
    ]);
  });
});

describe('参数与检查点', () => {
  it('参数：小节 id 为 uuid，修改要求为字符串、有长度上限', () => {
    expect(parseContentSectionRewriteParams({ nodeId: NODE, requirement: '' })).toEqual({ nodeId: NODE, requirement: '' });
    expect(parseContentSectionRewriteParams({ nodeId: NODE, requirement: 'x'.repeat(SECTION_REWRITE_REQUIREMENT_MAX) }).requirement).toHaveLength(SECTION_REWRITE_REQUIREMENT_MAX);
    for (const raw of [
      null,
      [],
      { nodeId: NODE },
      { nodeId: 'n-1', requirement: '' },
      { nodeId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', requirement: '' },
      { nodeId: NODE, requirement: 1 },
      { nodeId: NODE, requirement: 'x'.repeat(SECTION_REWRITE_REQUIREMENT_MAX + 1) },
      { nodeId: NODE, requirement: '', extra: true },
    ]) {
      expect(() => parseContentSectionRewriteParams(raw)).toThrow(TypeError);
    }
  });

  it('检查点：形状不对时任务失败', () => {
    const state = { signature: 's', nodeId: NODE, images: { assets: { [IMAGE]: ASSET } }, imageGeneration: { attempts: {} } };
    expect(parseSectionRewriteTaskState(undefined)).toBeNull();
    expect(parseSectionRewriteTaskState(state)).toEqual(state);
    expect(parseSectionRewriteTaskState({ ...state, saved: true })).toEqual({ ...state, saved: true });
    for (const bad of [[], { ...state, signature: '' }, { ...state, nodeId: 'x' }, { ...state, saved: false }, { ...state, extra: 1 }, { ...state, images: { assets: { '../a.png': ASSET } } }]) {
      expect(() => parseSectionRewriteTaskState(bad)).toThrow(JobError);
    }
  });

  it('来源任务的对应关系：正文生成在 writing.images，章节重写在 images，不合法时为空', () => {
    const images = { assets: { [IMAGE]: ASSET } };
    expect(inheritedImageAssets({ writing: { images } })).toEqual(images);
    expect(inheritedImageAssets({ images })).toEqual(images);
    expect(inheritedImageAssets(null)).toEqual({ assets: {} });
    expect(inheritedImageAssets({ writing: { images: { assets: { '../x.png': ASSET } } } })).toEqual({ assets: {} });
  });
});

describe('运行进度（与桌面版相同的字段）', () => {
  const now = new Date('2026-12-18T00:00:00.000Z');
  const previous = {
    generation_started: true,
    phase: 'word-completed',
    section_words: { [NODE]: 100, [OTHER]: 200 },
    pending_item_ids: [],
    html_output: { word_sections: [{ section_id: NODE }, { section_id: OTHER }] },
  };

  it('开始：目标小节、修改要求、阶段 generating，Word 输出去掉本节', () => {
    expect(sectionRewriteRuntime(previous, { step: 'start', nodeId: NODE, requirement: ' 改短 ', now })).toEqual({
      ...previous,
      generation_started: true,
      target_item_id: NODE,
      regenerate_requirement: '改短',
      phase: 'generating',
      html_output: { word_sections: [{ section_id: OTHER }] },
      updated_at: now.toISOString(),
    });
    expect(sectionRewriteRuntime(null, { step: 'start', nodeId: NODE, requirement: '', now })).toMatchObject({ generation_started: true, section_words: {}, html_output: { word_sections: [] } });
  });

  it('入库：本节字数与 sections-completed；转换中 word-converting；转换后 Word 输出加上本节、word-completed', () => {
    const saved = sectionRewriteRuntime(previous, { step: 'saved', nodeId: NODE, words: 321, now });
    expect(saved).toMatchObject({ section_words: { [NODE]: 321, [OTHER]: 200 }, phase: 'sections-completed' });
    expect(sectionRewriteRuntime(saved, { step: 'converting', now })).toMatchObject({ phase: 'word-converting' });
    const started = sectionRewriteRuntime(previous, { step: 'start', nodeId: NODE, requirement: '', now });
    expect(sectionRewriteRuntime(started, { step: 'converted', nodeId: NODE, now })).toMatchObject({
      phase: 'word-completed',
      html_output: { word_sections: [{ section_id: OTHER }, { section_id: NODE }] },
    });
  });
});

describe('提交校验', () => {
  const target = { id: NODE, number: '2.1', title: '小节', file: `正文/${NODE}.html` };
  const runOf = (files: Record<string, string>) => ({
    async readFiles(paths: readonly string[]) {
      return new Map(paths.filter((path) => path in files).map((path) => [path, { size: Buffer.byteLength(files[path]!), data: Buffer.from(files[path]!, 'utf8') }]));
    },
  });
  const figure = (ref: string) =>
    `<figure id="s_f001" data-app-generation="aiImage" data-app-size="wide" data-app-fit="contain"><template data-app-role="prompt">提示</template><img alt="图" data-app-asset-ref="${ref}"><figcaption>图 1</figcaption></figure>`;
  const body = (html: string) => `<!-- app:block -->\n<p id="s_p001">第一段正文内容。</p>${html ? `\n<!-- app:block -->\n${html}` : ''}`;

  it('通过：正文合规、引用的配图有对应的产物', async () => {
    const assets = createContentImageAssets({ assets: { [IMAGE]: ASSET } });
    const result = await inspectSectionRewrite(runOf({ [target.file]: body(figure(IMAGE)), [IMAGE]: 'png' }), target, assets, new Map());
    expect(result.issues).toEqual([]);
    expect(result.words).toBeGreaterThan(0);
    expect(result.file?.data?.toString('utf8')).toBe(body(figure(IMAGE)));
  });

  it('文件不存在、引用的配图没有产物、原图与底稿不符时为阻塞问题', async () => {
    const empty = createContentImageAssets();
    expect((await inspectSectionRewrite(runOf({}), target, empty, new Map())).issues.map((issue) => issue.type)).toEqual(['missing']);
    const unbound = await inspectSectionRewrite(runOf({ [target.file]: body(figure(IMAGE)), [IMAGE]: 'png' }), target, empty, new Map());
    expect(unbound.issues.map((issue) => issue.type)).toEqual(['image-ref']);
    // 对照：有产物时通过。
    const bound = createContentImageAssets({ assets: { [IMAGE]: ASSET } });
    expect((await inspectSectionRewrite(runOf({ [target.file]: body(figure(IMAGE)), [IMAGE]: 'png' }), target, bound, new Map())).issues).toEqual([]);
    // 本节有效底稿中有原图、正文中去掉了：原图问题。
    const original = '原图/' + 'a'.repeat(64) + '.png';
    const missingOriginal = await inspectSectionRewrite(runOf({ [target.file]: body(''), [original]: 'png' }), target, bound, new Map([[NODE, [original]]]));
    expect(missingOriginal.issues.map((issue) => issue.type)).toEqual(['image-ref']);
  });

  it('问题的顺序与桌面版 validateSectionOutput 相同（正文、结构、图片引用），Web 版另加的在后', async () => {
    const html = '<!-- app:block -->\n<p>正文<b>未闭合</p><img alt="未生成"><script>alert(1)</script>';
    const result = await inspectSectionRewrite(runOf({ [target.file]: html }), target, createContentImageAssets(), new Map());
    const types = result.issues.map((issue) => issue.type);
    const order = ['content', 'structure', 'image-ref', 'restricted-html'];
    expect(types.filter((type) => order.includes(type))).toEqual([...types.filter((type) => order.includes(type))].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    expect(types).toContain('structure');
    expect(types).toContain('image-ref');
    expect(types).toContain('restricted-html');
    expect(types.indexOf('structure')).toBeLessThan(types.indexOf('image-ref'));
  });
});
