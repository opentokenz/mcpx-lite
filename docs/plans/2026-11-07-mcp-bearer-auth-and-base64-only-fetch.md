# /mcp Bearer 鉴权与 base64-only 文件交付

> 后续调整（2026-11-07）：按用户要求移除 `auth --rotate`（AC-8 作废），新增 `--no-auth` 显式跳过鉴权；其余决策与验收不变。

## Goal

在 `POST /mcp` 上增加 MCP 规范风格的静态 Bearer 鉴权，并移除 `GET /files/:token` 下载链接机制，让 `fetch` 只以内联 base64 交付文件。

鉴权是 opt-in：配置了 token 就强制校验，未配置时保持现有行为（回环无鉴权）。这解决 README 当前承认的缺口——绑定非回环地址时任何能访问端口的客户端都能读写本机文件。

## Context

现状（已核对代码）：

- 单端口两个入口：`POST /mcp`（MCP Streamable HTTP）与 `GET /files/:token`（`fetch` 签发的 5 分钟一次性链接），其余 404，见 `src/index.ts:createHttpServer`。
- `/mcp` 与 `/files` 都没有鉴权；仅回环绑定时启用 Host / Origin 校验（防 DNS rebinding）。
- 绑定非回环地址时只记录一条警告。
- `fetch` 有 `delivery: 'link' | 'base64'`，link 为默认值，base64 上限 1 MiB，见 `src/tools/fetch.ts`。
- 已有可复用的令牌实现：`src/runtime-control.ts` 使用 `randomBytes(32)` + `timingSafeEqual` + 0600 状态文件。

官方依据（MCP Authorization, 2026-07-28）：HTTP transport 的授权基于 OAuth 2.1，客户端**每个请求**都必须用 `Authorization: Bearer <token>` 传递凭证，**禁止**把 token 放进 query string，令牌无效必须返回 `401`。静态 token 没有授权服务器，因此本计划只实现上述可观察行为，不提供 RFC 9728 Protected Resource Metadata 与 OAuth 发现（用户已确认接受该取舍）。

## Decisions

### 鉴权

- **机制**：静态 Bearer token，只接受 `Authorization` 请求头，不接受 query 参数、Cookie 或其他自定义头。
- **来源与优先级**：`MCPX_LITE_AUTH_TOKEN` > `~/.mcpx-lite/auth.json`（`{"token":"..."}`，权限 0600）。
- **空值语义**：环境变量为空或只有空白时视为未配置；`auth.json` 存在但内容非法（非 JSON、缺 `token`、token 格式不合法）时**启动失败**，不静默降级为无鉴权。
- **生效范围**：只保护 `/mcp`；`/files` 被整体删除，其余路径继续 404。
- **生效条件**：配置了 token → 所有 `/mcp` 请求必须校验；未配置 → 不鉴权（回环与非回环一致）。
- **启动快照**：token 在启动时读取一次并缓存在内存；`auth --rotate` 后需重启服务才生效。
- **失败响应**：`401` + `WWW-Authenticate: Bearer realm="mcpx-lite"` + `{"error":"unauthorized"}`，请求不进入 MCP handler。
- **比较方式**：对双方 token 取 SHA-256 后 `timingSafeEqual`，避免长度与时序泄露。
- **日志**：任何级别都不输出 token；只记录 `enabled`、`source`、`401` 计数类字段。
- **不做**：OAuth 2.1 授权服务器、PRM 元数据、动态客户端注册、scope、令牌过期与刷新。

### 文件交付

- 删除 `/files/:token` 路由、`TokenStore`、`DownloadRecord`、`FILES_PREFIX`、`DEFAULT_TTL_MS`、`resolveFetchOrigin`、`isWildcardHost`。
- `fetch` 移除 `delivery` 参数，一律返回 embedded resource（base64）+ JSON 摘要（`name / mimeType / size / path / encoding / sha256`）。
- **不设大小上限**（用户决定）；大文件会把整个文件读入内存并显著增大响应体，README 必须提示该风险。
- 保留 workspace 边界审批；审批 token 的 `argsHash` 从 `[path, delivery]` 改为 `[path]`。

### CLI

- 新增 `mcpx-lite auth`：打印 token 来源与 token；未配置时提示如何生成。
- 新增 `mcpx-lite auth --rotate`：生成新 token 写入 `~/.mcpx-lite/auth.json`（0600），打印路径与 token，并提示「运行中的服务需重启后生效」。
- token 格式：`mcp_` + `randomBytes(32).toString('base64url')`。
- `--rotate` 只能与 `auth` 组合；`auth` 与 `--daemon` / `--stop` / `--port` 等运行参数组合时报错。

## 验收

| 编号 | 场景 | 期望 |
| --- | --- | --- |
| AC-1 | 已配置 token，`POST /mcp` 无 `Authorization` | `401`，带 `WWW-Authenticate: Bearer`，MCP handler 未被调用 |
| AC-2 | 已配置 token，`Authorization: Bearer <错 token>` | `401` |
| AC-3 | 已配置 token，`Authorization: Bearer <正确 token>` | 正常 JSON-RPC 响应 |
| AC-4 | `?access_token=<正确 token>`，无 Authorization 头 | `401`（query 中的 token 不被接受） |
| AC-5 | 未配置 token | `/mcp` 行为与改动前一致，无 401 |
| AC-6 | 绑定非回环地址且未配置 token | 正常启动，仍打印现有警告 |
| AC-7 | `auth.json` 内容损坏 | 启动失败，错误信息点明文件路径与原因 |
| AC-8 | `mcpx-lite auth --rotate` | 文件权限 0600、内容为新 token；再次 `auth` 读到新值 |
| AC-9 | `fetch` 调用 | 返回 embedded resource + 摘要；响应中不再出现 `resource_link` 或 `/files` |
| AC-10 | `fetch` 传旧参数 `delivery` | schema 校验失败（未知参数） |
| AC-11 | `fetch` 读取 > 1 MiB 文件 | 成功内联（无上限） |
| AC-12 | workspace 外文件 `fetch` | 仍先返回 `approval_required`，确认后才读取 |

验证命令：`pnpm test`、`pnpm typecheck`。

## 任务

按可独立验证的切片排序。

### T1 鉴权核心 `src/auth.ts`（新增）

- `AUTH_ENV`、`AUTH_FILE`、`generateToken()`、`loadAuthToken({ env, home })`、`writeAuthToken(home)`、`checkBearer(headerValue, token)`。
- `loadAuthToken` 返回 `{ token?: string; source: 'env' | 'file' | 'none' }`；文件读取失败（非 ENOENT）、JSON 非法、token 不合法时抛错。
- `checkBearer` 解析 `Bearer <token>`（scheme 大小写不敏感、恰好两段），SHA-256 + `timingSafeEqual` 比较。
- 最小验证：`test/auth.test.ts` 覆盖来源优先级、0600 权限、损坏文件抛错、header 解析（正确 / 错误 / `bearer` 小写 / 多空格 / 多余段 / 空值）。

### T2 HTTP 入口接线 `src/index.ts`

- `Deps.auth: { token?: string }`，移除 `downloads`。
- `main()` 在 `stopRuntime` 之后 `await loadAuthToken(...)`，传给 `createDeps`；启动日志记录 `{ enabled, source }`。
- `createHttpServer`：`/mcp` 分支前做 Bearer 校验，失败即 401 返回；删除 `filesRoute`、`downloadTtlMs`、`DEFAULT_TTL_MS` 引用。
- 最小验证：`test/transport.test.ts` 或 `test/mcp-http-e2e.test.ts` 覆盖 AC-1 至 AC-5。

### T3 CLI `auth` 子命令 `src/index.ts`

- `CliMode` 增加 `'auth'`；`CliOptions` 增加 `rotate?: true`；`parseCliArgs` 支持 `auth` 与 `auth --rotate`，并拒绝与运行参数组合。
- `main()` 在 `stop` / `logs` 同级处理 `auth`，输出到 stdout。
- 最小验证：`test/cli.test.ts` 覆盖解析与非法组合；`test/auth.test.ts` 覆盖 rotate 写入（AC-8）。

### T4 删除下载链路 `src/files.ts`（由 `src/downloads.ts` 重命名）

- 只保留 `inspectFetchable` 与 `mimeTypeFor`；删除 `TokenStore` 及其余导出。
- 更新 `src/server.ts` 的 `Deps`、`createTools`，以及 `src/index.ts` 的 `createDeps`。
- 最小验证：`test/files.test.ts`（由 `test/downloads.test.ts` 重命名）覆盖存在 / 不存在 / 非普通文件与 MIME 推断。

### T5 `fetch` 改为 base64-only `src/tools/fetch.ts`

- 移除 `delivery`、`MAX_INLINE_BYTES`、link 分支、`resolveFetchOrigin`、`isWildcardHost`。
- 重写 `FETCH_DESCRIPTION`：只支持内联 base64、无大小上限、大文件会增大响应与内存占用。
- `argsHash` 改为 `[args.path]`。
- 最小验证：`test/fetch.test.ts` 与 `test/e2e.test.ts` 覆盖 AC-9 至 AC-12；删除依赖 `/files` 的全链路测试与 forwarded-origin 测试。

### T6 测试装配 `test/harness.ts`

- 移除 `downloads` 字段与 `TokenStore`；`startHttpServer(opts?: { authToken?: string })` 允许注入 token 以测试 401 路径。
- 最小验证：`pnpm test` 全绿。

### T7 文档

- `README.md`：工具表 `fetch` 说明、删除「文件交付」中的链接与 1 MiB 描述、新增「鉴权」小节与 `MCPX_LITE_AUTH_TOKEN` 环境变量、更新非回环警告措辞。
- `docs/decision-memory/DECISIONS.md`：新增 ADR-002（单端口仅 `/mcp`、base64-only 交付、静态 Bearer opt-in 且启动快照），并更新 `next-adr-id`。
- 最小验证：回读文档，确认不存在 `/files`、`delivery`、1 MiB 上限的残留描述。

## 风险与决定

- **无上限 base64**：单次响应可达文件体积的 4/3，且实现会把整个文件读入内存。大文件可能造成内存峰值或客户端卡顿。已按用户决定不加限制，只在工具描述与 README 提示。
- **启动快照**：`auth --rotate` 后旧进程继续接受旧 token，直到重启。CLI 输出明确提示，避免误判轮换已生效。
- **破坏性变更**：`/files` 删除后已签发的链接立即 404；依赖 `delivery: 'link'` 的客户端会收到 schema 错误。需要在 README 标注为不兼容变更。
- **规范不完全一致**：静态 token 无法满足 MCP 规范的 PRM / OAuth 发现要求；本次只保证 Bearer 头、每请求必带、query 不接受、401 挑战这四项。客户端需手工配置请求头。
- **审批 token 失效**：`fetch` 的 `argsHash` 去掉 `delivery`，改动前签发的 fetch 审批 token 不再匹配。
- **OPEN**：无。

## 批准状态

Approval: APPROVED — 2026-11-07 用户指令「开始 不兼容旧参数」授权实施。
