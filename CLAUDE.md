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

- **cross-spawn 命令注入与参数注入（GHSA-ghv9-86vm-4v8m，critical；GHSA-m6qr-m48x-3xhh、GHSA-w3gc-668g-rf8f，high）**：见下面“已接受风险”中的同一编号。前两项在 7.1.0 修复，GHSA-w3gc-668g-rf8f 只在 7.1.1 修复，所以升级目标为 `7.1.1`（2026-11-28T23:09Z 发布）。**计划**：2026-12-13（7.1.1 发布满两周）用 `overrides` 把 client 与 agent 沙箱的 `cross-spawn` 精确固定到 `7.1.1`，单独开 PR，并移除三项临时豁免。
- **dompurify SAFE_FOR_TEMPLATES 绕过（GHSA-hrxw-jjj6-2g2j，high；另有 GHSA-qm7q-q8h9-jg8q，moderate）**：见下面“已接受风险”中的同一编号。两者都在 3.5.0 修复。**计划**：2026-12-06（3.5.0 发布满两周）在 render-mermaid 沙箱与 client 的 `package.json` 中用 `overrides` 把 `dompurify` 精确固定到 `3.5.0`，重新生成两份 lockfile，单独开 PR（涉及沙箱运行时依赖，等用户确认后合并），并移除该临时豁免。
- **tar 多项高危（GHSA-mhqm-9wj8-w7r4、GHSA-7c32-79xj-j3jp 等 node-tar 符号链接逃逸、PAX 头解析与资源耗尽类公告，high）**：仅 `client/package-lock.json`，`tar@7.5.22` 由开发依赖 `electron-builder`（`app-builder-lib`、`@electron/rebuild` → `node-gyp`）引入，只在打包与重建原生模块时使用，不进入应用运行时与安装包；client 的 CI 审计门为 critical 级，不拦截，无需豁免。全部公告在 `tar` 8.0.2 修复（7.x 无修复版），8.0.2 于 2026-11-28 发布，未满两周。**计划**：2026-12-12（8.0.2 发布满两周）在 client 的 `package.json` 中用 `overrides` 把 `tar` 精确固定到 `8.0.2`（或届时发布已满两周、且修复全部公告的更新版本），重新生成 lockfile，单独开 PR，按自动合并规则处理。这是跨主版本覆盖（`app-builder-lib` 与 `node-gyp` 声明 `^7`），须在 PR 中验证 `npm ci`（含 `postinstall` 的 `electron-builder install-app-deps`）与打包流程正常；不兼容时停下并向用户说明。

## 已接受风险（CI 审计豁免）

- CI 中以下四处的审计门由 `server/scripts/ci-audit-high.mjs` 执行（取代裸 `npm audit --audit-level=...`，因为后者无法按编号放行单个公告），以 `--scope` 指明审计位置、`--level` 保持原来的拦截级别：`Server typecheck / test / audit` 的 server 根依赖（`--scope=server`，high）、agent 沙箱（`--scope=server/sandbox/agent`，high）与 render-mermaid 沙箱（`--scope=server/sandbox/render-mermaid`，high），`Client build / syntax / audit` 的 client（`--scope=client --level=critical`）。该脚本的 `AUDIT_ALLOWLIST` 对**个别公告**给出**带到期日、限定位置**的临时豁免：只放行白名单中、列出本位置、且未到期的公告，其余达到拦截级别的一律使 CI 失败；到期后该项自动失效、恢复拦截。逻辑由 `server/tests/ci/auditHigh.test.ts` 验证。
- 新增豁免须同时满足：确属开发期 / 测试期风险、不进入生产运行时与安装包；只写明具体公告编号（不放行整包或整类）；限定审计位置；带到期日；并在本节登记理由、范围与到期日。**例外**：进入生产或沙箱运行时的依赖，只有在用户逐项确认、且逐个 lockfile 说明运行时是否会走到受影响的代码之后，才能临时豁免，到期日不超过修复版本满两周之日。其他 lockfile 的审计步骤（parse / export / export-desktop / render-layout 沙箱）不走该豁免，仍是裸 `npm audit --audit-level=high`。
- **当前豁免**：
  - **GHSA-ghv9-86vm-4v8m**（cross-spawn 在 Windows 上启动批处理文件时可被命令注入，critical），到期日 **2026-12-13**（原为 7.1.0 满两周的 2026-12-12；用户决定与另两项统一到 7.1.1 满两周之日），**用户确认的例外**（受影响的是生产与沙箱运行时依赖）。
    - **范围**（2026-12-01 逐个 lockfile 核对）：
      - `client/package-lock.json`：`cross-spawn@7.0.6`，生产依赖 `@earendil-works/pi-coding-agent@0.80.10` 引入（另有开发依赖 `cross-env`、`patch-package`、`electron-builder` 引入同一版本）。Pi 在 Electron Main 进程中加载（`electron/services/pi/piSessionFactory.cjs`），**只在 `process.platform === 'win32'` 时调用 cross-spawn**（`dist/utils/child-process.js`），其他平台用 `node:child_process`。所以 Windows 桌面客户端的运行时会走到受影响的代码；本仓库没有发布客户端安装包的流程（CI 不打包、不发布）。另外，Pi 的 bash 工具本来就按设计在用户本机执行 Agent 给出的命令。豁免范围：`--scope=client`。
      - `server/sandbox/agent/package-lock.json`：`cross-spawn@7.0.6`，由同一个 Pi 运行时引入，进入 agent 沙箱镜像。沙箱是 Linux（gVisor），Pi 不调用 cross-spawn，**运行时不会走到受影响的代码**。豁免范围：`--scope=server/sandbox/agent`。
      - `server/package-lock.json` 与其他沙箱（parse、export、export/desktop、render-mermaid、render-layout）的 lockfile：不含 cross-spawn，不豁免。
    - **暂不修复的原因**：修复版 `cross-spawn` 7.1.0 于 2026-11-28 发布（7.1.1、7.1.2、8.0.0 在之后几小时内接连发布），未满“发布超过两周”。
    - **到期后**：2026-12-13 起脚本不再放行该编号，CI 恢复失败。届时在 client 与 agent 沙箱的 `package.json` 中用 `overrides` 把 `cross-spawn` 精确固定到 `7.1.1`（遵守 `save-exact`），重新生成两份 lockfile，单独开 PR，并移除本条与白名单项。
  - **GHSA-m6qr-m48x-3xhh**（cross-spawn 7.0.4～7.0.6 在 Windows 上经 `cmd.exe` 执行时，双引号前或参数末尾的反斜杠没有正确加倍，参数可被拆分或吞并，即参数注入；不能执行其他命令；high），到期日 **2026-12-13**（与 GHSA-ghv9-86vm-4v8m 同日升级），**用户确认的例外**（受影响的是沙箱运行时依赖）。
    - **平台**：公告写明只影响 Windows（“Other platforms aren't affected”）；cross-spawn 7.1.0 的发布说明把它与 GHSA-ghv9-86vm-4v8m 一起列为“affect Windows only”并在 7.1.0 修复（6.x 在 6.0.7 修复）。
    - **范围**（2026-12-04 逐个 lockfile 核对）：
      - `server/sandbox/agent/package-lock.json`：`cross-spawn@7.0.6`，由 Pi 运行时引入，进入 agent 沙箱镜像。沙箱是 Linux（gVisor），Pi 只在 `process.platform === 'win32'` 时调用 cross-spawn，**运行时不会走到受影响的代码**。豁免范围：`--scope=server/sandbox/agent`。
      - `client/package-lock.json`：同一个 `cross-spawn@7.0.6`，Windows 桌面客户端的运行时会走到受影响的代码（同上一条）；但 client 的审计门为 critical 级，该公告为 high，不拦截，**不豁免**，随 2026-12-13 的升级一并修复。
      - `server/package-lock.json` 与其他沙箱的 lockfile：不含 cross-spawn，不豁免。
    - **暂不修复的原因**：修复版 7.1.0 于 2026-11-28 发布，未满“发布超过两周”。
    - **到期后**：与 GHSA-ghv9-86vm-4v8m 同一个 PR 升级到 `7.1.1`，并移除本条与白名单项。
  - **GHSA-w3gc-668g-rf8f**（cross-spawn <7.1.1 在 Windows 上，命令不是普通程序名或路径时——含双引号、空格、制表符、逗号、分号或 `=`，以末尾空白结尾，或 `options.env` 的 PATHEXT 使 `cmd.exe` 找到批处理文件——绕过批处理文件检测，参数只按普通程序转义，带不可信参数时可被命令注入；high，CVSS 8.1），到期日 **2026-12-13**（7.1.1 发布满两周，与另两项同日升级），**用户确认的例外**（受影响的是沙箱运行时依赖）。
    - **平台**：公告的影响说明只针对 Windows（“Applications are affected if they run on Windows, ...”）；cross-spawn 7.1.1 的发布说明写明“affects Windows only”。7.1.0 **不**修复，修复版为 7.1.1 与 6.0.8。
    - **范围**（2026-12-05 逐个 lockfile 核对）：
      - `server/sandbox/agent/package-lock.json`：`cross-spawn@7.0.6`，由 Pi 运行时引入，进入 agent 沙箱镜像。沙箱是 Linux（gVisor），Pi 只在 `process.platform === 'win32'` 时调用 cross-spawn，**运行时不会走到受影响的代码**。豁免范围：`--scope=server/sandbox/agent`。
      - `client/package-lock.json`：同一个 `cross-spawn@7.0.6`，Windows 桌面客户端的运行时会走到受影响的代码；但 client 的审计门为 critical 级，该公告为 high，不拦截，**不豁免**，随 2026-12-13 的升级一并修复。
      - `server/package-lock.json` 与其他沙箱的 lockfile：不含 cross-spawn，不豁免。
    - **暂不修复的原因**：修复版 7.1.1 于 2026-11-28T23:09Z 发布，未满“发布超过两周”。
    - **到期后**：与另两项同一个 PR 升级到 `7.1.1`，并移除本条与白名单项。
  - **GHSA-hrxw-jjj6-2g2j**（DOMPurify <3.5.0 在调用方启用 `SAFE_FOR_TEMPLATES` 时，嵌套 `<form>` 使模板表达式在清理结果被重新解析后重组，high），到期日 **2026-12-06**，**用户确认的例外**（受影响的是沙箱运行时依赖）。
    - **触发条件**：只在调用 `DOMPurify.sanitize` 时启用 `SAFE_FOR_TEMPLATES` 选项才会触发。mermaid 11.17.2 调用 DOMPurify 时只传 `FORBID_TAGS` 或 `config.dompurifyConfig`，不启用该选项；render-mermaid 沙箱的页面（`server/sandbox/render-mermaid/page.js`）不设置 `dompurifyConfig`，并把它列入 `SECURE_KEYS`，图表内的 init 指令与 frontmatter 不能修改，所以**运行时不会走到受影响的代码**。
    - **隔离**：render-mermaid 沙箱在 gVisor 中断网运行，`securityLevel: 'strict'`、关闭 HTML 标签，只输出 PNG，不把清理后的 HTML 返回给浏览器。
    - **范围**（2026-12-05 逐个 lockfile 核对）：
      - `server/sandbox/render-mermaid/package-lock.json`：`dompurify@3.4.17`，由 `mermaid@11.17.2` 引入，进入沙箱镜像。豁免范围：`--scope=server/sandbox/render-mermaid`。
      - `client/package-lock.json`：同一个 `dompurify@3.4.17`（mermaid 引入）；client 的审计门为 critical 级，该公告为 high，不拦截，**不豁免**，随 2026-12-06 的升级一并修复。
      - `server/package-lock.json` 与其他沙箱的 lockfile：不含 dompurify，不豁免。
    - **暂不修复的原因**：修复版 3.5.0 于 2026-11-22 发布，未满“发布超过两周”。
    - **到期后**：2026-12-06 起脚本不再放行该编号，render-mermaid 沙箱的审计恢复失败。届时按“已计划的依赖漏洞修复”升级到 `3.5.0`，并移除本条与白名单项。
