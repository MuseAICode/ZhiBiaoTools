// CI 的依赖审计门（替代裸 `npm audit --audit-level=...`）：按公告编号给出**带到期日的临时豁免**，只放行白名单中、
// 适用于本次审计位置、且未到期的公告，其余达到拦截级别的一律使 CI 失败。到期后白名单项自动失效、恢复拦截该编号。
// 为什么需要豁免、范围与到期日见仓库根目录 CLAUDE.md 的「已接受风险（CI 审计豁免）」。
//
// 用法（在被审计的目录下运行）：node <本脚本> --scope=<审计位置> [--level=high|critical]
// - scope：本次审计的 lockfile 位置（AUDIT_SCOPES 之一，如 server、client、server/sandbox/agent），白名单项只在它列出的位置生效；
// - level：拦截级别，high（默认，拦截 high 与 critical）或 critical（只拦截 critical），与原来各步骤的 --audit-level 相同。
//
// 纯逻辑在 evaluateAudit（供 tests/ci/auditHigh.test.ts 验证），命令行部分跑 `npm audit --json` 后据此决定退出码。
import { execFileSync } from 'node:child_process';

/** 可以使用本脚本的审计位置（CI 中对应的 lockfile 目录）。 */
export const AUDIT_SCOPES = Object.freeze([
  'server',
  'client',
  'server/sandbox/agent',
  'server/sandbox/render-mermaid',
  // 2026-12-27 起 parse 与 export-desktop 沙箱也经本脚本（cheerio 依赖链的临时豁免，见 AUDIT_ALLOWLIST）。
  'server/sandbox/parse',
  'server/sandbox/export/desktop',
]);

/** 各拦截级别要拦截的严重级别（与 npm audit 的 --audit-level 一致）。 */
const LEVELS = Object.freeze({ high: new Set(['high', 'critical']), critical: new Set(['critical']) });

/**
 * 带到期日的公告豁免白名单。每项：
 * - id：GitHub 公告编号（GHSA-...），与 npm audit 的 advisory url 末段一致；
 * - scopes：只在这些审计位置生效（AUDIT_SCOPES 中的值；必须给出，不放行其他位置的同一编号）；
 * - until：到期日（UTC 当天 00:00 起失效，之后该编号重新拦截）；
 * - reason：为什么可暂时接受（范围、是否进入生产）。
 * 到期后请删除该项或在修复后一并移除。
 */
export const AUDIT_ALLOWLIST = Object.freeze([
  // cheerio 1.2.0（最新版）依赖链中的三项 high（用户 2026-12-27 逐项确认，固定期限到 2027-01-23，到期重新评估）：都只影响可用性
  // （CVSS C:N/I:N/A:H，资源耗尽或未捕获异常），不影响解析结果；修复只在 domutils 4.1.x / parse5 8.1.1 中，cheerio 尚无兼容版本
  // （用 overrides 强制换成新版本时选择器调用报错）。两个沙箱都在 gVisor 中断网运行、有时间与内存上限，最坏情况是一次解析或导出
  // 任务失败；parse 沙箱的 HTML 白名单清洗出错时整体失败、不回退到原文；选择器都是代码中的常量。
  {
    id: 'GHSA-42h4-gpjh-8xhf',
    scopes: ['server/sandbox/parse', 'server/sandbox/export/desktop'],
    until: '2027-01-23',
    reason: 'domutils removeSubsets() 处理深层嵌套或很宽的文档时 CPU 耗尽（CWE-407，A:H）；cheerio 1.2.0 依赖 domutils ^3，尚无兼容的修复版本',
  },
  {
    id: 'GHSA-67qx-9g9r-35qr',
    scopes: ['server/sandbox/parse', 'server/sandbox/export/desktop'],
    until: '2027-01-23',
    reason: 'domutils getFeed() 中嵌套的 feed 项使媒体对象成倍增加（CWE-770，A:H）；本项目不调用 getFeed',
  },
  {
    id: 'GHSA-wp8c-jm64-5g84',
    scopes: ['server/sandbox/parse', 'server/sandbox/export/desktop'],
    until: '2027-01-23',
    reason: 'parse5 低代理项配对错误导致未捕获异常（CWE-248，A:H）；cheerio 1.2.0 依赖 parse5 ^7，修复只在 8.1.1',
  },
  // 曾登记的 cross-spawn 三项（GHSA-ghv9-86vm-4v8m：client 与 agent 沙箱；GHSA-m6qr-m48x-3xhh、GHSA-w3gc-668g-rf8f：agent 沙箱；#142、#156）
  // 已于 2026-12-12 用 overrides 把 cross-spawn 精确固定到 7.1.1 修复，已移除。
  // 曾登记的 GHSA-hrxw-jjj6-2g2j（dompurify，render-mermaid 沙箱，#156）已于 2026-12-06 用 overrides 升级到 3.5.0 修复，已移除。
  // 曾登记的 GHSA-fc5q-39xc-vjpf（picomatch ReDoS）已于 2026-11-18 被公告方撤回（判定不是安全问题），npm audit 不再报告，已移除（#140）。
]);

/** 从 advisory 的 url 取出公告编号（末段）。 */
function advisoryId(url) {
  return typeof url === 'string' ? url.split('/').filter(Boolean).pop() : null;
}

/**
 * 判定一次 `npm audit --json` 的结果。
 * @param {any} audit  解析后的 npm audit JSON（含 vulnerabilities）。
 * @param {Date} now   当前时间（判断豁免是否到期）。
 * @param {ReadonlyArray<{id:string,until:string,scopes:ReadonlyArray<string>,reason?:string}>} allowlist
 * @param {{ scope?: string, level?: 'high' | 'critical' }} options  审计位置（默认 server）与拦截级别（默认 high）。
 * @returns {{ ok: boolean, active: Array, expired: Array, blocking: Array, highPackages: string[] }}
 *   - active：本次放行的豁免编号（适用于本位置、命中且未到期）；
 *   - expired：适用于本位置、已到期、因而不再放行的白名单项（若其编号本次出现则进入 blocking）；
 *   - blocking：使 CI 失败的公告（编号、严重级别、标题）；
 *   - highPackages：本次达到拦截级别的包名（用于日志）。
 */
export function evaluateAudit(audit, now, allowlist = AUDIT_ALLOWLIST, options = {}) {
  const scope = options.scope ?? 'server';
  const level = options.level ?? 'high';
  const SEVERE = Object.hasOwn(LEVELS, level) ? LEVELS[level] : null;
  if (!SEVERE) throw new TypeError(`未知的拦截级别：${options.level}`);
  const vulns = (audit && audit.vulnerabilities) || {};
  const activeAllow = new Map();
  const expired = [];
  for (const entry of allowlist) {
    // 只在列出的位置生效；没有列出位置的项不放行任何位置。
    if (!Array.isArray(entry.scopes) || !entry.scopes.includes(scope)) continue;
    const expiry = new Date(`${entry.until}T00:00:00Z`);
    if (now < expiry) activeAllow.set(entry.id, entry);
    else expired.push(entry);
  }

  // 收集所有 high/critical 的根公告对象（每个有漏洞的包上都带它自己的 advisory 对象；下游包以字符串引用它）。
  const severeAdvisories = new Map(); // id -> { id, severity, title }
  const highPackages = new Set();
  for (const [pkg, info] of Object.entries(vulns)) {
    if (SEVERE.has(info.severity)) highPackages.add(pkg);
    for (const via of info.via || []) {
      if (via && typeof via === 'object' && SEVERE.has(via.severity)) {
        const id = advisoryId(via.url);
        if (id && !severeAdvisories.has(id)) severeAdvisories.set(id, { id, severity: via.severity, title: (via.title || '').slice(0, 120) });
      }
    }
  }

  const active = [];
  const blocking = [];
  for (const adv of severeAdvisories.values()) {
    if (activeAllow.has(adv.id)) active.push({ ...adv, until: activeAllow.get(adv.id).until });
    else blocking.push(adv);
  }

  // 防御：出现了 high/critical 的包，却没有解析到任何根公告对象（无法逐项核对）——按失败处理。
  if (highPackages.size > 0 && severeAdvisories.size === 0) {
    blocking.push({ id: 'UNKNOWN', severity: 'high', title: '检测到 high/critical 漏洞，但无法解析其公告编号' });
  }

  return { ok: blocking.length === 0, active, expired, blocking, highPackages: [...highPackages].sort() };
}

/** 跑 `npm audit --json`（在当前工作目录）。npm 在有漏洞时以非零退出，但照样输出 JSON，这里从 stdout 取回。 */
function runNpmAudit() {
  try {
    return execFileSync('npm', ['audit', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (error && typeof error.stdout === 'string' && error.stdout.length > 0) return error.stdout;
    throw error;
  }
}

/** 解析命令行参数（--scope 必须是 AUDIT_SCOPES 之一，--level 为 high 或 critical）；不合法时为 null。 */
export function parseArgs(argv) {
  const options = { scope: null, level: 'high' };
  for (const arg of argv) {
    const match = /^--(scope|level)=(.+)$/.exec(arg);
    if (!match) return null;
    options[match[1]] = match[2];
  }
  if (!AUDIT_SCOPES.includes(options.scope) || !Object.hasOwn(LEVELS, options.level)) return null;
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.error(`用法：node ci-audit-high.mjs --scope=<${AUDIT_SCOPES.join('|')}> [--level=high|critical]`);
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(runNpmAudit());
  } catch (error) {
    console.error('npm audit 执行或解析失败：', error && error.message ? error.message : error);
    process.exit(2);
  }
  const result = evaluateAudit(parsed, new Date(), AUDIT_ALLOWLIST, options);
  const label = options.level === 'critical' ? 'critical' : 'high/critical';
  console.log(`[ci-audit-high] ${options.scope}：${label} 包：${result.highPackages.length ? result.highPackages.join(', ') : '无'}`);
  for (const adv of result.active) {
    console.log(`[ci-audit-high] 已临时豁免（到期 ${adv.until}）：${adv.id} [${adv.severity}] ${adv.title}`);
  }
  for (const entry of result.expired) {
    console.log(`[ci-audit-high] 豁免已到期、恢复拦截：${entry.id}（到期日 ${entry.until}）`);
  }
  if (!result.ok) {
    console.error(`[ci-audit-high] 存在未豁免的 ${label} 漏洞，CI 失败：`);
    for (const adv of result.blocking) console.error(`  - ${adv.id} [${adv.severity}] ${adv.title}`);
    console.error('修复依赖或（仅当确属可接受的开发期风险、且有到期日）在 server/scripts/ci-audit-high.mjs 的 AUDIT_ALLOWLIST 登记。');
    process.exit(1);
  }
  console.log(`[ci-audit-high] 没有未豁免的 ${label} 漏洞。`);
}

// 仅作为脚本直接运行时执行（被测试 import 时不跑）。
if (import.meta.url === `file://${process.argv[1]}`) main();
