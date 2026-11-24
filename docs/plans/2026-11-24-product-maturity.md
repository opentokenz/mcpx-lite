# mcpx-lite 产品化整改计划（2026-11-24）

状态：APPROVED（用户已要求直接实施）。优先 O1–O3：汇报主叙事、默认紧凑视图、增量跟踪与调用关联；然后推进可恢复任务、观测统计及生命周期治理。基于 cf2657f、当前源码及本机观测数据；本计划不改变运行中的 Runtime，不删除历史，不引入新依赖。旧需求明确无需兼容历史格式，但保留旧文件。用户的无模型、无 Agent Loop、真实机器、workspace 仅为定位锚点等产品边界不变。

## 现状证据

- 观测快照（2026-11-24 09:33 UTC 附近）：2098 条事件、1603 条结束事件，其中 Shell 1309 次（45 次 fail）；Rex Lite 976 次 Shell，42 次 fail，P50 1214 ms、P95 28370 ms、最长 270001 ms，45 次 >=30s、15 次 >=60s。失败多为非零退出，不等于运行时故障。记录横跨历史版本，不能推导全链路成功率。
- 真实重复执行：同一 Session、完全相同的命令，#281 于 07:43:05.703 UTC 开始、07:47:35.704 完成；#282 于 07:45:06.150 开始、07:48:10.754 完成。重叠约 150 秒，均成功。远端调用错误与本机执行成功必须区分。
- 快照 JSONL 约 11.9 MB，普通日志约 4.1 MB、渲染日志约 1.2 MB。观察文件模式 0644。Rex 样本中 96 条输出字段合计 >=20,000 字符。历史记录中没有 report 完成事件；这不说明 Agent 没有在聊天中汇报。
- 101 个 Session 文件均未关闭，6 个 history 已达 200 条。普通日志有 5929 个 tools/call HTTP 200（时间范围与 JSONL 不同，HTTP 成功不能说明业务成功）。
- 源码证据：registry.ts 的进程级 callSequence 从零开始；observationError 能识别非零退出，但 recordHistory 的正常返回分支固定 ok:true；session create 的 call 缺 workspace，close 返回缺 workspace。observation.ts 同步 appendFileSync，follow 每 250ms readFile 整个文件，logs.ts 按裸数字 ID 关联并从头回放。shell.ts 仅等待进程 close，输出保留前 100000 字符，未接入请求取消；mcp-manager.ts 缓存 failed 状态，连接状态和调用失败需要区分。read.ts 每页扫描到 EOF 求总行数；fetch.ts 整文件读入并 base64，无上限。index.ts 启动自动 stopRuntime，HTTP 只记录 finish，不区分连接提前关闭与结果送达。以上代码风险与测得性能应分开表述。
- 既有 bench/performance.ts 的 2026-11-07 内存 sink 基线：本地短 Shell P95 3.43–3.63ms、文件操作 P95 1.4–1.8ms、冷 MCP 约 136–144ms、复用 2.75–3.79ms；不能代替真实文件日志、远程链路、长任务及独立进程基线。

## 产品原则

默认操作简洁，任务状态稳定可查询；用户知道发生了什么、是否需介入及下一步；Agent 不猜测成功、不重复副作用；日志不是对话正文或模型思维记录。保留 MCPX_LITE_OBS=off 不保存观测及 report 正文的约定，任务安全所需最小状态与可选观测分开说明。用户语言的 report 原文保持，默认在有观测时保留并明确隐私边界。没有真实故障依据不扩展架构。

## M0 基线与工程门禁

增加 AGENTS.md 和产品边界文档，锁定当前实现契约；运行 pnpm test/typecheck，复用现有 harness 和 bench。单独进程测 Node/Bun 发行二进制；真实 JSONL sink 与观察者开/关；短工具、空闲、并发、长 Shell、断线及大输出。保留原始样本（隔离数据）、统计口径、机器/版本。记录 transport latency、run latency、log/history latency，避免用服务内时间冒充远端端到端时间。

## M1 统一结果与关联（P0）

registry 统一生成 operationId（逻辑操作）、attemptId（一次请求）、runtimeId（进程启动）、sessionId/workspace、必要的 transport request correlation。保留人类短编号但不当全局键。结果使用结构化、有版本的稳定字段：status、code、message、retryable、nextAction、elapsedMs、data；明确 queued/running/waiting_approval/succeeded/failed/cancelled/timed_out/interrupted/unknown。命令 exitCode、signal 与业务状态、HTTP 结果分别记录。下游 input_required 是等待，不是成功；审批取消是取消，不是执行失败。修复 history ok 与 observation 的分歧；完成状态、审批状态和 transport disconnect 关联。observability 写失败不覆盖已发生的真实工具结果；有明确降级告警。

## M2 可恢复 Shell 与防重复（P0）

以现有 Shell 工具扩展短操作：run（默认短等待，可返回 running）、status/wait（受限等待）、cancel、output。运行超时与客户端等待超时分离；初始建议 waitMs=5000，最长 10000，根据真实桥接验收调整。一个长进程由本地 Runtime 托管，返回 operationId 和运行状态；同一 session + caller-provided operationId + canonical request fingerprint 的重试只查询原操作。相同命令文本不代表重复意图。参数变化明确拒绝。未收到第一次结果时可按 caller key 查找，不再靠再次执行来探测。短时同步与异步共享真实 executor。使用现有进程树终止能力，核实取消、退出信号、deadline；网络断开不等同于取消。进程重启时恢复可证明的最终结果；无法证明标记 interrupted/unknown，不自动重放。先只实现 Shell；其他有副作用工具复用操作幂等语义需真实测试再纳入。下游任意工具无法保证恰好一次，不能假装保证。任务 ledger 最小本地状态、权限和容量受限，不是 Agent Loop。

## M3 审批与 Agent 交互（P0/P1）

审批属于 operation，而非两次无关联调用；approvalId、状态、TTL、具体对象、风险理由及影响、用户选择绑定。仅显式同意执行，保留现有 token 流程穿过当前桥接层；协议原生 input/elicitation 只在真实客户端支持时采用，不维护两套不同安全语义。审批关闭/鉴权关闭在 doctor 和日志头明显标注，不默认为安全；未知 Shell 分类不得称安全，不把静态分类当 sandbox。优先复用已有工具、减少重复说明与 schema 负担。补充 shell cwd（一次调用的路径而非改变 session）；输出结构化的退出码、截断、头尾预览和分页获取；read 增加稳定 nextOffset，默认按需停止读而非每页求总行数（如需精确计数显式启用）；fetch 先检查大小，限制 inline 大小并提示分段/替代路径；不自动开启文件服务器。report 作为有意义的里程碑，不强迫周期性调用；真实运行状态由 Runtime 提供，不能生成虚构百分比。

## M4 观测数据面（P1）

统一 versioned event schema；一条 JSONL 为权威观测源，前台与 logs 命令共用 renderer；普通运行日志独立。事件有事件序号、runtimeId、operationId、attemptId、sessionId、workspace、tool/action、phase、时间、耗时/等待/输出字节计数、错误码。命令/输出预览默认限额并进行敏感字段遮蔽与终端控制字符清理；不将任意 Shell 内容宣称完全脱敏，不记 bearer/token、approval token、下游 header/env、私钥或文件正文。原始内容只在显式 debug/output capture 策略下按操作限额留存；report 原文按现有用户约定保留，告知敏感性。home 0700、新日志/任务状态 0600（Windows 使用系统 ACL），历史不主动修改或删除；默认保留策略建议新日志 7 天或 50MiB 上限，用户确认后定稿。异步串行写入、有限缓冲，队列拥塞可测，最终状态与审计不能无声丢失。观测写入性能先测，避免不必要的数据库/遥测后台。follow 持续 fd offset 增量读，处理半行 UTF-8、轮转 inode/截断、SIGINT 和输出背压；按查询流式扫描、默认尾部最近记录，旧日志不强制迁移。

## M5 logs 产品界面（P1）

命令建议：logs -f [-w path] [--session id] [--tool shell] [--status failed] [--since 1h] [--tail 100] [--level ...] [--json]；logs show operationId（时间线、错误和已有输出）、logs stats（时间窗聚合：成功/失败/取消/未知、P50/P95、慢调用、重复 key 命中，分母明确）、logs --active 或 status（活跃任务/等待审批）。TTY 紧凑 transcript，运行行显示 elapsed、最后输出时间和 byte/line 计数；长任务 5–10s 更新；非 TTY 纯追加，JSONL 无 ANSI；并发操作短 ID 和 workspace/session 标签；错误展开，正常任务输出默认折叠为简明头尾摘要。report 单独人类里程碑行，不能替代任务进度；审批可见但不在日志里隐式执行。先完成文字界面，不引入 TUI framework；若实测需要固定状态栏再单独评估。服务端 finish 仅代表写出，远端收到由真实客户端/桥接证据确认；不伪造此指标。

## M6 Runtime 生命周期与连接治理（P1）

status/doctor --json：运行版本/实例、PID、监听地址、认证/审批模式、日志位置/容量、活跃任务、session、下游连接、事件循环延迟等；不输出 token。startup 不默认替换正在服务的 Runtime，显式 restart/drain；有运行任务时拒绝或明确等待，升级独立 Dev home/port 后验证再切换；受信任控制口提供状态、关闭与任务查询。Session list 分页+状态+最近活动，close/resume 语义清晰，闲置连接 TTL 先按证据决定，不因会话关闭默认杀掉未知长任务；history 只保存摘要，避免每次读写大 JSON 的放大经测量后优化。下游 MCP 冷连/复用/断线分别观察，断开清理 stale 连接，显式重连（读取可安全重试；副作用不自动重试），区分连接复用与上下文隔离；关闭 stdio 子进程可验证。记录 transport request abort、finish、接入失败；外部 tunnel 由其自身守护进程/服务管理，不耦合 Rex PTY。

## M7 验收、发布与版本管理

pnpm typecheck/test，已有 transport/shell/edit/risk/approval/session/log/下游 fixture 测试；增加真实故障注入：120/270 秒任务、客户端断开且后台执行成功、相同 operation key 并发重试只执行一次、参数变更拒绝、取消/超时/重启未知结果、审批拒绝没有副作用、日志写失败与轮转、100MB 日志 follow、非 TTY/中文/并发、敏感值不落盘、不同客户端 input_required/取消。扩展 macOS/Linux/Windows 实际发行二进制验证；现有 Windows CI 保留，macOS/Linux 验收后再宣称。每个平台隔离 home + port，禁止触碰用户 daemon。用版本/构建 SHA 标记安装包、schema、日志及 doctor；安装可回滚，用户 prompts 不静默覆盖，刷新 tools schema；长 soak 24h 是后续验收，不用短测试冒充。避免换语言、Web Dashboard、Agent Loop、强制外部 DB、自动更新或自动杀用户进程。

## 建议验收目标（先测基线，再确认门槛）

- 300 秒任务初次返回 <=10s（本地已接受，不表示完成），status 本地 P95 <=50ms；长任务 heartbeat/最后输出状态 5–10s 内可见，0 个虚构进度。
- 对同 key 的并发/网络重试，隔离 fixture 副作用计数精确为 1；客户端断开后的已完成结果可查；未知结果不重放。
- 100MiB 历史日志 follower 空闲不重复读取历史正文，新增数据按增量读；空闲 CPU/RSS、跟踪延迟 P95 <=500ms（本机 TTY）与长期内存无持续增长需实际测量。
- 真实盘日志开启与 follower 运行时短文件/Shell P95 不比同口径基线劣化超过 20% 或 2ms（取较宽者）；按三轮测量判定。大输出返回有界、错误尾部可查；敏感字段和权限测试通过。
- 状态/事件/history/审批分类一致，关观测后 report 正文不落盘。doctor 识别运行版本/实例，不把 200 当成功或把日志报错变成重复执行。
- 每阶段独立测试、文档与可回滚构建。先实施 M0–M2，再推进日志产品化，最后治理与发布。以下实施记录区分已实现、已验证与待验收的范围。


## 实施记录（2026-11-24）

### O1–O3：第一批交付

- REPORT 独立渲染；compact/normal/debug，reports-only，tail；成功 stderr 中性，失败尾部，短任务延迟显示起点。默认 prompts 30–60 秒有意义汇报，不保证宿主自动转录聊天。
- 增量 follower、跨 UTF-8 半行、轮转、截断、runtimeId；新 JSONL 0600（不修改历史文件）；观测写失败与真实执行结果分离，非零退出 history 不再记成功。
- 356 项回归通过，14 项跳过；候选二进制 12 项启动/生命周期测试通过，已验证真实报告回放。未部署正式服务。

### O4–O5：第二批交付

- 新增共享 ShellJobs（每个 Runtime 一个），run/status/wait/output/cancel；显式 run 要求调用者预生成 ID，默认 5s 等待，最大 10s，deadline 仍为独立 timeout。省略 action/ID 的旧桥接客户端仍同步返回，不具备防重保证。无新增 MCP 工具或第三方依赖。
- 同 session + operationId 的 command/cwd/timeout 指纹绑定审批和任务；真实执行前 exclusive ledger reservation，重复 run 复用内存/磁盘状态；不同参数拒绝。最终记录原子替换，崩溃后未知不重放。持久化只存最小结果元数据，不保存命令与输出；OBS=off 仍记录恢复所需状态。16 并发、64 个完成任务内存输出、4096 ledger 元数据容量上限；无自动删除。进程重启不恢复进程句柄或原始输出，不声称 OS 掉电耐久性或外部副作用恰好一次。
- 5s 真心跳（elapsed、UTF-8 字节数、lastOutputAt，无虚构百分比）；状态/等待/输出查询不刷工具流水或重复写 history。stdout/stderr 各 100000 字符，超出首尾各 50000；分页针对保留的快照，运行中截断后偏移不稳定。真实 HTTP close-before-finish 写 mcp-disconnected 普通诊断，不等同任务失败。
- Graceful stop 取消自己托管的活跃任务并等待退出或未知状态；显式 restart/drain 防误替换、等待审批持久化查询、全工具统一 operation 状态仍属 O6/O7 或 M1/M3/M6 后续，未宣称完成。现有启动替换机制尚未改变。
- 真实 HTTP 断线恢复、8 个并发重试副作用为 1、指纹冲突、审批绑定、超时/取消、心跳与终态单次记录、跨 Runtime 读取未知记录、真实 macOS arm64 发行二进制 SIGKILL 后查询最终结果且未知不重放，均通过；关闭 OBS 不生成观测文件。完整回归含候选二进制见本轮验收结果。120/270/300s 长任务与跨平台实机、真实远程桥接新 schema、100MiB follower 性能和长期 soak 待验收。
- 正式 Runtime/外部 tunnel/用户 prompts 与历史记录未替换，候选产物 dist/mcpx-lite-macos-arm64；继续 O6（详情、统计、隐私）及 O7（生命周期、发布门禁）。


### O6：观测查询、隐私与存储

- `logs show` 支持 operationId（跨 session 歧义拒绝）及 runtimeId:callId（完整或六位前缀）；旧裸数字 ID 不假装全局唯一。stats 按 terminal events 统计，取消/超时/未知分类、实际耗时样本及 P50/P95/max/≥30s、报告/审批/等待输入/复用分别计数。新增 session/tool/status/since/JSONL 筛选，先过滤再 tail；show/stats 查询流式扫描。默认 compact 隐藏 reused 事件，详细查询仍可看到。历史 running 不是活跃任务列表，实时 Runtime 状态留 O7。
- registry 将下游 input_required 记录为 waiting_input 而非完成，不保存 requestState 或任意结果 JSON；审批拒绝终态标为 cancelled；session create/close 关联 workspace/session。托管任务复用记录 reused，不重复完成事件/history。历史数据不修改、不推断旧调用唯一性或远程交付成功率。
- 新观测 schemaVersion=1，白名单字段；默认命令 1024 字符、输出每路 4096 字符，失败尾部；MCPX_LITE_OBS_CAPTURE=full 显式保留执行器已有界输出至 100000 字符。配置的鉴权 token 及常见凭证模式遮蔽，识别凭证命令/环境导出时抑制输出；并不保证任意秘密都可识别。report 原文保持（入口最多100万字符），OBS=off 仍不保存正文或普通观测。日志、history 使用相同已知凭证遮蔽，工具真实返回不修改。
- 50MiB JSONL 分段，无自动删除；POSIX 新文件 0600，新目录 0700，原有权限过宽的 JSONL 和 daemon 文本日志在新 writer 启动/写入时保留旧文件并归档，内容/旧权限不变。stats 显示全部 JSONL 容量及宽权限警告。增量 follower 跨托管分段继续读未消费的字节，最大单行 8MiB，避免坏记录无界内存。保留历史的总容量仍可能增长，保留周期/删除策略不自动实施。
- 真实磁盘基准：105897880 bytes（100.99MiB）合成历史，tail 1 首次回放 86.65ms；250ms poll、12 次新增记录 P95 191.14ms，append P95 3.47ms；2s 空闲同进程 CPU 23.88ms，RSS 初始 149569536/回放后159875072/跟踪后161284096 bytes（含 tsx 和 benchmark）。20 样本/场景、同机回环 HTTP 的内存/真实 JSONL P95：read 1.76/1.78ms、write 1.34/1.37、edit 1.39/1.50、shell 2.93/3.10、MCP cold 130.28/130.85、warm 1.85/2.09。不是远端端到端或三轮正式门禁。当前保留同步 append，避免无实测需求的异步队列；后续测量再决定。
- macOS arm64 候选二进制完整回归 373 passed、12 skipped。真实历史只读 stats 验证 rex-lite 1091 个历史终态，976 Shell P95 28370ms；12.28MiB 全局 JSONL，旧权限警告正确；无运行服务替换、无历史文件修改。新增 benchmark `pnpm exec tsx bench/observation.ts`，`MCPX_BENCH_OBSERVATION=disk pnpm exec tsx bench/performance.ts`。
- 下一阶段 O7：status/doctor、活跃任务查询、明确 drain/restart、下游连接生命周期、真实发行门禁及可回滚部署；仍需实际 bridge schema 验收、长任务与跨平台/soak。


### O7：运行生命周期与色彩层级（2026-11-24）

- 用户截图反馈 compact 色彩单一：保持单行成功摘要，恢复工具稳定语义色、命令青、成功绿/失败红/等待黄、≥3s 慢调用琥珀、耗时与 ID 弱化。REPORT 时间弱化、青色标题和正文边线；纯文本和 JSON 不增加 ANSI。40/60/80/160 列含中文宽度测试通过。
- status/doctor/ logs --active 使用本机私有控制 token 查询真实 Runtime；返回实例、PID、版本、运行配置、活跃工具/Shell、待审批数、连接数、RSS；doctor 补充 Session、日志容量和观测写失败警告。healthy 只表示控制口可达、未 draining、无已知观测写入失败；并非远端端到端保证。
- 默认 start 不替换既有实例；明确 --restart 才请求空闲关闭，执行前验证配置。当前 Runtime 忙时拒绝 stop/restart，接纳关闭后拒绝新工具；旧控制口不能查询活跃状态，不自动替换。仅清理 PID 已不存在的旧注册；不自动杀未知进程。外部 SIGTERM/SIGINT 仍取消受托管 Shell。测试包括真实候选二进制运行任务拒绝关闭/重启、审批等待拒绝关闭、空闲显式重启、崩溃结果恢复、未认证控制请求拒绝。
- 下游 SDK onclose 状态识别；失败/已关闭连接由显式 reload 清除，下一次显式请求建立连接，不重放不确定副作用。真实 stdio fixture 写一次 marker 后退出，失败可见；reload 后 echo 恢复，marker 仍只有一次。
- Session list 分页和 open/closed 过滤；close 清除待审批 token、下游信任与连接引用，不删除历史/终止 Shell。未改变 workspace 定位锚点、审批安全语义与现有 fetch base64-only ADR。
- 完整 macOS arm64 候选回归 377 passed / 12 skipped，typecheck、构建、diff check 通过。O1–O7 本地主体交付完成；真实远程桥接 schema、120/270/300s 长任务门禁、三轮性能比较、24h soak、跨平台实机、正式升级与回滚演练仍待验收。不宣称已完成全部发布门禁。未替换线上 Runtime 或 tunnel，未更改用户 prompts/历史日志，未提交 Git。

### 长任务专项验收（macOS arm64 候选，2026-11-24）

- 可复现入口：`MCPX_LITE_BINARY="$PWD/dist/mcpx-lite-macos-arm64" pnpm exec tsx bench/long-tasks.ts`。独立 home、回环 HTTP 端口、真实候选进程与独立 JSONL follower。三个真实定时输出子进程并行；每个首次 wait 请求主动中断、同 operationId 重试、完成后再次复用，检查文件副作用、History、call/done 单次记录。

| 目标秒数 | 实际 ms | 首次响应 ms | status P95 ms（样本） | follower P95 ms | 心跳次数 / 最大间隔 ms |
|---:|---:|---:|---:|---:|---:|
| 120 | 120045 | 5024 | 9.95 (23) | 231 | 24 / 5004 |
| 270 | 270041 | 5024 | 9.97 (53) | 246 | 53 / 5003 |
| 300 | 300044 | 5022 | 9.66 (59) | 231 | 59 / 5004 |

- 三任务均退出 0，每个仅执行一次、一个终态和一条 Shell history；完整运行 PASS，隔离 Runtime 已退出。另在并行期间真实读取 50 次，P95 2.38ms；新 follower 中途加入可继续接收真实心跳。无输出任务使用默认 120s deadline，实际 120004ms 返回 TIMEOUT / SIGKILL，输出 0 字节，不误报成功。
- 范围：本机回环 HTTP 和真实发行二进制，定时输出/等待负载，不代表 CPU 密集吞吐或远程 tunnel 端到端成功率。旧正式服务仍为 legacy PID 551；未替换服务、未改用户配置。远程 schema 刷新及实际桥接断线长任务仍待验收。
- 本次仅新增验收脚本与文档，未修改候选业务代码。原始验收记录保存在本机 `/tmp/mcpx-long-gate.BjJaha/`。


### AX 提示词与审批交互收尾

- 统一 common / approvalsOn / approvalsOff 工作契约与全部 10 个工具描述；突出 AGENTS.md/skill、报告时机、真实结果验收、托管 Shell operationId、未知结果不重放、用户授权与服务器静态规则的区别。审批关闭不等于用户授权，工具描述中的审批条件与实际配置一致。
- 强化 Shell、Session、下游 MCP 参数描述；取消审批在统一入口验证所属会话/工具并撤销 token，不能因改为无需审批路径而执行。token 与 decision 成对校验；未修改危险命令分类或下游信任粒度。
- 新安装使用空的稀疏覆盖文件 {}，随二进制继承新默认提示词；已有文件默认不动，显式 --refresh-prompts 备份后恢复继承。安装不重启 Runtime。CLI 预期失败输出简洁原因及旧服务切换指引，不显示 Bun 编译产物内部栈。
- 本轮完整候选回归 381 passed / 12 skipped，typecheck、macOS arm64 build、diff check 通过。用户此前已将正式服务切换至 PID 13412；本轮未重启、未覆盖实际提示词或正式二进制。仍需用户升级并刷新远端 Schema 后完成真实桥接验收。


### 远程桥接 P0–P2 验收（2026-11-24）

- 正式 Runtime PID 14385（0.1.0），新版 Schema 和全局提示词已生效。旧版 `shell output` 和 `read` 的业务 JSON 使用 `content` 字符串，直接 ChatGPT 工具调用返回空对象，而本机 HTTP 返回正常。三个同类正文结果改用 `outputText`、`fileText`、`skillText`，不提供旧字段别名；保留外层 MCP content blocks、write 输入和下游透传。实际远程 mcp_tool → 隔离候选服务验证 read 中文第二行、skills get 中文正文、shell output MIDDLE 与 nextOffset=13 正常返回。共同字段是已验证的触发条件，未检查宿主内部转换实现。直接正式工具验收需安装候选并刷新描述。隔离候选服务正常停止，正式服务未重启。
- 候选 TypeScript、macOS ARM64 构建、381 passed / 12 skipped 全量回归通过，新增分页边界断言。正式版本仍为改名前版本。
- 真实远程 cancel：操作 remote-cancel-probe-20261124-a1 在 2685ms 返回 cancelled/CANCELLED/SIGKILL，只有 START 输出，无末尾输出。
- 正式 Runtime 的 HTTP 请求故意在 1002ms 断开（本机客户端，不是共享 Tunnel 断开），随后通过 ChatGPT 以原 operationId 恢复，任务 remote-recovery-probe-20261124-a1 在 18011ms 成功，返回 START/RECOVERED，实际文件副作用仅一次。JSONL 为 call、running、reused、running、running、done；daemon 记录 mcp-disconnected。未故意中断共享 tunnel。
- 新增 `bench/soak.ts`（默认 86400 秒、30 秒周期，独立 home/port/候选/follower，确保不超出 ledger 上限；每周期真实执行、同 ID 重试、文件内容、终态事件、活跃任务及日志检查）。45 秒短测实际 45651ms，22 周期、22 终态、22 复用、0 失败、114 follower 行，周期 P95 79.13ms，RSS 首次 36078240/峰值与末次 48595640 bytes；此短测未证明资源平台期，24h 实测仍待执行。

- ChatGPT 真实远程 Shell 三个任务并行完成并按原 ID 复用：

| 目标秒数 | 实际 ms | 输出字节 | 心跳数 | 最大心跳间隔 ms | call/done/reused |
|---:|---:|---:|---:|---:|---|
| 120 | 120134 | 117 | 24 | 5002 | 1/1/1 |
| 270 | 270294 | 252 | 54 | 5008 | 1/1/1 |
| 300 | 300327 | 279 | 60 | 5005 | 1/1/1 |

所有任务退出 0，全部定时输出和 END 通过 ChatGPT 实际接收，未发生重复启动。长任务主流程与响应丢失后的跨客户端恢复通过；未故意中断整个 Tunnel。正式直接工具的新正文命名待用户安装候选验证；24h soak 与资源平台仍未完成。

### P0 正式部署验收

- 2026-11-24：确认无其他活跃任务及待审批后，通过标准空闲停止门禁切换正式 Runtime 14385 → 16083；候选 SHA-256 ac92086a4ea7b33039215613ed907465f83861c16ebffc8f43735f653f51054b 与安装文件一致，Doctor healthy，原 Tunnel PID 97737 不变。保留现有提示词、历史与会话。旧二进制及提示词备份于 ~/.local/state/mcpx-lite-release-backups/p0-20261124-st7ext2r/。
- ChatGPT 直接调用 read 返回 fileText；skills get 返回 skillText=SKILL_BODY_中文；shell output 返回 outputText=MIDDLE、offset=6、nextOffset=13、hasMore=true、retainedChars=17。三项直接桥接验收通过，P0 已正式修复。


### 独立 OAuth 接入（ADR-004）

Better Auth 1.7.27 单用户可选模式：Node 24 与 Bun 1.4.4 独立 PoC 通过，随后接入 src/oauth.ts、CLI、HTTP 边界、持久化 SQLite、精确回调 DCR 和客户端禁用。测试真实 HTTP 401/发现/PKCE/登录/同意/Token/刷新/工具执行/撤销，验证篡改回调、错误密码、未授权、关闭认证冲突和授权码重放拒绝。正式二进制未替换；本地 TTY 初始化和打包版 HTTPS canonical origin/loopback reverse proxy 模拟通过，未真正启动 Cloudflare 或进行 ChatGPT OAuth 登录。CIMD 暂不支持。

### OAuth CLI 简化

默认普通模式 ~/.mcpx-lite / 29090；--oauth 选择 ~/.mcpx-lite-oauth / 29091，适用启动、状态、doctor、logs、停止与重启；--auth oauth 兼容。oauth init/clients/revoke 默认使用同一 OAuth home，保留显式环境覆盖兼容性。无需设置环境变量。打包版独立 HOME、临时端口测试通过，两个 Runtime 同时运行，OAuth 重启及停止不影响普通模式；全量 385 passed / 12 skipped。正式服务未替换。
