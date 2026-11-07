# mcpx-lite

把本机文件、Shell 和其他 MCP 服务接入 AI 客户端的轻量 MCP Runtime。它不包含模型或 Agent Loop；工具直接操作运行服务的真实机器，没有沙箱或文件系统级回滚。

## 快速开始

要求 Node.js 24+ 和 pnpm。安装依赖并启动服务：

```bash
pnpm install
pnpm start
```

默认只监听本机回环地址，MCP Streamable HTTP 地址为：

```text
http://127.0.0.1:29090/mcp
```

在支持 Streamable HTTP 的 MCP 客户端中添加此地址。服务使用 MCP 协议版本 `2026-07-28`。启动 Session 后，其余工具调用需要携带返回的 `sessionId`。

后台运行与停止：

```bash
pnpm start -- --daemon
pnpm start -- --daemon --port 3000
pnpm start -- --stop
```

`--port` 也可写作 `-p`。Windows 10/11 需要系统自带的 Windows PowerShell 5.1；macOS 和 Linux 使用 Bash。

查看完整命令、选项与环境变量：`pnpm start -- --help`（安装后为 `mcpx-lite --help`）。

## 工具

| 工具 | 用途 |
| --- | --- |
| `session` | 创建、恢复和查看会话 |
| `report` | 向用户汇报进度（长任务建议至少每 60 秒一次） |
| `skills` | 查找 Skill 并按需读取正文 |
| `mcp_tool` | 查看配置、连接并调用下游 MCP 服务 |
| `read` / `write` / `edit` | 读取和修改文件 |
| `trash` | 将文件或目录移入系统回收站 |
| `shell` | 在本机执行命令 |
| `fetch` | 以 base64 内联把本机文件交付给客户端 |

所有工具不再接受 `goal` / `reason` 审计入参；新生成的日志和 session history 不再记录这些字段。该 MCP 工具接口变更可能要求客户端刷新工具 schema。

## 安全与审批

审批默认开启：危险 Shell 命令、workspace 外的 `write` / `edit` / `fetch`、所有 `trash`、项目 MCP 配置首次连接及下游 MCP 服务首次调用都需要确认。`read` 不受 workspace 限制；Shell 也能访问 workspace 之外的路径，因此 workspace 不是沙箱。

可以用 `--no-approval` 或 `MCPX_LITE_APPROVALS=off` 关闭全部审批。此时危险操作会直接执行；关闭审批不会增加隔离或回滚能力。

## 鉴权

`/mcp` 支持静态 Bearer token，默认不启用。配置了 token 就强制校验：每个请求都必须带 `Authorization: Bearer <token>`，否则返回 `401` 和 `WWW-Authenticate: Bearer realm="mcpx-lite"`。token 放在 query string 里不会被接受。

token 来源按优先级：环境变量 `MCPX_LITE_AUTH_TOKEN`，其次 `~/.mcpx-lite/auth.json`（`{"token":"..."}`，权限 0600）。`auth.json` 存在但内容非法时服务拒绝启动，不会静默降级为无鉴权。

```bash
openssl rand -base64 32                  # 生成 token
mcpx-lite auth                           # 查看当前 token 来源与 token
mcpx-lite --no-auth                      # 即使配置了 token 也跳过鉴权启动
```

服务在启动时读取一次 token。`--no-auth` 会完全跳过鉴权，包括忽略 `MCPX_LITE_AUTH_TOKEN` 与 `auth.json`；非回环地址仍会打印警告。

这是 MCP 授权规范中 Bearer 凭证的最小实现，不包含 OAuth 发现（Protected Resource Metadata、授权服务器、动态客户端注册、scope）。客户端需要手工配置请求头。

未配置 token 时 `/mcp` 不鉴权；绑定非回环地址会打印警告，但仍可启动。

## 日志

普通日志与观测日志走不同通道，级别可分别设置：

| 通道 | 内容 | 输出 | 着色 |
| --- | --- | --- | --- |
| 普通日志 | 启动、HTTP 请求、工具错误等事件行 | stderr | 纯文本 |
| 观测日志 | 工具调用卡片：目标、结果、耗时、审批 | stdout | 仅在 TTY 着色 |

前台观测卡片的 stdout / stderr 预览最多保留 12 行且不超过 800 字符。`logs -f` 使用紧凑视图：一般成功调用的每路 stdout / stderr 最多显示 2 行且 200 字符，超出时以 `...` 结尾；`report` 汇报文本例外，完整显示并按终端宽度换行。调用标题只在开始时显示一次，完成行保留结果、状态和编号，不重复显示工作目录（`-w` 过滤仍可用）；失败和审批保留展开信息。

`report` 汇报文本会在观测开启时完整写入 `observation.jsonl` 并在 `logs -f` 完整显示；当 `MCPX_LITE_OBS=off` 时，普通观测记录和汇报都不保存，但汇报工具仍会向 Agent 返回文本。汇报内容可能包含敏感信息，请勿提交密码或令牌；服务不会自动脱敏。

```bash
pnpm start 2>/dev/null   # 只看观测卡片
pnpm start >/dev/null    # 只看普通日志
```

`--daemon` 运行时，普通日志写入 `~/.mcpx-lite/daemon.log`，观测卡片写入 `~/.mcpx-lite/observation.log`（重定向后不带 ANSI），结构化记录写入 `~/.mcpx-lite/observation.jsonl`。

后台运行期间按 workspace 观察观测日志：

```bash
pnpm start -- logs                          # 全部观测卡片
pnpm start -- logs -w proj                  # 路径包含 proj 的 workspace
pnpm start -- logs -w ~/proj/a -f           # 只看该目录，持续追踪
```

安装后可直接使用 `mcpx-lite logs`。`-w` 也可写作 `--workspace`，默认按**子串模糊匹配**（大小写敏感）：输入部分路径即可，路径存在时同时按 realpath 匹配，因此 symlink 和尾斜杠也能对上；`-f` 也可写作 `--follow`。

## 配置

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MCPX_LITE_HOST` | `127.0.0.1` | 监听地址 |
| `MCPX_LITE_PORT` | `29090` | 监听端口；CLI 的 `--port` 优先 |
| `MCPX_LITE_HOME` | `~/.mcpx-lite` | Session 与后台运行数据目录 |
| `MCPX_LITE_GLOBAL_SKILLS` | `~/.agents/skills` | 全局 Skill 目录 |
| `MCPX_LITE_LOG` | `debug` | 普通日志级别：`debug`、`info` 或 `off` |
| `MCPX_LITE_OBS` | `debug` | 观测日志级别：`debug`、`info` 或 `off`；设为 `off` 时不保存普通观测记录或进度汇报 |
| `MCPX_LITE_APPROVALS` | `on` | 设为 `off` 关闭审批 |
| `MCPX_LITE_AUTH_TOKEN` | 未设置 | `/mcp` 的 Bearer token；未设置时读取 `~/.mcpx-lite/auth.json` |
| `MCPX_LITE_PROMPTS` | `~/.mcpx-lite/prompts.json` | 提示词配置文件路径 |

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

## 提示词配置

`session create` 返回的网关提示词、MCP `initialize` 的 `instructions`，以及 10 个工具的 `description`，都来自同一份 JSON。默认内容随仓库提供为 `prompts.json`，安装时复制到 `~/.mcpx-lite/prompts.json`；目标文件已存在时保持原样，不覆盖用户修改。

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
- `tools` 的键是工具名：`session`、`report`、`skills`、`mcp_tool`、`read`、`write`、`edit`、`trash`、`shell`、`fetch`。
- 未知字段或未知工具名会让服务拒绝启动，避免拼写错误静默失效。
- 服务启动时读取一次，改完需要重启；`MCPX_LITE_PROMPTS` 可指向其他文件。

## 文件交付

`fetch` 只有一种交付方式：把文件内容以 base64 放进响应的 embedded resource，并附带 `name` / `mimeType` / `size` / `path` / `sha256` 摘要。没有下载链接，也没有大小上限；大文件会显著增大响应体和进程内存占用。workspace 外文件在审批通过前不会被读取。

## 构建与开发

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
