// 生成 originalPlanRestorationCases.json 的 expected：逐条执行桌面版 client/electron/services/originalPlanRestoration.cjs（ajv 8.20.0，
// 版本见 client/package-lock.json）与 contentGenerationTask.cjs 中 formatRestoreTargetsForPrompt 的同一份实现，记下输出或错误的说明。
// server/ 的测试不安装 client 的依赖，所以按桌面版的结果预先生成、随仓库提交（tests/technicalPlan/originalPlanRestoration.test.ts
// 逐条核对）。
// 原图引用：用例按服务端的写法（/api/artifacts/<产物 id>/content）给出；交给桌面版之前换成桌面版的写法
// （app-asset://imported-images/<产物 id>/content），输出再换回来（见 src/technicalPlan/originalPlanRestoration.ts 文件头差异第 1 项）。
// 大文档（big）不写进用例文件，由 bigSource() 生成（与测试中的同名函数相同）；生成的输入文件只记 SHA-256 与长度。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateOriginalPlanRestorationExpected.mjs。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const desktop = require('../../../../client/electron/services/originalPlanRestoration.cjs');

const SERVER = '/api/artifacts/';
const DESKTOP = 'app-asset://imported-images/';
const toDesktop = (value) => JSON.parse(JSON.stringify(value ?? null).replaceAll(SERVER, DESKTOP));
const toServer = (value) => JSON.parse(JSON.stringify(value ?? null).replaceAll(DESKTOP, SERVER));
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function bigSource() {
  return ['# 大文档', ...Array.from({ length: 399 }, (_, i) => `${i + 1}. 第 ${i + 1} 段：${'内容'.repeat(60)}`), '丙'.repeat(45000), '收尾'].join('\n');
}

// 与桌面版 contentGenerationTask.cjs 的 formatRestoreTargetsForPrompt 逐字相同（该文件依赖 electron 等，不直接加载）。
function formatRestoreTargetsForPrompt(targets) {
  return (targets || []).map(({ item, parentChapters, siblingChapters }) => {
    const parentPath = (parentChapters || []).map((parent) => `${parent.number} ${parent.title || '未命名章节'}`).join(' > ') || '无';
    const siblings = (siblingChapters || [])
      .filter((sibling) => sibling.id !== item.id)
      .map((sibling) => `${sibling.number} ${sibling.title || '未命名章节'}`)
      .join('；') || '无';
    return `- node_id: ${item.id}
  显示编号: ${item.number}
  标题: ${item.title || '未命名章节'}
  描述: ${item.description || ''}
  上级章节: ${parentPath}
  同级章节: ${siblings}`;
  }).join('\n');
}

const failure = (error) => ({ error: toServer(error.message), issues: toServer(error.issues ?? null) });

const casesFile = fileURLToPath(new URL('./originalPlanRestorationCases.json', import.meta.url));
const data = JSON.parse(readFileSync(casesFile, 'utf8'));
const sources = { ...data.sources, big: bigSource() };
const desktopSource = (name) => desktop.createOriginalSource(toDesktop(sources[name]));

const expected = { sources: {}, files: [], targets: '', prompts: [], validations: {}, schemas: [], stats: [], images: [] };
for (const name of Object.keys(sources)) {
  const source = toServer(desktopSource(name));
  expected.sources[name] = { content_sha256: sha256(source.content), line_count: source.lines.length, tables: source.tables, images: source.images };
}
for (const input of data.files) {
  const files = await desktop.buildOriginalRestorationFiles({ ...toDesktop(input), source: desktopSource(input.source) });
  expected.files.push(
    toServer(files).map((file) => ({ path: file.path, length: file.content.length, sha256: sha256(file.content), ...(file.path === 'original-plan-index.md' ? { content: file.content } : {}) })),
  );
}
expected.targets = formatRestoreTargetsForPrompt(data.targets);
for (const prompt of data.prompts) expected.prompts.push(desktop.buildOriginalRestorationPrompt({ resume: prompt.resume, numberedPartPaths: prompt.parts }));
for (const item of data.validations) {
  try {
    expected.validations[item.name] = {
      result: toServer(desktop.validateOriginalRestoration(toDesktop(item.value), { source: desktopSource(item.source), allowedNodeIds: new Set(item.allowed), coveredRanges: item.covered })),
    };
  } catch (error) {
    expected.validations[item.name] = failure(error);
  }
}
for (const value of data.schemas) {
  try {
    desktop.assertOriginalRestorationSchema(toDesktop(value));
    expected.schemas.push({ ok: true });
  } catch (error) {
    expected.schemas.push(failure(error));
  }
}
// 还原率：字数按服务端写法的原文统计（桌面版的本机地址在 HTML 的 img 中会被当作网址去掉、留下“<img src="”的片段计入字数，
// 服务端写法没有这个问题；两者的统计函数相同），图片数按桌面版写法统计（桌面版只识别它自己的写法）。都由桌面版的函数计算。
for (const item of data.stats) {
  const ranges = item.ranges.map(([start_line, end_line]) => ({ start_line, end_line }));
  const words = desktop.calculateOriginalRestoration(desktop.createOriginalSource(sources[item.source]), ranges, item.hash);
  const images = desktop.calculateOriginalRestoration(desktopSource(item.source), ranges, item.hash);
  expected.stats.push({ ...words, total_images: images.total_images, restored_images: images.restored_images });
}
for (const item of data.images) {
  try {
    const args = toDesktop([item.expected, item.content, item.source]);
    desktop.validateOriginalImages(args[0], args[1], args[2] ?? undefined);
    expected.images.push({ ok: true });
  } catch (error) {
    expected.images.push(failure(error));
  }
}
expected.heading_instruction = desktop.ORIGINAL_PLAN_HEADING_INSTRUCTION;
expected.schema = desktop.ORIGINAL_RESTORATION_JSON_SCHEMA;
data.expected = expected;
writeFileSync(casesFile, `${JSON.stringify(data, null, 1)}\n`, 'utf8');
console.log('written', casesFile);
