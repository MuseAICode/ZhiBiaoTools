// 桌面客户端（electron/services/localImageRenderService.cjs）实际加载的 mermaid 预编译文件 mermaid.min.js 内置 DOMPurify，
// 不受 overrides 影响、npm audit 看不到。断言其版本与 CLAUDE.md 登记的已知缺口版本一致：版本变化（升级 mermaid）时失败，
// 强制更新登记（修复后移除）。
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { readBundledAndRegistered } from '../../../scripts/bundled-dompurify.mjs';

const require = createRequire(import.meta.url);
const CLAUDE_MD = new URL('../../../CLAUDE.md', import.meta.url);

describe('client：mermaid.min.js 内置的 DOMPurify', () => {
  it('与 CLAUDE.md 登记的已知缺口版本一致', () => {
    const mermaidMinJs = require.resolve('mermaid/dist/mermaid.min.js');
    const { bundled, registered } = readBundledAndRegistered(mermaidMinJs, CLAUDE_MD);
    expect(bundled, '内置 DOMPurify 版本变了：更新 CLAUDE.md「已计划的依赖漏洞修复」中的登记（已 ≥3.5.0 时移除该缺口）').toBe(registered);
  });
});
