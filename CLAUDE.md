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

- **mermaid 预编译文件内置 DOMPurify 的已知缺口（GHSA-hrxw-jjj6-2g2j，high；GHSA-qm7q-q8h9-jg8q，moderate）**：render-mermaid 沙箱镜像（`server/sandbox/render-mermaid/Dockerfile` 只复制 `dist/mermaid.min.js`）与桌面客户端（`electron/services/localImageRenderService.cjs`）实际加载的 mermaid 预编译文件（`dist/mermaid.min.js`）内置 DOMPurify `3.4.12`（mermaid 11.17.2），打包在文件内，不受 `overrides` 影响，`npm audit` 也看不到；`overrides` 只把两份 lockfile 中独立的 `dompurify` 包升级到 `3.5.0`（#159），客户端的 Renderer 不打包 mermaid，独立包目前没有运行时使用者。
  - **可接受的理由**：两项公告都只在调用 `DOMPurify.sanitize` 时启用 `SAFE_FOR_TEMPLATES` 才会触发。mermaid 调用时只传 `FORBID_TAGS` 或 `config.dompurifyConfig`，不启用该选项；render-mermaid 沙箱的页面不设置 `dompurifyConfig` 并把它列入 `SECURE_KEYS`（图表内的指令不能修改），沙箱在 gVisor 中断网运行、只输出 PNG。
  - **自动防线**：`server/tests/ci/bundledDompurify.test.ts`（render-mermaid 沙箱）与 `client/tests/ci/bundledDompurify.test.ts`（客户端）从实际加载的 `mermaid.min.js` 读取内置 DOMPurify 版本（`scripts/bundled-dompurify.mjs`），断言与上面登记的版本一致；版本变化时测试失败，强制更新本条（≥3.5.0 时移除本条）。
  - **计划**：内置 DOMPurify ≥3.5.0 的 mermaid 版本发布满两周后，单独开 PR 把 client 与 render-mermaid 沙箱的 `mermaid` 升级到该版本（两处版本保持一致；跨主版本时验证渲染测试），移除本条与 `dompurify` 的 `overrides`。每周检查一次是否有符合条件的版本（2026-12-06 核对：最新 12.4.1 内置 3.4.17，尚无）。

## 已接受风险（CI 审计豁免）

- CI 中以下六处的审计门由 `server/scripts/ci-audit-high.mjs` 执行（取代裸 `npm audit --audit-level=...`，因为后者无法按编号放行单个公告），以 `--scope` 指明审计位置、`--level` 保持原来的拦截级别：`Server typecheck / test / audit` 的 server 根依赖（`--scope=server`，high）、agent 沙箱（`--scope=server/sandbox/agent`，high）、render-mermaid 沙箱（`--scope=server/sandbox/render-mermaid`，high）、parse 沙箱（`--scope=server/sandbox/parse`，high）与 export-desktop 沙箱（`--scope=server/sandbox/export/desktop`，high；这两处 2026-12-27 起），`Client build / syntax / audit` 的 client（`--scope=client --level=critical`）。该脚本的 `AUDIT_ALLOWLIST` 对**个别公告**给出**带到期日、限定位置**的临时豁免：只放行白名单中、列出本位置、且未到期的公告，其余达到拦截级别的一律使 CI 失败；到期后该项自动失效、恢复拦截。逻辑由 `server/tests/ci/auditHigh.test.ts` 验证。
- 新增豁免须同时满足：确属开发期 / 测试期风险、不进入生产运行时与安装包；只写明具体公告编号（不放行整包或整类）；限定审计位置；带到期日；并在本节登记理由、范围与到期日。**例外**：进入生产或沙箱运行时的依赖，只有在用户逐项确认、且逐个 lockfile 说明运行时是否会走到受影响的代码之后，才能临时豁免，到期日不超过修复版本满两周之日。其他 lockfile 的审计步骤（export / render-layout 沙箱）不走该豁免，仍是裸 `npm audit --audit-level=high`。
- **当前豁免**：cheerio 1.2.0 依赖链的三项 high，用户 2026-12-27 逐项确认的例外（进入沙箱运行时），位置限定 `server/sandbox/parse` 与 `server/sandbox/export/desktop`，**固定到期日 2027-01-23**（到期重新评估，届时视上游情况决定是否替换 cheerio、改写 parse 沙箱的 HTML 白名单清洗）：
  - GHSA-42h4-gpjh-8xhf（domutils `removeSubsets()` 处理深层嵌套或很宽的文档时 CPU 耗尽，CWE-407，CVSS A:H）；
  - GHSA-67qx-9g9r-35qr（domutils `getFeed()` 中嵌套 feed 项使媒体对象成倍增加，CWE-770，A:H；本项目不调用 `getFeed`）；
  - GHSA-wp8c-jm64-5g84（parse5 低代理项配对错误导致未捕获异常，CWE-248，A:H）。
  - **理由**：三项都只影响可用性（C:N/I:N，资源耗尽或异常），不改变解析结果，不能绕过 parse 沙箱的 HTML 白名单清洗；清洗出错时整体失败、不回退到原文；选择器都是代码中的常量（css-what 的 moderate 公告 GHSA-4x64-245j-54h4 需要攻击者控制选择器，不适用，也不在拦截级别）。修复只在 domutils 4.1.x 与 parse5 8.1.1 中，cheerio 最新版 1.2.0 仍依赖 domutils ^3 / parse5 ^7，用 `overrides` 强制换成新版本时选择器调用报错（#181）。两个沙箱都在 gVisor 中断网运行、有时间与内存上限，最坏情况是一次解析或导出任务失败。
  - **逐个 lockfile 的运行时影响**：parse 沙箱用 cheerio 做 HTML 白名单清洗、表格抽取与 HTML 转换（会走到 domutils 的查找与 parse5 的解析，可能触发资源耗尽或异常，任务失败）；export-desktop 沙箱用 cheerio 处理导出的 HTML（同样只可能使导出失败）。桌面客户端的同一依赖链由 client 的 critical 审计门覆盖（不拦截 high），不在豁免中。
  - **跟进**：每周定时检查 cheerio 是否发布兼容 domutils ≥4.1 与 parse5 ≥8.1.1 的版本，发布满两周后单独开 PR 升级并移除本条与这三项豁免。
- 曾经的豁免：曾经的 cross-spawn 三项（GHSA-ghv9-86vm-4v8m、GHSA-m6qr-m48x-3xhh、GHSA-w3gc-668g-rf8f，#142、#156，用户确认的例外）已于 2026-12-12 在 client 与 agent 沙箱用 `overrides` 把 `cross-spawn` 精确固定到 `7.1.1` 修复并移除。
