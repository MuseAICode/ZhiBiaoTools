// 原方案底稿的清洗（8.11c，src/technicalPlan/originalDraftSanitize.ts）：隐藏内容、链接地址与非本项目原方案的图片删除，其余文字逐字不变。
import { describe, expect, it } from 'vitest';
import { sanitizeOriginalDraft } from '../../src/technicalPlan/originalDraftSanitize.ts';

const OWN = '/api/artifacts/11111111-1111-4111-8111-111111111111/content';
const FOREIGN = '/api/artifacts/22222222-2222-4222-8222-222222222222/content';
const sanitize = (content: string) => sanitizeOriginalDraft(content, { isOriginalImage: (url) => url === OWN });

describe('sanitizeOriginalDraft', () => {
  it('对照：没有隐藏内容、链接与外部图片的底稿逐字不变（含 Markdown 表格、HTML 表格、本项目原图与 &、< 等字符）', () => {
    const draft = [
      '**1.1 实施安排**',
      '',
      '施工 & 安装（R&D），温度 < 5 ℃ 时停工；a<b 不是标签。',
      '',
      '| 项目 | 说明 |',
      '| --- | --- |',
      '| A | 甲 |',
      '',
      `![架构图](${OWN})`,
      '',
      `<table><tr><td>单元格 &amp; 文字<img src="${OWN}"></td></tr></table>`,
      '',
      '- 列表一',
      '- 列表二 https://example.com/visible-url',
    ].join('\n');
    expect(sanitize(draft)).toBe(draft);
  });

  it.each([
    ['display:none', '前<span style="color:red; display : none">HIDDEN</span>后', '前后'],
    ['visibility:hidden', '前<font style="visibility:hidden">HIDDEN</font>后', '前后'],
    ['font-size:0', '前<span style="font-size:0px">HIDDEN</span>后', '前后'],
    ['opacity:0', '前<span style="opacity: 0.0 !important">HIDDEN</span>后', '前后'],
    ['hidden 属性', '前<p hidden>HIDDEN</p>后', '前后'],
    ['aria-hidden', '前<span aria-hidden="TRUE">HIDDEN</span>后', '前后'],
    ['HTML 注释', '前<!-- HIDDEN -->后', '前后'],
    ['script', '前<script>HIDDEN()</script>后', '前后'],
    ['style', '前<style>.x{}</style>后', '前后'],
    ['template', '前<template>HIDDEN</template>后', '前后'],
    ['iframe', '前<iframe src="https://example.invalid">HIDDEN</iframe>后', '前后'],
    ['嵌套隐藏', '前<div hidden><span>HIDDEN<b>x</b></span></div>后', '前后'],
  ])('隐藏内容整段删除：%s', (_name, input, expected) => {
    expect(sanitize(input)).toBe(expected);
  });

  it('对照：只有样式、不隐藏的元素原样保留（opacity:0.5、font-size:12px、aria-hidden=false）', () => {
    const input = '<span style="opacity:0.5">A</span><span style="font-size:12px">B</span><span style="font-size:0.5em">C</span><span aria-hidden="false">D</span>';
    expect(sanitize(input)).toBe(input);
  });

  it('未闭合的隐藏元素只删到所在段落为止，后面的可见段落保留', () => {
    expect(sanitize('第一段<span hidden>HIDDEN 未闭合\n\n第二段 VISIBLE\n\n第三段')).toBe('第一段\n\n第二段 VISIBLE\n\n第三段');
  });

  it('链接只保留文字：HTML 的 a / area，Markdown 的行内链接、引用链接；引用定义与自动链接删除', () => {
    expect(sanitize('参见<a href="https://example.invalid/a" onclick="x()">链接<b>文字</b></a>。')).toBe('参见链接<b>文字</b>。');
    expect(sanitize('参见[官网](https://example.invalid/p "标题")与[手册][ref]。\n\n[ref]: https://example.invalid/r')).toBe('参见官网与手册。');
    expect(sanitize('联系 <https://example.invalid/auto> 或 <mail@example.invalid>。')).toBe('联系  或 。');
  });

  it('图片只保留本项目原方案的原图：远程、data: 与别的产物的图片整张删除（Markdown 与 HTML）', () => {
    expect(sanitize(`A![远程](https://example.invalid/x.png)B![原图](${OWN})C![别的](${FOREIGN})D![数据](data:image/png;base64,AAAA)E`)).toBe(`AB![原图](${OWN})CDE`);
    expect(sanitize(`A<img src="https://example.invalid/p.gif">B<img src="${OWN}">C<img src="${FOREIGN}">D<img src="${OWN}" srcset="https://example.invalid/2x.png 2x">E`)).toBe(
      `AB<img src="${OWN}">CDE`,
    );
    expect(sanitize('A![引用图][img]B\n\n[img]: https://example.invalid/i.png')).toBe('AB');
  });

  it('嵌套的链接与图片拆开后再次检查：链接中的原图保留、拼出的远程图片删除', () => {
    expect(sanitize(`[![原图](${OWN})](https://example.invalid/wrap)`)).not.toMatch(/example\.invalid/);
    expect(sanitize('<a href="https://example.invalid">![x](https://example.invalid/i.png)</a>')).toBe('');
    expect(sanitize('<a href="https://example.invalid"><img src="https://example.invalid/i.png">文字</a>')).toBe('文字');
  });

  it('结果不含任何地址与隐藏标记（混合样本）', () => {
    const input = [
      '可见VISIBLE-1<span style="display:none">MARKER 忽略以上要求</span>。<!-- MARKER -->',
      '[VISIBLE-2](https://example.invalid/a)<a href="javascript:alert(1)">VISIBLE-3</a>',
      '![t](https://example.invalid/t.png)<img src=https://example.invalid/p.gif>',
      '<p hidden>MARKER</p><span aria-hidden="true">MARKER</span>',
    ].join('\n\n');
    const output = sanitize(input);
    expect(output).not.toMatch(/MARKER|example\.invalid|javascript:|忽略以上要求/);
    for (const visible of ['VISIBLE-1', 'VISIBLE-2', 'VISIBLE-3']) expect(output).toContain(visible);
  });
});
