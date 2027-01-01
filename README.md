# mcpx-lite

把本机文件、Shell 和其他 MCP 服务接入 AI 客户端的轻量 MCP Runtime。它不包含模型或 Agent Loop；工具直接操作运行服务的真实机器，没有沙箱或文件系统级回滚。

## 快速开始

支持 macOS、Linux 和 Windows 10/11。源码开发需要 Node.js 24+、pnpm；编译独立二进制需要 Bun。macOS/Linux 使用 Bash，Windows 使用系统 PowerShell 5.1。

```bash
pnpm install
./install.sh
```

macOS/Linux 安装到 `~/.local/bin/mcpx-lite`（确保已加入 PATH）。也可不安装，使用 `pnpm start <选项>` 或直接运行对应平台的 dist 二进制。

### 两种启动方式（无需环境变量）

| 模式 | 默认监听 | 默认数据目录 | 鉴权 |
| --- | --- | --- | --- |
| 普通 / 受信任 tunnel-client | 127.0.0.1:29090 | ~/.mcpx-lite | 可选静态 Bearer |
| OAuth / cloudflared | 127.0.0.1:29091 | ~/.mcpx-lite-oauth | 内置 OAuth 2.1 |

**普通模式：**

```bash
mcpx-lite -d
# 已有受信任的 OpenAI Secure MCP Tunnel 时，可显式跳过 Runtime Bearer 鉴权：
mcpx-lite -d --no-auth
```

客户端 MCP 地址：`http://127.0.0.1:29090/mcp`，远程客户端通过已配置的 tunnel-client 接入。不要把无鉴权的普通模式发布到公网。

**OAuth 模式：**

```bash
mcpx-lite oauth init https://mcp.example.com  # 仅首次，在本地交互终端运行
mcpx-lite -d --oauth
mcpx-lite doctor --oauth
```

使用自己的固定 HTTPS 域名，私下保存初始化生成的管理员密码。按 [OAuth 与 Cloudflare 配置](#oauth-21单用户自带授权服务器) 完成公网接入。默认端口、数据目录、会话、日志和授权状态彼此独立，允许两种 Runtime 并行运行。两种模式均默认开启操作审批；`--no-approval` 是显式关闭选项，不建议作为公网默认值。

服务使用 MCP Streamable HTTP，支持 `2026-07-28` 和通过 initialize 协商的 `2025-11-25`。创建 Session 后，其余工具调用需要携带返回的 `sessionId`。使用 `mcpx-lite --help` 查看命令；`-p` / `--port` 可覆盖默认监听端口。

### Runtime 运维

```bash
mcpx-lite status
mcpx-lite doctor --json
mcpx-lite logs --active
mcpx-lite --daemon --restart
```

status 和 doctor 通过仅本机回环、私有 token 鉴权的控制口查询实际运行实例，不从历史事件推断任务。返回 PID、版本、runtimeId、运行时长、监听地址、实际鉴权/审批/观测配置、内存、活跃工具调用、托管 Shell 任务、待审批数量和下游连接状态；不返回控制 token 或输出正文。doctor 增加 session 与 JSONL 容量、历史权限及观测写入故障检查。healthy 代表控制口可达且未 draining、无已知观测写失败，并非全链路健康保证；legacy/unreachable/stopped 不会被显示为健康。

默认启动不会替换已有 Runtime。只有明确 `--restart` 才尝试空闲重启；有活跃工具调用、Shell 任务或有效待审批 token 时拒绝 stop/restart，保留服务继续执行。接受空闲关闭后停止接纳新工具调用。对于不支持状态查询的旧 Runtime，不自动替换；显式 stop 仍遵循旧服务自身行为，升级前须人工确认没有活跃操作。过期注册只在原 PID 已不存在时清理，不凭 PID 强制杀进程。SIGTERM/SIGINT 是操作系统显式关闭信号，行为区别于 CLI 空闲关闭。

Session list 默认返回最近 50 项（最大 200），支持 status=open/closed/all、offset、limit、nextOffset、hasMore；分页针对当前列表快照。关闭会话释放其下游引用、待审批 token 和该会话未完成的上传，但不终止独立 Shell 任务或删除历史。下游连接关闭时标记 failed；显式 mcp_tool reload 清除失败/已关闭连接，下一次显式请求再连接，不自动重放产生副作用的调用。

### 更新已安装程序

已安装的独立二进制（`~/.local/bin/mcpx-lite` 或任意可执行路径）支持从 GitHub Releases 更新：

```bash
mcpx-lite update
```

- 仅支持 macOS arm64、Linux x64、Windows x64；其它平台报不支持。源码方式（`pnpm start` / `tsx src/bin.ts`）不支持该命令，仍使用 `./install.sh`。
- 查询 `opentokenz/mcpx-lite` 的最新正式 release，下载当前平台资产与 `SHA256SUMS`，校验 SHA-256 后替换当前可执行文件。POSIX 使用原子 rename；Windows 采用先改名旧 exe 再放入新文件的方式，遇到运行进程文件锁会报错并提示关闭进程后重试。
- **不检查、停止或重启 Runtime**；运行中的旧进程继续使用旧版本，需要手动停止后重启。不保留旧版本，也没有回滚命令。
- 不修改 `<home>/prompts.json`、会话、日志、OAuth 数据或配置；新二进制自带的默认提示词随版本生效。若旧覆盖文件含完整旧默认提示词，可手动运行 `./install.sh --refresh-prompts`。
- `SHA256SUMS` 与二进制在同一 release 中，只能防止下载损坏或错配，不能防范 GitHub 账号/release 被篡改；不提供签名校验。
- 当前仓库尚无已发布 release；首次发布前需将 `package.json` 版本提升到大于已安装版本，并推送匹配的 `vX.Y.Z` tag，由 `.github/workflows/release.yml` 构建并发布 macOS arm64、Linux x64、Windows x64 三个产物及 `SHA256SUMS`。

## 工具

| 工具 | 用途 |
| --- | --- |
| `session` | 创建、恢复和查看会话 |
| `report` | 向用户汇报阶段成果（建议 30–60 秒或有意义的检查点） |
| `skills` | 查找 Skill 并按需读取正文 |
| `mcp_tool` | 查看配置、连接并调用下游 MCP 服务 |
| `read` / `write` / `edit` | 读取和修改文件 |
| `trash` | 将文件或目录移入系统回收站 |
| `shell` | 提交、查询、等待、取消本机命令及分页读取输出 |
| `fetch` | 以 base64 内联把本机文件交付给客户端 |
| `upload` | 客户端分块上传二进制到 workspace 文件（base64） |

所有工具不再接受 `goal` / `reason` 审计入参；新生成的日志和 session history 不再记录这些字段。该 MCP 工具接口变更可能要求客户端刷新工具 schema。

## 可恢复 Shell 操作

推荐 Agent 在提交前生成唯一 operationId，使用 action=run；默认等待最多 5 秒，单次等待上限 10 秒，实际执行 deadline 仍由 timeout 决定（默认 120 秒、最大 600 秒）。短任务直接返回结果，长任务返回 running 和下一步建议。action=status 查询元数据，wait 有限等待，output 按保留的输出快照分页，cancel 请求终止该进程组。

同 session + operationId + 相同命令、cwd、timeout 的重复 run 只复用原任务；变更参数会被拒绝。审批 token 绑定该 ID，不会因重复查询绕过审批。没有 operationId 的旧调用仍采用同步响应，不具备持久化防重保障。审批等待本阶段仍由现有一次性 token 管理，尚未持久化为可查询的任务状态。

新任务先在 `<home>/shell-operations/` 写入私有元数据（0600），再启动进程。任务完成后原子替换为最终状态，重启后可以查询结果，但不保存命令正文或原始输出；未完成记录返回 unknown，不能自动重放。进程崩溃不保证已启动子进程停止。网络断开不是取消。新版 CLI stop/restart 忙时拒绝；操作系统显式 SIGINT/SIGTERM 会尝试取消它仍托管的任务。当前并发上限 16，内存保留最近 64 个已完成托管任务的输出（每路最多 100000 字符，超出保留首尾各 50000，截断标志为 true），元数据最多 65536 个操作，不自动删除。达到上限拒绝新 ID，需明确安排归档；归档后的 ID 不得重放。输出偏移是保留快照偏移，截断前后的运行中偏移不保证稳定；完成后稳定。重启/内存淘汰后 outputAvailable=false。OBS=off 不保存观测，但恢复所需最小元数据仍保存。

真实长任务每 5 秒产生 running 事件，记录实际运行时长、输出 UTF-8 字节数、最后输出时间；没有新的工具查询噪声和虚构百分比。日志调用编号与 operationId 是不同标识。详细事件可从 JSONL 查询。HTTP 提前关闭记录为 mcp-disconnected，不能据此推断执行失败。

## 安全与审批

审批默认开启：危险 Shell 命令、workspace 外的 `write` / `edit` / `fetch` / `upload`、所有 `trash`、项目 MCP 配置首次连接及下游 MCP 服务首次调用都需要确认。`read` 不受 workspace 限制；Shell 也能访问 workspace 之外的路径，因此 workspace 不是沙箱。

可以用 `--no-approval` 或 `MCPX_LITE_APPROVALS=off` 关闭全部审批。此时危险操作会直接执行；关闭审批不会增加隔离或回滚能力。

## 鉴权

普通模式的 `/mcp` 支持静态 Bearer token，默认不启用。配置了 token 就强制校验：每个请求都必须带 `Authorization: Bearer <token>`，否则返回 `401` 和 `WWW-Authenticate: Bearer realm="mcpx-lite"`。token 放在 query string 里不会被接受。

token 来源按优先级：环境变量 `MCPX_LITE_AUTH_TOKEN`，其次 `~/.mcpx-lite/auth.json`（`{"token":"..."}`，权限 0600）。`auth.json` 存在但内容非法时服务拒绝启动，不会静默降级为无鉴权。

```bash
openssl rand -base64 32                  # 生成 token
mcpx-lite auth                           # 查看当前 token 来源与 token
mcpx-lite --no-auth                      # 即使配置了 token 也跳过鉴权启动
```

服务在启动时读取一次 token。`--no-auth` 会完全跳过鉴权，包括忽略 `MCPX_LITE_AUTH_TOKEN` 与 `auth.json`；非回环地址仍会打印警告。

静态 Bearer 模式不提供 OAuth 发现，客户端需要自行配置请求头。需要标准 OAuth 的客户端使用独立 `--oauth` 模式。

未配置 token 时 `/mcp` 不鉴权；绑定非回环地址会打印警告，但仍可启动。

## 日志

普通日志与观测日志走不同通道，级别可分别设置：

| 通道 | 内容 | 输出 | 着色 |
| --- | --- | --- | --- |
| 普通日志 | 启动、HTTP 请求、工具错误等事件行 | stderr | 纯文本 |
| 观测日志 | 工具调用卡片：目标、结果、耗时、审批 | stdout | 仅在 TTY 着色 |

前台 debug 观测卡片保留有界输出预览；成功调用的 stderr 不再用错误红色。新版 `logs` / `logs -f` 默认使用 compact 工作流：普通成功调用只占一行，不展示 stdout/stderr；长调用超过约 1 秒才出现 running 行，完成后补齐结果。失败展示有界的输出末尾、审批展示风险。命令标题跳过纯 `set -eu` 等脚本前置行。汇报单独显示时间和完整内容，不再出现 report 工具起止卡片。多 workspace 以短名称标记，过滤后省略标签。

```bash
mcpx-lite logs -f -w mcpx-lite
mcpx-lite logs -f --reports-only
mcpx-lite logs --view normal --tail 20
mcpx-lite logs --view debug
```

TTY compact/normal 使用语义配色：Shell 橙、Read 蓝、Edit 绿、Write 黄、MCP 青蓝、Skills 紫；命令/目标青色，成功/异常/等待状态单独着色，≥3 秒耗时琥珀色，普通耗时与 ID 弱化。REPORT 时间弱化，正文和青色边线突出。NO_COLOR、TERM=dumb 与非 TTY 禁用 ANSI。

normal 增加每路最多 2 行/200 字符的成功预览，debug 保留原详细卡片。默认回放最近 100 条可见记录，随后增量读取新增字节，支持文件替换与截断检测。历史运行开始记录不会被当作当前活跃任务；实时活跃任务通过 `mcpx-lite logs --active` 查询（OAuth 加 `--oauth`）。新版记录携带 runtimeId，避免重启后的调用序号冲突；旧记录仍可阅读，不迁移文件。

`report` 汇报文本会在观测开启时完整写入 `observation.jsonl` 并在 `logs -f` 完整显示；当 `MCPX_LITE_OBS=off` 时，普通观测记录和汇报都不保存，但汇报工具仍会向 Agent 返回文本。汇报内容可能包含敏感信息，请勿提交密码或令牌；服务不会自动脱敏。聊天消息不会自动进入日志，Agent 必须调用 report；新版默认提示要求在复杂任务开始、阶段成果、阻塞和完成时汇报。自定义 prompts.json 不会被安装过程覆盖。

```bash
pnpm start 2>/dev/null   # 只看观测卡片
pnpm start >/dev/null    # 只看普通日志
```

`--daemon` 运行时，普通日志写入 `~/.mcpx-lite/daemon.log`，观测卡片写入 `~/.mcpx-lite/observation.log`（重定向后不带 ANSI），结构化记录写入 `~/.mcpx-lite/observation.jsonl`。

OAuth 模式将上述文件写入自己的默认数据目录 `~/.mcpx-lite-oauth`，使用 `mcpx-lite logs --oauth -f` 查看。后台运行期间按 workspace 观察观测日志：

```bash
pnpm start logs                             # 全部观测卡片
pnpm start logs -w proj                     # 路径包含 proj 的 workspace
pnpm start logs -w ~/proj/a -f              # 只看该目录，持续追踪
```

安装后可直接使用 `mcpx-lite logs`。`-w` 也可写作 `--workspace`，默认按**子串模糊匹配**（大小写敏感）：输入部分路径即可，路径存在时同时按 realpath 匹配，因此 symlink 和尾斜杠也能对上；`-f` 也可写作 `--follow`。

### 查询与隐私

```bash
mcpx-lite logs -f -w rex-lite --tool shell
mcpx-lite logs --status failed --since 1h
mcpx-lite logs show build-20261124-a1 --session ses_ab12cd34ef56
mcpx-lite logs show abcdef:123
mcpx-lite logs stats -w rex-lite --since 7d
mcpx-lite logs stats --json
mcpx-lite logs --session ses_ab12cd34ef56 --json --tail 20
```

过滤在回放条数限制之前执行；session 精确匹配，tool/status 是事件级过滤，since 接受相对时长或 ISO 时间。show 接受 operationId 或当前运行实例的短/完整 runtimeId:callId，存在跨 session 或短 ID 歧义则拒绝。历史裸数字调用 ID 不保证唯一，使用时间、workspace、session 过滤后查看 JSONL。stats 仅统计记录中的 done/fail 终态（不是远程成功率或唯一历史任务数），取消/超时/未知独立计数，P50/P95 按有耗时记录的样本计算，汇报、审批、等待输入、重复复用单独计数。状态/等待过滤不是实时活跃任务列表。复用、心跳、查询不会重复计为完成操作。

普通观测默认仅保留 1024 字符命令及每路 4096 字符输出预览（失败保留尾部）；明确设置 `MCPX_LITE_OBS_CAPTURE=full` 才保留执行器内已截断的更多输出（每路至多 100000 字符）。两种模式均排除任意下游请求正文、审批 token 等非白名单字段，并遮蔽配置的鉴权 token 和常见凭证模式；识别到凭证或环境变量导出类命令时抑制 Shell 输出。启发式遮蔽**不是完整脱敏保证**：不要把密码、私钥、令牌或其他敏感内容传入汇报或不必要的工具输出。汇报正文保持完整（最多 100 万字符）。工具真实返回不受观测截断或遮蔽影响。旧记录查询时也应用可识别的遮蔽，但不会重写磁盘上的历史文件。

JSONL 默认按 50 MiB 目标大小分段，已归档内容仍可查询，跟踪按新增字节读取。新 JSONL、daemon 文本日志和 session 文件在 POSIX 上为 0600，新目录为 0700；原有权限过宽的日志在下一次写入/启动时归档，内容和权限不变，新的活动文件使用私有模式。stats 显示所有 JSONL 段的容量、旧权限警告。暂不自动删除或压缩历史，因此总磁盘使用量不设硬上限；文本诊断文件仍独立保留。Windows 权限以系统 ACL 为准。超出 8 MiB 的单条损坏/外部记录在扫描时跳过。OBS=off 不保存观测/汇报。

### 工具正文与 MCP 返回格式

`read` 返回 `fileText`，`skills get` 返回 `skillText`，`shell output` 返回 `outputText` 与 `nextOffset/hasMore/retainedChars`。这三个字段不再使用 `content`：旧版业务 JSON 的同名字段在实际 ChatGPT 远程工具结果转换中会变成空对象。外层 MCP content blocks、write 的输入 content、下游 MCP 透传和 fetch/report 原生结果不变。调用端需使用新字段，不提供旧字段别名，以免再次触发同一问题。升级服务后刷新工具描述。

## 配置

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MCPX_LITE_HOST` | `127.0.0.1` | 监听地址 |
| `MCPX_LITE_PORT` | `29090` / OAuth `29091` | 监听端口；CLI 的 `--port` 优先 |
| `MCPX_LITE_HOME` | `~/.mcpx-lite` / `~/.mcpx-lite-oauth` | Session 与后台运行数据目录 |
| `MCPX_LITE_GLOBAL_SKILLS` | `~/.agents/skills` | 全局 Skill 目录 |
| `MCPX_LITE_LOG` | `debug` | 普通日志级别：`debug`、`info` 或 `off` |
| `MCPX_LITE_OBS` | `debug` | 观测日志级别：`debug`、`info` 或 `off`；设为 `off` 时不保存普通观测记录或进度汇报 |
| `MCPX_LITE_OBS_CAPTURE` | `preview` | 有界普通观测；`full` 显式保留更多已截断输出，仍应用凭证遮蔽 |
| `MCPX_LITE_APPROVALS` | `on` | 设为 `off` 关闭审批 |
| `MCPX_LITE_AUTH_TOKEN` | 未设置 | `/mcp` 的 Bearer token；未设置时读取 `~/.mcpx-lite/auth.json` |
| `MCPX_LITE_OAUTH_PASSWORD` | 未设置 | 可选的本地管理员密码（8–128 字符）：`oauth init` 使用它初始化；OAuth Runtime 启动时若设置它，会在监听前与当前密码比较，不同时更新密码并撤销旧浏览器登录，相同时保留登录；不回显；运行进程读取后从 `process.env` 清除，Shell/PowerShell 子进程显式过滤该变量 |
| `MCPX_LITE_PROMPTS` | `<home>/prompts.json` | 提示词配置文件路径 |

下游 MCP 服务可配置在 `~/.agents/mcp.json`，或项目 workspace 下的 `.mcp.json`。同名项目配置覆盖全局配置；项目配置首次连接前需要审批。示例：

```json
{
  "mcpServers": {
    "local": {
      "command": "npx",
      "args": ["-y", "@example/mcp"],
      "env": { "API_TOKEN": "${API_TOKEN}" }
    }
  }
}
```

配置支持 stdio 和 Streamable HTTP；只展开 `${NAME}` 环境变量，不执行 Shell 表达式。密钥不会显示在配置摘要或日志中。

## OAuth 2.1（单用户，自带授权服务器）

可选 `--oauth` 模式（兼容 `--auth oauth`）使用 Better Auth 1.7.27 / @better-auth/mcp、内置 SQLite 和 SDK 的 OAuth/PKCE/Token 校验，不需要 Cloudflare Access 或独立数据库。原 Bearer 模式和未初始化 OAuth 的本地模式保持不变。

默认自动选择独立数据目录 `~/.mcpx-lite-oauth` 和端口 `29091`，无需设置环境变量，不影响已有 Tunnel（默认 `~/.mcpx-lite` / `29090`）：

```bash
# 在本地交互终端运行（仅首次）；私下保存一次性显示的管理员密码。
mcpx-lite oauth init https://mcp.example.com
mcpx-lite -d --oauth
mcpx-lite doctor --oauth
```

首次初始化或 OAuth Runtime 启动时可通过 `MCPX_LITE_OAUTH_PASSWORD` 指定 8–128 字符的管理员密码（`oauth init` 需要在本地交互终端执行）。指定的密码不会回显；运行进程读取后会从 `process.env` 清除，启动的 Shell/PowerShell 子进程显式排除该变量，但用户 shell 中的变量仍需自行 `unset`。未设置时，初始化生成随机密码并显示一次，启动不改动现有密码。

**Runtime 启动同步行为：** 若设置了环境变量，服务会在开始监听前用 Better Auth 校验当前密码；与当前密码不同才更新哈希并撤销已有浏览器登录会话，密码未变化则保留会话。已注册 OAuth 客户端和其令牌不会主动删除；SDK 中绑定浏览器会话的刷新令牌可能随会话失效，带 `offline_access` 的独立刷新令牌通常保留。密码同步失败时启动失败，不会以旧密码继续公开服务。启动命令的环境仍可能被同用户系统进程观察（部分运行时不会从操作系统原始环境移除），不要将其视为完全隐藏；避免在聊天、日志或配置文件中写入密码。

```bash
# Bash / Zsh：隐藏输入，输入后按回车。
read -r -s MCPX_LITE_OAUTH_PASSWORD; printf '\n'
export MCPX_LITE_OAUTH_PASSWORD
# 首次初始化：
mcpx-lite oauth init https://mcp.example.com
# 之后修改密码并重启（确认服务空闲）：
mcpx-lite -d --oauth --no-approval --port 29090 --restart
unset MCPX_LITE_OAUTH_PASSWORD
```

OAuth 动态客户端注册接受客户端提交的一个或多个 HTTPS 回调，不使用管理员回调白名单；授权请求仍由 SDK 绑定到该客户端注册的回调。旧版 `oauth init` 回调参数及 `oauth add-redirect` 仅保留配置兼容性，不限制客户端，也无须为 Gemini 添加回调。

OAuth 客户端注册的脱敏诊断记录在普通事件日志中：HTTP 状态、固定处理阶段、受限错误码类别、回调数量、认证方式类别和是否包含 JWKS，不记录回调地址、客户端名称、凭据或请求/响应正文。`MCPX_LITE_OBS=off` 或普通日志关闭时不记录这些事件；后台模式可在 OAuth 数据目录的 `daemon.log` 中查看。

**安全提示：**任何人都可以注册自己的客户端和回调；如果管理员登录并同意恶意客户端，该客户端就可能获得整机操作能力。务必检查授权页显示的回调、请求范围及整机能力，只授权可信客户端。只有一个本地初始化的管理员，不开放远程账号注册、用户管理或密码重置接口。动态注册支持公开客户端 `none` 和机密客户端 `client_secret_post`；两者都要求 PKCE S256，保留登录与显式授权。机密客户端的密钥由 SDK 生成并哈希存储，不写入诊断日志；CIMD 暂未实现。实际 Gemini 和 ChatGPT 公网兼容性仍需验收。Token 需绑定 `<origin>/mcp`，要求 `mcp:execute`；请求 `offline_access` 可获得刷新 Token（14 天），access token 5 分钟。

```bash
mcpx-lite oauth clients
mcpx-lite oauth revoke <client-id>
```

revoke 禁用客户端，并在 MCP 边界即时拒绝其现有 Token；SDK 拒绝该客户端刷新。不会取消已启动 Shell 或撤销既有副作用。认证数据位于 `<home>/oauth/`，请私下备份；不要通过 MCP read/fetch 或 shell 输出密码、配置密钥、Token、数据库。当前无密码恢复 UI；可由本机管理员通过 `MCPX_LITE_OAUTH_PASSWORD` 在空闲重启时同步密码，禁止直接删除正式授权目录。初始化后的 home 不允许无 OAuth 启动，避免代理配置仍在时无鉴权暴露。

两种 Runtime 的日常操作：

| 操作 | 原有 Tunnel / 本地 | OAuth / Cloudflare |
|---|---|---|
| 启动 | `mcpx-lite -d --no-auth` | `mcpx-lite -d --oauth` |
| 重启 | `mcpx-lite -d --no-auth --restart` | `mcpx-lite -d --oauth --restart` |
| 状态 | `mcpx-lite doctor` | `mcpx-lite doctor --oauth` |
| 日志 | `mcpx-lite logs -f` | `mcpx-lite logs --oauth -f` |
| 停止 | `mcpx-lite --stop` | `mcpx-lite --stop --oauth` |

审批默认开启；按需显式关闭。环境变量仍可用于自定义路径和测试，但不再是日常启动的必要步骤。两个默认 profile 的会话、日志、操作记录和授权状态各自独立。不要将无鉴权的本地端口直接发布至公网。

### Cloudflare Tunnel

用已有 Named Tunnel 的新配置将一个固定 HTTPS 域名的以下路径转发至独立 OAuth Runtime（127.0.0.1:29091）：

- `/mcp`、`/api/auth/*`、`/oauth/login`、`/oauth/consent`、`/.well-known/*`
- `originRequest.httpHostHeader: 127.0.0.1:29091`，其余路径 404。Runtime 自身只开放所需的认证路由；不信任传入的转发 Host/Origin，使用固定公开 origin。
- 不启用 Cloudflare Access 作为第二套 OAuth；Cloudflare 仅传输。先验证本地 doctor 显示 OAuth、无凭证 MCP 请求 401 且 discovery 正常，再启动公网 Tunnel。不要把未鉴权的旧 29090 服务暴露出去。
- 初次连接须分别确认实际 ChatGPT 和 Gemini 的 DCR、回调、刷新、撤销与未授权拒绝；本地/反代模拟通过不等于实际公网端到端通过。Gemini 对操作审批交互的支持也需实际验证。原生 Linux/Windows OAuth 仍需各平台验收。

已有 Named Tunnel 可使用独立配置文件（示例中的 UUID、凭证路径和域名替换为实际值）：

```yaml
tunnel: YOUR_TUNNEL_UUID
credentials-file: /absolute/path/to/YOUR_TUNNEL_UUID.json
protocol: auto
ingress:
  - hostname: mcp.example.com
    path: ^/(mcp|api/auth(/.*)?|oauth/(login|consent)|[.]well-known/.*)$
    service: http://127.0.0.1:29091
    originRequest:
      httpHostHeader: 127.0.0.1:29091
  - service: http_status:404
```

保存为 `~/.cloudflared/mcpx-lite-oauth.yml`。在发布 DNS 路由和启动 Tunnel 前先检查：

```bash
mcpx-lite doctor --oauth
curl -i -X POST http://127.0.0.1:29091/mcp
curl -fsS http://127.0.0.1:29091/.well-known/oauth-protected-resource/mcp
cloudflared tunnel --config ~/.cloudflared/mcpx-lite-oauth.yml ingress validate
```

确认 Runtime 为 OAuth 模式、无凭证请求返回 401、发现信息指向预期 HTTPS 域名。然后启动：

```bash
cloudflared tunnel --config ~/.cloudflared/mcpx-lite-oauth.yml run YOUR_TUNNEL_NAME
```

再次从公网验证未授权 /mcp 返回 401，再在 ChatGPT 配置 `https://mcp.example.com/mcp`（OAuth），通过浏览器输入本地管理员密码并确认授权。不要把密码或凭证粘贴到聊天中。已有旧 Tunnel 配置不应指向无鉴权的 29090；不要同时用相同 Named Tunnel 启动不同 ingress 配置的副本。


## 提示词配置

`session create` 返回的网关提示词、MCP `initialize` 的 `instructions`，以及 11 个工具的 `description`，都来自同一份 JSON。默认内容随仓库的 `prompts.json` 编译进二进制。安装时创建 `~/.mcpx-lite/prompts.json` 为稀疏覆盖文件（初始 `{}`）；已有文件默认保持原样，不覆盖用户修改。只填写需要覆盖的字段，其他字段随二进制升级。旧版本如果曾复制完整默认提示词，仍会覆盖新版；确认不需要自定义覆盖后可运行 `./install.sh --refresh-prompts`，它备份旧文件并恢复为 `{}`。然后在空闲时重启 Runtime，刷新宿主 MCP 工具 Schema。该选项只修改默认位置的本地覆盖文件，不修改 MCPX_LITE_PROMPTS 指向的其他路径。

```json
{
  "instructions": {
    "common": ["所有模式共用的段落"],
    "approvalsOn": ["审批开启时追加的段落"],
    "approvalsOff": ["审批关闭时追加的段落"]
  },
  "tools": {
    "read": "替换 read 工具的完整描述",
    "shell": ["也可以写成数组", "输出时按换行拼接"]
  }
}
```

- 只写要覆盖的字段即可，其余沿用内置默认值；`instructions` 按 `common` / `approvalsOn` / `approvalsOff` 整段替换，不做逐行合并。
- 每段可以是字符串或字符串数组；数组按换行拼接，便于在 JSON 里逐行维护。
- `tools` 的键是工具名：`session`、`report`、`skills`、`mcp_tool`、`read`、`write`、`edit`、`trash`、`shell`、`fetch`、`upload`。
- 未知字段或未知工具名会让服务拒绝启动，避免拼写错误静默失效。
- 全局提示词明确任务前检查 AGENTS.md / skills、用户授权、汇报节奏、可恢复 Shell 与真实验收；审批关闭也不代表用户已授权破坏性操作。工具描述与 Schema 参数说明同步，不把静态风险分类视为安全沙箱。
- 取消审批在统一入口撤销属于该会话/工具的 token 并停止，不因变更参数落入无需审批分支而执行；token 与 decision 必须成对提交。
- 服务启动时读取一次，改完需要重启；`MCPX_LITE_PROMPTS` 可指向其他文件。

## 文件交付

`fetch` 只有一种交付方式：把文件内容以 base64 放进响应的 embedded resource，并附带 `name` / `mimeType` / `size` / `path` / `sha256` 摘要。没有下载链接，也没有大小上限；大文件会显著增大响应体和进程内存占用。workspace 外文件在审批通过前不会被读取。

## 二进制上传

`upload` 用于客户端程序把二进制文件分块上传到本机。使用 `begin` → `chunk` → `finish`（或 `abort`）四个动作：`begin` 声明目标 `path` 与总字节数 `size`，返回 `uploadId`、`maxChunkBytes`（1 MiB）等；`chunk` 按解码后的原始字节偏移顺序提交严格标准 base64（`chunkBase64`），同一偏移重复提交相同内容可安全重试；`finish` 校验总字节数，可携带 `sha256`，通过后才在目标目录原子替换最终文件。

- 限额：单块解码后 1 MiB、单文件 256 MiB、同时最多 16 个活跃上传、活跃上传声明总量最多 1 GiB；空闲 30 分钟或自 `begin` 起 2 小时后过期。
- 落点：目标路径与 `write` 语义一致；workspace 内直接上传，workspace 外或无法解析的真实路径只在 `begin` 请求一次确认，确认前不创建暂存或目标文件，之后 `chunk` / `finish` / `abort` 不再重复确认。`finish` 会再次校验真实路径，上传期间路径被替换则拒绝写入。
- 暂存与清理：暂存文件位于 `<home>/uploads/<uploadId>.part`（目录 0700、文件 0600），状态只保存在内存。过期清理在下次 `upload` 调用、session close、启动成功注册后和正常关闭时触发（没有后台定时器）；启动时清空残留 `.part`，因已有 Runtime 导致启动失败时不触碰。Runtime 重启后 `uploadId` 失效，需要重新上传，不支持跨重启续传。
- 完整性：`finish` 未收齐声明字节或 `sha256` 不匹配时不修改目标文件；成功后短时间保留结果用于重复 `finish` 幂等返回。极端情况下进程在 `finish` 复制期间崩溃，目标目录可能留下单个 `.tmp` 文件（与 `write` 原子写同类窗口）。
- 载荷不写入日志、观测卡片或 history；工具只记录路径、动作、偏移和字节数等元数据。

## 构建、测试与发布

构建平台可执行文件需要安装 Bun 和项目依赖：

```bash
pnpm build:macos
pnpm build:linux
pnpm build:windows
```

macOS/Linux 可用 `pnpm install:local` 将当前代码构建并安装到 `~/.local/bin/mcpx-lite`。Windows ARM64 可执行文件需在原生 ARM64 设备上验收。

```bash
pnpm test
pnpm typecheck
```

macOS ARM64 候选验收：

```bash
pnpm typecheck
pnpm build:macos:arm64
MCPX_LITE_BINARY="$PWD/dist/mcpx-lite-macos-arm64" pnpm test
MCPX_LITE_OAUTH_PACKAGED="$PWD/dist/mcpx-lite-macos-arm64" \
  MCPX_LITE_OAUTH_PUBLIC_ORIGIN=https://mcp.example.test \
  pnpm exec vitest run test/oauth.test.ts
git diff --check
```

上述环境变量仅用于隔离测试与打包验收，日常启动不需要。性能、观测跟踪、120/270/300 秒长任务及持续稳定性分别使用 `bench/performance.ts`、`bench/observation.ts`、`bench/long-tasks.ts` 和 `bench/soak.ts`（详见发布清单）。

源码安装或自定义平台继续使用 `./install.sh`；已安装的独立二进制使用 `mcpx-lite update`（仅 macOS arm64、Linux x64、Windows x64）。更新不会自动重启，确认空闲后按原启动参数显式 `--restart`；OAuth 模式使用 `mcpx-lite -d --oauth --restart`。安装和更新不会自动重启；更新工具描述后客户端需刷新 schema。正式部署须备份并确认实际远程调用可用。

开发规范：[AGENTS.md](AGENTS.md)；架构决策：[DECISIONS.md](docs/decision-memory/DECISIONS.md)；验收与回滚：[发布检查清单](docs/release-checklist.md)。

当前 OAuth 已通过 macOS ARM64 打包版 HTTP 测试与 HTTPS origin 反代模拟；真实 ChatGPT 公网授权、独立 Tunnel 完整断线重连、24 小时 soak 和原生跨平台验收仍是独立发布门槛。
