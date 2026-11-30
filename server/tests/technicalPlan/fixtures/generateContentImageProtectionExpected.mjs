// 生成 contentImageProtectionCases.json 的 expected：
// - structure：桌面版 contentGenerationEditTools.cjs 的 imageStructure 与图片保护记下的原始图片块（createContentImageProtection 进入保护时
//   经 baseline.saveRecord 保存的 blocks，即 imageBlocks；cheerio 1.2.0）；
// - compare：把 before 放进临时工作区并进入图片保护（桌面版的记录），再换成 after，用桌面版 contentGenerationAgent.cjs 的
//   inspectContentArtifacts（imageProtection 为该保护）计算提交校验的结果与问题清单。
// server/ 的测试不安装 cheerio，所以按桌面版的结果预先生成、随仓库提交（tests/technicalPlan/contentImageProtection.test.ts 逐条核对）。
// 用法：先在 client/ 下 npm ci，再在仓库根目录运行 node server/tests/technicalPlan/fixtures/generateContentImageProtectionExpected.mjs。
// 桌面版模块引用的 electron 等与本工具无关的依赖换成桩（与 generateContentSubmissionExpected.mjs 相同）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const STUBBED = new Set(['docx', 'electron', 'image-size', 'mime-types']);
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
const { inspectContentArtifacts } = require('../../../../client/electron/services/contentGenerationAgent.cjs');
const { imageStructure, createContentImageProtection } = require('../../../../client/electron/services/contentGenerationEditTools.cjs');
Module._load = original;

const casesFile = fileURLToPath(new URL('./contentImageProtectionCases.json', import.meta.url));
const data = JSON.parse(readFileSync(casesFile, 'utf8'));

function withWorkspace(run) {
  const workspace = mkdtempSync(join(tmpdir(), 'content-image-protection-'));
  const write = (path, content) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content, 'utf8');
  };
  try {
    return run(workspace, write);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

// 进入保护并取回保存的记录（桌面版经 baseline.saveRecord 保存）。
function protect(workspace, files) {
  let saved = null;
  const baseline = { saveRecord: (_name, value) => { saved = value; }, loadRecord: () => null };
  const protection = createContentImageProtection({ workspaceDir: workspace, files, baseline });
  protection.enter();
  return { protection, saved };
}

data.expected = { structure: {}, compare: {} };
for (const { name, html } of data.structure) {
  data.expected.structure[name] = withWorkspace((workspace, write) => {
    write('正文/a.html', html);
    const { saved } = protect(workspace, ['正文/a.html']);
    return { structure: imageStructure(html), blocks: saved['正文/a.html'].blocks };
  });
}
for (const { name, targets, before, after, images } of data.compare) {
  data.expected.compare[name] = withWorkspace((workspace, write) => {
    write('正文编排决策.json', JSON.stringify({ targets }));
    for (const path of images) write(path, 'PNG');
    for (const [path, content] of Object.entries(before)) write(path, content);
    const { protection } = protect(workspace, targets.map((target) => target.file));
    for (const target of targets) rmSync(join(workspace, target.file), { force: true });
    for (const [path, content] of Object.entries(after)) write(path, content);
    const { result, issues } = inspectContentArtifacts(workspace, { imageProtection: protection });
    return { sections: result.sections, issues };
  });
}
writeFileSync(casesFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
