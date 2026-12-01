# CLAUDE.md

本文件约束在本仓库中工作的 AI 编码助手（包括 Claude Code）。项目架构、目录与验证规则另见 `AGENTS.md` 和 `client/开发说明.md`，三者同时有效；冲突时以本文件的流程规则为准。

## 分支规则

- 所有改动必须在新分支上进行，禁止直接提交或推送到 `main`。
- 开工前先确认当前分支不是 `main`；如果是，先创建新分支再修改。

## 改造路线图

- 每次会话开始先阅读 `docs/MIGRATION_PLAN.md`，确认当前进度。
- 每个 PR 完成后同步更新其中的进度表（状态和 PR 编号）。
- 如果实际做法偏离了路线图，在 PR 中说明原因，并在同一个 PR 中更新路线图。

## 命名规则

- 代码、文件名、文档、接口、全局对象、数据库表与字段、环境变量、npm 脚本等一律不得使用原产品名称（含中英文和缩写拼写），改用本项目名称“智标” / ZhiBiaoTools（`zhibiao`）或中性名称（例如 bridge 用 `window.appBridge`、`AppBridge` / `getBridge()`）。
- 禁用词清单只维护在 `scripts/check-banned-words.sh` 中，由 CI 的 `naming-check` 检查所有跟踪文件的内容和文件名（检查脚本自身除外），出现即失败；提交前可在仓库根目录运行 `bash scripts/check-banned-words.sh` 自查。

## PR 规则

- 每个 PR 只做一件事，保持小而可审；无关改动拆成独立 PR。
- 每次创建 PR 前必须完成下列审计，并把审计报告写进 PR 描述。
- 任何一项审计不通过，不得创建 PR：先修复，或向用户说明原因并等待决定。

### 审计报告

PR 描述必须包含以下五节：

a) **改动摘要**：改了哪些文件、为什么。

b) **安全检查**：逐项给出结论和依据：
   - 鉴权与权限
   - 用户间数据隔离
   - API Key 是否只在服务端（或 Main 进程）保存和使用，不进入 Renderer、日志或仓库
   - 文件上传校验（类型、大小、路径穿越）
   - SQL 注入、命令注入
   - XSS（尤其是 `MarkdownRenderer` 的 `allowRawHtml` 和远程/AI 内容）
   - 敏感信息是否写入日志或代码

c) **构建与类型检查**：在 `client/` 下运行 `npm run build`（含 `tsc --noEmit`），贴出结果；涉及 `.cjs` 时附 `node --check` 结果。

d) **依赖漏洞**：在 `client/` 下运行 `npm audit`，列出 high 和 critical 漏洞；没有则写明“无”。

e) **许可证合规**：本项目为闭源商业授权。新增第三方依赖须逐个列出名称、版本和许可证；没有新增依赖时写明“无新增依赖”。
   - 只提供 GPL、AGPL 等强传染性许可证的依赖：在审计报告中单独标出，并暂停、等待用户确认后再继续。
   - “宽松许可证 OR GPL / AGPL”的双许可证（或多许可证）依赖：直接按其中的宽松许可证使用，在审计报告中注明按哪个许可证使用即可，不需要询问。
   - 已确认按宽松许可证使用的包：`jszip`（按 MIT，#30 确认、#63 之后再次确认）、`libdbus-1-3`（按 AFL-2.1，#45 确认）。

## 自动合并

- 满足以下全部条件时，可以自行 squash 合并 PR，不必等待确认：
  - PR 最新提交上 CI 的四项检查（`Banned words`、`Client build / syntax / audit`、`Server typecheck / test / audit`、`OpenXmlHelper build / test`）全部通过；以前的提交通过不算，推送新提交后要重新等待；
  - 审计报告五节齐全且全部通过；
  - 不属于下面任何一种需要确认的情况。
- 以下情况不得自行合并，须告知用户并等待确认：
  - 存在需要用户决定的事项（包括审计中暂停待确认的事项，例如强传染性许可证）；
  - 涉及计费、鉴权与权限、Agent 沙箱；
  - 修改已有的 RLS 策略或数据库角色（按 `describeProjectTable` 模板新建表的 RLS 不在此列）；
  - 偏离路线图较大。
- 当前私有仓库的分支保护不强制生效（见路线图第 9 步上线检查），合并按钮不会因 CI 失败而禁用，合并前须自行核对上述检查结果。
- 合并后向用户发送总结：PR 编号与标题、改了什么、CI 结果，并写明偏离路线图之处（没有则写明“无偏离”）。

## 已计划的依赖漏洞修复

- **picomatch ReDoS（GHSA-fc5q-39xc-vjpf，high）**：经 `vitest` / `vite` 的开发依赖链间接引入（`vitest → vite / @vitest/mocker → tinyglobby → fdir → picomatch`），`npm audit` 在 `server/` 报出 5 个 high（`picomatch`、`fdir`、`tinyglobby`、`vite`、`vitest`，同一公告）。
  - **影响面**：仅开发 / 测试依赖（测试运行器），不进生产运行时与安装包；ReDoS 需要攻击者可控的 glob 模式，本仓库的测试不对不可信输入暴露该路径，实际风险低。
  - **暂不修复的原因**：截至 2026-11-18，`picomatch` 最新版仍是 `4.0.7`，公告判定 `<=4.0.7` 一律受影响，**尚无已发布的修复版本**；`npm audit fix --force` 只会把 `vite` 从 8.x 降级到 6.x（破坏性降级）且并不移除受影响的 `picomatch`，不采用。
  - **计划**：于 **2026-12-02（约两周后）** 重跑 `cd server && npm audit`；一旦 `picomatch` 发布 `>4.0.7` 的修复版本且该版本发布满两周（遵守 `save-exact` 与“选发布超过两周的版本”），单独开 PR 升级（满足自动合并条件时可自动合并），并移除本条。

- **cross-spawn 命令注入（GHSA-ghv9-86vm-4v8m，critical）**：见下面“已接受风险”中的同一编号。**计划**：2026-12-12（7.1.0 发布满两周）用 `overrides` 把 client 与 agent 沙箱的 `cross-spawn` 固定到 `7.1.0`，单独开 PR，并移除临时豁免。

## 已接受风险（CI 审计豁免）

- CI 中以下三处的审计门由 `server/scripts/ci-audit-high.mjs` 执行（取代裸 `npm audit --audit-level=...`，因为后者无法按编号放行单个公告），以 `--scope` 指明审计位置、`--level` 保持原来的拦截级别：`Server typecheck / test / audit` 的 server 根依赖（`--scope=server`，high）与 agent 沙箱（`--scope=server/sandbox/agent`，high），`Client build / syntax / audit` 的 client（`--scope=client --level=critical`）。该脚本的 `AUDIT_ALLOWLIST` 对**个别公告**给出**带到期日、限定位置**的临时豁免：只放行白名单中、列出本位置、且未到期的公告，其余达到拦截级别的一律使 CI 失败；到期后该项自动失效、恢复拦截。逻辑由 `server/tests/ci/auditHigh.test.ts` 验证。
- 新增豁免须同时满足：确属开发期 / 测试期风险、不进入生产运行时与安装包；只写明具体公告编号（不放行整包或整类）；限定审计位置；带到期日；并在本节登记理由、范围与到期日。**例外**：进入生产或沙箱运行时的依赖，只有在用户逐项确认、且逐个 lockfile 说明运行时是否会走到受影响的代码之后，才能临时豁免，到期日不超过修复版本满两周之日。其他 lockfile 的审计步骤（parse / export / export-desktop / render-mermaid / render-layout 沙箱）不走该豁免，仍是裸 `npm audit --audit-level=high`。
- **当前豁免**：
  - **GHSA-fc5q-39xc-vjpf**（picomatch ReDoS，high），到期日 **2026-12-02**。
    - **范围**：仅经 `vitest` / `vite` 的开发依赖链间接引入（`vitest → vite / @vitest/mocker → tinyglobby → fdir → picomatch`）。`vitest` 是 `server` 的 devDependency；`npm ls picomatch --omit=dev` 为空，server 生产依赖树不含；生产镜像以 `npm ci --omit=dev` 构建、`NODE_ENV=production`，运行时不加载。ReDoS 需要攻击者可控的 glob 模式，测试运行器不对不可信输入暴露该路径。
    - **暂不修复的原因**：截至 2026-11-18，`picomatch` 最新版仍是 `4.0.7`，公告判定 `<=4.0.7` 一律受影响，尚无修复版本；`npm audit fix --force` 只会把 `vite` 从 8.x 破坏性降级到 6.x 且不移除受影响的 `picomatch`，不采用。
    - **到期后**：2026-12-02 起脚本不再放行该编号，CI 恢复失败。届时若 `picomatch` 已发布 `>4.0.7` 的修复版本且满两周（遵守 `save-exact` 与“选发布超过两周的版本”），单独开 PR 升级并移除本条；否则按实际情况延期或处置，须经用户确认。
  - **GHSA-ghv9-86vm-4v8m**（cross-spawn 在 Windows 上启动批处理文件时可被命令注入，critical），到期日 **2026-12-12**，**用户确认的例外**（受影响的是生产与沙箱运行时依赖）。
    - **范围**（2026-12-01 逐个 lockfile 核对）：
      - `client/package-lock.json`：`cross-spawn@7.0.6`，生产依赖 `@earendil-works/pi-coding-agent@0.80.10` 引入（另有开发依赖 `cross-env`、`patch-package`、`electron-builder` 引入同一版本）。Pi 在 Electron Main 进程中加载（`electron/services/pi/piSessionFactory.cjs`），**只在 `process.platform === 'win32'` 时调用 cross-spawn**（`dist/utils/child-process.js`），其他平台用 `node:child_process`。所以 Windows 桌面客户端的运行时会走到受影响的代码；本仓库没有发布客户端安装包的流程（CI 不打包、不发布）。另外，Pi 的 bash 工具本来就按设计在用户本机执行 Agent 给出的命令。豁免范围：`--scope=client`。
      - `server/sandbox/agent/package-lock.json`：`cross-spawn@7.0.6`，由同一个 Pi 运行时引入，进入 agent 沙箱镜像。沙箱是 Linux（gVisor），Pi 不调用 cross-spawn，**运行时不会走到受影响的代码**。豁免范围：`--scope=server/sandbox/agent`。
      - `server/package-lock.json` 与其他沙箱（parse、export、export/desktop、render-mermaid、render-layout）的 lockfile：不含 cross-spawn，不豁免。
    - **暂不修复的原因**：修复版 `cross-spawn` 7.1.0 于 2026-11-28 发布（7.1.1、7.1.2、8.0.0 在之后几小时内接连发布），未满“发布超过两周”。
    - **到期后**：2026-12-12 起脚本不再放行该编号，CI 恢复失败。届时在 client 与 agent 沙箱的 `package.json` 中用 `overrides` 把 `cross-spawn` 精确固定到 `7.1.0`（遵守 `save-exact`），重新生成两份 lockfile，单独开 PR，并移除本条与白名单项。
