// CI 审计门（server/scripts/ci-audit-high.mjs）的验证：带到期日的公告豁免只放行白名单中、未到期的 high/critical，
// 其他 high/critical 仍使 CI 失败，到期后恢复拦截。下面的 picomatch 链是曾经豁免过的公告（已撤回）的真实形状，仅作测试样例；
// 脚本自带的 AUDIT_ALLOWLIST 当前为空。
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

// GHSA-ghv9-86vm-4v8m（cross-spawn，critical）：client（只拦截 critical）与 agent 沙箱（拦截 high）两处的临时豁免。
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

// GHSA-m6qr-m48x-3xhh（cross-spawn 参数注入，high，只影响 Windows）：只在 agent 沙箱（拦截 high）临时豁免，与 GHSA-ghv9-86vm-4v8m 同日到期。
const CROSS_SPAWN_ARGS = 'GHSA-m6qr-m48x-3xhh';
const CROSS_SPAWN_CMD = 'GHSA-w3gc-668g-rf8f';
/** 还原 agent 沙箱当前的 npm audit 形状：cross-spawn 同时带三个根公告（一个 critical、两个 high）。 */
function crossSpawnBothAudit(): AuditReport {
  const audit = crossSpawnAudit();
  audit.vulnerabilities!['cross-spawn']!.via!.push(
    { url: `https://github.com/advisories/${CROSS_SPAWN_ARGS}`, severity: 'high', title: 'cross-spawn: Argument injection on Windows via backslashes before a double quote' },
    { url: `https://github.com/advisories/${CROSS_SPAWN_CMD}`, severity: 'high', title: 'cross-spawn: Command injection on Windows when the command is not a plain program name or path' },
  );
  return audit;
}
const ALL_CROSS_SPAWN = () => [CROSS_SPAWN, CROSS_SPAWN_ARGS, CROSS_SPAWN_CMD].sort();

describe('ci-audit-high：GHSA-m6qr-m48x-3xhh 与 GHSA-w3gc-668g-rf8f', () => {
  const NOW = new Date('2026-12-04T00:00:00Z');
  const EXPIRY = new Date('2026-12-13T00:00:00Z');

  it('两项都只在 agent 沙箱生效，三个 cross-spawn 编号统一到期日 2026-12-13', () => {
    for (const id of [CROSS_SPAWN_ARGS, CROSS_SPAWN_CMD]) {
      expect(AUDIT_ALLOWLIST.find((item) => item.id === id), id).toMatchObject({ until: '2026-12-13', scopes: ['server/sandbox/agent'] });
    }
    expect(AUDIT_ALLOWLIST.find((item) => item.id === CROSS_SPAWN)!.until).toBe('2026-12-13');
  });

  it('agent 沙箱：到期前三个编号都放行（12-12 当天仍放行），2026-12-13 当天起三个都恢复拦截', () => {
    for (const now of [NOW, new Date('2026-12-12T23:59:59Z')]) {
      const before = evaluateAudit(crossSpawnBothAudit(), now, AUDIT_ALLOWLIST, { scope: 'server/sandbox/agent', level: 'high' });
      expect(before.ok).toBe(true);
      expect(before.active.map((a) => a.id).sort()).toEqual(ALL_CROSS_SPAWN());
    }
    const after = evaluateAudit(crossSpawnBothAudit(), EXPIRY, AUDIT_ALLOWLIST, { scope: 'server/sandbox/agent', level: 'high' });
    expect(after.ok).toBe(false);
    expect(after.blocking.map((a) => a.id).sort()).toEqual(ALL_CROSS_SPAWN());
  });

  it('agent 沙箱中其他新的 high/critical 仍使 CI 失败', () => {
    const audit = crossSpawnBothAudit();
    audit.vulnerabilities!['ajv'] = { severity: 'high', via: [{ url: 'https://github.com/advisories/GHSA-zzzz-yyyy-xxxx', severity: 'high', title: 'new' }] };
    const result = evaluateAudit(audit, NOW, AUDIT_ALLOWLIST, { scope: 'server/sandbox/agent', level: 'high' });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual(['GHSA-zzzz-yyyy-xxxx']);
  });

  it('不进入其他位置：client 的 high 级审计与 server 根依赖仍拦截这两个编号；client 的 critical 门不受它影响', () => {
    expect(evaluateAudit(crossSpawnBothAudit(), NOW, AUDIT_ALLOWLIST, { scope: 'client', level: 'high' }).blocking.map((a) => a.id).sort()).toEqual([CROSS_SPAWN_ARGS, CROSS_SPAWN_CMD].sort());
    expect(evaluateAudit(crossSpawnBothAudit(), NOW, AUDIT_ALLOWLIST, { scope: 'server' }).blocking.map((a) => a.id).sort()).toEqual(ALL_CROSS_SPAWN());
    expect(evaluateAudit(crossSpawnBothAudit(), NOW, AUDIT_ALLOWLIST, { scope: 'client', level: 'critical' }).ok).toBe(true);
  });
});

describe('ci-audit-high：审计位置与拦截级别', () => {
  const NOW = new Date('2026-12-01T00:00:00Z');
  const EXPIRY = new Date('2026-12-13T00:00:00Z');

  it('白名单中的 cross-spawn 一项只在 client 与 agent 沙箱生效，到期日 2026-12-13', () => {
    const entry = AUDIT_ALLOWLIST.find((item) => item.id === CROSS_SPAWN)!;
    expect(entry).toMatchObject({ until: '2026-12-13', scopes: ['client', 'server/sandbox/agent'] });
    expect(AUDIT_ALLOWLIST.every((item) => item.scopes.length > 0 && item.scopes.every((scope) => AUDIT_SCOPES.includes(scope)))).toBe(true);
  });

  it('client（--level=critical）与 agent 沙箱（--level=high）：到期前放行，到期当天起恢复拦截', () => {
    for (const options of [{ scope: 'client', level: 'critical' as const }, { scope: 'server/sandbox/agent', level: 'high' as const }]) {
      const before = evaluateAudit(crossSpawnAudit(), NOW, AUDIT_ALLOWLIST, options);
      expect(before.ok, options.scope).toBe(true);
      expect(before.active.map((a) => a.id)).toEqual([CROSS_SPAWN]);
      expect(before.highPackages).toEqual(['@earendil-works/pi-coding-agent', 'cross-spawn']);
      const after = evaluateAudit(crossSpawnAudit(), EXPIRY, AUDIT_ALLOWLIST, options);
      expect(after.ok, options.scope).toBe(false);
      expect(after.blocking.map((a) => a.id)).toEqual([CROSS_SPAWN]);
      // agent 沙箱另有同日到期的 GHSA-m6qr-m48x-3xhh（本次未出现，只列为已到期）。
      expect(after.expired.map((e) => e.id)).toEqual(options.scope === 'client' ? [CROSS_SPAWN] : [CROSS_SPAWN, CROSS_SPAWN_ARGS, CROSS_SPAWN_CMD]);
    }
  });

  it('不在列出的位置（server 根依赖与其他位置）不放行同一编号；picomatch 的豁免也不进入 client', () => {
    expect(evaluateAudit(crossSpawnAudit(), NOW, AUDIT_ALLOWLIST, { scope: 'server' }).blocking.map((a) => a.id)).toEqual([CROSS_SPAWN]);
    const pico = evaluateAudit(picomatchChainAudit(), new Date('2026-11-18T00:00:00Z'), ALLOW, { scope: 'client', level: 'high' });
    expect(pico.ok).toBe(false);
    expect(pico.expired).toEqual([]);
    // 没有列出位置的项不放行任何位置。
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
    for (const argv of [[], ['--scope=server/sandbox/parse'], ['--scope=client', '--level=moderate'], ['--scope=client', '--level=toString'], ['--scope=client', 'extra']]) {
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

describe('ci-audit-high：GHSA-hrxw-jjj6-2g2j（dompurify，render-mermaid 沙箱）', () => {
  it('只在 render-mermaid 沙箱生效，到期日 2026-12-06', () => {
    const entry = AUDIT_ALLOWLIST.find((item) => item.id === DOMPURIFY_HIGH)!;
    expect(entry).toMatchObject({ until: '2026-12-06', scopes: [MERMAID] });
    expect(AUDIT_SCOPES).toContain(MERMAID);
  });

  it('到期前放行（moderate 与 low 不拦截），2026-12-06 当天起恢复拦截', () => {
    const before = evaluateAudit(dompurifyAudit(), new Date('2026-12-05T23:59:59Z'), AUDIT_ALLOWLIST, { scope: MERMAID });
    expect(before).toMatchObject({ ok: true, blocking: [], highPackages: ['dompurify'] });
    expect(before.active.map((a) => a.id)).toEqual([DOMPURIFY_HIGH]);
    const after = evaluateAudit(dompurifyAudit(), new Date('2026-12-06T00:00:00Z'), AUDIT_ALLOWLIST, { scope: MERMAID });
    expect(after.ok).toBe(false);
    expect(after.blocking.map((a) => a.id)).toEqual([DOMPURIFY_HIGH]);
    expect(after.expired.map((e) => e.id)).toEqual([DOMPURIFY_HIGH]);
  });

  it('render-mermaid 沙箱中其他新的 high/critical 仍使 CI 失败；其他位置的白名单项不进入本位置', () => {
    const audit = dompurifyAudit();
    audit.vulnerabilities!['playwright-core'] = { severity: 'critical', via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'critical', title: 'new' }] };
    const result = evaluateAudit(audit, new Date('2026-12-05T00:00:00Z'), AUDIT_ALLOWLIST, { scope: MERMAID });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((a) => a.id)).toEqual(['GHSA-aaaa-bbbb-cccc']);
    expect(result.active.map((a) => a.id)).toEqual([DOMPURIFY_HIGH]);
    // cross-spawn 的豁免不在本位置生效。
    expect(evaluateAudit(crossSpawnAudit(), new Date('2026-12-05T00:00:00Z'), AUDIT_ALLOWLIST, { scope: MERMAID }).ok).toBe(false);
  });

  it('不在 server 根依赖与 client 放行同一编号', () => {
    const now = new Date('2026-12-05T00:00:00Z');
    expect(evaluateAudit(dompurifyAudit(), now, AUDIT_ALLOWLIST, { scope: 'server' }).blocking.map((a) => a.id)).toEqual([DOMPURIFY_HIGH]);
    expect(evaluateAudit(dompurifyAudit(), now, AUDIT_ALLOWLIST, { scope: 'client', level: 'high' }).blocking.map((a) => a.id)).toEqual([DOMPURIFY_HIGH]);
  });
});
