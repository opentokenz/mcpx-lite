# 项目决策记录

<!-- next-adr-id: 003 -->

## 当前有效约束

- [ADR-001/accepted] Windows 10/11 的 x64 与 ARM64 使用原生 PowerShell 运行时；POSIX 继续使用 Bash。
- [ADR-002/accepted] `/mcp` 使用可选的静态 Bearer token 鉴权；`fetch` 只以 base64 内联交付，不再提供下载链接。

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
