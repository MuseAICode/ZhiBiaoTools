// mermaid 预编译文件（dist/mermaid.min.js）内置 DOMPurify 的版本核对，供 server 与 client 的测试共用。
// render-mermaid 沙箱镜像与桌面客户端（electron/services/localImageRenderService.cjs）实际加载的都是这个预编译文件，
// 其中的 DOMPurify 打包在文件内，不受 package.json 的 overrides 影响，npm audit 也看不到。已知缺口的版本登记在
// 仓库根目录 CLAUDE.md「已计划的依赖漏洞修复」中；测试断言两者一致，版本变化时失败，强制更新登记。
import { readFileSync } from 'node:fs';

/** CLAUDE.md 中登记行的写法：mermaid 预编译文件（`dist/mermaid.min.js`）内置 DOMPurify `x.y.z`。 */
export const REGISTRATION_PATTERN = /mermaid 预编译文件（`dist\/mermaid\.min\.js`）内置 DOMPurify `(\d+\.\d+\.\d+)`/g;

/**
 * 从预编译文件的源码中读取内置 DOMPurify 的版本：在每个 "DOMPurify" 字面量之后 400 个字符内找 `.version="x.y.z"`。
 * 找不到或找到多个不同版本时抛错（打包方式变化，须更新本函数），不返回猜测值。
 * @param {string} source
 * @returns {string}
 */
export function bundledDompurifyVersion(source) {
  const versions = new Set();
  const marker = /["']DOMPurify["']/g;
  let match;
  while ((match = marker.exec(source)) !== null) {
    const window = source.slice(match.index, match.index + 400);
    for (const found of window.matchAll(/\.version\s*=\s*["'](\d+\.\d+\.\d+)["']/g)) versions.add(found[1]);
  }
  if (versions.size !== 1) {
    throw new Error(`无法确定 mermaid.min.js 内置的 DOMPurify 版本（找到 ${versions.size} 个：${[...versions].join(', ') || '无'}）`);
  }
  return [...versions][0];
}

/**
 * 读取 CLAUDE.md 中登记的已知缺口版本；必须恰好登记一个版本。
 * @param {string} claudeMd
 * @returns {string}
 */
export function registeredGapVersion(claudeMd) {
  const versions = new Set([...claudeMd.matchAll(REGISTRATION_PATTERN)].map((m) => m[1]));
  if (versions.size !== 1) {
    throw new Error(`CLAUDE.md 应恰好登记一个 mermaid 预编译文件内置 DOMPurify 的版本，实际为 ${versions.size} 个`);
  }
  return [...versions][0];
}

/**
 * 读取文件并核对：返回 { bundled, registered }。
 * @param {string | URL} mermaidMinJs
 * @param {string | URL} claudeMdPath
 */
export function readBundledAndRegistered(mermaidMinJs, claudeMdPath) {
  return {
    bundled: bundledDompurifyVersion(readFileSync(mermaidMinJs, 'utf8')),
    registered: registeredGapVersion(readFileSync(claudeMdPath, 'utf8')),
  };
}
