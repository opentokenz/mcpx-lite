# 客户端二进制上传（upload 工具）

> 状态：已按计划完成实现与本机验证（2027-01-01）；验证范围与已知限制见文末「实施记录」。

## Goal

在不改变现有 `write` / `fetch` 契约的前提下，为 mcpx-lite 增加客户端 → 主机的二进制上传能力：新增 MCP 工具 `upload`，面向客户端程序分块发送几十 MB 文件，落到 session workspace（workspace 外沿用一次性审批），具备完整性校验、原子落盘、严格清理和有界资源占用。

## Context

已核对当前代码（2027-01-01）：

- `fetch`（`src/tools/fetch.ts`）已把本机普通文件以内联 base64 embedded resource + 摘要交付给客户端，无大小上限；本次不修改。
- `write`（`src/tools/write.ts`）只接受 UTF-8 `content: string`，整文件原子覆盖，无法直接上传二进制。
- `src/index.ts` 通过 `toNodeHandler(handler)` 接入 MCP，`@modelcontextprotocol/node` 默认 `maxRequestBodySize = 4 MiB`；单次工具调用里放 base64，原始文件实际上限约 3 MiB，因此几十 MB 文件必须分块。
- 路径解析与真实路径检查在 `src/session.ts` / `src/paths.ts`（`resolvePath`、`realpathDeep`、`writeFileAtomic`）；workspace 边界审批由 `src/approval.ts` 的 `enforceWorkspaceBoundary` / `enforceApproval` 提供，审批 token 绑定 session / tool / `argsHash`。
- Runtime 数据目录为 `config.home`（普通模式默认 `~/.mcpx-lite`，OAuth 模式 `~/.mcpx-lite-oauth`，可由 `MCPX_LITE_HOME` 覆盖）；已有 `<home>/shell-operations` 先例。`src/runtime-control.ts` 的 `runtime.json` 注册保证同一 home 只有一个存活 Runtime；`prepareRuntimeStart` 在启动前检查占用，`startRuntimeControl` 写入注册。
- session close 已在 `src/tools/session.ts` 调用 `approvals.clearSession` 等清理钩子；`src/index.ts` 的 `createShutdownHandler` 负责关闭清理。
- 工具描述来源为 `prompts.json` + `src/prompts.ts` 的 `TOOL_NAMES`；`test/prompts.test.ts` 断言工具名集合与 prompts 键同步。日志/观测经过 `src/log-privacy.ts` 字段白名单与脱敏；history 只记摘要。

已确认的设计范围（2027-01-01 用户确认）：

- 只补客户端 → 主机上传，不增强 `fetch`。
- 典型来源是客户端程序分块发送的几十 MB 文件。
- 文件写入 session workspace；workspace 外或无法解析的真实路径沿用现有一次性审批。
- 采用全局暂存配额、绝对最长寿命、启动清空孤儿暂存文件；不新增后台定时清理。
- 不加新依赖、不加新环境变量、不新增 HTTP 路由。

## Scope

### In

- 新增 MCP 工具 `upload`（begin / chunk / finish / abort）。
- 新增上传状态与暂存文件管理（内存状态 + `<home>/uploads`）。
- workspace 外一次性审批、路径变化 fail closed、完整性校验与原子落盘。
- 全局暂存配额、绝对寿命、并发上限、清理钩子与日志脱敏。
- `prompts.json`、`README.md`、工具 schema 描述、测试同步。

### Out

- 不修改 `write` / `fetch` 的 schema 与行为，也不为 `write` 增加 base64 参数。
- 不实现主机 → 客户端分片/流式下载。
- 不提供 HTTP 上传入口或一次性令牌链接，保持单端口仅 `/mcp`。
- 不实现跨 Runtime 重启的断点续传；不持久化上传状态。
- 不实现客户端 → 主机目录/压缩包语义、断点去重或加密传输。
- 不新增定时清理器、不改变 `toNodeHandler` 的 4 MiB 请求体上限。

## Decisions

### 工具契约

新增独立工具 `upload`，采用 action 状态机（与 `shell` / `session` 的 action 风格一致）：

```ts
uploadSchema = z.object({
  sessionId: z.string().min(1),
  action: z.enum(['begin', 'chunk', 'finish', 'abort']),
  uploadId: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  size: z.number().int().min(0).optional(),
  offset: z.number().int().min(0).optional(),
  chunkBase64: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  ...APPROVAL_INPUT_FIELDS,
}).strict()
```

| action | 必填参数 | 可选参数 | 返回 |
| --- | --- | --- | --- |
| `begin` | `sessionId`、`path`、`size` | 审批字段 | `uploadId`、`path`、`size`、`receivedBytes: 0`、`maxChunkBytes`、`expiresAt` |
| `chunk` | `sessionId`、`uploadId`、`offset`、`chunkBase64` | — | `uploadId`、`offset`、`chunkBytes`、`receivedBytes`、`size` |
| `finish` | `sessionId`、`uploadId` | `sha256` | `path`、`bytes`、`created`、`sha256` |
| `abort` | `sessionId`、`uploadId` | — | `uploadId`、`aborted: true`、`removedBytes` |

- 各 action 只接受对应字段；无关字段明确报错（不使用 strict 静默忽略之外的宽松解析）。
- `size` 是原始字节总数，`begin` 必填（用于审批展示、配额预留与完成校验）；`0` 允许，空文件 `begin` 后直接 `finish`。
- `chunkBase64` 使用严格标准 base64：拒绝空白、非法字符、错误长度与填充；解码后长度必须大于 0。
- `offset` 是解码后的原始字节偏移，客户端按 `begin` 返回的 `maxChunkBytes` 切块，不硬编码。
- 路径语义与 `write` 一致：相对路径基于 `session.workspace`，绝对路径按原样使用，`..` 允许；目标已存在且是目录时在 `begin` 拒绝；缺失父目录只在 `finish` 提交时创建。

### 限额与清理

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `MAX_CHUNK_BYTES` | 1 MiB | 单个 `chunk` 解码后上限；base64 约 1.37 MiB，安全低于 4 MiB 请求体 |
| `MAX_UPLOAD_BYTES` | 256 MiB | 单文件 `size` 上限 |
| `MAX_ACTIVE_UPLOADS` | 16 | 同时 `uploading` 的上传数量上限 |
| `MAX_TOTAL_ACTIVE_BYTES` | 1 GiB | 全局暂存配额，按活跃上传声明的 `size` 之和计算 |
| `UPLOAD_IDLE_TTL` | 30 分钟 | 距最后一次成功动作的空闲过期时间 |
| `UPLOAD_ABSOLUTE_TTL` | 2 小时 | 从 `begin` 起的绝对最长寿命，不能靠持续发块续期 |
| 完成记录保留 | 30 分钟 | 仅内存保存最终结果用于 `finish` 幂等重试，不保留文件 |

- `begin` 先执行无副作用预检（参数、路径、活跃数量、全局配额），再按需发起审批；审批确认重试时重新执行这些检查。
- 超配额、超并发或 `size > 256 MiB` 的 `begin` 直接拒绝，不创建临时文件、不发起审批、不占用额度。
- `chunk` 导致总量超过声明大小或单块超限时报错，不推进 `receivedBytes`，不产生额外字节；写盘失败时把暂存文件截断回 `receivedBytes`。
- 过期检查在每次 `upload` 动作开始时触发，同时覆盖空闲 TTL 与绝对寿命；过期记录删除暂存文件并释放配额，之后该 `uploadId` 返回未找到/已过期错误。
- **不新增后台定时器**：过期清理只由下一次 `upload` 调用、session close、启动和正常关闭触发。客户端放弃且后续无上传调用时，暂存文件与额度可能保留到上述事件之一；磁盘总量仍受 1 GiB 配额约束。
- 正常关闭（SIGTERM/SIGINT、CLI 空闲停止）以及启动成功后清空 `<home>/uploads/` 下的暂存文件；启动失败（已有 Runtime 占用 home）时不得触碰该目录。
- session close 清理该会话的未完成上传（在 `src/tools/session.ts` 的 `close` 分支接入 `uploads.clearSession`）；不影响其他会话的上传或已提交文件。
- 不单独新增文件数量限制，目录内文件数由活跃上传上限自然约束。

### 状态与临时文件

- 暂存目录 `<home>/uploads/`（权限 0700），暂存文件 `<home>/uploads/<uploadId>.part`（权限 0600）；`uploadId` 为服务端生成的 `upl_` + 随机串。
- 上传状态仅保存在内存，记录：`uploadId`、`sessionId`、`workspace`、解析后的最终目标路径、`declaredSize`、`receivedBytes`、暂存路径、创建/最后活动时间、状态（`uploading` / `completed`）与完成结果。
- `begin` 成功后才创建暂存文件；`finish` 成功后删除暂存文件并释放配额，`completed` 记录仅保留结果用于幂等重试。
- `finish` 不使用 workspace 内的长期 `.part`：先在目标目录创建短生命周期临时文件，流式复制暂存内容，再 `rename` 原子替换目标；任何失败路径删除目标目录临时文件并保持目标文件不变。
- Runtime 重启后内存状态丢失，全部未完成 `uploadId` 失效；启动清理只删除 `<home>/uploads/` 下的孤儿暂存文件，不触碰 workspace 中已提交文件。
- 若进程恰好在 `finish` 复制期间崩溃，可能在目标目录留下单个 `<target>.<random>.tmp`（与现有 `writeFileAtomic` 同类窗口）；不做跨 workspace 扫描，作为已知限制写入文档。

### 审批

- 仅在 `begin` 触发审批：解析 `resolvePath(session.workspace, path)` 并经 `realpathDeep` 得到真实目标；真实目标不在 workspace 内或无法解析时调用 `enforceWorkspaceBoundary`，审批卡片展示目标路径与 `size`。
- 审批 token 的 `argsHash` 绑定 `[path, size]`；确认前不创建暂存文件、不创建目标目录、不写目标文件、不占用上传额度。
- 确认后 `chunk` / `finish` / `abort` 不再触发审批，避免逐块确认；修改 `path` 或 `size` 后必须重新审批。
- `finish` 时重新校验目标的真实解析结果与 `begin` 记录一致；不一致（例如期间符号链接被替换）则 fail closed，不写入并返回错误，由 `abort` 或过期清理收尾。

### 完整性与幂等

- `chunk` 顺序要求 `offset === receivedBytes`；若 `offset < receivedBytes` 且整个范围已接收，则回读比对：字节一致返回成功（响应丢失后的安全重试），不一致报错；部分重叠或偏移超前报错并返回期望偏移。
- `finish` 要求 `receivedBytes === declaredSize`；若提供 `sha256` 则流式计算全文校验值并比对，不匹配时报错且不覆盖目标文件（暂存保留供排查或 `abort`）。
- `finish` 成功后返回 `{ path, bytes, created, sha256 }`；保留期内重复 `finish` 返回缓存结果，不重复写入或重新校验；`chunk` 对 `completed` 上传报错，`abort` 对 `completed` 上传返回已完成的明确错误。
- 多个上传并发写同一最终路径时允许，按 `finish` 顺序原子覆盖（last-writer-wins）。

### 观测与隐私

- `chunkBase64` 正文、解码内容与临时文件内容不得出现在日志、观测卡片、history、错误文本中；“参数错误”只报告字段名与原因，不回显载荷。
- `describeCall` 仅暴露 `action`、`uploadId`、`path`、`bytes`/`offset`/`receivedBytes` 等元数据；如需在观测卡片显示新字段，按 `src/log-privacy.ts` 的 `SAFE_FIELDS` 白名单逐项加入。
- history 每次工具调用记录一条摘要（目标路径、结果、字节数等），不保存载荷；不额外合并多块调用。
- `src/prompts.ts` 的 `TOOL_NAMES` 与 `prompts.json` 增加 `upload` 描述；描述中说明分块、`maxChunkBytes`、sha256、workspace 外审批、上限与不支持跨重启续传。
- `mcp_tool` 返回保持不变；`fetch`/`write` 文档与 schema 不发生破坏性变更。

## 验收

| 编号 | 场景 | 期望 |
| --- | --- | --- |
| AC-1 | 工具列表 | `upload` 出现在 tools/list；`write` / `fetch` schema 与行为不变 |
| AC-2 | 正常上传 | `begin` → 多块 `chunk` → `finish` 后目标字节与源一致；覆盖 NUL、非 UTF-8、0 字节、已有文件覆盖、缺失父目录、空格路径；返回 `bytes` / `created` / `sha256` 正确 |
| AC-3 | `begin` 校验 | 缺少必填参数、无关字段、`size` 非法或 > 256 MiB、目标为目录均报错；不产生任何文件与额度占用 |
| AC-4 | 块校验 | 非法 base64、空块、解码后 > 1 MiB、`offset` 不连续/越界、超过声明大小均报错且不推进状态；错误中偏移类信息给出期望值 |
| AC-5 | 块重试 | 重复提交相同 offset 与相同内容返回成功且不加倍写入；相同/部分重叠 offset 的不同内容报错 |
| AC-6 | `finish` 校验 | `receivedBytes !== size` 或不匹配的 `sha256` 报错，目标文件不存在/保持原样；暂存保留，可 `abort` 或修正后重试 |
| AC-7 | 原子落盘与幂等 | 成功 `finish` 后目标出现、暂存 `.part` 删除、目标目录无 `.tmp` 残留、额度释放；保留期内重复 `finish` 返回相同结果且不重写目标 |
| AC-8 | 审批 | workspace 内 `begin` 无审批；workspace 外或无法解析路径 `begin` 返回 `approval_required`，确认前无暂存文件/目标目录/额度占用；取消无副作用；确认后其余动作不再审批；修改 `path`/`size` 使旧 token 失效 |
| AC-9 | 路径变化 | `begin` 后目标真实路径被替换时 `finish` fail closed，不写入目标 |
| AC-10 | 全局配额 | 活跃声明总量 > 1 GiB 的 `begin` 被拒绝；`finish`/`abort`/过期释放后可以再次 `begin` |
| AC-11 | 并发上限 | 16 个活跃上传后新 `begin` 被拒绝；完成后释放数量名额 |
| AC-12 | 寿命与过期 | 空闲 30 分钟或从 `begin` 起 2 小时后，即使持续收到块，下一次 `chunk`/`finish` 返回过期错误并清理暂存与额度 |
| AC-13 | 清理触发 | 过期清理只由 upload 调用、session close、启动、正常关闭触发；不依赖后台定时器 |
| AC-14 | session close | 关闭会话清理该会话全部未完成上传，不影响其他会话上传或已提交文件 |
| AC-15 | 启动/关闭清理 | 成功注册 Runtime 后删除 `<home>/uploads/*.part`；因已有 Runtime 导致启动失败时不触碰该目录；正常关闭清空未完成上传 |
| AC-16 | 私有权限 | `<home>/uploads` 为 0700，`.part` 为 0600；位置跟随当前 profile 的 `config.home` |
| AC-17 | 隐私 | 日志、观测、history、错误文本不包含 `chunkBase64` 正文或文件内容；prompts/README/schema 描述同步，prompts 同步测试通过 |
| AC-18 | 真实 HTTP | 通过真实 HTTP 传输 1 MiB 块的 base64 工具调用成功，不触发 4 MiB 请求体限制（413） |
| AC-19 | 工程门禁 | `pnpm typecheck`、`pnpm test`、`git diff --check` 通过；macOS arm64 候选二进制构建与打包测试通过；未替换运行中的 Runtime |

## 任务

按可独立验证的切片排序；每步先写失败测试再实现（RED → GREEN）。

### T1 上传核心 `src/uploads.ts`（新增）

- 实现上传状态机与文件操作：`begin` 记录与暂存文件创建、`chunk` 严格 base64 解码/顺序校验/幂等回读/截断回退、`finish` 流式 sha256 + 目标目录临时复制 + 原子改名、`abort`、`sweepExpired`、`clearSession`、`clearAll`、启动孤儿清理、配额与并发计数、完成结果缓存。
- 注入可替换的时钟（便于测试 TTL）；路径解析复用 `src/session.ts` 与 `src/paths.ts` 的 `realpathDeep`；不整文件读入内存（分块写、流式 hash/复制）。
- 最小验证：`test/uploads.test.ts` 使用隔离临时 home 与 workspace 覆盖 AC-2/AC-4/AC-5/AC-6/AC-7/AC-10/AC-11/AC-12/AC-16（含配额、TTL、完成幂等与失败后截断）。

### T2 `upload` 工具与装配 `src/tools/upload.ts`（新增）

- 定义 schema 与 `createUploadTool({ approvals, uploads })`：action 分发、字段校验、`describeCall`（不含载荷）、错误收敛为 `ToolError`。
- `begin` 接入 workspace 边界审批：先无副作用预检（路径/目录/配额/并发），再 `enforceWorkspaceBoundary`，`argsHash = hashArgs([args.path, args.size])`，审批重试重新预检；`finish` 校验真实路径与 `begin` 一致。
- 在 `src/server.ts` 的 `Deps` / `createTools` 接入 `upload` 与 `uploads`；`src/index.ts` 的 `createDeps` 创建 upload 管理器，成功注册 Runtime 后执行启动孤儿清理，`createShutdownHandler` 接入正常关闭清理；`src/tools/session.ts` 的 `close` 调用 `uploads.clearSession`；`test/harness.ts` 同步装配。
- 最小验证：`test/upload.test.ts` schema 单测 + harness 进程内流程覆盖 AC-1/AC-3/AC-7/AC-8/AC-9/AC-14/AC-15。

### T3 观测、隐私与提示词同步

- `src/prompts.ts` 的 `TOOL_NAMES` 增加 `upload`；`prompts.json` 增加工具描述（英文，风格与现有条目一致）。
- `src/log-privacy.ts` 按需把 `uploadId` / `offset` / `receivedBytes` / `chunkBytes` 等元数据加入 `SAFE_FIELDS`（不加入任何载荷字段）；核对 history/observation 不泄漏 `chunkBase64`。
- 最小验证：`test/prompts.test.ts`、`test/log.test.ts` / `test/observation.test.ts` / `test/upload.test.ts` 中的隐私断言覆盖 AC-17。

### T4 真实 HTTP 端到端

- 在现有 HTTP 测试设施（`test/harness.ts` 的 `startHttpServer` 或 `test/mcp-http-e2e.test.ts` 风格）中通过真实 `/mcp` 完成分块上传，验证 1 MiB 块（base64 约 1.37 MiB）不被 4 MiB 请求体上限拒绝，并覆盖一次 workspace 外审批后的完整上传与 abort 清理。
- 最小验证：新增/扩展 e2e 用例覆盖 AC-18、AC-8 的真实传输路径。

### T5 文档与元数据

- `README.md`：工具表增加 `upload`；新增“二进制上传”说明，写明分块协议、限额（1 MiB 块 / 256 MiB 文件 / 16 并发 / 1 GiB 总配额 / 30 分钟空闲 / 2 小时绝对寿命）、workspace 外审批、临时目录与清理时机、重启不续传、`finish` 崩溃残留 `.tmp` 限制、日志不记录载荷、客户端不支持分块时的替代路径（仍可用 shell）。
- `package.json` 的 `description` 工具枚举同步加入 `upload`（若保留枚举）。
- 实施并验收后按现有惯例更新 `docs/decision-memory/DECISIONS.md`（新增 ADR-008，并把 `next-adr-id` 更新为 009），状态与已验证范围以实际结果为准。
- 最小验证：回读文档确认无“只有 10 个工具”等过期描述；搜索确认不存在未同步的 schema/README/prompts 差异。

### T6 工程验证与候选构建

- 运行 `pnpm typecheck`、`pnpm test`、`git diff --check`。
- 按 `AGENTS.md` 对本机 Runtime 变更构建候选：`pnpm build:macos:arm64`，并用 `MCPX_LITE_BINARY=dist/mcpx-lite-macos-arm64` 运行打包测试（含 upload HTTP e2e）；验证期间不停止或替换运行中的正式 Runtime/Tunnel。
- 交付说明中区分已实现、已测试（源码/候选二进制）、未验证（其他平台原生环境、远程桥接客户端行为）。

## 验证

实现完成后至少执行：

```bash
pnpm typecheck
pnpm test
git diff --check
pnpm build:macos:arm64
MCPX_LITE_BINARY=dist/mcpx-lite-macos-arm64 pnpm test
```

并重点确认：审批确认前零文件副作用、`finish` 失败不改动目标文件、暂存目录权限与清理路径、日志无 base64 泄露、请求体不超过默认 4 MiB 限制、现有 `write` / `fetch` 行为无回归。

## 风险与决定

- **内存状态不跨重启**：重启后未完成 `uploadId` 失效、暂存清空，客户端需整体重传；不宣称断点续传。
- **懒触发清理**：未加后台定时器，弃置暂存文件可能保留到下一次 upload 调用、session close、启动或正常关闭；磁盘上限仍由 1 GiB 配额约束，过期逻辑由下次动作强制执行。
- **审批仅绑定 path + size**：`chunk`/`finish` 不重复审批也不绑定内容 hash；完整性由 `finish` 可选 `sha256` 保证，这是已确认的取舍。
- **finish 崩溃窗口**：极端情况下目标目录残留单个 `.tmp`，与现有 `writeFileAtomic` 同类；不做跨 workspace 清扫。
- **请求体限制未改**：依赖客户端按 `maxChunkBytes` 切块；若客户端或 tunnel 上限更低，可自行使用更小块（不影响服务端正确性）。
- **工具 schema 与提示词**：新增工具不改旧工具；`prompts.json`、`TOOL_NAMES`、README、metadata 必须同步更新并通过 prompts 测试。

## 实施记录（2027-01-01）

- 新增：`src/uploads.ts`（状态机、暂存文件、原子落盘、配额/TTL/清理）、`src/tools/upload.ts`、`test/uploads.test.ts`、`test/upload.test.ts`；接入 `src/server.ts`、`src/tools/session.ts`、`src/index.ts`（启动成功注册后与正常关闭清理）、`src/prompts.ts`、`prompts.json`、`src/log-privacy.ts`、`test/harness.ts`。
- 文档：`README.md`（工具表、审批与会话说明、提示词工具数、二进制上传小节）、`package.json` description、`docs/decision-memory/DECISIONS.md`（ADR-008，`next-adr-id` 更新为 009）。
- 本机 macOS arm64 验证：
  - `pnpm typecheck` 通过，`git diff --check` 通过。
  - 源码：`pnpm test` —— 45 passed / 2 skipped 文件，430 passed / 18 skipped 用例。
  - 候选二进制：`pnpm build:macos:arm64` 成功；`MCPX_LITE_BINARY=dist/mcpx-lite-macos-arm64 pnpm test` —— 45 passed / 2 skipped 文件，435 passed / 13 skipped 用例，含打包二进制真实 HTTP 1 MiB 分块上传与启动/关闭清理。
  - `test/oauth.test.ts` 源码通过（14 passed / 1 skipped）；OAuth 打包二进制测试 3 failed（登录 401）。已用 HEAD 基线重建二进制复现同样失败，确认与本次改动无关，未修复。
- 未验证：Windows/Linux 原生平台、真实 tunnel/客户端二进制上传；未提交、未部署，未触碰运行中 Runtime。

## 批准状态

Approval: DESIGN APPROVED — 2027-01-01 用户确认设计范围、审批、限额与清理约束（含全局暂存配额 1 GiB、绝对寿命 2 小时、启动清空孤儿暂存文件）。实现授权：2027-01-01 用户要求「按计划实现」；已完成实现与本机验证，未提交、未部署。
