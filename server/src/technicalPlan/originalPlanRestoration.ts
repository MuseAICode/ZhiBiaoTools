// 原方案还原的纯逻辑（路线图第 8 步 8.11a，取代桌面版 client/electron/services/originalPlanRestoration.cjs 与
// contentGenerationTask.cjs 的 formatRestoreTargetsForPrompt）：项目上传了原方案时，正文生成在编排之后、写作之前由 Agent 把原方案
// 逐行分配到新目录的叶子小节，程序按 Agent 给出的原文范围与标题调整从原文逐字重建每节的“底稿”。本模块不读写文件、不调用模型，
// 不接入任务（8.11b 存放与写作材料，8.11c 接入正文生成）。
//
// - 原文（createOriginalSource）：统一换行后的全文、逐行数组、表格范围（HTML 表格按 <table> 嵌套深度，Markdown 表格按分隔行），
//   以及原图引用；readOriginalRange 按行范围取回原文。
// - 还原的输入文件（buildOriginalRestorationFiles）：导航索引（分片、表格、图片与候选标题）、约 40 KiB 一片的行号视图分片、完整
//   行号视图、无行号原文、目标小节（formatRestoreTargetsForPrompt）、项目背景与已被其他小节覆盖的范围；提示词
//   buildOriginalRestorationPrompt（首次 / 续接），结果 Schema ORIGINAL_RESTORATION_JSON_SCHEMA。
// - 结果的校验（assertOriginalRestorationSchema、validateOriginalRestoration）：原文各行都有去向（已覆盖、本次分配或列入未还原并
//   说明原因）、目标小节有效且不重复、范围按原文顺序、表格不被切断、标题调整只处理独立文字标题、未还原的范围中没有图片；通过后
//   按范围与标题调整重建底稿（restoredAssignmentContent）。还原率（calculateOriginalRestoration）按可读字数统计。
// - 原图（originalImageReferences、validateOriginalImages）：写入正文前核对本节原图完整、顺序不变、不引入其他小节的原图。
//
// 与桌面版的差异：
// 1. **原图的引用写法**：桌面版的原图在本机资源目录（app-asset://imported-images/…）；服务端的原方案经解析任务入库，Markdown 中的
//    图片引用已改写为图片产物的地址 /api/artifacts/<产物 id>/content（src/parse/output.ts 的 rewriteImageReferences）。这里只识别
//    这种写法（产物 id 为 uuid，与桌面版同样不区分大小写），其余规则与桌面版相同；原方案作为不可信输入，其他写法的图片（远程
//    地址等）不当作原图。正文中原图的入库方式随 8.11b（复制为本项目的图片产物，#168 决定 2）。
// 2. **行号视图是异步的**：numberMarkdownLines（lineView.ts）在 worker 中每 2,000 行让出一次事件循环，所以
//    buildOriginalRestorationFiles 返回 Promise；输出与桌面版逐字相同。
// 3. **还原率的字数**：统计函数与桌面版相同（readableWords.ts），但桌面版的本机地址在 HTML 的 img 中会被当作网址去掉、留下
//    “<img src="”的片段计入字数（每处多计 2 个字），服务端的写法没有这个问题，所以同一份原方案的字数可能比桌面版少几个字。
// 4. **Schema 校验**：与桌面版同样用 Ajv（allErrors、strict），错误说明的文字相同（tests/technicalPlan/originalPlanRestoration.test.ts
//   以桌面版预先生成的结果逐条核对）。
import { Ajv } from 'ajv';
import { numberMarkdownLines } from './lineView.ts';
import { countReadableWords } from './readableWords.ts';

export const ORIGINAL_PLAN_HEADING_INSTRUCTION =
  'node_id 只用于关联结果，不是章节编号；方案中的编号应该遵循新目录提供的显示编号 number 和目录结构，根据标题在新目录中的作用决定保留或删除。与目标小节外层标题重复的标题不再保留；仍用于组织内部内容的标题保留原意，并按新目录层级和显示编号重新编号，保持顺序连续。当前小节的外层标题由程序生成，不要重复输出。年份、型号及“3D”等属于标题含义的文字必须保留，不得当作编号删除。保留的内部标题用单行加粗文字表示。';
const NUMBERED_VIEW_PART_MAX_BYTES = 40 * 1024;
const NUMBERED_VIEW_PART_PREFIX = 'original-plan-numbered-part-';

/** 还原结果文件（Agent 写出，程序预置 Schema）。 */
export const ORIGINAL_RESTORATION_OUTPUT_FILE = 'original-restore-result.json';

export interface OriginalLineRange {
  readonly start_line: number;
  readonly end_line: number;
}

export interface OriginalSource {
  readonly content: string;
  readonly lines: readonly string[];
  readonly tables: readonly OriginalLineRange[];
  /** 原图引用（出现顺序与次数）。 */
  readonly images: readonly string[];
}

export interface OriginalHeadingEdit {
  readonly line: number;
  readonly content: string;
}

export interface OriginalAssignment {
  readonly node_id: string;
  readonly source_ranges: readonly OriginalLineRange[];
  readonly heading_edits: readonly OriginalHeadingEdit[];
}

export interface OriginalUnassigned extends OriginalLineRange {
  readonly reason: string;
}

export interface OriginalRestorationResult {
  readonly assignments: readonly OriginalAssignment[];
  readonly unassigned: readonly OriginalUnassigned[];
}

export interface ValidatedOriginalRestoration {
  readonly assignments: readonly (OriginalAssignment & { readonly content: string })[];
  readonly unassigned: readonly OriginalUnassigned[];
}

/** 校验失败：message 与桌面版相同；issues 为逐项的问题（Schema 错误时逐项给出，其余为 [message]）。 */
export class OriginalRestorationError extends Error {
  readonly issues: readonly string[];
  constructor(message: string, issues?: readonly string[]) {
    super(message);
    this.name = 'OriginalRestorationError';
    this.issues = issues ?? [message];
  }
}

// 服务端的原图：解析任务入库的图片产物地址（产物 id 为小写 uuid）；Markdown 图片与 HTML 表格中的 <img> 都识别。
const ARTIFACT_URL = String.raw`/api/artifacts/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/content`;
const ORIGINAL_IMAGE_PATTERN = new RegExp(
  String.raw`!\[[^\]]*\]\(<?(${ARTIFACT_URL})>?(?:\s+"[^"]*")?\)|<img\b[^>]*\bsrc=["'](${ARTIFACT_URL})["'][^>]*>`,
  'gi',
);

/** 原图引用，保留出现顺序和次数，兼容正文及 HTML 表格内图片（与桌面版 originalImageReferences 相同，写法见文件头差异第 1 项）。 */
export function originalImageReferences(content: unknown): string[] {
  const references: string[] = [];
  for (const match of String(content || '').matchAll(ORIGINAL_IMAGE_PATTERN)) references.push((match[1] || match[2])!);
  return references;
}

/** 已有原图必须原序保留，不能引入属于其他小节的原图；生成图片不参与本检查（与桌面版 validateOriginalImages 相同）。 */
export function validateOriginalImages(expected: readonly string[], content: string, sourceImages: readonly string[] = expected): void {
  const known = new Set([...sourceImages, ...expected]);
  const actual = originalImageReferences(content).filter((url) => known.has(url));
  if (actual.length !== expected.length || actual.some((url, index) => url !== expected[index])) {
    throw new OriginalRestorationError('原方案图片遗漏、重复或顺序/归属改变，请原样保留本小节全部原图引用');
  }
}

/** 标题内容由 Agent 决定；按声明重建结果，只核对改动范围，不推算或删除编号（与桌面版 restoredAssignmentContent 相同）。 */
export function restoredAssignmentContent(source: OriginalSource, assignment: OriginalAssignment): string {
  if (!Array.isArray(assignment.heading_edits)) throw new OriginalRestorationError('还原项必须提供 heading_edits 数组，无标题时填 []');
  const headings = new Map<number, string>();
  for (const edit of assignment.heading_edits) {
    const { line, content } = (edit || {}) as Partial<OriginalHeadingEdit>;
    if (
      !Number.isInteger(line) ||
      headings.has(line!) ||
      !assignment.source_ranges.some((range) => line! >= range.start_line && line! <= range.end_line) ||
      source.tables.some((table) => line! >= table.start_line && line! <= table.end_line)
    ) {
      throw new OriginalRestorationError(`标题行无效、重复或位于表格中：${line}`);
    }
    if (!source.lines[line! - 1]!.trim() || /[<>]|!\[/.test(source.lines[line! - 1]!) || typeof content !== 'string' || /[<>\n\r]|!\[/.test(content)) {
      throw new OriginalRestorationError('标题调整只能处理独立文字标题，内容须为单行文字或空字符串');
    }
    headings.set(line!, content);
  }
  const bodyLines = assignment.source_ranges.flatMap((range) =>
    source.lines.slice(range.start_line - 1, range.end_line).filter((line, index) => !headings.has(range.start_line + index) && line.trim()),
  );
  if (!bodyLines.length) throw new OriginalRestorationError('仅有标题、没有正文或图片的范围应列入 unassigned');
  return assignment.source_ranges
    .map((range) =>
      source.lines
        .slice(range.start_line - 1, range.end_line)
        .flatMap((line, index) => {
          const lineNumber = range.start_line + index;
          if (!headings.has(lineNumber)) return [line];
          const heading = headings.get(lineNumber)!;
          return heading === '' ? [] : [heading];
        })
        .join('\n'),
    )
    .join('\n\n')
    .trim();
}

/** 完整文件只建立行索引，不预先切分语义段落；行号从 1 开始，首尾均包含（与桌面版 createOriginalSource 相同）。 */
export function createOriginalSource(markdown: unknown): OriginalSource {
  const content = String(markdown || '').replace(/\r\n?/g, '\n');
  const lines = content.split('\n');
  const tables: OriginalLineRange[] = [];
  let depth = 0;
  let tableStart = 0;
  for (let index = 0; index < lines.length; index += 1) {
    for (const match of lines[index]!.matchAll(/<\/?table\b[^>]*>/gi)) {
      if (/^<\//.test(match[0])) {
        if (depth > 0 && --depth === 0) tables.push({ start_line: tableStart, end_line: index + 1 });
      } else if (depth++ === 0) tableStart = index + 1;
    }
    // 分隔行可只有一列；表头和分隔行须含竖线，避免把普通 --- 当成表格。
    if (
      index > 0 &&
      lines[index - 1]!.includes('|') &&
      lines[index]!.includes('|') &&
      /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[index]!)
    ) {
      let end = index;
      while (end + 1 < lines.length && lines[end + 1]!.trim() && lines[end + 1]!.includes('|')) end += 1;
      tables.push({ start_line: index, end_line: end + 1 });
    }
  }
  if (depth) tables.push({ start_line: tableStart, end_line: lines.length });
  return { content, lines, tables, images: originalImageReferences(content) };
}

/** 按 Agent 指定的原文行范围取回原文，供保存和后续覆盖检查复用。 */
export function readOriginalRange(source: OriginalSource, range: OriginalLineRange): string {
  return source.lines.slice(range.start_line - 1, range.end_line).join('\n');
}

export interface NumberedViewPart {
  readonly path: string;
  readonly content: string;
  readonly start_line: number;
  readonly end_line: number;
}

/** 将完整行号视图切成约 40KB 的固定分片；单个不可拆展示行超过上限时独占一个分片（与桌面版 splitNumberedView 相同）。 */
export function splitNumberedView(numberedView: string): NumberedViewPart[] {
  const parts: NumberedViewPart[] = [];
  let lines: string[] = [];
  let bytes = 0;
  const flush = () => {
    if (!lines.length) return;
    const firstLine = Number(/^L(\d+)/u.exec(lines[0]!)?.[1] || 0);
    const lastLine = Number(/^L(\d+)/u.exec(lines[lines.length - 1]!)?.[1] || 0);
    parts.push({
      path: `${NUMBERED_VIEW_PART_PREFIX}${String(parts.length + 1).padStart(3, '0')}.md`,
      content: lines.join('\n'),
      start_line: firstLine,
      end_line: lastLine,
    });
    lines = [];
    bytes = 0;
  };
  for (const line of String(numberedView || '').split('\n')) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const separatorBytes = lines.length ? 1 : 0;
    if (lines.length && bytes + separatorBytes + lineBytes > NUMBERED_VIEW_PART_MAX_BYTES) flush();
    lines.push(line);
    bytes += (lines.length > 1 ? 1 : 0) + lineBytes;
  }
  flush();
  return parts;
}

const lineLabel = (line: number): string => `L${String(line).padStart(6, '0')}`;

/** 只收集明显的标题形式作为导航线索，不参与标题判定或正文重建。 */
function headingCandidates(source: OriginalSource): { line: number; content: string }[] {
  const inTable = (line: number) => source.tables.some((table) => line >= table.start_line && line <= table.end_line);
  const numberedHeading =
    /^(?:第[一二三四五六七八九十百千万0-9]+[章节篇部分][、.．：:\s]*|[一二三四五六七八九十百千万]+[、.．]\s*|[（(][一二三四五六七八九十百千万0-9]+[）)]\s*|\d+(?:[.．]\d+){0,5}[、.．）)\s]+)\S/u;
  return source.lines.flatMap((line, index) => {
    const trimmed = line.trim();
    const lineNumber = index + 1;
    if (!trimmed || trimmed.length > 160 || inTable(lineNumber) || originalImageReferences(line).length) return [];
    const explicitHeading = /^#{1,6}\s+\S/u.test(trimmed) || /^\*\*[^*].*\*\*$/u.test(trimmed);
    const shortNumberedHeading = trimmed.length <= 60 && numberedHeading.test(trimmed) && !/[，；。!?！？]/u.test(trimmed.replace(/[：:]$/u, ''));
    if (!explicitHeading && !shortNumberedHeading) return [];
    return [{ line: lineNumber, content: trimmed }];
  });
}

/** 提供结构导航，Agent 仍以完整行号视图和无行号原文为准（与桌面版 buildOriginalPlanIndex 相同）。 */
export function buildOriginalPlanIndex(source: OriginalSource, numberedParts: readonly NumberedViewPart[]): string {
  const tableLines = source.tables.map((table) => {
    const kind = /<table\b/iu.test(source.lines[table.start_line - 1] || '') ? 'HTML 表格' : 'Markdown 表格';
    return `- ${lineLabel(table.start_line)}-${lineLabel(table.end_line)}：${kind}`;
  });
  const imageLines = source.lines.flatMap((line, index) => {
    const count = originalImageReferences(line).length;
    return count ? [`- ${lineLabel(index + 1)}：${count} 个图片引用`] : [];
  });
  const candidateLines = headingCandidates(source).map((candidate) => `- ${lineLabel(candidate.line)} | ${candidate.content}`);
  return `# 原方案导航索引

本索引仅用于快速定位，候选标题可能包含编号列表。语义归类、标题处理和来源范围仍以完整行号视图及原文为准。
同一真实行的多个展示分片可能跨相邻文件，因此分片行号范围允许重叠。

## 基本信息

- 原文真实行数：${source.lines.length}
- 行号视图分片数：${numberedParts.length}

## 行号视图分片

${numberedParts.map((part) => `- ${part.path}：${lineLabel(part.start_line)}-${lineLabel(part.end_line)}`).join('\n') || '- 无'}

## 表格范围

${tableLines.join('\n') || '- 无'}

## 图片位置

${imageLines.join('\n') || '- 无'}

## 候选标题行

${candidateLines.join('\n') || '- 无'}`;
}

/** 已被其他小节覆盖的原文范围（带所属小节，仅用于核对全文覆盖情况）。 */
export interface OriginalCoveredRange extends OriginalLineRange {
  readonly node_id: string;
}

/** 构建完整原方案、目录和背景输入；其他小节的来源仅用于核对全文覆盖情况（与桌面版 buildOriginalRestorationFiles 相同）。 */
export async function buildOriginalRestorationFiles(input: {
  readonly source: OriginalSource;
  readonly targetsText: string;
  readonly contextText: string;
  readonly coveredRanges: readonly OriginalCoveredRange[];
}): Promise<{ path: string; content: string }[]> {
  const numberedView = await numberMarkdownLines(input.source.content);
  const numberedParts = splitNumberedView(numberedView);
  return [
    { path: 'original-plan-index.md', content: buildOriginalPlanIndex(input.source, numberedParts) },
    ...numberedParts.map(({ path, content }) => ({ path, content })),
    { path: 'original-plan-numbered.md', content: numberedView },
    { path: 'original-plan.md', content: input.source.content },
    { path: 'restore-targets.md', content: input.targetsText },
    { path: 'context.md', content: input.contextText },
    { path: 'covered-ranges.json', content: JSON.stringify(input.coveredRanges) },
  ];
}

export interface RestoreTargetChapter {
  readonly id: string;
  readonly number: string;
  readonly title?: string;
}

export interface RestoreTarget {
  readonly item: RestoreTargetChapter & { readonly description?: string };
  readonly parentChapters: readonly RestoreTargetChapter[];
  readonly siblingChapters: readonly RestoreTargetChapter[];
}

/** 目标小节及可选落点（与桌面版 contentGenerationTask.cjs 的 formatRestoreTargetsForPrompt 相同）。 */
export function formatRestoreTargetsForPrompt(targets: readonly RestoreTarget[]): string {
  return (targets || [])
    .map(({ item, parentChapters, siblingChapters }) => {
      const parentPath = (parentChapters || []).map((parent) => `${parent.number} ${parent.title || '未命名章节'}`).join(' > ') || '无';
      const siblings =
        (siblingChapters || [])
          .filter((sibling) => sibling.id !== item.id)
          .map((sibling) => `${sibling.number} ${sibling.title || '未命名章节'}`)
          .join('；') || '无';
      return `- node_id: ${item.id}
  显示编号: ${item.number}
  标题: ${item.title || '未命名章节'}
  描述: ${item.description || ''}
  上级章节: ${parentPath}
  同级章节: ${siblings}`;
    })
    .join('\n');
}

/** 由 Agent 按语义还原原文；程序校验来源和完整性（与桌面版 buildOriginalRestorationPrompt 逐字相同）。 */
export function buildOriginalRestorationPrompt({ resume = false, numberedPartPaths = [] }: { resume?: boolean; numberedPartPaths?: readonly string[] } = {}): string {
  const numberedFiles = numberedPartPaths.length ? numberedPartPaths.map((filePath) => `- ${filePath}`).join('\n') : '- original-plan-numbered.md';
  const readInstruction = resume
    ? '继续时优先利用当前 Session 已有上下文；只有材料尚未读全或需要复核时，再按以下用途和顺序补充读取。具体工具调用和读取节奏由你自行安排。'
    : '工作区所需输入文件已完整列在下方，通常无需先执行 ls。按以下用途和顺序读取材料，具体工具调用和读取节奏由你自行安排；发现文件缺失或状态异常时可以自行核对。';
  return `${resume ? '继续同一次原方案还原任务。先检查工作区已有输出文件，接着完成未完成的工作，并重新校验完整结果。\n' : ''}你负责将已有技术方案原文还原到新目录，供后续扩写使用。
${readInstruction}
1. restore-targets.md：目标叶子小节及可选落点。
2. context.md：项目背景、招标关键信息及全局事实变量标题。变量标题仅说明事实主题，不代表已经提供对应事实值。
3. covered-ranges.json：其他小节已经覆盖的原文范围，仅用于核对全文覆盖情况。
4. original-plan-index.md：分片行号、表格、图片和候选标题的导航索引，不作为语义判断依据。
5. 下列行号视图分片：带真实行号的主要原文材料，按文件编号顺序处理：
${numberedFiles}
6. original-plan-numbered.md：全部分片连接后的完整行号视图，仅在分片读取异常或需要连续复核时读取。
7. original-plan.md：无行号的完整原方案，仅在需要核对原始 Markdown 结构时读取。
行号视图的普通行格式为“L000001 | 原文”；超长原文行会显示为“L000001[1/3] | 第一段”等多个分片。相同 L 编号的所有分片仍属于同一个真实原文行，不得拆给不同小节；source_ranges 和 heading_edits 只填写不带 L 前缀及分片序号的真实行号。
原文分片仅用于分批读取，不表示主题或章节边界。应根据连续原文的主题、章节职责和上下文确定归属；同一主题跨越分片时，应结合相邻分片一并判断。
HTML 和 Markdown 表格必须完整保留，禁止切断表格。
尽可能完整还原实质内容，保留原文措辞、数据和格式，不总结、不压缩、不扩写。${ORIGINAL_PLAN_HEADING_INSTRUCTION}
识别原文中的独立标题行，在 heading_edits 中逐项记录原文件行号 line 和处理后的完整标题 content；删除标题时 content 填空字符串。标题的去留、层级和编号由你按新目录判断，保留标题的原意。不得将正文、参数、列表步骤、表格或图片行声明成标题。只有标题没有正文或图片时，不要当作实质正文还原，填写未还原原因。
原方案图片是已有内容，必须随对应文字/证书标题一起还原，保留完整图片引用、顺序和原位置，不使用生图替代，不受新增配图数量设置影响；图片本身也属于实质内容。不得把图片列入 unassigned。
node_id 必须来自目标小节。原文范围用 start_line 和 end_line，行号从 1 开始且包含首尾。公共行号视图已由程序生成，通常不需要自行编写脚本计算行号；如果判断或修正需要，仍可使用 read、find 或 bash 核对工作区文件。
目标清单定义允许接收原文的小节，不要求每个目标均分配材料。仅为存在对应原文的小节建立 assignment；没有匹配材料时不建立分配记录，不通过复制其他小节内容填补。同一段原文优先只分配给最合适的小节；大型表格、成组图片、证书和清单等大块材料尤其不要仅因主题相关或填补空小节而重复。只有多个目标小节确实都需要完整保留该材料时，才根据语义自行复用。
每个小节至多输出一条 assignment；source_ranges 按原文顺序排列。heading_edits 必须提供，无标题时填 []，其中每项的标题 content 仍须填写。程序会根据 source_ranges 和 heading_edits 从无行号原文逐字重建小节正文，不要在 assignment 顶层输出正文 content 字段。
covered-ranges.json 仅用于核对全文覆盖情况。所有非空原文行须由已有覆盖范围或本次 assignments 覆盖；尚未覆盖的原文列入 unassigned 并说明原因，不能静默遗漏。
纯空白签字、职务、日期、盖章栏以及不属于方案正文的评标提示，可列入 unassigned 并说明原因；其中包含实际授权、资质信息、证书标题或图片时，仍须作为实质内容还原。
将原方案中应保留的内容完整映射到目标小节，并将来源范围和标题处理结果保存到 original-restore-result.json。不重复输出逐行原文或同内容的文字版分配说明；仅在读取异常、行号冲突、判断存疑或校验失败时，使用 read、find 或 bash 补充核对并修正。
最终写入 original-restore-result.json，格式：
{"assignments":[{"node_id":"从目标清单复制节点ID","source_ranges":[{"start_line":1,"end_line":8}],"heading_edits":[{"line":1,"content":"**1.1.1 实施安排**"}]}],"unassigned":[{"start_line":9,"end_line":10,"reason":"不适用于正文的签章栏"}]}
程序已为 original-restore-result.json 预置 JSON Schema，可用 json-validation 自查，只传 file_path。
不要修改输入文件或业务数据库，被改动的输入文件会在提交时还原。结束后程序统一校验 JSON 格式以及原文、表格、图片和覆盖范围；不通过时退回问题，按反馈在当前会话中修正输出文件。`;
}

/** 提交时先按 Schema 校验结构，再由业务校验检查范围、标题和覆盖完整性（与桌面版 ORIGINAL_RESTORATION_JSON_SCHEMA 相同）。 */
export const ORIGINAL_RESTORATION_JSON_SCHEMA = Object.freeze({
  type: 'object',
  required: ['assignments', 'unassigned'],
  additionalProperties: false,
  $defs: {
    range: {
      type: 'object',
      required: ['start_line', 'end_line'],
      additionalProperties: false,
      properties: { start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } },
    },
  },
  properties: {
    assignments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['node_id', 'source_ranges', 'heading_edits'],
        additionalProperties: false,
        properties: {
          node_id: { type: 'string', minLength: 1 },
          source_ranges: { type: 'array', minItems: 1, items: { $ref: '#/$defs/range' } },
          heading_edits: {
            type: 'array',
            items: {
              type: 'object',
              required: ['line', 'content'],
              additionalProperties: false,
              properties: { line: { type: 'integer', minimum: 1 }, content: { type: 'string' } },
            },
          },
        },
      },
    },
    unassigned: {
      type: 'array',
      items: {
        type: 'object',
        required: ['start_line', 'end_line', 'reason'],
        additionalProperties: false,
        properties: {
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
          reason: { type: 'string', minLength: 1 },
        },
      },
    },
  },
});

const restorationAjv = new Ajv({ allErrors: true, strict: true });
const validateRestorationSchema = restorationAjv.compile(structuredClone(ORIGINAL_RESTORATION_JSON_SCHEMA) as Record<string, unknown>);

/** 结构错误逐项交回 Agent，便于一次修正全部字段问题（与桌面版 assertOriginalRestorationSchema 相同）。 */
export function assertOriginalRestorationSchema(value: unknown): OriginalRestorationResult {
  if (validateRestorationSchema(value)) return value as OriginalRestorationResult;
  const errors = validateRestorationSchema.errors ?? [];
  throw new OriginalRestorationError(
    `${ORIGINAL_RESTORATION_OUTPUT_FILE} 格式错误：${restorationAjv.errorsText(errors, { dataVar: ORIGINAL_RESTORATION_OUTPUT_FILE })}`,
    errors.map((item) => `${item.instancePath || '/'} ${item.message}`),
  );
}

/** 验证范围、标题和表格完整性，按原始行重建正文并检查全文覆盖情况（与桌面版 validateOriginalRestoration 相同）。 */
export function validateOriginalRestoration(
  value: OriginalRestorationResult,
  context: { readonly source: OriginalSource; readonly allowedNodeIds: ReadonlySet<string>; readonly coveredRanges?: readonly OriginalLineRange[] },
): ValidatedOriginalRestoration {
  const { source, allowedNodeIds, coveredRanges = [] } = context;
  if (!Array.isArray(value?.assignments) || !Array.isArray(value?.unassigned)) {
    throw new OriginalRestorationError('原方案还原结果必须包含 assignments 和 unassigned 数组');
  }
  const restoredLines = new Set<number>();
  const unassignedLines = new Set<number>();
  const nodeIds = new Set<string>();
  const assignments: (OriginalAssignment & { content: string })[] = [];
  // 汇总已覆盖与未还原的行，未还原记录不能与已有覆盖相矛盾。
  const claim = (range: OriginalLineRange, unassigned = false) => {
    const { start_line: start, end_line: end } = (range || {}) as Partial<OriginalLineRange>;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start! < 1 || end! < start! || end! > source.lines.length) {
      throw new OriginalRestorationError(`原文行范围无效：${JSON.stringify(range)}`);
    }
    for (let index = start! - 1; index < end!; index += 1) {
      if (unassigned && (restoredLines.has(index) || unassignedLines.has(index))) {
        throw new OriginalRestorationError(`原文第 ${index + 1} 行已覆盖或重复列入未还原范围`);
      }
      (unassigned ? unassignedLines : restoredLines).add(index);
    }
    for (const table of source.tables) {
      if (start! <= table.end_line && end! >= table.start_line && (start! > table.start_line || end! < table.end_line)) {
        throw new OriginalRestorationError(`第 ${table.start_line}-${table.end_line} 行表格被切断，请完整分配`);
      }
    }
  };
  for (const range of coveredRanges) claim(range);
  for (const assignment of value.assignments) {
    if (!allowedNodeIds.has(assignment.node_id) || nodeIds.has(assignment.node_id)) {
      throw new OriginalRestorationError(`还原小节 ID 无效或重复：${assignment.node_id}`);
    }
    nodeIds.add(assignment.node_id);
    if (!Array.isArray(assignment.source_ranges) || !assignment.source_ranges.length) {
      throw new OriginalRestorationError(`小节 ${assignment.node_id} 缺少 source_ranges`);
    }
    let lastEnd = 0;
    for (const range of assignment.source_ranges) {
      claim(range);
      if (range.start_line <= lastEnd) throw new OriginalRestorationError(`小节 ${assignment.node_id} 的原文范围须按原文顺序排列`);
      lastEnd = range.end_line;
    }
    assignments.push({ ...assignment, content: restoredAssignmentContent(source, assignment) });
  }
  for (const range of value.unassigned) {
    if (typeof range.reason !== 'string' || !range.reason.trim()) throw new OriginalRestorationError('未还原原文必须说明原因');
    claim(range, true);
    if (originalImageReferences(readOriginalRange(source, range)).length) throw new OriginalRestorationError('原方案图片不得遗漏，请将图片还原到对应小节');
  }
  const missing = source.lines.findIndex((line, index) => line.trim() && !restoredLines.has(index) && !unassignedLines.has(index));
  if (missing >= 0) throw new OriginalRestorationError(`原文第 ${missing + 1} 行未交代去向，请还原或填写未还原原因`);
  return { ...value, assignments };
}

export interface OriginalRestorationStats {
  readonly source_hash: string;
  readonly total_words: number;
  readonly restored_words: number;
  readonly rate: number | null;
  readonly total_images: number;
  readonly restored_images: number;
}

/** 使用项目统一可读字数口径，分子只计算已经验证并保存的原文范围（与桌面版 calculateOriginalRestoration 相同）。 */
export function calculateOriginalRestoration(source: OriginalSource, ranges: readonly OriginalLineRange[], sourceHash: string): OriginalRestorationStats {
  const selected = new Set<number>();
  for (const range of ranges) {
    for (let line = range.start_line; line <= range.end_line; line += 1) selected.add(line);
  }
  const totalWords = countReadableWords(source.content);
  const kept = source.lines.map((line, index) => (selected.has(index + 1) ? line : '')).join('\n');
  const restoredWords = countReadableWords(kept);
  const restoredImages = originalImageReferences(kept).length;
  return {
    source_hash: sourceHash,
    total_words: totalWords,
    restored_words: restoredWords,
    rate: totalWords > 0 ? (restoredWords / totalWords) * 100 : null,
    total_images: source.images.length,
    restored_images: restoredImages,
  };
}
