// 小节 Word 转换的结构修复与转换副本（路线图第 8 步 8.10g2，src/technicalPlan/htmlStructureRepair.ts、contentWordConversion.ts）与桌面版
// client/electron/utils/htmlStructure.cjs 的 repairHtmlStructure、contentGenerationOutput.cjs 的 convertibleHtml 与转换日志的对照。
// server/ 不安装 cheerio，桌面版的结果由 fixtures/generateHtmlStructureRepairExpected.mjs（桌面版 cheerio 1.2.0）对同一输入预先生成：
// 每个输入的修复结果、交给 Word 助手的转换副本与写进任务日志的消息都须逐字相同。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contentWordConversionLogs, convertibleHtml } from '../../src/technicalPlan/contentWordConversion.ts';
import { CONTENT_TEMPLATE_HTML } from '../../src/technicalPlan/contentWritingResources.ts';
import { findHtmlStructureIssues } from '../../src/technicalPlan/htmlStructure.ts';
import { repairHtmlStructure } from '../../src/technicalPlan/htmlStructureRepair.ts';

interface Warning {
  assetRef: string;
  reason: string;
}
interface Case {
  name: string;
  html: string;
  imageWarnings?: Warning[];
}
interface Expected {
  repair: { html: string; repairs: string[] };
  convert: { html: string; logs: string[] };
}
const fixture = JSON.parse(readFileSync(new URL('./fixtures/htmlStructureRepairCases.json', import.meta.url), 'utf8')) as {
  section: { number: string; title: string };
  cases: Case[];
  expected: Record<string, Expected>;
};
const structureCases = (JSON.parse(readFileSync(new URL('./fixtures/htmlStructureCases.json', import.meta.url), 'utf8')) as { cases: Case[] }).cases;
const inputs: Case[] = [...fixture.cases, ...structureCases, { name: '正文模板.html', html: CONTENT_TEMPLATE_HTML }];

describe('repairHtmlStructure / convertibleHtml (desktop parity)', () => {
  it('has a desktop result for every input', () => {
    expect(Object.keys(fixture.expected).sort()).toEqual(inputs.map((input) => input.name).sort());
    // 对照组：样本覆盖了每一类修复与两类日志。
    const repairs = Object.values(fixture.expected).flatMap((item) => item.repair.repairs);
    for (const fragment of ['提示词结束标签', '异常结束标记', '的图片移为直接子元素', '补充画框比例', '内的其他内容移到图片之后', '移除缺少图片的', '游离图片放入 figure']) {
      expect(repairs.some((repair) => repair.includes(fragment)), fragment).toBe(true);
    }
    const logs = Object.values(fixture.expected).flatMap((item) => item.convert.logs);
    expect(logs.some((log) => log.includes('已在转换副本中自动修复：'))).toBe(true);
    expect(logs.some((log) => log.includes('无法写入 Word'))).toBe(true);
    // 有结构问题而修复说明为空的样本（只修复了未闭合的元素）。
    expect(logs.some((log) => /自动修复。$/.test(log))).toBe(true);
    // 结构完整的样本原样转换。
    expect(inputs.some((input) => fixture.expected[input.name]!.convert.html === input.html && !findHtmlStructureIssues(input.html).length)).toBe(true);
  });

  for (const input of inputs) {
    it(`matches the desktop result: ${input.name}`, () => {
      const expected = fixture.expected[input.name]!;
      expect(repairHtmlStructure(input.html)).toEqual(expected.repair);
      const converted = convertibleHtml(input.html);
      expect(converted.html).toBe(expected.convert.html);
      expect(converted.problems).toEqual(findHtmlStructureIssues(input.html));
      expect(contentWordConversionLogs(fixture.section, converted, input.imageWarnings ?? [])).toEqual(expected.convert.logs);
    });
  }

  it('treats non-string input like the desktop (String(html || ""))', () => {
    expect(repairHtmlStructure(null)).toEqual({ html: '', repairs: [] });
    expect(repairHtmlStructure(undefined)).toEqual({ html: '', repairs: [] });
  });

  it('does not modify the input and is stable on its own output', () => {
    const html = '<p id="p1">前文<img src="a" data-app-asset-ref="a">后文</p><figure id="f"><p>段落</p></figure>';
    const first = repairHtmlStructure(html);
    expect(html).toBe('<p id="p1">前文<img src="a" data-app-asset-ref="a">后文</p><figure id="f"><p>段落</p></figure>');
    expect(findHtmlStructureIssues(first.html)).toEqual([]);
    expect(convertibleHtml(first.html)).toEqual({ html: first.html, repairs: [], problems: [] });
  });
});
