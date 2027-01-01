// 整本导出与小节预览只使用已入库的正文（路线图 8.12 的安全要求，8.12d 收尾核对）：两个任务及它们经由的导出模块不引用工作区、快照、
// 检查点与 agent 沙箱，也不走读工作区当前正文的格式自检分支（assembleDocumentHtml 的 layoutCheck，只由正文生成的版式检查使用）。
// 行为上的验证见 tests/db/technicalPlanExportJob.test.ts（按快照导出）与 tests/db/sectionPreviewJob.test.ts（访问工作区即失败）。
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SRC = new URL('../../src/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, SRC), 'utf8');
/** 去掉行注释与块注释（说明中会提到这些名称）。 */
const code = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const FORBIDDEN = /agentWorkspace|withAgentRun|workspaceSnapshot|WorkspaceSnapshot|checkpoint|Checkpoint|context\.agent\b|contentLayoutInspection|contentLayoutStage|\.\.\/agent\//;

describe('导出与预览只使用已入库的正文', () => {
  const modules = readdirSync(new URL('export/', SRC)).filter((name) => name.endsWith('.ts')).map((name) => `export/${name}`);

  it('src/export 的模块都不引用工作区、快照、检查点与 agent 沙箱', () => {
    expect(modules).toEqual(expect.arrayContaining(['export/documentJob.ts', 'export/sectionPreviewJob.ts', 'export/sectionPreview.ts', 'export/section.ts']));
    for (const path of modules) expect(code(path), path).not.toMatch(FORBIDDEN);
    // 对照：读工作区的正文生成任务会被这条规则识别。
    expect(code('technicalPlan/contentLayoutStage.ts')).toMatch(FORBIDDEN);
  });

  it('整本导出任务不传 layoutCheck；该分支只由正文生成的版式检查使用', () => {
    expect(code('export/documentJob.ts')).toContain('assembleDocumentHtml(request.snapshot, { aiSections })');
    expect(code('export/documentJob.ts')).not.toContain('layoutCheck');
    const callers = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.ts') && /assembleDocumentHtml\([^)]*layoutCheck/.test(code(path)));
    expect(callers).toEqual(['technicalPlan/contentLayoutInspection.ts']);
  });
});
