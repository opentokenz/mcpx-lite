# `mcpx-lite update` 命令与三平台发布流水线

> 状态：已实现并完成本机验证（2027-01-01）；验证范围与平台缺口见文末「实施记录」。用户已确认范围：只发布/更新 **Linux x64、Windows x64、macOS arm64** 三个平台；`update` 不检查 Runtime 状态直接替换；不保留版本备份、不提供 rollback。

## Goal

为已安装的独立二进制提供 `mcpx-lite update`：查询 GitHub Releases 最新正式版本，按当前平台下载对应产物与 `SHA256SUMS`，校验后原子替换当前可执行文件；并新增 Release workflow，仅在推送匹配的 `vX.Y.Z` tag 时构建并发布上述三个平台的产物与校验文件。

## Context

已核对当前代码与仓库（2027-01-01）：

- 仓库为公开的 `opentokenz/mcpx-lite`，目前没有 git tag、GitHub Release 或 release workflow；现有 `.github/workflows/windows.yml` 只做 Windows CI。
- `src/index.ts` 的 CLI 模式包含 foreground/daemon/stop/logs/auth/status/doctor/help；`getCliArgs` 已用 Bun standalone 路径特征判断已编译入口（`$bunfs` / `~BUN/root`）。`package.json` 的 `version`（当前 `0.1.0`）通过 `manifest` 编译进二进制。
- 现有构建脚本产出：`mcpx-lite-linux-x64`、`mcpx-lite-win-x64.exe`、`mcpx-lite-macos-arm64`，以及其它平台（本次发布流水线不使用）产物。
- `install.sh` 当前将二进制原子安装到 `~/.local/bin/mcpx-lite` 并保留 `<home>/prompts.json` 稀疏覆盖；本命令不修改任何 home、session、日志、auth 或 prompts 数据。
- Runtime 生命周期由独立进程承载；用户决定 `update` **不检查** Runtime 状态。POSIX 替换运行中二进制后旧进程继续运行旧代码；Windows 文件锁定由 OS 错误/改名策略处理。

## Scope

### In

- `mcpx-lite update` CLI 模式、帮助文本与参数冲突校验。
- 版本比较、GitHub Release 查询、三平台资产映射、流式下载、`SHA256SUMS` 校验、原子替换。
- Windows 下运行中 `.exe` 的改名替换与残留 `.old-*` 清理策略。
- `.github/workflows/release.yml`：tag 校验、测试门禁、三平台构建、`SHA256SUMS` 与 GitHub Release 发布。
- 测试（本地 HTTP fixture，不依赖真实 GitHub）、README、ADR-009 与计划实施记录。

### Out

- 其它平台（macOS x64、Linux arm64、Windows arm64）的发布与 `update` 支持；`update` 对这些平台明确报不支持。
- 自动停止/重启 Runtime；版本备份、回滚命令；签名校验（仅 SHA-256 完整性校验）；`--check` / `--force` / 指定版本；自动更新；从源码仓库重建；修改 `prompts.json`。

## Decisions

### CLI 契约

```text
mcpx-lite update
```

- 解析为独立 mode `update`，不能与 Runtime/日志/认证参数组合（`--port`、`-d`、`--restart`、`--oauth`、`--no-auth`、`--no-approval`、`logs` 过滤参数、`--json` 等）。
- 不加载 prompts/auth，不依赖 profile；只处理程序可执行文件。
- 只在 Bun 编译后的独立二进制中可用（复用 `$bunfs` / `~BUN/root` 入口判断）；源码方式（`pnpm start`、`tsx src/bin.ts`）明确拒绝并提示使用 `./install.sh`。
- 输出当前版本、目标路径、更新结果，并提醒运行中的 Runtime 未被检查/重启；退出码：成功 0，失败非 0。

### 版本与资产映射

- 当前版本来自编译进二进制的 `manifest.version`；release tag 必须为 `v<major>.<minor>.<patch>`（严格 semver，三段非负整数）。
- 只接受 `releases/latest`（GitHub 已排除 draft/prerelease）；tag 非法、无 release、网络/API/JSON 错误均失败且不修改文件。
- 当前版本 >= 最新版本：返回 up-to-date，退出 0，不请求资产或校验文件。
- 资产映射仅三项：

| 平台/架构 | Release 资产名 |
| --- | --- |
| `darwin` / `arm64` | `mcpx-lite-macos-arm64` |
| `linux` / `x64` | `mcpx-lite-linux-x64` |
| `win32` / `x64` | `mcpx-lite-win-x64.exe` |

- 其它平台/架构在发起网络请求前直接报不支持。

### 下载、校验与替换

- GitHub API 端点为 `https://api.github.com/repos/opentokenz/mcpx-lite/releases/latest`；使用 `User-Agent: mcpx-lite/<version>`，带必要 `Accept` 头；不新增环境变量或 token 配置；错误信息可区分 404 / 403 / 429。
- 最新 release 必须同时包含目标平台资产与 `SHA256SUMS`；`SHA256SUMS` 采用 `sha256sum` 文本格式（64 位十六进制 + 两空格或 ` *` + 文件名），拒绝空条目/格式错误/重名/缺失；先下载并解析校验文件，再下载二进制。
- 资产流式写入目标可执行文件同目录的临时文件（`.mcpx-lite.update-<random>`），同时计算 SHA-256；校验不匹配、HTTP 失败或写入失败都要关闭并删除临时文件，原可执行文件保持不变。
- 目标路径为 `realpath(process.execPath)`；要求是普通文件。POSIX 保留原可执行权限位；使用 `rename(temp, target)` 原子替换，目录不可写则报错且不自动提权。
- Windows：先清理同目录残留的 `<basename>.old-*`（尽力而为）；将当前 exe 改名为 `<target>.old-<random>`，再把临时文件改名为目标路径；第二步失败则尽力恢复旧文件并删除临时文件；成功后尽力删除 `.old` 文件，仍被运行进程占用时留待下次 update 清理。若系统拒绝改名，报告错误并保留原文件。
- 不检查 Runtime：`update` 不调用 status/stop/restart，不改动 Runtime 注册或数据；输出明确提醒旧进程需手动重启。POSIX 上替换正在运行的可执行文件不阻断旧进程；Windows 上被占用的文件由 OS 错误处理。
- 不保留备份/回滚；成功后目标目录只应有目标文件（Windows 被占用时可能暂留 `.old-*`，无回滚语义）。
- 不修改 `<home>/prompts.json`；新二进制自带的默认提示词随版本生效，本地稀疏覆盖保持原样。

### Release workflow

- 新增 `.github/workflows/release.yml`，触发条件为 `push: tags: ['v*']`。
- `verify` 任务（ubuntu-latest）：校验 `v<package.json version>` 与 tag 完全一致，运行 `pnpm typecheck` 与 `pnpm test`；沿用 Node 24、pnpm 12.5.1、Bun 1.4.4 与 lockfile 配置。
- 三个构建任务并行（均 `contents: read`，通过后上传 artifact）：
  - ubuntu-latest：`pnpm build:linux:x64` → `dist/mcpx-lite-linux-x64`
  - macos-latest：`pnpm build:macos:arm64` → `dist/mcpx-lite-macos-arm64`
  - windows-latest：按现有 Windows CI 方式在 `$env:USERPROFILE` 下执行 `bun build --compile --target=bun-windows-x64` → `dist/mcpx-lite-win-x64.exe`
- `publish` 任务（ubuntu-latest，仅此任务 `contents: write`）：下载三个 artifact，生成 LF 换行的 `SHA256SUMS`（三项，按文件名排序），使用 runner 自带 `gh` 创建或更新 tag 对应 Release 并上传三个二进制与 `SHA256SUMS`；重复运行允许覆盖同一 release 资产。
- 只发布三个平台；不构建其它平台（现有 `windows.yml` 仍保留，不变）。

### 测试与验证

- `src/update.ts` 提供可注入 `platform/arch/executablePath/currentVersion/releaseApiUrl` 的核心函数，测试使用本地 HTTP server 模拟 GitHub API 与资产，不访问真实网络。
- 覆盖：版本比较/up-to-date、三平台映射与不支持平台、成功替换与权限保留、symlink 目标解析、`SHA256SUMS` 缺失/格式错误/条目缺失/校验不匹配、HTTP 404/403/500、非法 tag/JSON、临时文件清理、Windows 改名分支与残留清理、源码模式拒绝、CLI 参数解析与冲突拒绝。
- 工程门禁：`pnpm typecheck`、`pnpm test`、`git diff --check`；构建 `pnpm build:macos:arm64` 并用 `MCPX_LITE_BINARY` 运行打包测试。

## 验收

| 编号 | 场景 | 期望 |
| --- | --- | --- |
| AC-1 | `mcpx-lite update` 解析 | 返回 mode update；出现在 `--help`；与 runtime/log/auth 参数组合报错 |
| AC-2 | 源码运行 | 通过 tsx/Node 直接运行源码执行 `update` 明确拒绝，不发起网络请求 |
| AC-3 | 版本最新/当前更高 | 返回 up-to-date，退出 0，不下载资产/校验文件 |
| AC-4 | 有新版本 | 下载目标平台资产与 `SHA256SUMS`，校验通过，原子替换并可执行；输出提醒未重启 Runtime |
| AC-5 | 平台映射 | linux x64 / win32 x64 / darwin arm64 各下载对应资产；其它平台架构在请求前报不支持 |
| AC-6 | 校验失败与缺失 | 缺少资产/SHA256SUMS/条目、格式错误、哈希不匹配、HTTP/API/JSON/tag 错误均失败；原文件不变、临时文件清理 |
| AC-7 | 路径与权限 | 目标路径解析 symlink 到真实文件；POSIX 保留原权限并原子替换；目录不可写报错且不保留临时文件 |
| AC-8 | 不触碰状态 | update 不查询/停止/重启 Runtime，不修改 home/session/auth/logs/prompts |
| AC-9 | Windows 分支 | 改名替换与失败恢复逻辑可测试；残留 `.old-*` 清理；原生 Windows 行为需在 Windows 环境验证 |
| AC-10 | Release workflow | tag 与 package.json 版本一致时才通过；仅构建并发布 linux x64 / windows x64 / macos arm64 与 SHA256SUMS |
| AC-11 | 回归与门禁 | `pnpm typecheck`、`pnpm test`、`git diff --check` 通过；macOS arm64 候选二进制与 `MCPX_LITE_BINARY` 打包测试通过；文档/ADR 同步 |

## 任务

1. **T1 核心 `src/update.ts`**：版本解析/比较、平台映射、GitHub Release 查询、SHA256SUMS 解析、流式下载校验、临时文件清理、POSIX/Windows 替换、可注入选项。
2. **T2 CLI 接线 `src/index.ts`**：mode update、参数冲突校验、help 文本、`update` 早期分支与输出；保持其它模式行为不变。
3. **T3 测试 `test/update.test.ts`、`test/cli.test.ts`**：本地 HTTP 资产服务器 + 隔离临时目录覆盖 AC-1 至 AC-9。
4. **T4 发布 workflow `.github/workflows/release.yml`**：三平台构建、tag 校验、SHA256SUMS、gh release 发布。
5. **T5 文档**：README、help、`docs/decision-memory/DECISIONS.md`（ADR-009，next-adr-id 010）、本计划实施记录。
6. **T6 验证**：typecheck/test/diff check、候选二进制打包测试、diff 自审；未提交、未部署。

## 风险与决定

- **无签名、无回滚**：SHA256SUMS 与资产同源，防损坏/错配，不防 GitHub 账号或 release 被篡改；替换失败保持原文件，成功无旧版可回退。
- **不检查 Runtime**：运行中的旧 Runtime 继续使用旧版本直到手动重启；POSIX 可替换运行中文件，Windows 可能因文件锁失败并提示关闭进程后重试。
- **Windows 自替换验证缺口**：改名/锁定行为需原生 Windows 验证；本地仅覆盖逻辑分支与测试。
- **版本发布纪律**：当前 `0.1.0` 且无 release；首次发布需先把 `package.json` 版本提升到大于已安装版本并推送匹配 tag。
- **GitHub 匿名 API 限制**：未认证查询每小时 60 次；手动更新足够，403/429 明确提示。
- **prompts 覆盖**：旧版完整提示词覆盖文件不会被 update 自动刷新；需要时手动运行 `install.sh --refresh-prompts`。

## 实施记录（2027-01-01）

- 新增：`src/update.ts`（版本解析/比较、三平台资产映射、GitHub Release 查询、SHA256SUMS 解析、流式下载校验、POSIX 原子替换、Windows 改名替换与残留清理）、`test/update.test.ts`（本地 HTTP fixture）、`.github/workflows/release.yml`（verify + 三平台构建 + publish）。
- CLI：`src/index.ts` 增加 `update` mode、参数冲突校验、help 文本与执行入口；`test/cli.test.ts` 增加模式解析与源码入口拒绝测试。
- 文档：`README.md` 增加「更新已安装程序」与发布流程说明；`docs/decision-memory/DECISIONS.md` 增加 ADR-009（`next-adr-id` 010）。
- 本机 macOS arm64 验证：
  - `pnpm typecheck` 通过；`git diff --check` 通过；`release.yml` YAML 解析通过（verify / build-linux / build-macos / build-windows / publish）。
  - 源码 `pnpm test`：46 passed / 2 skipped 文件，446 passed / 18 skipped 用例。
  - 候选二进制：`pnpm build:macos:arm64` 成功；`MCPX_LITE_BINARY=dist/mcpx-lite-macos-arm64 pnpm test`：46 passed / 2 skipped 文件，451 passed / 13 skipped 用例；打包二进制 `--help` 含 update 说明。
- 未验证：Windows/Linux 原生平台上的实际替换与 Release workflow 远端运行（未推送 tag/release）；未提交、未部署，未触碰运行中 Runtime。

## 批准状态

Approval: IMPLEMENTATION REQUESTED — 2027-01-01 用户要求只针对 Linux x64、Windows x64、macOS arm64 落地计划并实现；已完成实现与本机验证，尚未提交、部署。
