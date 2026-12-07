// render-mermaid 沙箱镜像实际加载的 mermaid 预编译文件（Dockerfile 只复制 node_modules/mermaid/dist/mermaid.min.js）内置 DOMPurify，
// 不受 overrides 影响、npm audit 看不到。断言其版本与 CLAUDE.md 登记的已知缺口版本一致：版本变化（升级 mermaid）时失败，
// 强制更新登记（修复后移除）。CI 在单元测试前安装 render-mermaid 沙箱依赖；缺少时失败而不是跳过。
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bundledDompurifyVersion, readBundledAndRegistered, registeredGapVersion } from '../../../scripts/bundled-dompurify.mjs';

const MERMAID_MIN_JS = new URL('../../sandbox/render-mermaid/node_modules/mermaid/dist/mermaid.min.js', import.meta.url);
const CLAUDE_MD = new URL('../../../CLAUDE.md', import.meta.url);

describe('render-mermaid 沙箱：mermaid.min.js 内置的 DOMPurify', () => {
  it('与 CLAUDE.md 登记的已知缺口版本一致', () => {
    expect(existsSync(MERMAID_MIN_JS), '先在 server/sandbox/render-mermaid 运行 npm ci').toBe(true);
    const { bundled, registered } = readBundledAndRegistered(MERMAID_MIN_JS, CLAUDE_MD);
    expect(bundled, '内置 DOMPurify 版本变了：更新 CLAUDE.md「已计划的依赖漏洞修复」中的登记（已 ≥3.5.0 时移除该缺口）').toBe(registered);
  });

  it('读取逻辑：只认 DOMPurify 字面量附近的 version，找不到或有歧义时抛错', () => {
    expect(bundledDompurifyVersion('t=s(B=>w(B),"DOMPurify");if(t.version="3.4.12",t.removed=[]')).toBe('3.4.12');
    expect(() => bundledDompurifyVersion('x.version="1.2.3"')).toThrow();
    expect(() => bundledDompurifyVersion('"DOMPurify";a.version="3.4.12";"DOMPurify";b.version="3.5.0"')).toThrow();
    expect(registeredGapVersion('mermaid 预编译文件（`dist/mermaid.min.js`）内置 DOMPurify `3.4.12`')).toBe('3.4.12');
    expect(() => registeredGapVersion('无登记')).toThrow();
  });
});
