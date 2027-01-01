# 项目决策记录

<!-- next-adr-id: 010 -->

## 当前有效约束

- [ADR-001/accepted] Windows 10/11 的 x64 与 ARM64 使用原生 PowerShell 运行时；POSIX 继续使用 Bash。
- [ADR-002/accepted] `/mcp` 使用可选的静态 Bearer token 鉴权；`fetch` 只以 base64 内联交付，不再提供下载链接。
- [ADR-003/accepted] 执行生命周期与 HTTP 分离；观测默认汇报优先、有界预览、私有 JSONL 和非破坏性归档。
- [ADR-004/accepted] 可选单用户 Better Auth OAuth 模式，保留现有 Bearer 模式；取代 ADR-002 中不提供 OAuth 的约束。
- [ADR-005/accepted] DCR 接受客户端提供的 HTTPS 回调，不再使用管理员回调白名单；取代 ADR-004 的精确回调白名单约束。
- [ADR-006/accepted] DCR 同时支持 `none` 和 `client_secret_post`，两者均强制 PKCE；取代 ADR-004 的仅公开客户端约束。
- [ADR-007/accepted] 本机 `MCPX_LITE_OAUTH_PASSWORD` 可在初始化及 OAuth Runtime 启动时同步 owner 密码；启动同步仅在密码不同时撤销原生登录会话。
- [ADR-008/accepted] 客户端二进制上传使用独立 `upload` 分块工具写入 workspace 文件；workspace 外仅 `begin` 一次审批，暂存与限额见 [二进制上传计划](../plans/2027-01-01-binary-upload.md)。
- [ADR-009/accepted] `mcpx-lite update` 从 GitHub Releases 校验 `SHA256SUMS` 后替换已安装独立二进制；只发布 macOS arm64、Linux x64、Windows x64，不检查 Runtime、不保留备份，详见 [update 计划](../plans/2027-01-01-update-cli.md)。

## 决策记录 (Active ADRs)

### ADR-001 Windows 跨平台运行时

- id: ADR-001
- status: accepted
- decided_at: 2026-09-28
- type: architecture
- scope: Windows 10/11 x64 与 ARM64 的 shell、审批预检、文件/MCP 运行和 exe 分发
- search-terms: Windows compatibility, PowerShell AST, Windows exe

### 决策

Windows 使用系统自带 Windows PowerShell 5.1，macOS/Linux 保留 Bash；Windows 可执行文件用 Bun 编译为 x64 与 ARM64 `.exe`。

### 约束

- PowerShell 风险预检只用 AST 静态解析；解析失败或解析器不可用时拒绝执行，不回退放行。
- Windows 超时终止 shell 进程树；配置、skills 与 session 数据保留在外部磁盘。
- x64/ARM64 的 exe 和 Windows PowerShell AST 行为都需要各自原生环境验收。

### 理由

原生 PowerShell 不要求用户安装 Git Bash；POSIX 默认行为保持不变。确认的方案与验收条件见 [Windows 全面兼容计划](../plans/2026-09-28-windows-compatibility.md)。

### ADR-002 /mcp 静态 Bearer 鉴权与 base64-only 文件交付

- id: ADR-002
- status: accepted
- decided_at: 2026-11-07
- type: security / api
- scope: `POST /mcp` 鉴权、`fetch` 交付方式、`/files` 下载入口
- search-terms: bearer token, MCP authorization, base64, download links

### 决策

`/mcp` 使用静态 Bearer token 鉴权（opt-in），token 来自 `MCPX_LITE_AUTH_TOKEN` 或 `~/.mcpx-lite/auth.json`，启动时读取一次；可用 `--no-auth` 显式跳过鉴权；删除 `/files/:token` 下载入口，`fetch` 只以 base64 内联交付，不设大小上限。

### 约束

- 只接受 `Authorization: Bearer <token>`，不接受 query string 凭证；未通过返回 401 + `WWW-Authenticate: Bearer`。
- 未配置 token 时不鉴权；绑定非回环地址只打印警告，不阻止启动。
- `auth.json` 内容非法时拒绝启动；`--no-auth` 可显式跳过鉴权（即使已配置 token）。
- 不实现 OAuth 2.1 授权服务器、Protected Resource Metadata、动态客户端注册与 scope。
- 日志与工具描述不得输出 token。
- workspace 外 `fetch` 仍需审批；审批绑定只包含 `path`。

### 理由

单机单用户场景下静态 token 的实现与运维成本最低，同时满足 MCP 授权规范中可观察的 Bearer 头与 401 挑战要求。删除下载链接消除了能力型 URL 的泄露面，也让文件交付只剩一条可审计路径。


### ADR-003 可恢复执行与可观测性

- id: ADR-003
- status: accepted
- decided_at: 2026-11-24
- type: architecture / ux / privacy
- scope: ShellJobs, report, logs, operation ledger
- search-terms: operationId, deduplication, observation, transcript, recovery

托管 Shell 采用调用方预先生成的 operationId 和本地私有结果元数据，不从未知状态自动重放；短等待与执行 deadline 分离。汇报主叙事、默认单行成功摘要，按需查询详情、统计及结构化事件。JSONL 为权威观测数据，历史分段保留，不自动删除；已知凭证遮蔽、有界输出、保留报告完整性。真实短工具基准不支持增加复杂异步队列的必要性，暂保留同步追加。观测关闭不影响操作恢复所需最小元数据。权限、保留周期及 Windows 验收边界见 [产品化整改计划](../plans/2026-11-24-product-maturity.md)。


### ADR-004 可选内嵌 OAuth 2.1

- id: ADR-004
- status: accepted
- decided_at: 2026-11-24
- scope: OAuth identity, resource authorization, public reverse proxy
- supersedes: ADR-002 的“不实现 OAuth 2.1 授权服务器”约束（静态 Bearer 与 fetch 约束仍有效）

使用 Better Auth / MCP plugin / OAuth provider 1.7.27（锁定版本）、node:sqlite、SDK 的签名验证及 PKCE，不自造 OAuth 协议。首版仅允许单设备 owner，由本机交互终端初始化；精确回调白名单、DCR 公共客户端、登录及授权 UI、拒绝公开用户注册/管理端点、全权限 mcp:execute scope、短期 access token 和刷新 Token。CLI 禁用客户端时每次资源授权重新检查 disabled 状态；原工具操作审批独立，不因 OAuth 自动取消审批。OAuth home 不允许退回无鉴权启动。SDK 身份认证与本机权限不构成沙箱。CIMD 的 Bun 网络安全边界及实际 ChatGPT 公网验收暂不宣称完成。生产默认建议独立 home/port。

### ADR-005 不预设 OAuth 客户端回调白名单

- id: ADR-005
- status: accepted
- decided_at: 2026-12-18
- scope: OAuth 动态客户端注册回调
- supersedes: ADR-004 的精确回调白名单约束

经用户确认，DCR 接受客户端提交的一个或多个 HTTPS 回调，不预设管理员白名单；SDK 仍将授权请求绑定至注册客户端的回调，并保留 PKCE、单 owner 登录与明确授权。任何人都可能注册自己的客户端并诱导管理员授权，授权页必须展示真实回调并提示整机能力。保留旧配置字段和命令仅为兼容，不再用来限制回调。实际 Gemini 与 ChatGPT 公网兼容性仍需验证。

### ADR-006 支持机密客户端动态注册

- id: ADR-006
- status: accepted
- decided_at: 2026-12-18
- scope: OAuth 动态注册客户端认证方式
- supersedes: ADR-004 的仅公开客户端约束

Gemini 实际使用 `client_secret_post`；经用户确认，DCR 除 `none` 外支持该方式，密钥由 Better Auth SDK 生成、哈希存储并校验，不写入诊断日志。两种客户端均强制 PKCE S256，保留单 owner 登录、明确授权、客户端禁用及 HTTPS 回调校验。元数据只公布这两种认证方式；实际 Gemini 和 ChatGPT 公网授权仍需验证。

### ADR-007 OAuth 密码环境变量启动同步

- id: ADR-007
- status: accepted
- decided_at: 2026-12-18
- scope: 本机 OAuth owner 密码初始化与启动同步

经用户确认，`MCPX_LITE_OAUTH_PASSWORD`（8–128 字符）在首次 `oauth init` 时作为可选 owner 密码；在 OAuth Runtime 启动时若设置，则通过 Better Auth SDK 校验当前密码，只有密码不同才更新哈希并撤销旧浏览器会话，密码相同时保留现有登录。同步在开始监听前完成，失败则不启动；不主动删除 OAuth 客户端，绑定会话的刷新令牌可能失效，带 `offline_access` 的刷新令牌通常保留。密码不回显，初始化或启动进程读取后从 `process.env` 卸载环境变量，并显式从 Shell/PowerShell 子进程环境过滤；由于 Bun 可能保留 exec 时的原始环境给同用户系统工具观察，文档明确不把它当作完全隐藏。仍提示管理员保护 shell 环境和日志。该能力只适用于本地 owner，不新增远程密码重置或公开管理端点。

### ADR-008 客户端二进制分块上传

- id: ADR-008
- status: accepted
- decided_at: 2027-01-01
- type: api / files / security
- scope: `upload` 工具、上传暂存、审批与限额
- search-terms: upload, binary, base64, chunk, staging, approval

### 决策

新增独立 MCP 工具 `upload`（`begin` / `chunk` / `finish` / `abort`），由客户端程序分块提交 base64 二进制，写入 session workspace 文件；`write` / `fetch` 契约不变，不增加 HTTP 上传端点或新依赖。详细契约与验收见 [二进制上传计划](../plans/2027-01-01-binary-upload.md)。

### 约束

- 单块解码后 1 MiB、单文件 256 MiB、最多 16 个活跃上传、活跃声明总量最多 1 GiB；空闲 30 分钟或自 `begin` 起 2 小时过期。
- 暂存文件在 `<home>/uploads/<uploadId>.part`（目录 0700、文件 0600），状态仅保存在内存；启动成功注册 Runtime 后与正常关闭时清空暂存，session close 清理该会话上传。
- 过期清理只在 upload 动作、session close、启动和正常关闭触发，不新增后台定时器。
- workspace 外或无法解析的真实路径只在 `begin` 要求一次审批（绑定 `path` 与 `size`）；`finish` 重新校验真实路径一致，失败 fail closed；校验通过后通过目标目录临时文件加原子改名提交。
- `chunk` 的偏移、严格 base64 与幂等重试规则、`finish` 的 `size`/可选 `sha256` 校验及完成记录缓存按计划执行；载荷不进入日志、观测或 history。
- 不宣称跨 Runtime 重启续传；`finish` 复制期间崩溃可能遗留单个目标目录 `.tmp`。

### 理由

单次 MCP 工具调用受 4 MiB 请求体限制，且 `write` 只接受 UTF-8 文本；既有审批、路径解析和原子写机制可复用，分块 MCP 工具在保持单端口 `/mcp` 约束下覆盖几十 MB 文件，并用配额与清理钩子限制暂存残留。

### ADR-009 自更新命令与三平台 GitHub Releases

- id: ADR-009
- status: accepted
- decided_at: 2027-01-01
- type: cli / release / security
- scope: `update` CLI 命令、GitHub Release workflow、三平台产物
- search-terms: update, self-update, GitHub Releases, SHA256SUMS, release workflow

### 决策

新增 `mcpx-lite update`：查询公开仓库 `opentokenz/mcpx-lite` 的 latest GitHub Release，从 `SHA256SUMS` 校验后原子替换已安装的独立二进制。新增 `.github/workflows/release.yml`，仅在推送与 `package.json` 版本一致的 `vX.Y.Z` tag 时构建并发布 macOS arm64、Linux x64、Windows x64 三个平台产物与 `SHA256SUMS`；详细设计与验收见 [update 计划](../plans/2027-01-01-update-cli.md)。

### 约束

- `update` 只支持上述三个平台/架构，其它平台在请求前报不支持；源码方式运行拒绝该命令。
- 不检查、停止或重启 Runtime，不修改 home、session、日志、OAuth 或 prompts；运行中的旧进程继续使用旧版本直到手动重启。
- 不保留备份、不提供 rollback；不提供 `--check` / `--force` / 指定版本。
- 仅校验 `SHA256SUMS`（与资产同源），不引入签名密钥；下载失败或校验不匹配时保持原文件不变并清理临时文件。
- POSIX 使用临时文件 + 原子 rename；Windows 使用旧 exe 改名后再替换，文件锁错误明确提示并保留原文件；原生 Windows 行为需在 Windows 环境验证。
- Release workflow 不构建其它平台；不新增项目依赖或用户环境变量。

### 理由

现有安装方式是源码构建，已安装独立二进制缺少自更新路径；公开 GitHub Releases 提供现成分发与校验载体。限定三平台减少发布与验收面，不检查 Runtime 与不保留备份符合用户明确选择。
