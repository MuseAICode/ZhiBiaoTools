// agent 沙箱入口中的 Pi 会话（路线图第 8 步 8.6b、8.6d2；docs/SERVER_DESIGN.md 第 7.22 节）：执行一条提示词（protocol.mjs 的 prompt 请求），
// 或压缩已有会话的上下文（compact 请求，8.6d2）。
// 依赖 @earendil-works/pi-coding-agent / pi-ai（MIT，按 package-lock.json 在镜像构建阶段安装），只在 prompt 请求时加载。
//
// 与桌面版 pi/piSessionFactory.cjs 的同一套配置（提供方 app、openai-completions、不思考、不加载项目上下文 / 扩展 / 技能 /
// 提示模板 / 主题、不发遥测），不同之处：
// - **模型经 agent-gw**：Base URL 固定为 http://agent-gw:8080/v1（/etc/hosts 中的地址），任务令牌作为 Pi 的运行时 API Key
//   只留在本进程内存中（Pi 以 Authorization: Bearer 发送），不写进环境、文件与会话；平台按令牌决定组织、模型与上限，
//   请求中的模型名（default）不被采信。Pi 自身不重试（retry.enabled = false），重试与暂停由 worker 决定（8.6d）；
// - **原生工具**：read / write / edit / bash / grep / find / ls 按请求的清单启用，工作目录 /workspace；
// - **业务工具**（8.6c1）：请求清单中的 ask-user / report-failure / request-termination 登记为桩（tools.mjs），调用经 agent-gw 交给
//   worker；报告失败、用户选择终止、令牌失效或本次执行已结束时立即结束会话，入口报告 REPORTED_FAILURE / TOKEN_INVALID / RUN_ENDED。
//   阶段的限制在 worker 一侧（迁移 0042），这里只登记 worker 给出的桩；
// - **本地工具**（8.6c2a）：请求清单中有 json-validation 时登记（jsonValidation.mjs），在沙箱内的工作线程中执行，不经 worker；
//   请求的 jsonSchemas 为指定文件预置的 Schema；
// - **bash**：/bin/sh；每条命令最多 BASH_COMMAND_TIMEOUT_SECONDS（模型给出的 timeout 只能更短）；命令的环境是固定的几项
//   （BASH_ENV），不继承入口进程的环境；
// - **会话文件**：/workspace/pi-sessions/（随工作区快照保存，续跑时由 worker 放回）；续接时只接受 Pi 命名的普通文件；
// - **工作区说明**：镜像中的 workspace-instructions.md（桌面版 agent-workspace.md 改写：Linux /bin/sh、断网、文件命名规则）；
// - **一条提示词的轮数上限**：第 maxTurns + 1 轮开始时中止（TURN_LIMIT），与桌面版 max_turns_per_prompt 相同；
// - **阶段交接压缩**（8.6d2）：compact 请求在续接的会话上执行 session.compact(instructions)，不注册工具；会话太短、刚压缩过时
//   不算失败（compacted = false），与桌面版 isCompactionNoopError 相同。Pi 自动压缩（compaction.enabled）照常。
//
// Pi 运行在沙箱中、按攻击者的代码处理：这里的设置只是让 Agent 正常工作，平台的控制都在沙箱之外（网络只通 agent-gw、令牌、
// 上限、工作区取回校验）。
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUSINESS_TOOLS, EntryError, SESSION_FILE_PATTERN } from './protocol.mjs';
import { createJsonValidationTool, JSON_VALIDATION_TOOL_NAME } from './jsonValidation.mjs';
import { callBusinessTool, createBusinessToolStubs, createChildReportFailureTool, modelToolName } from './tools.mjs';

export const WORKSPACE_DIR = '/workspace';
export const SESSIONS_DIR = '/workspace/pi-sessions';
/**
 * 子会话（8.10c3b2）的会话文件：在工作区之外（与桌面版子任务的会话目录在任务工作区之外相同），不进工作区快照、不续跑；
 * 只在同一次执行的执行重试中续接。
 */
export const CHILD_SESSIONS_DIR = '/tmp/pi-child-sessions';
/** Pi 的配置目录（只在 /tmp 中，Pi 在本平台的配置下不写入；不放进工作区）。 */
export const AGENT_DIR = '/tmp/pi-agent';
export const INSTRUCTIONS_PATH = new URL('./workspace-instructions.md', import.meta.url);
/** 单条 bash 命令的时限（#70 决定事项第 3 项）。 */
export const BASH_COMMAND_TIMEOUT_SECONDS = 5 * 60;
/** 一次模型调用（含流式响应）的空闲时限：比 agent-gw 等 worker 的时限长，由平台一侧先结束。 */
export const MODEL_REQUEST_TIMEOUT_MS = 15 * 60_000;
/** bash 命令的环境：固定的几项，不继承入口进程（及 Pi）的环境。 */
export const BASH_ENV = Object.freeze({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/tmp',
  TMPDIR: '/tmp',
  LANG: 'C.UTF-8',
});
const PROVIDER = 'app';
const MODEL_ID = 'default';

let modulesPromise = null;
function loadPiModules() {
  // 在加载 Pi 之前设定：不下载缺少的 rg / fd（镜像中已有）、不检查新版本，Pi 的配置目录在 /tmp 中。
  process.env.PI_OFFLINE = '1';
  process.env.PI_SKIP_VERSION_CHECK = '1';
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
  modulesPromise ??= Promise.all([import('@earendil-works/pi-coding-agent'), import('@earendil-works/pi-ai'), import('typebox')]).then(([codingAgent, piAi, typebox]) => ({ codingAgent, piAi, typebox }));
  return modulesPromise;
}

/** 续接的会话文件：名字已按 SESSION_FILE_PATTERN 检查；必须是 sessionsDir 中的普通文件（不跟随符号链接）。 */
function existingSessionPath(sessionsDir, name) {
  if (!SESSION_FILE_PATTERN.test(name)) throw new EntryError('SESSION_INVALID');
  const path = join(sessionsDir, name);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new EntryError('SESSION_INVALID');
  }
  if (!stat.isFile()) throw new EntryError('SESSION_INVALID');
  return path;
}

/** 本条提示词结束后最后一条 assistant 消息的结束原因。 */
function lastAssistant(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') return messages[index];
  }
  return null;
}

/**
 * 一条 bash 命令的时限（秒）：模型没给出时为 BASH_COMMAND_TIMEOUT_SECONDS，给出的只能更短。不合法的值（非正数、NaN）原样交给 Pi，
 * 由 Pi 报告参数错误、不执行命令。
 */
export function bashTimeoutSeconds(requested) {
  if (requested === undefined) return BASH_COMMAND_TIMEOUT_SECONDS;
  return typeof requested === 'number' && requested > BASH_COMMAND_TIMEOUT_SECONDS ? BASH_COMMAND_TIMEOUT_SECONDS : requested;
}

/** bash 工具的执行：/bin/sh，命令时限见 bashTimeoutSeconds，环境固定为 BASH_ENV（不继承入口进程的环境）。 */
function createBashOperations(codingAgent) {
  const local = codingAgent.createLocalBashOperations({ shellPath: '/bin/sh' });
  return {
    exec: (command, cwd, options) => local.exec(command, cwd, { ...options, timeout: bashTimeoutSeconds(options.timeout), env: { ...BASH_ENV } }),
  };
}

/**
 * prompt 与 compact 共用的 Pi 运行时：模型经 agent-gw（令牌作为运行时 API Key 只在内存中）、设置与资源加载（工作区说明）。
 * request.session 不为 null 时先检查会话文件（SESSION_INVALID）。
 */
async function preparePi(request, { baseUrl, workspaceDir, sessionsDir, agentDir, instructionsPath }) {
  const { codingAgent, piAi, typebox } = await loadPiModules();
  const instructions = readFileSync(instructionsPath, 'utf8');
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = request.session === null ? null : existingSessionPath(sessionsDir, request.session);

  const modelRuntime = await codingAgent.ModelRuntime.create({
    credentials: new piAi.InMemoryCredentialStore(),
    modelsStore: new piAi.InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider(PROVIDER, {
    name: 'ZhiBiaoTools AI',
    baseUrl: `${baseUrl}/v1`,
    api: 'openai-completions',
    models: [{
      id: MODEL_ID,
      name: 'ZhiBiaoTools Current Text Model',
      reasoning: false,
      input: ['text'],
      contextWindow: request.model.contextWindow,
      maxTokens: request.model.maxOutputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsUsageInStreaming: false,
        maxTokensField: 'max_tokens',
      },
    }],
  });
  await modelRuntime.setRuntimeApiKey(PROVIDER, request.token);
  const model = modelRuntime.getModel(PROVIDER, MODEL_ID);
  if (!model) throw new EntryError('INTERNAL');

  const settingsManager = codingAgent.SettingsManager.inMemory({
    defaultProvider: PROVIDER,
    defaultModel: MODEL_ID,
    defaultThinkingLevel: 'off',
    defaultProjectTrust: 'never',
    retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: MODEL_REQUEST_TIMEOUT_MS } },
    compaction: { enabled: true },
    images: { autoResize: false, blockImages: true },
    enableInstallTelemetry: false,
    enableAnalytics: false,
    shellPath: '/bin/sh',
    httpIdleTimeoutMs: MODEL_REQUEST_TIMEOUT_MS,
  }, { projectTrusted: false });
  const resourceLoader = new codingAgent.DefaultResourceLoader({
    cwd: workspaceDir,
    agentDir,
    settingsManager,
    noContextFiles: true,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    agentsFilesOverride: () => ({ agentsFiles: [{ path: '<app-agent-workspace>', content: instructions }] }),
    systemPromptOverride: () => undefined,
    appendSystemPromptOverride: () => [],
  });
  await resourceLoader.reload();

  return { codingAgent, typebox, model, modelRuntime, settingsManager, resourceLoader, sessionPath };
}

/**
 * 执行一条提示词。request 为 protocol.mjs 解析过的 prompt 请求；返回 { session（会话文件名）, turns, stopReason（stop / length）}。
 * 失败抛 EntryError：会话文件不存在或无效 SESSION_INVALID、轮数达到上限 TURN_LIMIT、模型调用失败（含被平台拒绝：令牌失效、
 * 达到任务上限、余额不足等，具体原因由 worker 按任务状态判断，不采信沙箱的说法）MODEL_FAILED、Agent 报告无法继续（含用户选择终止）
 * REPORTED_FAILURE、业务工具调用时令牌失效 TOKEN_INVALID、本次执行已结束 RUN_ENDED。
 * callTool 只供测试替换业务工具的调用（默认经 agent-gw，tools.mjs 的 callBusinessTool）。
 */
export async function runPiPrompt(request, { baseUrl, workspaceDir = WORKSPACE_DIR, sessionsDir = SESSIONS_DIR, agentDir = AGENT_DIR, instructionsPath = INSTRUCTIONS_PATH, callTool } = {}) {
  const { codingAgent, typebox, model, modelRuntime, settingsManager, resourceLoader, sessionPath } = await preparePi(request, { baseUrl, workspaceDir, sessionsDir, agentDir, instructionsPath });
  let sessionManager;
  try {
    sessionManager = sessionPath ? codingAgent.SessionManager.open(sessionPath, sessionsDir, workspaceDir) : codingAgent.SessionManager.create(workspaceDir, sessionsDir);
  } catch {
    throw new EntryError('SESSION_INVALID');
  }
  const bashTool = codingAgent.createBashToolDefinition(workspaceDir, { shellPath: '/bin/sh', operations: createBashOperations(codingAgent) });
  // 业务工具的桩：结束会话时记下原因（只记第一个），在 prompt 返回后报告。session 在下面创建，桩只在会话执行中被调用。
  let session = null;
  let endCode = null;
  const end = (code) => {
    if (endCode !== null) return;
    endCode = code;
    // 在工具执行中调用：不等待（abort 会等会话空闲，而会话正在等这个工具返回）。
    void session?.abort();
  };
  const businessNames = request.tools.filter((name) => BUSINESS_TOOLS.includes(name));
  const call = callTool ?? ((name, args, signal) => callBusinessTool({ baseUrl, token: request.token, name, args, signal }));
  const businessTools = createBusinessToolStubs({ Type: typebox.Type, names: businessNames, call, end, workspaceDir, htmlImageOptimization: request.htmlImageOptimization === true, sectionModification: request.sectionModification === true }).map((tool) => codingAgent.defineTool(tool));
  const localTools = request.tools.includes(JSON_VALIDATION_TOOL_NAME)
    ? [codingAgent.defineTool(createJsonValidationTool({ Type: typebox.Type, workspaceDir, presetSchemas: request.jsonSchemas ?? {} }))]
    : [];
  ({ session } = await codingAgent.createAgentSession({
    cwd: workspaceDir,
    agentDir,
    model,
    modelRuntime,
    thinkingLevel: 'off',
    // tools 同时限定注册范围（含 customTools）：只注册请求中的工具；bash 用上面的定义替换 Pi 的默认实现，不在清单中时不注册；
    // 业务工具按面向模型的名字登记（request-termination 为 report-failure）。
    tools: request.tools.map(modelToolName),
    customTools: [bashTool, ...localTools, ...businessTools],
    resourceLoader,
    settingsManager,
    sessionManager,
  }));

  let turns = 0;
  let turnLimitReached = false;
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== 'turn_start' || turnLimitReached) return;
    turns += 1;
    if (turns <= request.maxTurns) return;
    turnLimitReached = true;
    void session.abort();
  });
  try {
    await session.prompt(request.prompt, { expandPromptTemplates: false });
  } finally {
    unsubscribe();
  }
  if (endCode !== null) throw new EntryError(endCode);
  if (turnLimitReached) throw new EntryError('TURN_LIMIT');
  const assistant = lastAssistant(session.messages);
  if (!assistant || assistant.stopReason === 'error' || assistant.stopReason === 'aborted') throw new EntryError('MODEL_FAILED');
  if (assistant.stopReason !== 'stop' && assistant.stopReason !== 'length') throw new EntryError('INTERNAL');
  const name = sessionFileName(session, sessionManager);
  session.dispose();
  return { session: name, turns, stopReason: assistant.stopReason };
}

/**
 * 在子会话中执行一条提示词（8.10c3b2，protocol.mjs 的 child-prompt 请求；桌面版 editContentSections 的子 Agent）。
 * 与 runPiPrompt 相同的 Pi 配置，不同之处：会话文件在 sessionsDir（默认 CHILD_SESSIONS_DIR，工作区之外）；工具只有请求中的原生工具
 * 与沙箱内处理的 report-failure（createChildReportFailureTool），不登记业务工具与本地工具；本条提示词的墙钟 timeoutMs 到期时中止会话。
 * 返回 { session, turns, outcome, reason }：outcome 为 stop / length（正常结束）、reported（子 Agent 报告失败，reason 为原因）、
 * turn-limit（第 maxTurns + 1 轮开始时中止）、time-limit（墙钟到期）、model-failed（模型调用失败，原因由 worker 判断）。
 * session 为会话文件名，Pi 尚未写出会话文件时为 null。会话文件不存在或无效时抛 SESSION_INVALID。
 */
export async function runPiChildPrompt(request, { baseUrl, workspaceDir = WORKSPACE_DIR, sessionsDir = CHILD_SESSIONS_DIR, agentDir = AGENT_DIR, instructionsPath = INSTRUCTIONS_PATH } = {}) {
  const { codingAgent, typebox, model, modelRuntime, settingsManager, resourceLoader, sessionPath } = await preparePi(request, { baseUrl, workspaceDir, sessionsDir, agentDir, instructionsPath });
  let sessionManager;
  try {
    sessionManager = sessionPath ? codingAgent.SessionManager.open(sessionPath, sessionsDir, workspaceDir) : codingAgent.SessionManager.create(workspaceDir, sessionsDir);
  } catch {
    throw new EntryError('SESSION_INVALID');
  }
  const bashTool = codingAgent.createBashToolDefinition(workspaceDir, { shellPath: '/bin/sh', operations: createBashOperations(codingAgent) });
  let session = null;
  /** 只记第一个结束原因。 */
  let ended = null;
  const end = (outcome, reason = null) => {
    if (ended !== null) return;
    ended = { outcome, reason };
    void session?.abort();
  };
  const reportTool = codingAgent.defineTool(createChildReportFailureTool({ Type: typebox.Type, report: (reason) => end('reported', reason) }));
  ({ session } = await codingAgent.createAgentSession({
    cwd: workspaceDir,
    agentDir,
    model,
    modelRuntime,
    thinkingLevel: 'off',
    tools: [...request.tools, 'report-failure'],
    customTools: [bashTool, reportTool],
    resourceLoader,
    settingsManager,
    sessionManager,
  }));

  let turns = 0;
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== 'turn_start' || ended !== null) return;
    turns += 1;
    if (turns > request.maxTurns) end('turn-limit');
  });
  const timer = setTimeout(() => end('time-limit'), request.timeoutMs);
  try {
    await session.prompt(request.prompt, { expandPromptTemplates: false });
  } catch {
    // 中止或模型调用失败：按下面的结束原因与最后一条回复判断。
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
  let outcome = ended?.outcome ?? null;
  if (outcome === null) {
    const assistant = lastAssistant(session.messages);
    outcome = assistant && (assistant.stopReason === 'stop' || assistant.stopReason === 'length') ? assistant.stopReason : 'model-failed';
  }
  const name = existingChildSessionName(session, sessionManager, sessionsDir);
  session.dispose();
  return { session: name, turns: Math.min(turns, request.maxTurns), outcome, reason: ended?.outcome === 'reported' ? ended.reason : null };
}

/** 子会话的会话文件名：Pi 已写出、是 sessionsDir 中的普通文件时给出，否则为 null（下一次执行重新新建）。 */
function existingChildSessionName(session, sessionManager, sessionsDir) {
  const sessionFile = session.sessionFile ?? sessionManager.getSessionFile();
  const name = typeof sessionFile === 'string' ? sessionFile.slice(sessionFile.lastIndexOf('/') + 1) : '';
  if (!SESSION_FILE_PATTERN.test(name)) return null;
  try {
    return lstatSync(join(sessionsDir, name)).isFile() ? name : null;
  } catch {
    return null;
  }
}

/** 会话文件名（Pi 命名，位于 sessionsDir 中）；不符合 SESSION_FILE_PATTERN 时 INTERNAL。 */
function sessionFileName(session, sessionManager) {
  const sessionFile = session.sessionFile ?? sessionManager.getSessionFile();
  const name = typeof sessionFile === 'string' ? sessionFile.slice(sessionFile.lastIndexOf('/') + 1) : '';
  if (!SESSION_FILE_PATTERN.test(name)) throw new EntryError('INTERNAL');
  return name;
}

/** Pi 手动压缩在当前上下文无需处理时抛出的错误（agent-session.js 的 compact：会话太短、最后一项已是压缩）。 */
const COMPACTION_NOOP_MESSAGES = Object.freeze(['Nothing to compact (session too small)', 'Already compacted']);
/** 压缩时的模型调用失败（compaction.js 的 generateSummary / generateTurnPrefixSummary：模型返回 stopReason = error）。 */
const COMPACTION_MODEL_FAILED_PATTERN = /^(?:Turn prefix summarization|Summarization) failed: /;

/**
 * 压缩一个已有会话的上下文（8.6d2，与桌面版阶段交接时的 session.compact(instructions) 相同）。request 为 protocol.mjs 解析过的
 * compact 请求；返回 { session, compacted }，Pi 认为无需压缩时 compacted = false。不注册任何工具。
 * 失败抛 EntryError：会话文件不存在或无效 SESSION_INVALID、模型调用失败（含被平台拒绝，原因由 worker 判断）MODEL_FAILED，
 * 其他异常 INTERNAL（不带出说明）。是否按原上下文继续（可选压缩）由 worker 决定。
 */
export async function runPiCompaction(request, { baseUrl, workspaceDir = WORKSPACE_DIR, sessionsDir = SESSIONS_DIR, agentDir = AGENT_DIR, instructionsPath = INSTRUCTIONS_PATH } = {}) {
  if (typeof request.session !== 'string') throw new EntryError('SESSION_INVALID');
  const { codingAgent, model, modelRuntime, settingsManager, resourceLoader, sessionPath } = await preparePi(request, { baseUrl, workspaceDir, sessionsDir, agentDir, instructionsPath });
  let sessionManager;
  try {
    sessionManager = codingAgent.SessionManager.open(sessionPath, sessionsDir, workspaceDir);
  } catch {
    throw new EntryError('SESSION_INVALID');
  }
  const { session } = await codingAgent.createAgentSession({
    cwd: workspaceDir,
    agentDir,
    model,
    modelRuntime,
    thinkingLevel: 'off',
    tools: [],
    customTools: [],
    resourceLoader,
    settingsManager,
    sessionManager,
  });
  let compacted = true;
  try {
    await session.compact(request.instructions);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (COMPACTION_NOOP_MESSAGES.includes(message)) compacted = false;
    else if (COMPACTION_MODEL_FAILED_PATTERN.test(message)) throw new EntryError('MODEL_FAILED');
    else throw new EntryError('INTERNAL');
  }
  const name = sessionFileName(session, sessionManager);
  session.dispose();
  // 续接的会话文件名不变（Pi 把压缩追加到同一个文件）。
  if (name !== request.session) throw new EntryError('INTERNAL');
  return { session: name, compacted };
}
