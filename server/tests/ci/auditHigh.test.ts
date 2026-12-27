// CI 审计门（server/scripts/ci-audit-high.mjs）的验证：带到期日的公告豁免只放行白名单中、未到期的 high/critical，
// 其他 high/critical 仍使 CI 失败，到期后恢复拦截。下面的 picomatch 链是曾经豁免过的公告（已撤回）的真实形状，仅作测试样例；
// 脚本自带的 AUDIT_ALLOWLIST 当前为空（曾经的 cross-spawn 三项豁免已于 2026-12-12 升级 7.1.1 后移除，下面以本地白名单验证同样的逻辑）。
import { describe, expect, it } from 'vitest';
import { AUDIT_ALLOWLIST, AUDIT_SCOPES, evaluateAudit, parseArgs, type AuditReport, type AllowEntry } from '../../scripts/ci-audit-high.mjs';

const PICO = 'GHSA-fc5q-39xc-vjpf';
const ALLOW: AllowEntry[] = [{ id: PICO, until: '2026-12-02', scopes: ['server'], reason: 'test' }];
const BEFORE = new Date('2026-11-18T00:00:00Z');
const AFTER = new Date('2026-12-02T00:00:00Z');

/** 还原真实的 npm audit 形状：picomatch 带 high 根公告，fdir/tinyglobby/vite/vitest 以字符串下游引用它；另有若干 moderate/low。 */
function picomatchChainAudit(): AuditReport {
  return {
    vulnerabilities: {
      picomatch: { severity: 'high', via: [{ url: `https://github.com/advisories/${PICO}`, severity: 'high', title: 'picomatch ReDoS' }] },
      fdir: { severity: 'high', via: ['picomatch'] },
      tinyglobby: { severity: 'high', via: ['fdir', 'picomatch'] },
      vite: { severity: 'high', via: ['picomatch', 'tinyglobby'] },
      vitest: { severity: 'high', via: ['@vitest/mocker', 'picomatch', 'tinyglobby'] },
      'fast-uri': { severity: 'moderate', via: [{ url: 'https://github.com/advisories/GHSA-w74x-v6f9-j3xg', severity: 'moderate', title: 'fast-uri' }] },
      fastify: { severity: 'low', via: [{ url: 'https://github.com/advisories/GHSA-389g-gv7q-r4x8', severity: 'low', title: 'fastify' }] },
    },
  };
}

describe('ci-audit-high：带到期日的公告豁免', () => {
  it('到期前：只豁免 picomatch 链的那一个编号，CI 通过，moderate/low 不影响', () => {
    const result = evaluateAudit(picomatchChainAudit(), BEFORE, ALLOW);
    expect(result.ok).toBe(true);
    expect(result.active.map((a) => a.id)).toEqual([PICO]);
    expect(result.blocking).toEqual([]);
    // 四个下游高危包 + picomatch 都在 high 包清单中。
    expect(result.highPackages).toEqual(['fdir', 'picomatch', 'tinyglobby', 'vite', 'vitest']);
  });

  it('到期后：同一编号不再放行，CI 失败并列为 blocking/expired', () => {
    const result = evaluateAudit(picomatchChainAudit(), AFTER, ALLOW);
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toContain(PICO);
    expect(result.expired.map((e) => e.id)).toEqual([PICO]);
    expect(result.active).toEqual([]);
  });

  it('出现另一个未豁免的 high/critical：即使 picomatch 被豁免，CI 仍失败', () => {
    const audit = picomatchChainAudit();
    audit.vulnerabilities!['some-lib'] = {
      severity: 'critical',
      via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'critical', title: '另一个严重漏洞' }],
    };
    const result = evaluateAudit(audit, BEFORE, ALLOW);
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual(['GHSA-aaaa-bbbb-cccc']);
    // picomatch 仍被豁免，不在 blocking 中。
    expect(result.blocking.map((a) => a.id)).not.toContain(PICO);
    expect(result.active.map((a) => a.id)).toEqual([PICO]);
  });

  it('没有 high/critical（只有 moderate/low）：CI 通过', () => {
    const audit: AuditReport = {
      vulnerabilities: {
        'fast-uri': { severity: 'moderate', via: [{ url: 'https://github.com/advisories/GHSA-w74x-v6f9-j3xg', severity: 'moderate', title: 'fast-uri' }] },
      },
    };
    const result = evaluateAudit(audit, BEFORE, ALLOW);
    expect(result.ok).toBe(true);
    expect(result.blocking).toEqual([]);
    expect(result.active).toEqual([]);
  });

  it('防御：有 high 包却解析不到公告编号时，按失败处理', () => {
    const audit = { vulnerabilities: { mystery: { severity: 'high', via: ['something'] } } };
    const result = evaluateAudit(audit, BEFORE, ALLOW);
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toContain('UNKNOWN');
  });

  it('空白名单：picomatch 不再豁免，CI 失败（证明放行确实来自白名单）', () => {
    const result = evaluateAudit(picomatchChainAudit(), BEFORE, []);
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual([PICO]);
  });
});

// GHSA-ghv9-86vm-4v8m（cross-spawn 命令注入，critical，只影响 Windows）：曾在 client 与 agent 沙箱临时豁免，2026-12-12 升级 7.1.1 修复。
const CROSS_SPAWN = 'GHSA-ghv9-86vm-4v8m';
/** 还原 client 的 npm audit 形状：cross-spawn 带 critical 根公告，pi-coding-agent 以字符串引用它；另有 moderate。 */
function crossSpawnAudit(): AuditReport {
  return {
    vulnerabilities: {
      'cross-spawn': { severity: 'critical', via: [{ url: `https://github.com/advisories/${CROSS_SPAWN}`, severity: 'critical', title: 'cross-spawn: Command injection on Windows' }] },
      '@earendil-works/pi-coding-agent': { severity: 'critical', via: ['cross-spawn'] },
      'fast-uri': { severity: 'moderate', via: [{ url: 'https://github.com/advisories/GHSA-w74x-v6f9-j3xg', severity: 'moderate', title: 'fast-uri' }] },
    },
  };
}

// GHSA-m6qr-m48x-3xhh（参数注入，high）与 GHSA-w3gc-668g-rf8f（命令注入，high）：都只影响 Windows，7.1.1 一并修复。
const CROSS_SPAWN_ARGS = 'GHSA-m6qr-m48x-3xhh';
const CROSS_SPAWN_CMD = 'GHSA-w3gc-668g-rf8f';
/** 还原 agent 沙箱升级前的 npm audit 形状：cross-spawn 7.0.6 同时带三个根公告（一个 critical、两个 high）。 */
function crossSpawnBothAudit(): AuditReport {
  const audit = crossSpawnAudit();
  audit.vulnerabilities!['cross-spawn']!.via!.push(
    { url: `https://github.com/advisories/${CROSS_SPAWN_ARGS}`, severity: 'high', title: 'cross-spawn: Argument injection on Windows via backslashes before a double quote' },
    { url: `https://github.com/advisories/${CROSS_SPAWN_CMD}`, severity: 'high', title: 'cross-spawn: Command injection on Windows when the command is not a plain program name or path' },
  );
  return audit;
}
const ALL_CROSS_SPAWN = () => [CROSS_SPAWN, CROSS_SPAWN_ARGS, CROSS_SPAWN_CMD].sort();

/** 曾经的三项 cross-spawn 豁免（#142、#156）的形状，作为本地白名单验证按位置与到期的逻辑；脚本自带的白名单已不含它们。 */
const CROSS_SPAWN_LOCAL: AllowEntry[] = [
  { id: CROSS_SPAWN, until: '2026-12-13', scopes: ['client', 'server/sandbox/agent'], reason: 'test' },
  { id: CROSS_SPAWN_ARGS, until: '2026-12-13', scopes: ['server/sandbox/agent'], reason: 'test' },
  { id: CROSS_SPAWN_CMD, until: '2026-12-13', scopes: ['server/sandbox/agent'], reason: 'test' },
];

describe('ci-audit-high：cross-spawn 已于 2026-12-12 用 overrides 升级到 7.1.1 修复', () => {
  const NOW = new Date('2026-12-12T23:30:00Z');

  it('白名单中不再有三个 cross-spawn 编号，也不再有任何位置的豁免', () => {
    for (const id of ALL_CROSS_SPAWN()) {
      expect(AUDIT_ALLOWLIST.some((item) => item.id === id), id).toBe(false);
    }
    expect(AUDIT_ALLOWLIST.some((item) => item.scopes.includes('client') || item.scopes.includes('server/sandbox/agent'))).toBe(false);
  });

  it('回归：若 agent 沙箱的 cross-spawn 退回 7.0.x，--level=high 的审计失败，三个编号都拦截', () => {
    const result = evaluateAudit(crossSpawnBothAudit(), NOW, AUDIT_ALLOWLIST, { scope: 'server/sandbox/agent', level: 'high' });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id).sort()).toEqual(ALL_CROSS_SPAWN());
    expect(result.highPackages).toEqual(['@earendil-works/pi-coding-agent', 'cross-spawn']);
  });

  it('回归：若 client 的 cross-spawn 退回 7.0.x，--level=critical 的审计因 GHSA-ghv9-86vm-4v8m 失败', () => {
    const result = evaluateAudit(crossSpawnBothAudit(), NOW, AUDIT_ALLOWLIST, { scope: 'client', level: 'critical' });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual([CROSS_SPAWN]);
  });
});

describe('ci-audit-high：审计位置与拦截级别（以曾经的 cross-spawn 豁免为本地白名单）', () => {
  const NOW = new Date('2026-12-01T00:00:00Z');
  const EXPIRY = new Date('2026-12-13T00:00:00Z');

  it('脚本自带白名单的每一项都给出了已登记的位置', () => {
    expect(AUDIT_ALLOWLIST.every((item) => item.scopes.length > 0 && item.scopes.every((scope) => AUDIT_SCOPES.includes(scope)))).toBe(true);
  });

  it('client（--level=critical）与 agent 沙箱（--level=high）：到期前放行（前一刻仍放行），到期当天起恢复拦截', () => {
    for (const options of [{ scope: 'client', level: 'critical' as const }, { scope: 'server/sandbox/agent', level: 'high' as const }]) {
      for (const now of [NOW, new Date('2026-12-12T23:59:59Z')]) {
        const before = evaluateAudit(crossSpawnBothAudit(), now, CROSS_SPAWN_LOCAL, options);
        expect(before.ok, options.scope).toBe(true);
        expect(before.active.map((a) => a.id).sort()).toEqual(options.scope === 'client' ? [CROSS_SPAWN] : ALL_CROSS_SPAWN());
      }
      const after = evaluateAudit(crossSpawnBothAudit(), EXPIRY, CROSS_SPAWN_LOCAL, options);
      expect(after.ok, options.scope).toBe(false);
      expect(after.blocking.map((a) => a.id).sort()).toEqual(options.scope === 'client' ? [CROSS_SPAWN] : ALL_CROSS_SPAWN());
      expect(after.expired.map((e) => e.id).sort()).toEqual(options.scope === 'client' ? [CROSS_SPAWN] : ALL_CROSS_SPAWN());
    }
  });

  it('本位置其他新的 high/critical 仍使 CI 失败', () => {
    const audit = crossSpawnBothAudit();
    audit.vulnerabilities!['ajv'] = { severity: 'high', via: [{ url: 'https://github.com/advisories/GHSA-zzzz-yyyy-xxxx', severity: 'high', title: 'new' }] };
    const result = evaluateAudit(audit, NOW, CROSS_SPAWN_LOCAL, { scope: 'server/sandbox/agent', level: 'high' });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual(['GHSA-zzzz-yyyy-xxxx']);
  });

  it('不在列出的位置不放行同一编号；picomatch 的豁免也不进入 client；没有列出位置的项不放行任何位置', () => {
    expect(evaluateAudit(crossSpawnBothAudit(), NOW, CROSS_SPAWN_LOCAL, { scope: 'client', level: 'high' }).blocking.map((a) => a.id).sort()).toEqual([CROSS_SPAWN_ARGS, CROSS_SPAWN_CMD].sort());
    expect(evaluateAudit(crossSpawnBothAudit(), NOW, CROSS_SPAWN_LOCAL, { scope: 'server' }).blocking.map((a) => a.id).sort()).toEqual(ALL_CROSS_SPAWN());
    expect(evaluateAudit(crossSpawnAudit(), NOW, CROSS_SPAWN_LOCAL, { scope: 'server/sandbox/render-mermaid' }).ok).toBe(false);
    const pico = evaluateAudit(picomatchChainAudit(), new Date('2026-11-18T00:00:00Z'), ALLOW, { scope: 'client', level: 'high' });
    expect(pico.ok).toBe(false);
    expect(pico.expired).toEqual([]);
    const unscoped = [{ id: CROSS_SPAWN, until: '2027-01-01' }] as unknown as AllowEntry[];
    expect(evaluateAudit(crossSpawnAudit(), NOW, unscoped, { scope: 'client', level: 'critical' }).ok).toBe(false);
  });

  it('--level=critical 只拦截 critical：high 不影响；--level=high 拦截两者', () => {
    const highOnly: AuditReport = { vulnerabilities: { x: { severity: 'high', via: [{ url: 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz', severity: 'high', title: 'x' }] } } };
    expect(evaluateAudit(highOnly, NOW, [], { scope: 'client', level: 'critical' })).toMatchObject({ ok: true, highPackages: [] });
    expect(evaluateAudit(highOnly, NOW, [], { scope: 'client', level: 'high' }).ok).toBe(false);
    expect(() => evaluateAudit(highOnly, NOW, [], { level: 'toString' as never })).toThrow(TypeError);
  });

  it('命令行参数：--scope 必须是已登记的位置，--level 只能是 high 或 critical', () => {
    expect(parseArgs(['--scope=client', '--level=critical'])).toEqual({ scope: 'client', level: 'critical' });
    expect(parseArgs(['--scope=server/sandbox/agent'])).toEqual({ scope: 'server/sandbox/agent', level: 'high' });
    expect(parseArgs(['--scope=server/sandbox/render-mermaid'])).toEqual({ scope: 'server/sandbox/render-mermaid', level: 'high' });
    for (const argv of [[], ['--scope=server/sandbox/export'], ['--scope=server/sandbox/render-layout'], ['--scope=client', '--level=moderate'], ['--scope=client', '--level=toString'], ['--scope=client', 'extra']]) {
      expect(parseArgs(argv), argv.join(' ')).toBeNull();
    }
  });
});

const DOMPURIFY_HIGH = 'GHSA-hrxw-jjj6-2g2j';
const DOMPURIFY_MODERATE = 'GHSA-qm7q-q8h9-jg8q';
const MERMAID = 'server/sandbox/render-mermaid';

/** render-mermaid 沙箱 npm audit 的真实形状（2026-12-04）：dompurify 带一个 high、一个 moderate 公告，katex 链为 low。 */
function dompurifyAudit(): AuditReport {
  return {
    vulnerabilities: {
      dompurify: {
        severity: 'high',
        via: [
          { url: `https://github.com/advisories/${DOMPURIFY_MODERATE}`, severity: 'moderate', title: 'DOMPurify SAFE_FOR_TEMPLATES bypass (orphaned end tags)' },
          { url: `https://github.com/advisories/${DOMPURIFY_HIGH}`, severity: 'high', title: 'DOMPurify SAFE_FOR_TEMPLATES bypass (nested form)' },
        ],
      },
      katex: { severity: 'low', via: [{ url: 'https://github.com/advisories/GHSA-238p-pmpm-9mq7', severity: 'low', title: 'KaTeX' }] },
      mermaid: { severity: 'low', via: ['katex'] },
    },
  };
}

describe('ci-audit-high：render-mermaid 沙箱（GHSA-hrxw-jjj6-2g2j 已于 2026-12-06 升级 dompurify 3.5.0 修复）', () => {
  const NOW = new Date('2026-12-06T15:00:00Z');
  const LOCAL: AllowEntry[] = [{ id: DOMPURIFY_HIGH, until: '2026-12-06', scopes: [MERMAID], reason: 'test' }];

  it('白名单中不再有该编号；render-mermaid 仍是登记的审计位置', () => {
    expect(AUDIT_ALLOWLIST.some((item) => item.id === DOMPURIFY_HIGH)).toBe(false);
    expect(AUDIT_ALLOWLIST.some((item) => item.scopes.includes(MERMAID))).toBe(false);
    expect(AUDIT_SCOPES).toContain(MERMAID);
  });

  it('回归：若 dompurify 退回 3.4.x，render-mermaid 沙箱的审计失败（moderate 与 low 不拦截）', () => {
    const result = evaluateAudit(dompurifyAudit(), NOW, AUDIT_ALLOWLIST, { scope: MERMAID });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual([DOMPURIFY_HIGH]);
    expect(result.highPackages).toEqual(['dompurify']);
  });

  it('按位置的豁免逻辑：到期前放行、到期当天恢复拦截；本位置其他新的 high/critical 仍失败；不进入其他位置', () => {
    const before = evaluateAudit(dompurifyAudit(), new Date('2026-12-05T23:59:59Z'), LOCAL, { scope: MERMAID });
    expect(before).toMatchObject({ ok: true, blocking: [] });
    const after = evaluateAudit(dompurifyAudit(), new Date('2026-12-06T00:00:00Z'), LOCAL, { scope: MERMAID });
    expect(after.ok).toBe(false);
    expect(after.expired.map((e) => e.id)).toEqual([DOMPURIFY_HIGH]);
    const audit = dompurifyAudit();
    audit.vulnerabilities!['playwright-core'] = { severity: 'critical', via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'critical', title: 'new' }] };
    expect(evaluateAudit(audit, new Date('2026-12-05T00:00:00Z'), LOCAL, { scope: MERMAID }).blocking.map((a) => a.id)).toEqual(['GHSA-aaaa-bbbb-cccc']);
    expect(evaluateAudit(dompurifyAudit(), new Date('2026-12-05T00:00:00Z'), LOCAL, { scope: 'server' }).ok).toBe(false);
  });

  it('cross-spawn 的公告在 render-mermaid 沙箱也拦截', () => {
    expect(evaluateAudit(crossSpawnAudit(), new Date('2026-12-06T00:00:00Z'), AUDIT_ALLOWLIST, { scope: MERMAID }).ok).toBe(false);
  });
});

// cheerio 1.2.0 依赖链（用户 2026-12-27 逐项确认的临时豁免，固定到期日 2027-01-23）：domutils 两项、parse5 一项，都只影响可用性。
const CHEERIO_HIGH = ['GHSA-42h4-gpjh-8xhf', 'GHSA-67qx-9g9r-35qr', 'GHSA-wp8c-jm64-5g84'];
const CHEERIO_SCOPES = ['server/sandbox/parse', 'server/sandbox/export/desktop'];
/** parse 与 export-desktop 沙箱 npm audit 的真实形状（2026-12-27，节选）：domutils 带两个 high 与 moderate，parse5 一个 high，下游以字符串引用。 */
function cheerioAudit(): AuditReport {
  const advisory = (id: string, severity: string) => ({ url: `https://github.com/advisories/${id}`, severity, title: id });
  return {
    vulnerabilities: {
      domutils: { severity: 'high', via: [advisory('GHSA-42h4-gpjh-8xhf', 'high'), advisory('GHSA-qx47-vpjg-465w', 'moderate'), advisory('GHSA-67qx-9g9r-35qr', 'high')] },
      parse5: { severity: 'high', via: [advisory('GHSA-wp8c-jm64-5g84', 'high')] },
      'css-what': { severity: 'moderate', via: [advisory('GHSA-4x64-245j-54h4', 'moderate')] },
      htmlparser2: { severity: 'high', via: ['domutils'] },
      'parse5-htmlparser2-tree-adapter': { severity: 'high', via: ['parse5'] },
      cheerio: { severity: 'high', via: ['domutils', 'htmlparser2', 'parse5', 'parse5-htmlparser2-tree-adapter'] },
    },
  };
}

describe('ci-audit-high：cheerio 依赖链的临时豁免（parse 与 export-desktop 沙箱，到 2027-01-23）', () => {
  const NOW = new Date('2026-12-27T12:00:00Z');

  it('白名单中恰好是这三个编号，只列出两个沙箱、到期日 2027-01-23，两个位置都是登记的审计位置', () => {
    const cheerio = AUDIT_ALLOWLIST.filter((item) => CHEERIO_HIGH.includes(item.id));
    expect(cheerio.map((item) => item.id).sort()).toEqual([...CHEERIO_HIGH].sort());
    for (const item of cheerio) {
      expect([...item.scopes].sort(), item.id).toEqual([...CHEERIO_SCOPES].sort());
      expect(item.until, item.id).toBe('2027-01-23');
      expect(item.reason, item.id).toBeTruthy();
    }
    expect(AUDIT_ALLOWLIST).toHaveLength(3);
    for (const scope of CHEERIO_SCOPES) expect(AUDIT_SCOPES).toContain(scope);
    expect(parseArgs(['--scope=server/sandbox/parse'])).toEqual({ scope: 'server/sandbox/parse', level: 'high' });
    expect(parseArgs(['--scope=server/sandbox/export/desktop'])).toEqual({ scope: 'server/sandbox/export/desktop', level: 'high' });
  });

  it('两个沙箱：到期前放行三项（前一刻仍放行），2027-01-23 起恢复拦截', () => {
    for (const scope of CHEERIO_SCOPES) {
      for (const now of [NOW, new Date('2027-01-22T23:59:59Z')]) {
        const before = evaluateAudit(cheerioAudit(), now, AUDIT_ALLOWLIST, { scope });
        expect(before.ok, scope).toBe(true);
        expect(before.active.map((a) => a.id).sort()).toEqual([...CHEERIO_HIGH].sort());
      }
      const after = evaluateAudit(cheerioAudit(), new Date('2027-01-23T00:00:00Z'), AUDIT_ALLOWLIST, { scope });
      expect(after.ok, scope).toBe(false);
      expect(after.blocking.map((a) => a.id).sort()).toEqual([...CHEERIO_HIGH].sort());
    }
  });

  it('不进入其他位置：server、client（--level=high）与其他沙箱照常拦截；两个沙箱中其他新的 high 仍失败', () => {
    for (const scope of ['server', 'client', 'server/sandbox/agent', 'server/sandbox/render-mermaid']) {
      expect(evaluateAudit(cheerioAudit(), NOW, AUDIT_ALLOWLIST, { scope, level: 'high' }).blocking.map((a) => a.id).sort(), scope).toEqual([...CHEERIO_HIGH].sort());
    }
    const audit = cheerioAudit();
    audit.vulnerabilities!['mammoth'] = { severity: 'high', via: [{ url: 'https://github.com/advisories/GHSA-zzzz-yyyy-xxxx', severity: 'high', title: 'new' }] };
    for (const scope of CHEERIO_SCOPES) {
      const result = evaluateAudit(audit, NOW, AUDIT_ALLOWLIST, { scope });
      expect(result.ok, scope).toBe(false);
      expect(result.blocking.map((a) => a.id)).toEqual(['GHSA-zzzz-yyyy-xxxx']);
    }
  });
});
