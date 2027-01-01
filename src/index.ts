import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import type { OAuthRuntime } from './oauth.js';
import { basename, join } from 'node:path';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createApprovalCodec } from './approval.js';
import { checkBearer, AUTH_ENV, AUTH_FILE, loadAuthToken, type AuthState } from './auth.js';
import { createLogger, resolveLogLevel, type Logger, type LogLevel, type LogView } from './log.js';
import { LOG_STATUSES, sinceTimestamp, type LogFilter, type LogStatus } from './log-query.js';
import { runLogsCommand } from './logs.js';
import { createObservationRecorder, observationStorage } from './observation.js';
import { DEFAULT_PROMPTS, loadPrompts, type PromptConfig } from './prompts.js';
import { createMcpConnection } from './mcp-client.js';
import { McpManager } from './mcp-manager.js';
import { McpTrustStore } from './mcp-trust.js';
import { buildHandler, type Deps } from './server.js';
import { SessionStore } from './session.js';
import { SkillIndex, SKILLS_SUBDIR } from './skills.js';
import { createSystemTrashBackend } from './trash.js';
import { closeServer, prepareRuntimeStart, queryRuntime, startRuntimeControl, stopRuntime } from './runtime-control.js';
import { runtimeId } from './registry.js';
import manifest from '../package.json' with { type: 'json' };
import { ShellJobs } from './tools/shell-jobs.js';
import { UploadStore } from './uploads.js';
import { resolveUpdateExecutable, updateMcpxLite } from './update.js';
import { startDaemon } from './daemon.js';
import { OAUTH_PASSWORD_ENV } from './runtime-env.js';

export interface Config {
  host: string;
  port: number;
  home: string;
  globalSkillsDir: string;
  logLevel: LogLevel;
  observationLevel: LogLevel;
  approvalsEnabled: boolean;
  observationCapture?: 'preview' | 'full';
  /** 提示词配置文件：MCPX_LITE_PROMPTS 优先，默认 <home>/prompts.json */
  promptsPath: string;
}

export type CliMode = 'foreground' | 'daemon' | 'stop' | 'daemon-child' | 'logs' | 'auth' | 'status' | 'doctor' | 'update' | 'help';

export interface CliOptions extends LogFilter {
  command?: 'show' | 'stats';
  reference?: string;
  json?: boolean;
  mode: CliMode;
  port?: number;
  approvalsEnabled?: false;
  workspace?: string;
  follow?: boolean;
  view?: LogView;
  reportsOnly?: boolean;
  tail?: number;
  noAuth?: true;
  oauth?: true;
  restart?: true;
  activeOnly?: true;
}

export function parseCliArgs(args: string[]): CliOptions {
  const modes: Record<string, CliMode> = {
    '--daemon': 'daemon',
    '-d': 'daemon',
    '--stop': 'stop',
    '--daemon-child': 'daemon-child',
  };
  let mode: CliMode = 'foreground';
  let port: number | undefined;
  let approvalsEnabled: false | undefined;
  let workspace: string | undefined;
  let follow = false;
  let view: LogView | undefined;
  let reportsOnly = false;
  let tail: number | undefined;
  let noAuth = false;
  let oauth = false;
  let restart = false;
  let activeOnly = false;
  let command: 'show' | 'stats' | undefined;
  let reference: string | undefined;
  let json = false;
  const filter: LogFilter = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    // pnpm 会把 `pnpm start -- <args>` 里的 `--` 原样传给脚本，跳过它。
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') return { mode: 'help' };
    if (arg === 'logs') {
      if (mode !== 'foreground') throw new Error('Runtime arguments cannot be combined');
      mode = 'logs';
      continue;
    }
    if (arg === 'status' || arg === 'doctor') {
      if (mode !== 'foreground') throw new Error('Runtime arguments cannot be combined');
      mode = arg;
      continue;
    }
    if (arg === '--restart') { restart = true; continue; }
    if (arg === '--active') { activeOnly = true; continue; }
    if (arg === 'auth') {
      if (mode !== 'foreground') throw new Error('Runtime arguments cannot be combined');
      mode = 'auth';
      continue;
    }
    if (arg === 'update') {
      if (mode !== 'foreground') throw new Error('Runtime arguments cannot be combined');
      mode = 'update';
      continue;
    }
    if (mode === 'logs' && (arg === 'show' || arg === 'stats')) {
      if (command) throw new Error('Only one logs subcommand is allowed');
      command = arg;
      if (arg === 'show') {
        reference = args[++index];
        if (!reference || reference.startsWith('-')) throw new Error('logs show requires an operationId or runtimeId:callId');
      }
      continue;
    }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--session' || arg === '--tool' || arg === '--status' || arg === '--since') {
      const value = args[++index];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value`);
      if (arg === '--status') {
        if (!LOG_STATUSES.includes(value as LogStatus)) throw new Error(`Invalid --status: ${value}`);
        filter.status = value as LogStatus;
      } else if (arg === '--since') {
        sinceTimestamp(value); filter.since = value;
      } else if (arg === '--session') filter.session = value;
      else filter.tool = value;
      continue;
    }
    if (arg === '--oauth') { oauth = true; continue; }
    if (arg === '--auth') {
      if (args[++index] !== 'oauth') throw new Error('--auth supports oauth; use existing token configuration for Bearer auth');
      oauth = true;
      continue;
    }
    if (arg === '--no-auth') {
      noAuth = true;
      continue;
    }
    if (arg === '--workspace' || arg === '-w') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value`);
      workspace = value;
      index += 1;
      continue;
    }
    if (arg === '--view') {
      const value = args[++index];
      if (value !== 'compact' && value !== 'normal' && value !== 'debug') throw new Error('--view requires compact, normal or debug');
      view = value;
      continue;
    }
    if (arg === '--reports-only') { reportsOnly = true; continue; }
    if (arg === '--tail') {
      const value = Number(args[++index]);
      if (!Number.isInteger(value) || value < 1 || value > 10000) throw new Error('--tail requires 1–10000');
      tail = value;
      continue;
    }
    if (arg === '--follow' || arg === '-f') {
      follow = true;
      continue;
    }
    if (arg === '--no-approval') {
      approvalsEnabled = false;
      continue;
    }
    if (arg === '--port' || arg === '-p') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value`);
      if (!/^\d+$/.test(value)) throw new Error(`Invalid port: ${value}; valid port range is 1-65535`);
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid port: ${value}; valid port range is 1-65535`);
      }
      port = parsed;
      index += 1;
      continue;
    }

    const next = modes[arg];
    if (!next) throw new Error(`Unknown argument: ${arg}`);
    if (mode !== 'foreground') throw new Error('Runtime arguments cannot be combined');
    mode = next;
  }

  if (command && (follow || tail !== undefined || view !== undefined)) throw new Error('logs show/stats do not accept --follow, --tail or --view');
  const diagnostic = mode === 'status' || mode === 'doctor';
  if (oauth && (noAuth || mode === 'auth')) throw new Error('--oauth cannot be combined with --no-auth or the Bearer auth command');
  if (restart && mode !== 'foreground' && mode !== 'daemon') throw new Error('--restart only applies to start');
  if (activeOnly && (mode !== 'logs' || command || follow || view || reportsOnly || tail !== undefined || Object.keys(filter).length || workspace)) throw new Error('--active is a live query, not a historical filter');
  if (diagnostic && (port !== undefined || approvalsEnabled !== undefined || noAuth)) throw new Error('Diagnostics query actual runtime configuration, not CLI overrides');
  if (mode === 'update') {
    if (
      port !== undefined || approvalsEnabled !== undefined || workspace !== undefined || follow || noAuth || oauth ||
      view !== undefined || reportsOnly || tail !== undefined || restart || activeOnly || json ||
      command !== undefined || reference !== undefined || Object.keys(filter).length > 0
    ) {
      throw new Error('update cannot be combined with runtime or log arguments');
    }
  }
  const queryOptions = command || Object.keys(filter).length > 0 || (json && !diagnostic);
  if (mode !== 'logs' && queryOptions) throw new Error('Log query options only apply to logs');
  if (mode === 'auth') {
    if (port !== undefined || approvalsEnabled !== undefined || workspace !== undefined || follow || noAuth || view || reportsOnly || tail !== undefined) {
      throw new Error('auth cannot be combined with runtime arguments');
    }
  } else {
    if (noAuth && (mode === 'logs' || mode === 'stop')) {
      throw new Error('--no-auth cannot be combined with this mode');
    }
    if (mode !== 'logs' && (workspace !== undefined || follow || view || reportsOnly || tail !== undefined)) {
      throw new Error('Log view and filtering options only apply to logs');
    }
  }

  return {
    mode,
    ...(port === undefined ? {} : { port }),
    ...(approvalsEnabled === undefined ? {} : { approvalsEnabled }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(follow ? { follow: true } : {}),
    ...(view ? { view } : {}),
    ...(reportsOnly ? { reportsOnly: true } : {}),
    ...(tail === undefined ? {} : { tail }),
    ...(noAuth ? { noAuth: true } : {}),
    ...(oauth ? { oauth: true } : {}),
    ...(restart ? { restart: true } : {}),
    ...(activeOnly ? { activeOnly: true } : {}),
    ...(command ? { command } : {}),
    ...(reference ? { reference } : {}),
    ...(json ? { json: true } : {}),
    ...filter,
  };
}

export function getCliArgs(argv: string[] = process.argv): string[] {
  const entryIndex = argv.findIndex((arg) => basename(arg).toLowerCase() === 'bin.ts');
  if (entryIndex >= 1) return argv.slice(entryIndex + 1);
  if (/(?:^|[/\\])(?:\$bunfs|~BUN)[/\\]root[/\\]/i.test(argv[1] ?? '')) return argv.slice(2);
  return argv.slice(1);
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 29090;
const DEFAULT_HOME = join(homedir(), '.mcpx-lite');
const DEFAULT_OAUTH_HOME = join(homedir(), '.mcpx-lite-oauth');
const DEFAULT_OAUTH_PORT = 29091;

const HELP_TEXT = `mcpx-lite — 把本机文件、Shell 和其他 MCP 服务接入 AI 客户端的 MCP Runtime

用法：
  mcpx-lite [选项]                前台启动 MCP 服务
  mcpx-lite --daemon [选项]       后台启动（-d）
  mcpx-lite --stop                停止空闲 Runtime（忙时拒绝）
  mcpx-lite -d --restart          显式重启空闲 Runtime
  mcpx-lite status [--json]       实际运行状态
  mcpx-lite doctor [--json]       运行健康与存储诊断
  mcpx-lite logs --active         实时 Shell 任务 / 审批数量
  mcpx-lite logs [选项]           查看观测日志
  mcpx-lite logs show <id>        查看 operationId / runtimeId:callId 时间线
  mcpx-lite logs stats            统计已记录的终态事件
  mcpx-lite auth                  查看 Bearer token 与来源
  mcpx-lite update                更新已安装的独立二进制（GitHub Releases）
  mcpx-lite -d --oauth            启动 OAuth Runtime（独立目录和端口）
  mcpx-lite oauth init <origin> [redirect-uri ...]   本地终端初始化单用户 OAuth
                                 可选 MCPX_LITE_OAUTH_PASSWORD（初始化及启动时同步，8–128 字符）
  mcpx-lite oauth add-redirect <redirect-uri>  兼容旧配置；不限制客户端回调
  mcpx-lite oauth clients         查看注册的 OAuth 客户端
  mcpx-lite oauth revoke <client-id>  禁用指定客户端及其访问
  mcpx-lite --help                显示本帮助（-h）

选项：
  -p, --port <port>    监听端口（默认 29090；OAuth 29091；优先于 MCPX_LITE_PORT）
      --no-approval    关闭全部审批：危险操作直接执行
      --no-auth        跳过鉴权：即使配置了 token 也不校验（OAuth 已初始化时禁止）
      --oauth          选择独立 OAuth Runtime（启动、停止、状态、日志均适用）
                       默认 ~/.mcpx-lite-oauth，端口 29091；--auth oauth 为兼容别名
  -h, --help           显示本帮助并退出

logs 选项：
  -w, --workspace <path>   按 workspace 过滤（子串模糊匹配，路径存在时按 realpath 匹配）
  -f, --follow             持续追踪新记录
      --view <mode>       compact (默认) | normal | debug
      --reports-only      只显示 Agent 汇报
      --tail <count>      最近记录数 (默认 100)
      --session <id>      精确会话过滤
      --tool <name>       工具过滤
      --status <status>   事件状态（非活跃任务列表）
      --since <time>      1h / 30m / ISO 时间
      --json              JSONL；stats 输出 JSON 对象

auth：
  打印 token 来源与 token；未配置时提示如何配置
  配置方式：环境变量 MCPX_LITE_AUTH_TOKEN，或 ~/.mcpx-lite/auth.json（{"token":"..."}，0600）

update：
  查询 GitHub Releases 最新正式版本，校验 SHA256SUMS 后替换当前独立二进制
  支持平台：macOS arm64 / Linux x64 / Windows x64
  不检查、停止或重启 Runtime，不保留旧版本；仅适用于已安装的独立二进制

环境变量：
  MCPX_LITE_HOST            监听地址（默认 127.0.0.1）
  MCPX_LITE_PORT            监听端口覆盖（默认 29090；OAuth 29091）
  MCPX_LITE_HOME            数据目录覆盖（默认 ~/.mcpx-lite；OAuth ~/.mcpx-lite-oauth）
  MCPX_LITE_GLOBAL_SKILLS   全局 Skill 目录（默认 ~/.agents/skills）
  MCPX_LITE_LOG             普通日志级别：debug | info | off（默认 debug）
  MCPX_LITE_OBS             观测日志级别：debug | info | off（默认 debug）
  MCPX_LITE_OBS_CAPTURE     preview (默认) | full（仅保留有界 Shell 输出，仍遮蔽已知凭证）
  MCPX_LITE_APPROVALS       设为 off 关闭审批（默认 on）
  MCPX_LITE_AUTH_TOKEN      /mcp 的 Bearer token（优先于 auth.json）
  MCPX_LITE_PROMPTS         提示词配置文件路径（默认 <home>/prompts.json）

示例：
  mcpx-lite
  mcpx-lite --daemon --port 3000
  mcpx-lite logs -w ~/proj -f
  mcpx-lite auth
  mcpx-lite update
  mcpx-lite -d --no-auth
  mcpx-lite oauth init https://mcp.example.com
  mcpx-lite -d --oauth
  mcpx-lite doctor --oauth
  mcpx-lite logs --oauth -f
  mcpx-lite --stop --oauth
`;

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  portOverride?: number,
  approvalsOverride?: false,
  oauth = false,
): Config {
  const port = Number.parseInt(env['MCPX_LITE_PORT'] ?? '', 10);
  const approvalsEnabled = approvalsOverride ?? env['MCPX_LITE_APPROVALS']?.trim().toLowerCase() !== 'off';
  const home = env['MCPX_LITE_HOME']?.trim() || (oauth ? DEFAULT_OAUTH_HOME : DEFAULT_HOME);

  return {
    host: env['MCPX_LITE_HOST']?.trim() || DEFAULT_HOST,
    port: portOverride ?? (Number.isFinite(port) && port > 0 ? port : oauth ? DEFAULT_OAUTH_PORT : DEFAULT_PORT),
    home,
    globalSkillsDir: env['MCPX_LITE_GLOBAL_SKILLS']?.trim() || join(homedir(), SKILLS_SUBDIR),
    logLevel: resolveLogLevel(env['MCPX_LITE_LOG']),
    observationLevel: resolveLogLevel(env['MCPX_LITE_OBS']),
    observationCapture: env['MCPX_LITE_OBS_CAPTURE'] === 'full' ? 'full' : 'preview',
    approvalsEnabled,
    promptsPath: env['MCPX_LITE_PROMPTS']?.trim() || join(home, 'prompts.json'),
  };
}

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

function header(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(',');
  return value ?? '';
}

/**
 * 一个端口只提供 MCP 入口：POST /mcp → MCP 2026-07-28（Streamable HTTP）。
 * 默认其余路径 404；OAuth 模式额外开放授权路由。回环绑定启用 Host / Origin 校验。
 */
export function createHttpServer(deps: Deps, oauth?: OAuthRuntime): Server {
  const handler = buildHandler(deps);
  const nodeHandler = toNodeHandler(handler);
  const loopback = isLoopback(deps.config.host);
  const validateHost = loopback ? localhostHostValidation() : undefined;
  const validateOrigin = loopback ? localhostOriginValidation() : undefined;

  const server = createServer((req, res) => {
    if (oauth && deps.logger.observationLevel !== 'off' && req.method === 'POST' && req.url?.split('?')[0] === '/api/auth/oauth2/register') {
      res.once('finish', () => deps.logger.event('oauth-registration-http', { status: res.statusCode }));
      res.once('close', () => { if (!res.writableFinished) deps.logger.event('oauth-registration-http', { status: 'disconnected' }); });
    }
    void handle(req, res).catch(() => {
      deps.logger.event('http-handler-failed', { method: req.method ?? '' });
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"internal_error"}');
      else res.destroy();
    });
  });
  if (oauth) server.once('close', () => oauth.close());
  return server;

  async function handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) {
    if (validateHost && !validateHost(req, res)) return;
    if (oauth) {
      if (req.headers.origin && req.headers.origin !== oauth.origin) { res.writeHead(403).end(); return; }
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) { res.writeHead(400).end(); return; }
    } else if (validateOrigin && !validateOrigin(req, res)) return;

    const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
    if (pathname === '/mcp') {
      // 鉴权在进入 MCP handler 之前：未通过时不解析 JSON-RPC，也不触碰 session。
      if (oauth && !(await oauth.authorize(req, res))) return;
      if (deps.auth.token && !checkBearer(req.headers.authorization, deps.auth.token)) {
        deps.logger.event('mcp-unauthorized', { method: req.method ?? '' }, 'debug');
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer realm="mcpx-lite"',
        });
        res.end('{"error":"unauthorized"}');
        return;
      }
      // 入站观测：谁在用、调哪个方法/工具、什么状态、耗时多久（debug 级诊断，不淹没工具卡片）
      const startedAt = Date.now();
      res.once('close', () => {
        if (!res.writableFinished) deps.logger.event('mcp-disconnected', {
          method: req.method ?? '', rpc: header(req.headers['mcp-method']),
          name: header(req.headers['mcp-name']), ms: Date.now() - startedAt,
        }, 'debug');
      });
      res.once('finish', () => {
        deps.logger.event(
          'mcp-request',
          {
            method: req.method ?? '',
            rpc: header(req.headers['mcp-method']),
            name: header(req.headers['mcp-name']),
            protocol: header(req.headers['mcp-protocol-version']),
            status: res.statusCode,
            ms: Date.now() - startedAt,
          },
          'debug',
        );
      });
      void nodeHandler(req, res);
      return;
    }

    if (oauth) { await oauth.handle(req, res); return; }
    deps.logger.event('http-not-found', { method: req.method ?? '', path: pathname });
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  }
}

function createDeps(
  config: Config,
  logger?: Logger,
  auth: AuthState = { source: 'none' },
  prompts: PromptConfig = DEFAULT_PROMPTS,
): { deps: Deps; logger: Logger } {
  const resolvedLogger =
    logger ??
    createLogger({
      level: config.logLevel,
      observationLevel: config.observationLevel,
      capture: config.observationCapture,
      secrets: auth.token ? [auth.token] : [],
      record: createObservationRecorder(config.home),
    });

  return {
    logger: resolvedLogger,
    deps: {
      sessions: new SessionStore({ home: config.home }),
      shellJobs: new ShellJobs(config.home),
      uploads: new UploadStore(config.home),
      activity: { active: 0, draining: false },
      skills: new SkillIndex({ globalSkillsDir: config.globalSkillsDir }),
      auth,
      logger: resolvedLogger,
      approvals: createApprovalCodec({ enabled: config.approvalsEnabled }),
      mcpManager: new McpManager({ connect: createMcpConnection }),
      mcpTrust: new McpTrustStore(),
      mcpGlobalPath: join(homedir(), '.agents', 'mcp.json'),
      trashBackend: createSystemTrashBackend(),
      prompts,
      config: { host: config.host, port: config.port, approvalsEnabled: config.approvalsEnabled },
    },
  };
}

export function createShutdownHandler(opts: {
  logger: Pick<Logger, 'event'>;
  manager: { closeAll(): Promise<void> };
  shellJobs?: { closeAll(): Promise<void> };
  uploads?: { clearAll(): Promise<void> };
  server: { close(done: (error?: Error) => void): unknown };
  control?: { close(): Promise<void> };
  exit: (code: number) => void;
}) {
  let shutdownPromise: Promise<void> | undefined;
  return (signal: string): Promise<void> => {
    shutdownPromise ??= (async () => {
      opts.logger.event('shutdown', { signal });
      await opts.shellJobs?.closeAll();
      await opts.uploads?.clearAll();
      await opts.manager.closeAll();
      await closeServer(opts.server);
      await opts.control?.close();
      opts.exit(0);
    })();
    return shutdownPromise;
  };
}

export async function main(args: string[] = getCliArgs()): Promise<void> {
  if (args[0] === 'oauth') {
    const { addOAuthRedirect, initializeOAuth, oauthClients, revokeOAuthClient } = await import('./oauth.js');
    const home = loadConfig(process.env, undefined, undefined, true).home;
    const [_, action, value, redirect, ...extra] = args;
    if (action === 'init' && value) {
      if (!process.stdout.isTTY) throw new Error('Run oauth init in a local interactive terminal');
      const ownerPassword = process.env[OAUTH_PASSWORD_ENV];
      const result = await initializeOAuth(home, value, redirect, extra, ownerPassword);
      const passwordNotice = ownerPassword === undefined ? `Owner password (save privately): ${result.password}\n` : 'Owner password supplied through environment (not displayed).\n';
      process.stdout.write(`OAuth initialized for ${result.origin}/mcp\n${passwordNotice}Start with mcpx-lite -d --oauth.\n`);
    } else if (action === 'add-redirect' && value && !redirect && !extra.length) {
      await addOAuthRedirect(home, value);
      process.stdout.write('OAuth redirect saved for compatibility; client callbacks are not restricted by this setting.\n');
    } else if (action === 'clients' && !value) {
      process.stdout.write(JSON.stringify(await oauthClients(home), null, 2) + '\n');
    } else if (action === 'revoke' && value && !redirect && !extra.length) {
      await revokeOAuthClient(home, value);
      process.stdout.write('OAuth client disabled\n');
    } else {
      throw new Error('Usage: mcpx-lite oauth init <origin> [redirect-uri ...] | oauth add-redirect <redirect-uri> | oauth clients | oauth revoke <client-id>');
    }
    return;
  }
  const cli = parseCliArgs(args);
  const config = loadConfig(process.env, cli.port, cli.approvalsEnabled, cli.oauth);
  if (cli.mode === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (cli.mode === 'update') {
    const executablePath = resolveUpdateExecutable(process.execPath, process.argv[1] ?? '');
    const result = await updateMcpxLite({
      currentVersion: manifest.version,
      platform: process.platform,
      arch: process.arch,
      executablePath,
    });
    if (result.status === 'up-to-date') {
      process.stdout.write(`mcpx-lite is up to date (${result.currentVersion})\n`);
    } else {
      process.stdout.write(`Updated mcpx-lite ${result.currentVersion} -> ${result.latestVersion} at ${result.executablePath}\n`);
      process.stdout.write('Running processes were not restarted; stop and restart them manually to use the new version.\n');
    }
    return;
  }
  if (cli.mode === 'stop') {
    const stopped = await stopRuntime(config.home);
    process.stdout.write(stopped ? 'mcpx-lite stopped\n' : 'mcpx-lite is not running\n');
    return;
  }
  if (cli.mode === 'status' || cli.mode === 'doctor' || cli.activeOnly) {
    const runtime = await queryRuntime(config.home);
    const details = runtime.details;
    const doctor = cli.mode === 'doctor';
    const storage = doctor ? await observationStorage(config.home) : undefined;
    const sessions = doctor ? await new SessionStore({ home: config.home }).list() : undefined;
    const warnings: string[] = [];
    if (details?.authentication === 'disabled') warnings.push('Authentication disabled');
    if (details?.approvals === 'disabled') warnings.push('Approvals disabled');
    if (details?.observation === 'off') warnings.push('Observation disabled');
    if (details?.observationWriteFailed === true) warnings.push('Observation write failed');
    if (storage?.nonPrivateFiles.length) warnings.push('Historical observation files have permissive permissions');
    const health = runtime.state === 'running' && details?.draining === false && details?.observationWriteFailed !== true;
    const value = { ...runtime, ...(doctor ? { healthy: health, warnings, storage,
      sessions: { total: sessions!.length, open: sessions!.filter(s => !s.closedAt).length } } : {}) };
    if (cli.json) process.stdout.write(JSON.stringify(value, null, 2) + '\n');
    else {
      process.stdout.write(`mcpx-lite · ${runtime.state}${runtime.pid ? ' · PID ' + runtime.pid : ''}\n`);
      if (details) {
        if (!cli.activeOnly) process.stdout.write(`Version ${details.version} · instance ${details.runtimeId} · ${details.host}:${details.port}\nAuthentication ${details.authentication} · approvals ${details.approvals} · observation ${details.observation}\n`);
        process.stdout.write(`Active calls ${details.activeCalls} · pending approvals ${details.pendingApprovals} · draining ${details.draining}\n`);
        const operations = details.activeOperations as { operationId: string; sessionId: string; durationMs: number; recoverable: boolean }[];
        for (const op of operations ?? []) process.stdout.write(`  ${op.operationId} · ${op.sessionId} · ${op.durationMs}ms${op.recoverable ? '' : ' · legacy synchronous'}\n`);
        if (!operations?.length) process.stdout.write('No active shell operations\n');
        if (!cli.activeOnly) process.stdout.write('Downstream MCP: ' + JSON.stringify(details.connections) + '\n');
      } else process.stdout.write('Live details unavailable; no operation status inferred from historical logs.\n');
      if (doctor) process.stdout.write(`Health: ${health ? 'running' : 'not verified'} · sessions ${sessions!.length} · observation ${storage!.bytes} bytes / ${storage!.segments} segments\n` +
        warnings.map(warning => 'Warning: ' + warning + '\n').join(''));
    }
    if (doctor && !health) process.exitCode = 1;
    return;
  }
  if (cli.mode === 'logs') {
    await runLogsCommand({ ...cli, home: config.home });
    return;
  }
  if (cli.mode === 'auth') {
    const state = await loadAuthToken({ env: process.env, home: config.home });
    if (!state.token) {
      process.stdout.write(`auth disabled: no token in ${AUTH_ENV} or ${join(config.home, AUTH_FILE)}\n`);
      process.stdout.write(
        `set ${AUTH_ENV} or write {"token":"..."} to ${join(config.home, AUTH_FILE)} to enable it\n`,
      );
      return;
    }
    const source = state.source === 'env' ? AUTH_ENV : join(config.home, AUTH_FILE);
    process.stdout.write(`auth: ${source}\ntoken: ${state.token}\n`);
    return;
  }
  // A configured public OAuth endpoint must not accidentally fall back to unauthenticated MCP.
  const oauthConfigured = await stat(join(config.home, 'oauth')).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (oauthConfigured && !cli.oauth) throw new Error('OAuth storage exists; start with --oauth or select a separate data directory');
  if (cli.oauth) {
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) throw new Error('OAuth mode must bind loopback; terminate HTTPS at the reverse proxy');
    try { await (await import('./oauth.js')).loadOAuthConfig(config.home); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('OAuth initialization missing or incomplete; inspect ' + config.home + ' or run mcpx-lite oauth init <https-origin> for a new profile');
      throw error;
    }
  }
  if (cli.mode === 'daemon') {
    await loadPrompts({ path: config.promptsPath });
    if (!cli.noAuth && !cli.oauth) await loadAuthToken({ env: process.env, home: config.home });
    await prepareRuntimeStart(config.home, cli.restart);
    await startDaemon(args.filter(arg => arg !== '--restart'), config);
    return;
  }

  const prompts = await loadPrompts({ path: config.promptsPath });
  const auth = cli.noAuth || cli.oauth
    ? { source: 'none' as const }
    : await loadAuthToken({ env: process.env, home: config.home });
  await prepareRuntimeStart(config.home, cli.restart);
  const { deps, logger } = createDeps(config, undefined, auth, prompts);
  const oauthPassword = cli.oauth ? process.env[OAUTH_PASSWORD_ENV] : undefined;
  if (cli.oauth && oauthPassword !== undefined) delete process.env[OAUTH_PASSWORD_ENV];
  const oauth = cli.oauth ? await (await import('./oauth.js')).createOAuth(config.home, logger, oauthPassword) : undefined;
  const server = createHttpServer(deps, oauth);

  await new Promise<void>((ready, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', onError);
      ready();
    });
  });

  let shutdown: (signal: string) => Promise<void> = async () => undefined;
  let control: Awaited<ReturnType<typeof startRuntimeControl>>;
  try {
    control = await startRuntimeControl(config.home, () => shutdown('CONTROL'), {
      status: () => ({
        pid: process.pid, version: manifest.version, runtimeId, uptimeSeconds: Math.round(process.uptime()),
        host: config.host, port: config.port, authentication: oauth ? 'oauth' : auth.token ? 'enabled' : 'disabled',
        approvals: config.approvalsEnabled ? 'enabled' : 'disabled', observation: config.observationLevel,
        capture: config.observationCapture ?? 'preview', observationWriteFailed: logger.observationWriteFailed, activeCalls: deps.activity!.active,
        draining: deps.activity!.draining, pendingApprovals: deps.approvals.pendingCount(),
        activeOperations: deps.shellJobs.activeOperations(), connections: deps.mcpManager.connectionCounts(),
        rssBytes: process.memoryUsage.rss(),
      }),
      admitShutdown: () => {
        if (deps.activity!.active || deps.shellJobs.activeCount || deps.approvals.pendingCount()) return false;
        deps.activity!.draining = true;
        return true;
      },
    });
  } catch (error) {
    await deps.mcpManager.closeAll();
    await closeServer(server);
    throw error;
  }

  await deps.uploads.clearAll();

  logger.event('listening', {
    host: config.host,
    port: config.port,
    home: config.home,
    skills: config.globalSkillsDir,
    log: logger.level,
    observationCapture: config.observationCapture ?? 'preview',
  });
  if (!config.approvalsEnabled) {
    logger.event('warning', {
      message: '审批已关闭：危险 shell、越界文件操作、trash 与 MCP 首次连接/调用将不再等待确认',
    });
  }
  if (oauth) {
    logger.event('auth-enabled', { source: 'oauth', resource: oauth.origin + '/mcp' });
  } else if (cli.noAuth) {
    logger.event('auth-disabled', { reason: '--no-auth' });
  } else if (auth.token) {
    logger.event('auth-enabled', { source: auth.source });
  }
  if (!isLoopback(config.host)) {
    logger.event('warning', {
      message: auth.token
        ? '绑定非回环地址：/mcp 要求 Authorization: Bearer <token>'
        : '绑定非回环地址且无鉴权：任何能访问该端口的客户端都可以读写本机文件',
    });
  }

  shutdown = createShutdownHandler({
    logger,
    manager: deps.mcpManager,
    shellJobs: deps.shellJobs,
    uploads: deps.uploads,
    server,
    control,
    exit: (code) => process.exit(code),
  });
  process.on('SIGINT', () => { deps.activity!.draining = true; void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { deps.activity!.draining = true; void shutdown('SIGTERM'); });
}
