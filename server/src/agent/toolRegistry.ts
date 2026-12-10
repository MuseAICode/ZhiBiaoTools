// 生产环境登记的 Agent 业务工具（8.4a 起；src/agent/tools.ts）。8.4b 起的各工具在这里追加，测试用的工具只在 tests/ 中登记。
// 每个 Agent 任务类型在 JobTypeDefinition.agentTools 中列出自己可用的工具，worker 启动时检查都已登记。
import { askUserTool } from './askUserTool.ts';
import { reportFailureTool } from './reportFailureTool.ts';
import { requestTerminationTool } from './requestTerminationTool.ts';
import { createAgentToolRegistry, type AgentToolDefinition } from './tools.ts';
import { generateSectionsTool } from '../technicalPlan/contentSectionGeneration.ts';
import { submissionFixTool } from '../technicalPlan/contentSubmissionFix.ts';
import { checkWordCountTool } from '../technicalPlan/contentWordCount.ts';
import { applySectionImagesTool, listSectionImagesTool } from '../technicalPlan/contentSectionImageTools.ts';
import { renderHtmlImageTool, renderMermaidImageTool } from '../technicalPlan/contentSectionImageRender.ts';
import { generateSectionImagesTool } from '../technicalPlan/contentSectionImageGeneration.ts';
import { adjustWordCountTool } from '../technicalPlan/contentWordAdjustTool.ts';
import { removeSectionTablesTool } from '../technicalPlan/contentTableCleanupTool.ts';
import { recheckSectionsTool } from '../technicalPlan/contentConsistencyLedger.ts';
import { completeConsistencyRoundTool, repairSectionsTool, searchSectionsTool } from '../technicalPlan/contentConsistencyTools.ts';
import { supplementLayoutSectionsTool } from '../technicalPlan/contentLayoutSupplementTool.ts';

export const AGENT_TOOLS: readonly AgentToolDefinition<any, any>[] = Object.freeze([
  // 8.4b：Agent 报告无法继续，执行者据此结束任务（AGENT_REPORTED_FAILURE）。
  reportFailureTool,
  // 8.4c1：Agent 向用户提问，等待回答（超过 10 分钟任务暂停为 waiting_for_user）。
  askUserTool,
  // 8.4c2：Agent 请求终止，由用户决定是否终止（与 report-failure 二选一登记）。
  requestTerminationTool,
  // 8.10c2b2：正文生成写作阶段的批量小节生成（长时工具，由执行者执行，src/agent/toolRequests.ts）。
  generateSectionsTool,
  // 8.10c3b1：正文写作阶段的字数统计（长时工具，由执行者执行）；全部正文就绪后进入图片保护。
  checkWordCountTool,
  // 8.10c3b3：提交校验退回的小节问题由沙箱内的并发子会话修复（长时工具，由执行者执行）。
  submissionFixTool,
  // 8.10d2：正文配图的清单与回填（长时工具，由执行者执行）；图片保护期间交回 Agent。
  listSectionImagesTool,
  applySectionImagesTool,
  // 8.10d3a：HTML / Mermaid 源码转图、入库并逐张回填（长时工具，由执行者执行）；图片保护期间交回 Agent。
  renderHtmlImageTool,
  renderMermaidImageTool,
  // 8.10d3b：AI 生图与 HTML / Mermaid 源码生成后转图、入库并逐张回填（长时工具，由执行者执行）；图片保护期间交回 Agent。
  generateSectionImagesTool,
  // 8.10e2：字数校正阶段的逐节改写（长时工具，由执行者执行）；8.10e5a 起在字数校正阶段的提示词中启用。
  adjustWordCountTool,
  // 8.10e4：去表格阶段的逐表转换（长时工具，由执行者执行）；8.10e5b 起在去表格阶段的提示词中启用。
  removeSectionTablesTool,
  // 8.10f2：一致性审计中台账核对失败的小节的重新核对（长时工具，由执行者执行）；8.10f4 起在一致性审计阶段的提示词中启用。
  recheckSectionsTool,
  // 8.10f3：一致性审计的检索、并发修复与结论登记（长时工具，由执行者执行）；8.10f4 起在一致性审计阶段的提示词中启用。
  searchSectionsTool,
  repairSectionsTool,
  completeConsistencyRoundTool,
  // 8.10h3：格式自检中的逐处补写（长时工具，由执行者执行）；随 8.10h4 加入格式补写阶段的提示词。
  supplementLayoutSectionsTool,
]);

export const agentToolRegistry = createAgentToolRegistry(AGENT_TOOLS);
