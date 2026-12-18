// 正文配图的纯逻辑（路线图第 8 步 8.10d1，src/technicalPlan/contentSectionImages.ts）与桌面版的对照：
// - server/ 不安装 cheerio，桌面版 contentGenerationImageTools.cjs 五个工具对同一工作区的结果由
//   fixtures/generateContentSectionImagesExpected.mjs 预先生成：交给模型的结果、程序清单、回填后的各节正文、工具错误、发给文本模型与生图
//   服务的请求须逐条相同；
// - 唯一的差异是正文文件不存在时的说明：桌面版为读取文件的系统错误（含本机路径），Web 版为“正文文件不存在：路径”；
// - 生成与转图的模型、渲染在对照数据中都是抛出固定错误的桩，这里按同样的规则（要生成的项以该错误结束）组出每项的结果。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AI_IMAGE_STYLES, buildImageStylePrompt } from '../../src/technicalPlan/aiImageStyles.ts';
import {
  applySectionImageReferences,
  applySectionImagesTask,
  buildImageSourcePrompt,
  CONTENT_IMAGES_LIST_FILE,
  contentAiImageRequest,
  contentImagesListFile,
  ContentImageError,
  imageReferenceItemPaths,
  imageSourceLogTitle,
  listSectionImages,
  planSectionImageBatch,
  readContentImageTask,
  readSectionImages,
  SECTION_IMAGE_TOOL_LABELS,
  sectionImageBatchOutput,
  sectionImageReferencePaths,
  sectionImageToolDescriptions,
  type ContentImageSection,
  type ImageReferenceItem,
  type SectionImageJob,
  type SectionImageJobResult,
} from '../../src/technicalPlan/contentSectionImages.ts';
import { contentImageWorkspacePath } from '../../src/technicalPlan/contentSubmission.ts';
import { SECTION_MODIFICATION_IMAGE_TASK_DIRS } from '../../src/technicalPlan/contentWriting.ts';

type Tool = 'list' | 'apply' | 'generate' | 'renderHtml' | 'renderMermaid';
interface Case {
  name: string;
  tool: Tool;
  targets: { id: string; file: string; restored?: string[] }[];
  files: Record<string, string>;
  images: string[];
  dirs: string[];
  section_ids?: string[];
  task?: string | null;
}
interface Request {
  type: 'image' | 'chat';
  request?: Record<string, unknown>;
  prompt?: string;
  logTitle?: string;
  messages?: { role: string; content: string }[];
}
interface Expected {
  result?: Record<string, unknown>;
  is_error?: boolean;
  error?: string;
  list_file: string | null;
  files: Record<string, string>;
  requests: Request[];
}
const raw = readFileSync(new URL('./fixtures/contentSectionImagesCases.json', import.meta.url), 'utf8');
// 唯一的差异：正文文件不存在时的说明。
const fixture = JSON.parse(raw.replace(/ENOENT: no such file or directory, open '<workspace>\/([^']+)'/g, '正文文件不存在：$1')) as {
  cases: Case[];
  expected: Record<string, Expected>;
  tools: Record<'false' | 'true', { name: string; label: string; description: string }[]>;
  section_modification_tools: Record<'false' | 'true', { name: string; label: string; description: string }[]>;
  style_prompts: Record<string, string>;
};

function workspace(item: Case) {
  const targets = new Map<string, ContentImageSection>(item.targets.map((target) => [target.id, { id: target.id, file: target.file, ...(target.restored ? { restoredImageRefs: target.restored } : {}) }]));
  const files = new Map<string, string | null>([...targets.values()].map((target) => [target.file, item.files[target.file] ?? null]));
  const images = new Set(item.images.map((path) => contentImageWorkspacePath(path)!));
  /** 与任务的做法相同：只确认正文与回填项中引用到的路径是否为文件（目录不算）。 */
  const existing = (extra: string[] = []) => {
    const wanted = new Set([...[...files.values()].flatMap((html) => (html === null ? [] : sectionImageReferencePaths(html))), ...extra]);
    return new Set([...wanted].filter((path) => images.has(path)));
  };
  return { targets, files, existing };
}

const TASK_KEYS = { generate: 'images', renderHtml: 'renderHtml', renderMermaid: 'renderMermaid' } as const;

/** 与对照数据中的桩相同：要生成的项以固定错误结束（生成为模型的错误，转图为渲染的错误），已有图片的项跳过。 */
function runBatch(item: Case, jobs: SectionImageJob[]) {
  const { targets, files, existing } = workspace(item);
  const batch = planSectionImageBatch(jobs, targets, files, existing());
  const requests: Request[] = [];
  const results = jobs.map((job): SectionImageJobResult => {
    const base = {
      image_id: job.image_id,
      kind: job.kind,
      ...(job.source_file ? { source_file: job.source_file } : {}),
      ...(job.kind === 'html' ? { frame_size: job.frame_size! } : {}),
      stage: job.source_file ? ('render' as const) : ('generate' as const),
    };
    try {
      if (batch.completed(job)) return { ...base, status: 'skipped', stage: 'complete', asset_ref: batch.current(job).asset_ref };
      if (!job.source_file) {
        if (job.kind === 'ai') {
          const { image_id: _id, kind: _kind, regenerate: _regenerate, ...request } = job;
          let prompt: string;
          try {
            prompt = contentAiImageRequest(job).prompt;
          } catch (error) {
            // 桌面版在生图服务一侧拒绝空提示词（桩不检查），说明与 Web 版相同。
            expect((error as Error).message).toBe('生图提示词为空');
            prompt = buildImageStylePrompt('', job.style);
          }
          requests.push({ type: 'image', request, prompt });
        } else {
          requests.push({
            type: 'chat',
            logTitle: imageSourceLogTitle(job.kind, job.image_id),
            messages: [
              { role: 'system', content: buildImageSourcePrompt(job.kind, job.frame_size) },
              { role: 'user', content: job.prompt! },
            ],
          });
        }
      }
      return { ...base, status: 'error', error: job.source_file ? 'STUB-RENDER' : 'STUB-MODEL' };
    } catch (error) {
      return { ...base, status: 'error', error: (error as Error).message };
    }
  });
  return { output: sectionImageBatchOutput(results, false), requests };
}

function run(item: Case): Expected {
  const { targets, files, existing } = workspace(item);
  const sectionFiles = () => Object.fromEntries(Object.keys(item.files).filter((path) => path.startsWith('正文/')).map((path) => [path, files.get(path) ?? item.files[path]!]));
  const listFile: { value: string | null } = { value: null };
  try {
    if (item.tool === 'list') {
      const output = listSectionImages(targets, item.section_ids, files, existing());
      listFile.value = output.listFile?.content ?? null;
      if (output.listFile) expect(output.listFile.path).toBe(CONTENT_IMAGES_LIST_FILE);
      return { result: JSON.parse(JSON.stringify(output.text)), list_file: listFile.value, files: sectionFiles(), requests: [] };
    }
    if (item.tool === 'apply') {
      const items = readContentImageTask('applyImages', item.task ?? null);
      const output = applySectionImagesTask(items, targets, files, existing(imageReferenceItemPaths(items)));
      for (const [path, content] of output.writes) files.set(path, content);
      return { result: JSON.parse(JSON.stringify(output.text)), list_file: null, files: sectionFiles(), requests: [] };
    }
    const jobs = readContentImageTask(TASK_KEYS[item.tool], item.task ?? null);
    const { output, requests } = runBatch(item, jobs);
    return { result: JSON.parse(JSON.stringify(output.text)), ...(output.isError ? { is_error: true } : {}), list_file: null, files: sectionFiles(), requests };
  } catch (error) {
    return { error: (error as Error).message, list_file: listFile.value, files: sectionFiles(), requests: [] };
  }
}

describe('section image tools (desktop parity)', () => {
  it('has a desktop result for every case and covers every tool', () => {
    expect(Object.keys(fixture.expected).sort()).toEqual(fixture.cases.map((item) => item.name).sort());
    expect(new Set(fixture.cases.map((item) => item.tool))).toEqual(new Set(['list', 'apply', 'generate', 'renderHtml', 'renderMermaid']));
    // 对照组：有成功的回填与改写了的正文、跳过的生成、发出的请求。
    expect(fixture.expected['回填：插入、替换与相同引用']!.result).toMatchObject({ success: 4, unresolved: [] });
    expect(fixture.expected['生成：跳过、重新生成与失败']!.requests.length).toBeGreaterThan(0);
  });

  for (const item of fixture.cases) {
    it(`matches the desktop result: ${item.name}`, () => {
      expect(run(item)).toEqual(fixture.expected[item.name]);
    });
  }

  it('changes only the asset reference attribute when applying', () => {
    const expected = fixture.expected['回填：插入、替换与相同引用']!;
    const item = fixture.cases.find((candidate) => candidate.name === '回填：插入、替换与相同引用')!;
    const before = item.files['正文/n-1.html']!;
    const after = expected.files['正文/n-1.html']!;
    expect(after).not.toBe(before);
    expect(after.replace(/ ?data-app-asset-ref="[^"]*"/g, '')).toBe(before.replace(/ ?data-app-asset-ref="[^"]*"/g, ''));
  });

  it('gives the same tool names, labels and descriptions as the desktop', () => {
    for (const optimization of [false, true] as const) {
      const descriptions = sectionImageToolDescriptions(optimization);
      expect(fixture.tools[String(optimization) as 'false' | 'true'].map(({ name, label, description }) => ({ name, label, description }))).toEqual(
        Object.keys(descriptions).map((name) => ({ name, label: SECTION_IMAGE_TOOL_LABELS[name], description: descriptions[name] })),
      );
    }
    expect(sectionImageToolDescriptions(true)['render-html-image']).not.toBe(sectionImageToolDescriptions(false)['render-html-image']);
  });

  it('章节重写（8.11d1）：任务文件与清单在单节修改子目录时，说明与桌面版相同', () => {
    for (const optimization of [false, true] as const) {
      const descriptions = sectionImageToolDescriptions(optimization, SECTION_MODIFICATION_IMAGE_TASK_DIRS);
      expect(fixture.section_modification_tools[String(optimization) as 'false' | 'true'].map(({ name, label, description }) => ({ name, label, description }))).toEqual(
        Object.keys(descriptions).map((name) => ({ name, label: SECTION_IMAGE_TOOL_LABELS[name], description: descriptions[name] })),
      );
      // 对照组：正文生成的说明不同。
      for (const name of Object.keys(descriptions)) expect(descriptions[name]).not.toBe(sectionImageToolDescriptions(optimization)[name]);
    }
    expect(contentImagesListFile(SECTION_MODIFICATION_IMAGE_TASK_DIRS)).toBe('程序清单/单节修改/正文图片清单.json');
    expect(contentImagesListFile()).toBe(CONTENT_IMAGES_LIST_FILE);
  });

  it('章节重写（8.11d1）：图片清单写进单节修改子目录，任务文件的说明按子目录给出', () => {
    const targets = new Map([['n-1', { id: 'n-1', file: '正文/n-1.html' }]]);
    const files = new Map([['正文/n-1.html', '<p>正文</p>']]);
    const output = listSectionImages(targets, undefined, files, new Set(), new Set(), SECTION_MODIFICATION_IMAGE_TASK_DIRS);
    expect(output.listFile?.path).toBe('程序清单/单节修改/正文图片清单.json');
    expect(output.text).toMatchObject({ file: '程序清单/单节修改/正文图片清单.json' });
    expect(listSectionImages(targets, undefined, files, new Set()).listFile?.path).toBe(CONTENT_IMAGES_LIST_FILE);
    expect(() => readContentImageTask('images', null, SECTION_MODIFICATION_IMAGE_TASK_DIRS.taskDir)).toThrow('请先将任务写入 任务/单节修改/配图生成.json，再调用本工具提交');
    expect(() => readContentImageTask('applyImages', '{', SECTION_MODIFICATION_IMAGE_TASK_DIRS.taskDir)).toThrow(/^任务\/单节修改\/图片回填\.json 不是有效 JSON/);
    expect(() => readContentImageTask('images', null)).toThrow('请先将任务写入 任务/配图生成.json，再调用本工具提交');
  });

  it('builds the same image prompts as the desktop for every style', () => {
    expect(Object.keys(fixture.style_prompts)).toEqual([...Object.keys(AI_IMAGE_STYLES), 'unknown', '']);
    for (const [style, prompt] of Object.entries(fixture.style_prompts)) expect(buildImageStylePrompt('画面', style || undefined)).toBe(prompt);
    expect(buildImageStylePrompt('画面', 'constructor')).toBe(fixture.style_prompts.unknown);
  });
});

describe('section images (edge cases)', () => {
  const target: ContentImageSection = { id: 'n-1', file: '正文/n-1.html' };
  const figure = (ref = '') =>
    `<figure id="f1" data-app-generation="aiImage" data-app-size="wide"><template data-app-role="prompt">提示</template><img alt="图"${ref ? ` data-app-asset-ref="${ref}"` : ''}><figcaption>图</figcaption></figure>`;

  it('reports a missing section file without any path outside the workspace', () => {
    expect(() => readSectionImages(target, null, new Set())).toThrow(new ContentImageError('正文文件不存在：正文/n-1.html'));
  });

  it('treats a restored reference as the original image only when the section lists it', () => {
    const html = figure('旧/a.png');
    expect(readSectionImages(target, html, new Set()).images[0]!.reused_original).toBe(false);
    expect(readSectionImages({ ...target, restoredImageRefs: ['旧/a.png'] }, html, new Set()).images[0]!.reused_original).toBe(true);
  });

  it('does not let an asset reference break out of the attribute', () => {
    const html = figure();
    const items: ImageReferenceItem[] = [{ image_id: 'n-1/f1', asset_ref: '图片/a"><script>x</script>.png', previous_asset_ref: '' }];
    const { writes, results } = applySectionImageReferences(items, new Map([['n-1', target]]), new Map([[target.file, html]]), new Set(imageReferenceItemPaths(items)));
    expect(results[0]!.status).toBe('success');
    const written = writes.get(target.file)!;
    expect(written).toContain('data-app-asset-ref="图片/a&quot;&gt;&lt;script&gt;x&lt;/script&gt;.png"');
    expect(written).not.toContain('<script>');
    expect(readSectionImages(target, written, new Set(['图片/a"><script>x</script>.png'])).images[0]!.asset_ref).toBe(items[0]!.asset_ref);
  });

  it('writes nothing when every reference is already in place', () => {
    const html = figure('图片/a.png');
    const items: ImageReferenceItem[] = [{ image_id: 'n-1/f1', asset_ref: '图片/a.png', previous_asset_ref: '' }];
    const output = applySectionImageReferences(items, new Map([['n-1', target]]), new Map([[target.file, html]]), new Set(['图片/a.png']));
    expect(output.results[0]!.status).toBe('success');
    expect(output.writes.size).toBe(0);
  });

  it('rejects an HTML image without a valid frame size', () => {
    expect(() => buildImageSourcePrompt('html')).toThrow('HTML 配图必须提供合法的 frame_size：square、wide、tall 或 panorama');
    expect(() => buildImageSourcePrompt('html', 'constructor')).toThrow(ContentImageError);
    expect(buildImageSourcePrompt('mermaid')).toContain('生成 Mermaid 源码');
  });

  it('gives the AI image request with the style hint and the log title', () => {
    const job: SectionImageJob = { image_id: 'n-1/f1', kind: 'ai', prompt: ' 现场 ', size: '1536x1024', style: 'realistic_photo', title: '现场' };
    expect(contentAiImageRequest(job)).toEqual({ prompt: buildImageStylePrompt('现场', 'realistic_photo'), size: '1536x1024', logTitle: 'AI生图-现场' });
    expect(contentAiImageRequest({ ...job, title: '' }).logTitle).toBe('AI生图');
  });

  it('marks the batch output as an error only when some image is unresolved', () => {
    const ok: SectionImageJobResult = { image_id: 'a/b', kind: 'ai', status: 'success', stage: 'complete', asset_ref: '图片/x.png', applied: true };
    const skipped: SectionImageJobResult = { image_id: 'a/c', kind: 'ai', status: 'skipped', stage: 'complete', asset_ref: '图片/y.png' };
    expect(sectionImageBatchOutput([ok, skipped], false)).toEqual({ text: { total: 2, applied: 1, skipped: 1, unresolved: [] }, isError: false });
    const notApplied = { ...ok, applied: false, apply_error: '图片引用已变化，请刷新清单：a/b', previous_asset_ref: '' };
    expect(sectionImageBatchOutput([notApplied], true)).toEqual({ text: { total: 1, applied: 0, skipped: 0, unresolved: [notApplied], cancelled: true }, isError: true });
  });
});
