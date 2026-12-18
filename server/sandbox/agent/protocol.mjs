// agent 沙箱入口的请求与结果协议（路线图第 8 步 8.6a；docs/SERVER_DESIGN.md 第 7.22 节）。只用 Node 内置模块。
//
// worker 经 sandbox-runner 执行模板登记的入口命令 run（node /opt/agent/entry.mjs，不接受参数），请求经**标准输入**传入：
// 一个 UTF-8 的 JSON 对象，至多 MAX_REQUEST_BYTES（与模板的 maxInputBytes 相同）。任务令牌只在请求中，不出现在 argv、
// 容器的环境变量、工作区与任何输出中；入口不把它放进自己的环境（之后由入口启动的 Agent 命令不会继承它）。
//
// 结果写到**标准输出**：恰好一行 JSON（以换行结束），至多 MAX_RESULT_BYTES；退出码 0 表示 ok，1 表示按协议报告的失败。
// 失败只给出固定的错误代码与固定的说明，不含请求、令牌、网关的响应正文。worker 按不可信输入解析结果（src/agent/entry.ts）。
//
// 请求（action）：
// - session（8.6a）：经 agent-gw 的 GET /v1/session 确认令牌有效，返回令牌的到期时间；
// - prompt（8.6b）：先同样确认令牌，再在 Pi 会话中执行**一条**提示词（新建会话或续接 /workspace/pi-sessions/ 中的会话文件），
//   返回会话文件名、本条提示词用掉的轮数与结束原因。Pi 会话的实现在 pi.mjs，由 entry.mjs 注入（runPrompt），本文件不加载 Pi。
//   提示词、工具清单、轮数上限与模型的上下文长度都由 worker 给出；Agent 的回复与写出的文件留在工作区，由 worker 取回（8.6d）。
//   工具清单中除原生工具外还可以有业务工具（8.6c1，BUSINESS_TOOLS）：入口为它们登记桩（tools.mjs），调用经 agent-gw 的
//   POST /v1/tools/call 交给 worker。**阶段的限制在 worker 一侧**（迁移 0042_agent_tool_scopes）：这里只登记 worker 给出的桩、
//   让 Agent 正常工作，不算控制（沙箱内的命令可以绕过入口直接调用工具接口，#91 确认）。
//   本地工具（8.6c2a，LOCAL_TOOLS）在沙箱内执行、不经 worker：json-validation（jsonValidation.mjs）供 Agent 自查工作区中的 JSON 文件，
//   worker 可在 jsonSchemas 中为指定文件预置 Schema（只在 json-validation 启用时可以给出）；结果提交时平台另按固定规则校验。
//   htmlImageOptimization（8.10d5c，可省略、默认 false）是生成配置中的“HTML 配图版式优化”，只影响 render-html-image 与
//   generate-section-images 两个桩的说明（是否提到 needs_repair），不改变任何权限或执行。sectionModification（8.11d1，可省略、默认
//   false）表示章节重写：五个配图工具桩的说明中的任务文件与清单改为 单节修改 子目录，同样不改变任何权限或执行。
// - compact（8.6d2）：先同样确认令牌，再压缩已有会话的上下文（Pi 的 session.compact，压缩指令由 worker 给出，与桌面版的阶段交接
//   压缩相同），返回会话文件名与是否真的压缩了（compacted = false：会话太短或刚压缩过，Pi 认为无需压缩）。不注册任何工具。
//   Agent 的回复全文不经标准输出（结果至多 16 KiB）：worker 从工作区的会话文件中取回（src/agent/assistantText.ts）。
// - child-prompt（8.10c3b2）：先同样确认令牌，再在**子会话**中执行一条提示词（桌面版 editContentSections 的子 Agent，
//   failure_handled_by_parent）。由 worker 的执行者在长时工具执行期间发出，同一沙箱中可以有几个子会话与主会话同时运行（各自一个
//   入口进程）：会话文件在工作区之外的 CHILD_SESSIONS_DIR（不进快照，不续跑），工具只有请求中的原生工具与沙箱内处理的
//   report-failure（不经 worker、不写失败报告：原因作为结果交给 worker，由父任务处理），不登记任何业务工具。本条提示词的墙钟
//   timeoutMs 由入口执行（到期中止会话，outcome = time-limit）：worker 中止一次 exec 会终止整个沙箱，不能用来停止单个子会话。
//   轮数上限、模型调用失败、报告失败都作为 outcome 返回（ok = true），以便 worker 拿到会话文件名、在同一会话中执行重试；
//   模型调用失败的原因仍由 worker 按数据库中的事实判断。
// - remove（8.10c3b2）：先同样确认令牌，再删除工作区中的指定文件（只删普通文件与符号链接本身，不删目录、不跟随链接到工作区之外），
//   返回删除的个数。执行者用它还原“本批以外被子会话新建的小节”（桌面版 untouched 中原本不存在的文件）。
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join, sep } from 'node:path';

export const PROTOCOL_VERSION = 1;
export const MAX_REQUEST_BYTES = 1024 * 1024;
export const MAX_RESULT_BYTES = 16 * 1024;
/** agent-gw 在沙箱内的地址：名字由模板写进 /etc/hosts（不配置 DNS），端口为 AGENT_GATEWAY_PORT。 */
export const GATEWAY_BASE_URL = 'http://agent-gw:8080';
/** 等 agent-gw 响应（含读完响应体）的时限。 */
export const GATEWAY_TIMEOUT_MS = 15_000;
/** agent-gw 响应体的上限（/v1/session 的响应只有几十个字节）。 */
const MAX_GATEWAY_RESPONSE_BYTES = 4 * 1024;

const TOKEN_PATTERN = /^agt_[A-Za-z0-9_-]{43}$/;
/** Pi 原生工具（桌面版 NATIVE_AGENT_TOOLS）。 */
export const NATIVE_TOOLS = Object.freeze(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);
/**
 * 业务工具（8.6c1）：名字是 worker 一侧登记的工具名（src/agent/toolRegistry.ts），入口登记同名的桩（tools.mjs）；
 * request-termination 面向模型的工具名是 report-failure（与桌面版相同），因此与 report-failure 只能二选一。
 */
export const BUSINESS_TOOLS = Object.freeze(['ask-user', 'report-failure', 'request-termination', 'generate-sections', 'check-word-count', 'fix-submission-issues', 'list-section-images', 'apply-section-images', 'generate-section-images', 'render-html-image', 'render-mermaid-image', 'adjust-word-count', 'remove-section-tables', 'recheck-sections', 'search-sections', 'repair-sections', 'complete-consistency-round', 'supplement-layout-sections']);
/** 只能出现其中之一的业务工具。 */
export const EXCLUSIVE_BUSINESS_TOOLS = Object.freeze([Object.freeze(['report-failure', 'request-termination'])]);
/** 本地工具（8.6c2a）：在沙箱内由入口执行，不经 worker。 */
export const LOCAL_TOOLS = Object.freeze(['json-validation']);
const REQUEST_TOOLS = Object.freeze([...NATIVE_TOOLS, ...LOCAL_TOOLS, ...BUSINESS_TOOLS]);
/** jsonSchemas 至多为这么多个文件预置 Schema。 */
export const MAX_JSON_SCHEMAS = 32;
/** 工作区内相对路径的上限（与工作区快照的规则相同：完整路径至多 255 个字节、至多 8 级）。 */
export const MAX_WORKSPACE_PATH_BYTES = 255;
export const MAX_WORKSPACE_PATH_DEPTH = 8;
/** Pi 新建会话时的文件名（SessionManager：ISO 时间中的 : 与 . 换成 -，加会话 id）；续接时只接受这种名字。 */
export const SESSION_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;
/** 一条提示词至多这么多字符（请求整体另有 MAX_REQUEST_BYTES）。 */
export const MAX_PROMPT_CHARS = 256 * 1024;
/** 一条提示词之内至多的轮数（桌面版 max_turns_per_prompt；任务的轮数与费用上限另由平台按令牌执行，8.3a）。 */
export const MAX_TURNS_PER_PROMPT = 1_000;
/** 模型的上下文长度与输出上限的取值范围（worker 按组织选用的模型给出；平台另把 max_tokens 截到 AI_MAX_OUTPUT_TOKENS）。 */
export const CONTEXT_WINDOW_RANGE = Object.freeze({ min: 8_192, max: 2_000_000 });
export const MAX_OUTPUT_TOKENS_RANGE = Object.freeze({ min: 256, max: 131_072 });
/** 子会话一条提示词的墙钟（timeoutMs）的取值范围（8.10c3b2；worker 默认 30 分钟，与桌面版子任务的 timeout_ms 相同）。 */
export const CHILD_TIMEOUT_RANGE = Object.freeze({ min: 1_000, max: 120 * 60_000 });
/** 子会话一条提示词的结束方式（8.10c3b2）。 */
export const CHILD_OUTCOMES = Object.freeze(['stop', 'length', 'reported', 'turn-limit', 'time-limit', 'model-failed']);
/** 子会话报告失败的原因至多这么多字符（与 report-failure 的参数上限相同）。 */
export const MAX_CHILD_FAILURE_REASON_CHARS = 500;
/** remove 一次至多删除这么多个文件。 */
export const MAX_REMOVE_PATHS = 256;
/** 压缩指令至多这么多字符（桌面版的指令只有几百个字符）。 */
export const MAX_COMPACTION_INSTRUCTIONS_CHARS = 16 * 1024;
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const ENTRY_ERROR_MESSAGES = Object.freeze({
  BAD_REQUEST: '入口请求不合法',
  TOKEN_INVALID: '任务令牌无效',
  GATEWAY_UNAVAILABLE: '无法连接平台入口',
  GATEWAY_FAILED: '平台入口的响应不合法',
  SESSION_INVALID: 'Agent 会话文件无效',
  TURN_LIMIT: '本条提示词的轮数达到上限',
  MODEL_FAILED: '模型调用失败',
  REPORTED_FAILURE: 'Agent 报告无法继续',
  RUN_ENDED: '本次执行已结束',
  INTERNAL: '入口内部错误',
});

export class EntryError extends Error {
  /** @param {keyof typeof ENTRY_ERROR_MESSAGES} code */
  constructor(code) {
    super(ENTRY_ERROR_MESSAGES[code]);
    this.name = 'EntryError';
    this.code = code;
  }
}

/** 读完标准输入；超过上限即停止读取并拒绝（不缓存多出的字节）。 */
export async function readRequest(stream, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) {
      stream.destroy?.();
      throw new EntryError('BAD_REQUEST');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const hasExactKeys = (value, keys) => {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
};

const isIntegerIn = (value, { min, max }) => Number.isSafeInteger(value) && value >= min && value <= max;

/**
 * 规范的工作区相对路径：以 / 分隔、不以 / 开头或结尾，没有空段、`.`、`..`，不含反斜杠与控制字符，至多 MAX_WORKSPACE_PATH_BYTES 个字节、
 * MAX_WORKSPACE_PATH_DEPTH 级。jsonSchemas 的键必须是这种形式（worker 一侧 src/agent/entry.ts 用同样的规则）。
 */
export function isWorkspaceRelativePath(value) {
  if (typeof value !== 'string' || value === '' || Buffer.byteLength(value, 'utf8') > MAX_WORKSPACE_PATH_BYTES) return false;
  if (/[\\\u0000-\u001f\u007f]/u.test(value)) return false;
  const segments = value.split('/');
  return segments.length <= MAX_WORKSPACE_PATH_DEPTH && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** 预置 Schema：键为工作区相对路径，值为 JSON Schema（对象或布尔值）；在沙箱内用到时才编译。 */
function parseJsonSchemas(value) {
  if (!isPlainObject(value)) throw new EntryError('BAD_REQUEST');
  const entries = Object.entries(value);
  if (entries.length > MAX_JSON_SCHEMAS) throw new EntryError('BAD_REQUEST');
  for (const [path, schema] of entries) {
    if (!isWorkspaceRelativePath(path)) throw new EntryError('BAD_REQUEST');
    if (typeof schema !== 'boolean' && !isPlainObject(schema)) throw new EntryError('BAD_REQUEST');
  }
  // Object.fromEntries 按自有属性写入（键为 __proto__ 时也不改原型）。
  return Object.fromEntries(entries);
}

/** 模型的上下文长度与输出上限（prompt 与 compact 共用）。 */
function parseModel(model) {
  if (!isPlainObject(model) || !hasExactKeys(model, ['contextWindow', 'maxOutputTokens'])) throw new EntryError('BAD_REQUEST');
  if (!isIntegerIn(model.contextWindow, CONTEXT_WINDOW_RANGE) || !isIntegerIn(model.maxOutputTokens, MAX_OUTPUT_TOKENS_RANGE)) throw new EntryError('BAD_REQUEST');
  if (model.maxOutputTokens > model.contextWindow) throw new EntryError('BAD_REQUEST');
  return { contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens };
}

const PROMPT_KEYS = Object.freeze(['version', 'action', 'token', 'prompt', 'session', 'tools', 'maxTurns', 'model']);

function parsePromptFields(value) {
  // jsonSchemas 可以省略（等于没有预置），给出时 tools 中必须有 json-validation。
  const hasSchemas = Object.hasOwn(value, 'jsonSchemas');
  // htmlImageOptimization（8.10d5c）可以省略（等于 false），给出时必须是布尔值；只影响配图工具桩的说明。
  const hasOptimization = Object.hasOwn(value, 'htmlImageOptimization');
  // sectionModification（8.11d1）可以省略（等于 false），给出时必须是布尔值；只影响配图工具桩的说明。
  const hasModification = Object.hasOwn(value, 'sectionModification');
  const keys = [
    ...PROMPT_KEYS,
    ...(hasSchemas ? ['jsonSchemas'] : []),
    ...(hasOptimization ? ['htmlImageOptimization'] : []),
    ...(hasModification ? ['sectionModification'] : []),
  ];
  if (!hasExactKeys(value, keys)) throw new EntryError('BAD_REQUEST');
  if (hasOptimization && typeof value.htmlImageOptimization !== 'boolean') throw new EntryError('BAD_REQUEST');
  if (hasModification && typeof value.sectionModification !== 'boolean') throw new EntryError('BAD_REQUEST');
  const { prompt, session, tools, maxTurns, model } = value;
  if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.length > MAX_PROMPT_CHARS) throw new EntryError('BAD_REQUEST');
  if (session !== null && (typeof session !== 'string' || !SESSION_FILE_PATTERN.test(session))) throw new EntryError('BAD_REQUEST');
  if (!Array.isArray(tools) || tools.length > REQUEST_TOOLS.length || new Set(tools).size !== tools.length) throw new EntryError('BAD_REQUEST');
  if (!tools.every((name) => typeof name === 'string' && REQUEST_TOOLS.includes(name))) throw new EntryError('BAD_REQUEST');
  if (EXCLUSIVE_BUSINESS_TOOLS.some((group) => group.filter((name) => tools.includes(name)).length > 1)) throw new EntryError('BAD_REQUEST');
  if (!isIntegerIn(maxTurns, { min: 1, max: MAX_TURNS_PER_PROMPT })) throw new EntryError('BAD_REQUEST');
  const limits = parseModel(model);
  if (hasSchemas && !tools.includes('json-validation')) throw new EntryError('BAD_REQUEST');
  return {
    prompt,
    session,
    tools: [...tools],
    maxTurns,
    model: limits,
    jsonSchemas: hasSchemas ? parseJsonSchemas(value.jsonSchemas) : {},
    htmlImageOptimization: hasOptimization ? value.htmlImageOptimization : false,
    sectionModification: hasModification ? value.sectionModification : false,
  };
}

const COMPACT_KEYS = Object.freeze(['version', 'action', 'token', 'session', 'instructions', 'model']);

/** compact：会话必须已有（不新建），压缩指令非空、有长度上限。 */
function parseCompactFields(value) {
  if (!hasExactKeys(value, COMPACT_KEYS)) throw new EntryError('BAD_REQUEST');
  const { session, instructions, model } = value;
  if (typeof session !== 'string' || !SESSION_FILE_PATTERN.test(session)) throw new EntryError('BAD_REQUEST');
  if (typeof instructions !== 'string' || instructions.trim() === '' || instructions.length > MAX_COMPACTION_INSTRUCTIONS_CHARS) throw new EntryError('BAD_REQUEST');
  return { session, instructions, model: parseModel(model) };
}

const CHILD_PROMPT_KEYS = Object.freeze(['version', 'action', 'token', 'prompt', 'session', 'tools', 'maxTurns', 'timeoutMs', 'model']);

/** child-prompt：工具只能是原生工具（report-failure 由入口在沙箱内登记，不在清单中），墙钟在范围内。 */
function parseChildPromptFields(value) {
  if (!hasExactKeys(value, CHILD_PROMPT_KEYS)) throw new EntryError('BAD_REQUEST');
  const { prompt, session, tools, maxTurns, timeoutMs, model } = value;
  if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.length > MAX_PROMPT_CHARS) throw new EntryError('BAD_REQUEST');
  if (session !== null && (typeof session !== 'string' || !SESSION_FILE_PATTERN.test(session))) throw new EntryError('BAD_REQUEST');
  if (!Array.isArray(tools) || tools.length > NATIVE_TOOLS.length || new Set(tools).size !== tools.length) throw new EntryError('BAD_REQUEST');
  if (!tools.every((name) => typeof name === 'string' && NATIVE_TOOLS.includes(name))) throw new EntryError('BAD_REQUEST');
  if (!isIntegerIn(maxTurns, { min: 1, max: MAX_TURNS_PER_PROMPT })) throw new EntryError('BAD_REQUEST');
  if (!isIntegerIn(timeoutMs, CHILD_TIMEOUT_RANGE)) throw new EntryError('BAD_REQUEST');
  return { prompt, session, tools: [...tools], maxTurns, timeoutMs, model: parseModel(model) };
}

/** remove：1～MAX_REMOVE_PATHS 个不重复的工作区相对路径。 */
function parseRemoveFields(value) {
  if (!hasExactKeys(value, ['version', 'action', 'token', 'paths'])) throw new EntryError('BAD_REQUEST');
  const { paths } = value;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_REMOVE_PATHS || new Set(paths).size !== paths.length) throw new EntryError('BAD_REQUEST');
  if (!paths.every(isWorkspaceRelativePath)) throw new EntryError('BAD_REQUEST');
  return { paths: [...paths] };
}

/**
 * 删除工作区中的文件（remove 请求）：不存在的跳过；只删普通文件与符号链接本身（不删目录）；所在目录解析后必须仍在工作区之内
 * （中间的目录被换成指向工作区之外的链接时跳过）。返回删除的个数。
 */
export function removeWorkspaceFiles(paths, { workspaceDir = '/workspace' } = {}) {
  let root;
  try {
    root = realpathSync(workspaceDir);
  } catch {
    throw new EntryError('INTERNAL');
  }
  let removed = 0;
  for (const path of paths) {
    const target = join(root, path);
    let parent;
    try {
      parent = realpathSync(dirname(target));
    } catch {
      continue;
    }
    if (parent !== root && !parent.startsWith(`${root}${sep}`)) continue;
    const file = join(parent, target.slice(target.lastIndexOf(sep) + 1));
    let stat;
    try {
      stat = lstatSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    try {
      unlinkSync(file);
      removed += 1;
    } catch {
      // 删除失败（并发删除等）不算入口失败，worker 按结果之外的事实处理。
    }
  }
  return removed;
}

/** 严格解析请求：严格 UTF-8、一个 JSON 对象、字段恰好是该 action 登记的那几个（多余的、缺少的、类型不对的一律拒绝）。 */
export function parseRequest(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EntryError('BAD_REQUEST');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new EntryError('BAD_REQUEST');
  }
  if (!isPlainObject(value) || value.version !== PROTOCOL_VERSION) throw new EntryError('BAD_REQUEST');
  if (typeof value.token !== 'string' || !TOKEN_PATTERN.test(value.token)) throw new EntryError('BAD_REQUEST');
  if (value.action === 'session') {
    if (!hasExactKeys(value, ['version', 'action', 'token'])) throw new EntryError('BAD_REQUEST');
    return { version: PROTOCOL_VERSION, action: 'session', token: value.token };
  }
  if (value.action === 'prompt') return { version: PROTOCOL_VERSION, action: 'prompt', token: value.token, ...parsePromptFields(value) };
  if (value.action === 'compact') return { version: PROTOCOL_VERSION, action: 'compact', token: value.token, ...parseCompactFields(value) };
  if (value.action === 'child-prompt') return { version: PROTOCOL_VERSION, action: 'child-prompt', token: value.token, ...parseChildPromptFields(value) };
  if (value.action === 'remove') return { version: PROTOCOL_VERSION, action: 'remove', token: value.token, ...parseRemoveFields(value) };
  throw new EntryError('BAD_REQUEST');
}

/**
 * GET /v1/session：令牌有效时返回 { expiresAt }（ISO 时间）。401 为 TOKEN_INVALID；连不上、超时为 GATEWAY_UNAVAILABLE；
 * 其他状态、响应体过大或不合法为 GATEWAY_FAILED。不跟随重定向、不复用连接。
 */
export function querySession({ baseUrl = GATEWAY_BASE_URL, token, timeoutMs = GATEWAY_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        req.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };
    const url = new URL('/v1/session', baseUrl);
    const req = httpRequest(url, { method: 'GET', agent: false, headers: { authorization: `Bearer ${token}`, accept: 'application/json', connection: 'close' } }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_GATEWAY_RESPONSE_BYTES) {
          finish(new EntryError('GATEWAY_FAILED'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', () => finish(new EntryError('GATEWAY_UNAVAILABLE')));
      response.on('end', () => {
        if (response.statusCode === 401) return finish(new EntryError('TOKEN_INVALID'));
        if (response.statusCode !== 200) return finish(new EntryError('GATEWAY_FAILED'));
        let body;
        try {
          body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          return finish(new EntryError('GATEWAY_FAILED'));
        }
        if (!isPlainObject(body) || body.status !== 'active' || typeof body.expiresAt !== 'string' || !ISO_INSTANT_PATTERN.test(body.expiresAt) || Number.isNaN(Date.parse(body.expiresAt))) {
          return finish(new EntryError('GATEWAY_FAILED'));
        }
        finish(null, { expiresAt: body.expiresAt });
      });
    });
    const timer = setTimeout(() => finish(new EntryError('GATEWAY_UNAVAILABLE')), timeoutMs);
    req.on('error', () => finish(new EntryError('GATEWAY_UNAVAILABLE')));
    req.end();
  });
}

/** 一行结果（以换行结束）。超过 MAX_RESULT_BYTES 时改报 INTERNAL（结果只有固定的字段与会话文件名，不会发生）。 */
export function formatResult(result) {
  const line = `${JSON.stringify({ version: PROTOCOL_VERSION, ...result })}\n`;
  if (Buffer.byteLength(line) <= MAX_RESULT_BYTES) return line;
  return `${JSON.stringify({ version: PROTOCOL_VERSION, ok: false, error: { code: 'INTERNAL', message: ENTRY_ERROR_MESSAGES.INTERNAL } })}\n`;
}

function errorResult(error) {
  const code = error instanceof EntryError ? error.code : 'INTERNAL';
  return { ok: false, error: { code, message: ENTRY_ERROR_MESSAGES[code] } };
}

/** 子会话的结果只留登记的字段（形状不对时 INTERNAL）。 */
function childOutcome(outcome, maxTurns) {
  const { session, turns, outcome: end, reason } = outcome ?? {};
  if (session !== null && (typeof session !== 'string' || !SESSION_FILE_PATTERN.test(session))) throw new EntryError('INTERNAL');
  if (!isIntegerIn(turns, { min: 0, max: maxTurns }) || !CHILD_OUTCOMES.includes(end)) throw new EntryError('INTERNAL');
  if (end === 'reported') {
    if (typeof reason !== 'string' || reason.trim() === '' || Array.from(reason).length > MAX_CHILD_FAILURE_REASON_CHARS) throw new EntryError('INTERNAL');
    return { session, turns, outcome: end, reason };
  }
  return { session, turns, outcome: end, reason: null };
}

/**
 * 执行一次入口请求，把结果写到 stdout，返回退出码（0 为 ok，1 为失败）。
 * runPrompt（pi.mjs 的 runPiPrompt）只在 prompt 请求、令牌确认有效之后调用，返回 { session, turns, stopReason }，
 * 失败时抛 EntryError（其他异常一律按 INTERNAL 报告，不带出说明）。runCompact（pi.mjs 的 runPiCompaction）同样只在 compact 请求、
 * 令牌确认有效之后调用，返回 { session, compacted }。runChildPrompt（pi.mjs 的 runPiChildPrompt）只在 child-prompt 请求、令牌确认有效之后
 * 调用，返回 { session（未写出会话文件时为 null）, turns, outcome, reason }；removeFiles 默认为 removeWorkspaceFiles。
 */
export async function runEntry({ stdin, stdout, baseUrl = GATEWAY_BASE_URL, timeoutMs = GATEWAY_TIMEOUT_MS, runPrompt, runCompact, runChildPrompt, removeFiles = removeWorkspaceFiles }) {
  let result;
  try {
    const request = parseRequest(await readRequest(stdin));
    const session = await querySession({ baseUrl, token: request.token, timeoutMs });
    if (request.action === 'session') {
      result = { ok: true, action: 'session', expiresAt: session.expiresAt };
    } else if (request.action === 'compact') {
      if (typeof runCompact !== 'function') throw new EntryError('INTERNAL');
      const outcome = await runCompact(request, { baseUrl });
      result = { ok: true, action: 'compact', session: outcome.session, compacted: outcome.compacted === true };
    } else if (request.action === 'child-prompt') {
      if (typeof runChildPrompt !== 'function') throw new EntryError('INTERNAL');
      result = { ok: true, action: 'child-prompt', ...childOutcome(await runChildPrompt(request, { baseUrl }), request.maxTurns) };
    } else if (request.action === 'remove') {
      result = { ok: true, action: 'remove', removed: removeFiles(request.paths) };
    } else {
      if (typeof runPrompt !== 'function') throw new EntryError('INTERNAL');
      const outcome = await runPrompt(request, { baseUrl });
      result = { ok: true, action: 'prompt', session: outcome.session, turns: outcome.turns, stopReason: outcome.stopReason };
    }
  } catch (error) {
    result = errorResult(error);
  }
  await new Promise((resolve) => stdout.write(formatResult(result), resolve));
  return result.ok ? 0 : 1;
}
