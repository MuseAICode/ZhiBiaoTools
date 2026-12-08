// 小节 Word 转换的转换副本与日志（路线图第 8 步 8.10g2；docs/SERVER_DESIGN.md 第 7.69 节），取代桌面版
// client/electron/services/contentGenerationOutput.cjs 的 convertibleHtml 与 convertContentSections 中写进任务日志的两类消息
// （onStructureRepaired / onImagesSkipped），文字与桌面版逐字相同（tests/technicalPlan/htmlStructureRepair.test.ts 按桌面版核对）。
//
// - 转换副本：结构完整的正文原样使用；有结构问题时按 repairHtmlStructure 修复副本（含补齐提示词结束标签），入库的正文不回写；
// - 日志：结构修复在前、图片跳过在后（与桌面版的调用顺序相同）；无法写入 Word 的配图由 src/export/section.ts 的 sectionImageWarnings
//   给出（原因按服务端的事实），按“引用（原因）”去重。
//
// 小节标题来自目录（用户与模型写出的不可信文字），日志按纯文本保存与显示（任务日志不渲染 HTML）。
// 逐节转换、写入小节成功状态与转换记录、进度随 8.10g3 接入任务。
import type { ExportImageWarning } from '../export/documentHtml.ts';
import { findHtmlStructureIssues } from './htmlStructure.ts';
import { repairHtmlStructure } from './htmlStructureRepair.ts';

export interface ConvertibleHtml {
  /** 交给 export-section 沙箱的 HTML（结构完整时即原文）。 */
  readonly html: string;
  /** 修复说明（repairHtmlStructure，结构完整时为空）。 */
  readonly repairs: readonly string[];
  /** 修复前的结构问题（findHtmlStructureIssues）。 */
  readonly problems: readonly string[];
}

/** 转换副本（与桌面版 convertibleHtml 相同）。 */
export function convertibleHtml(html: string): ConvertibleHtml {
  const problems = findHtmlStructureIssues(html);
  return problems.length ? { ...repairHtmlStructure(html), problems } : { html, repairs: [], problems };
}

export interface ContentWordConversionSection {
  readonly number: string;
  readonly title: string;
}

/** 一节转换成功后写进任务日志的消息（与桌面版相同，按 onStructureRepaired、onImagesSkipped 的顺序；没有可记的时为空）。 */
export function contentWordConversionLogs(
  section: ContentWordConversionSection,
  converted: Pick<ConvertibleHtml, 'problems' | 'repairs'>,
  imageWarnings: readonly ExportImageWarning[],
): string[] {
  const logs: string[] = [];
  if (converted.problems.length) {
    logs.push(`小节 ${section.number} ${section.title} 正文结构不完整（${converted.problems.length} 处），已在转换副本中自动修复${converted.repairs.length ? `：${converted.repairs.join('；')}` : ''}。`);
  }
  if (imageWarnings.length) {
    logs.push(`小节 ${section.number} ${section.title} 有 ${imageWarnings.length} 张图片无法写入 Word，已在原位置用文字标出：${[...new Set(imageWarnings.map((item) => `${item.assetRef}（${item.reason}）`))].join('；')}。`);
  }
  return logs;
}
