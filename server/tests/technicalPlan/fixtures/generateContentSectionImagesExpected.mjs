// 生成 contentSectionImagesCases.json 的 expected：把每个输入放进临时工作区，执行桌面版 client/electron/services/contentGenerationImageTools.cjs
// 的 list-section-images、apply-section-images、generate-section-images、render-html-image、render-mermaid-image（cheerio 1.2.0、ajv 8.20.0，
// 版本见 client/package-lock.json），记下交给模型的结果、程序清单/正文图片清单.json 与各节正文在执行后的内容、工具错误的说明，以及生成时
// 发给文本模型与生图服务的请求。server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、随仓库提交
// （tests/technicalPlan/contentSectionImages.test.ts 逐条核对）。
// 用法：先在 client/ 下 npm ci，再在仓库根目录用 Node 24 运行 node server/tests/technicalPlan/fixtures/generateContentSectionImagesExpected.mjs。
// - 生图与文本模型换成记录请求后抛出固定错误的桩（普通错误不计入连续失败），所以要生成的项都以该错误结束，已有图片的项跳过，
//   找不到的图片按桌面版的说明失败；转图的渲染换成抛出固定错误的桩；
// - 桌面版模块引用的 electron 换成桩（与 generateContentWordCountExpected.mjs 相同）；
// - 错误说明中的临时工作区路径换成 <workspace>。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const STUBBED = new Set(['electron']);
const stub = new Proxy(function stubbed() {}, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : stub),
  apply: () => stub,
  construct: () => stub,
});
const original = Module._load;
Module._load = function load(request, parent, isMain) {
  if (STUBBED.has(request)) return stub;
  return original.call(this, request, parent, isMain);
};
const { createContentGenerationImageTools } = require('../../../../client/electron/services/contentGenerationImageTools.cjs');
const { AI_IMAGE_STYLES, buildImageStylePrompt } = require('../../../../client/electron/services/aiImageStyles.cjs');
Module._load = original;

const LIST_FILE = '程序清单/正文图片清单.json';
const TASK_FILES = { generate: '任务/配图生成.json', renderHtml: '任务/HTML转图.json', renderMermaid: '任务/Mermaid转图.json', apply: '任务/图片回填.json' };
const TOOLS = { list: 'list-section-images', apply: 'apply-section-images', generate: 'generate-section-images', renderHtml: 'render-html-image', renderMermaid: 'render-mermaid-image' };
const casesFile = fileURLToPath(new URL('./contentSectionImagesCases.json', import.meta.url));
const data = JSON.parse(readFileSync(casesFile, 'utf8'));
data.expected = {};
for (const { name, targets, files, images, dirs, tool, section_ids: sectionIds, task } of data.cases) {
  const workspace = mkdtempSync(join(tmpdir(), 'content-section-images-'));
  const clean = (text) => String(text).split(workspace).join('<workspace>');
  try {
    const write = (path, content) => {
      mkdirSync(dirname(join(workspace, path)), { recursive: true });
      writeFileSync(join(workspace, path), content, 'utf8');
    };
    for (const [path, content] of Object.entries(files)) write(path, content);
    for (const path of images) write(path, 'PNG');
    for (const path of dirs) mkdirSync(join(workspace, path), { recursive: true });
    if (task !== undefined && task !== null) write(TASK_FILES[tool], task);
    const requests = [];
    const aiService = {
      async generateImage(request) {
        const { signal: _signal, ...rest } = request;
        requests.push({ type: 'image', request: rest, prompt: buildImageStylePrompt(String(rest.prompt || '').trim(), rest.style) });
        throw new Error('STUB-MODEL');
      },
      async chat(request) {
        requests.push({ type: 'chat', logTitle: request.logTitle, messages: request.messages });
        throw new Error('STUB-MODEL');
      },
    };
    const renderer = {
      async renderHtmlToPng() { throw new Error('STUB-RENDER'); },
      async renderMermaidToPng() { throw new Error('STUB-RENDER'); },
    };
    const sections = targets.map(({ restored, ...target }) => (restored ? { ...target, restored_content: { images: restored.map((ref) => ({ asset_ref: ref })) } } : target));
    const tools = createContentGenerationImageTools(
      { aiService, localImageRenderService: renderer, sections },
      { Type: stub, workspaceDir: workspace },
    );
    const item = tools.find((candidate) => candidate.name === TOOLS[tool]);
    const listFile = () => (existsSync(join(workspace, LIST_FILE)) ? readFileSync(join(workspace, LIST_FILE), 'utf8') : null);
    const sectionFiles = () => Object.fromEntries(Object.keys(files).filter((path) => path.startsWith('正文/')).map((path) => [path, readFileSync(join(workspace, path), 'utf8')]));
    try {
      const result = await item.execute('call', tool === 'list' ? (sectionIds ? { section_ids: sectionIds } : {}) : {});
      data.expected[name] = {
        result: JSON.parse(clean(result.content[0].text)),
        ...(result.isError ? { is_error: true } : {}),
        list_file: listFile(),
        files: sectionFiles(),
        requests,
      };
    } catch (error) {
      data.expected[name] = { error: clean(error.message), list_file: listFile(), files: sectionFiles(), requests };
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
// 工具的名称、标签与说明（htmlImageOptimization 关闭与开启），以及各画面形式的生图提示词。
data.tools = Object.fromEntries([false, true].map((htmlImageOptimization) => [
  String(htmlImageOptimization),
  createContentGenerationImageTools({ htmlImageOptimization }, { Type: stub, workspaceDir: tmpdir() }).map(({ name, label, description }) => ({ name, label, description })),
]));
// 章节重写（8.11d1）：任务文件与清单在 单节修改 子目录（与桌面版 contentSectionRegenerationTask.cjs 传入的 taskDir、listDir 相同）。
data.section_modification_tools = Object.fromEntries([false, true].map((htmlImageOptimization) => [
  String(htmlImageOptimization),
  createContentGenerationImageTools({ htmlImageOptimization, taskDir: '任务/单节修改', listDir: '程序清单/单节修改' }, { Type: stub, workspaceDir: tmpdir() })
    .map(({ name, label, description }) => ({ name, label, description })),
]));
data.style_prompts = Object.fromEntries([...Object.keys(AI_IMAGE_STYLES), 'unknown', ''].map((style) => [style, buildImageStylePrompt('画面', style || undefined)]));
writeFileSync(casesFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
