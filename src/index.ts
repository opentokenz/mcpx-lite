import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createApprovalCodec } from './approval.js';
import { checkBearer, AUTH_ENV, AUTH_FILE, loadAuthToken, type AuthState } from './auth.js';
import { createLogger, resolveLogLevel, type Logger, type LogLevel } from './log.js';
import { runLogsCommand } from './logs.js';
import { createObservationRecorder } from './observation.js';
import { DEFAULT_PROMPTS, loadPrompts, type PromptConfig } from './prompts.js';
import { createMcpConnection } from './mcp-client.js';
import { McpManager } from './mcp-manager.js';
import { McpTrustStore } from './mcp-trust.js';
import { buildHandler, type Deps } from './server.js';
import { SessionStore } from './session.js';
import { SkillIndex, SKILLS_SUBDIR } from './skills.js';
import { createSystemTrashBackend } from './trash.js';
import { closeServer, startRuntimeControl, stopRuntime } from './runtime-control.js';
import { startDaemon } from './daemon.js';

export interface Config {
  host: string;
  port: number;
  home: string;
  globalSkillsDir: string;
  logLevel: LogLevel;
  observationLevel: LogLevel;
  approvalsEnabled: boolean;
  /** 提示词配置文件：MCPX_LITE_PROMPTS 优先，默认 <home>/prompts.json */
  promptsPath: string;
}

export type CliMode = 'foreground' | 'daemon' | 'stop' | 'daemon-child' | 'logs' | 'auth' | 'help';

export interface CliOptions {
  mode: CliMode;
  port?: number;
  approvalsEnabled?: false;
  workspace?: string;
  follow?: boolean;
  noAuth?: true;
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
  let noAuth = false;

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
    if (arg === 'auth') {
      if (mode !== 'foreground') throw new Error('Runtime arguments cannot be combined');
      mode = 'auth';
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

  if (mode === 'auth') {
    if (port !== undefined || approvalsEnabled !== undefined || workspace !== undefined || follow || noAuth) {
      throw new Error('auth cannot be combined with runtime arguments');
    }
  } else {
    if (noAuth && (mode === 'logs' || mode === 'stop')) {
      throw new Error('--no-auth cannot be combined with this mode');
    }
    if (mode !== 'logs' && (workspace !== undefined || follow)) {
      throw new Error('--workspace and --follow only apply to logs');
    }
  }

  return {
    mode,
    ...(port === undefined ? {} : { port }),
    ...(approvalsEnabled === undefined ? {} : { approvalsEnabled }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(follow ? { follow: true } : {}),
    ...(noAuth ? { noAuth: true } : {}),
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

const HELP_TEXT = `mcpx-lite — 把本机文件、Shell 和其他 MCP 服务接入 AI 客户端的 MCP Runtime

用法：
  mcpx-lite [选项]                前台启动 MCP 服务
  mcpx-lite --daemon [选项]       后台启动（-d）
  mcpx-lite --stop                停止已注册的后台进程
  mcpx-lite logs [选项]           查看观测日志
  mcpx-lite auth                  查看 Bearer token 与来源
  mcpx-lite --help                显示本帮助（-h）

选项：
  -p, --port <port>    监听端口（默认 29090；优先于 MCPX_LITE_PORT）
      --no-approval    关闭全部审批：危险操作直接执行
      --no-auth        跳过鉴权：即使配置了 token 也不校验
  -h, --help           显示本帮助并退出

logs 选项：
  -w, --workspace <path>   按 workspace 过滤（子串模糊匹配，路径存在时按 realpath 匹配）
  -f, --follow             持续追踪新记录

auth：
  打印 token 来源与 token；未配置时提示如何配置
  配置方式：环境变量 MCPX_LITE_AUTH_TOKEN，或 ~/.mcpx-lite/auth.json（{"token":"..."}，0600）

环境变量：
  MCPX_LITE_HOST            监听地址（默认 127.0.0.1）
  MCPX_LITE_PORT            监听端口（默认 29090）
  MCPX_LITE_HOME            Session 与后台运行数据目录（默认 ~/.mcpx-lite）
  MCPX_LITE_GLOBAL_SKILLS   全局 Skill 目录（默认 ~/.agents/skills）
  MCPX_LITE_LOG             普通日志级别：debug | info | off（默认 debug）
  MCPX_LITE_OBS             观测日志级别：debug | info | off（默认 debug）
  MCPX_LITE_APPROVALS       设为 off 关闭审批（默认 on）
  MCPX_LITE_AUTH_TOKEN      /mcp 的 Bearer token（优先于 auth.json）
  MCPX_LITE_PROMPTS         提示词配置文件路径（默认 <home>/prompts.json）

示例：
  mcpx-lite
  mcpx-lite --daemon --port 3000
  mcpx-lite logs -w ~/proj -f
  mcpx-lite auth
  mcpx-lite --no-auth
`;

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  portOverride?: number,
  approvalsOverride?: false,
): Config {
  const port = Number.parseInt(env['MCPX_LITE_PORT'] ?? '', 10);
  const approvalsEnabled = approvalsOverride ?? env['MCPX_LITE_APPROVALS']?.trim().toLowerCase() !== 'off';
  const home = env['MCPX_LITE_HOME']?.trim() || DEFAULT_HOME;

  return {
    host: env['MCPX_LITE_HOST']?.trim() || DEFAULT_HOST,
    port: portOverride ?? (Number.isFinite(port) && port > 0 ? port : DEFAULT_PORT),
    home,
    globalSkillsDir: env['MCPX_LITE_GLOBAL_SKILLS']?.trim() || join(homedir(), SKILLS_SUBDIR),
    logLevel: resolveLogLevel(env['MCPX_LITE_LOG']),
    observationLevel: resolveLogLevel(env['MCPX_LITE_OBS']),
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
 * 其余路径 404。回环绑定启用 Host / Origin 校验，防止 DNS rebinding。
 */
export function createHttpServer(deps: Deps): Server {
  const handler = buildHandler(deps);
  const nodeHandler = toNodeHandler(handler);
  const loopback = isLoopback(deps.config.host);
  const validateHost = loopback ? localhostHostValidation() : undefined;
  const validateOrigin = loopback ? localhostOriginValidation() : undefined;

  return createServer((req, res) => {
    if (validateHost && !validateHost(req, res)) return;
    if (validateOrigin && !validateOrigin(req, res)) return;

    const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
    if (pathname === '/mcp') {
      // 鉴权在进入 MCP handler 之前：未通过时不解析 JSON-RPC，也不触碰 session。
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

    deps.logger.event('http-not-found', { method: req.method ?? '', path: pathname });
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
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
      record: createObservationRecorder(config.home),
    });

  return {
    logger: resolvedLogger,
    deps: {
      sessions: new SessionStore({ home: config.home }),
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
  server: { close(done: (error?: Error) => void): unknown };
  control?: { close(): Promise<void> };
  exit: (code: number) => void;
}) {
  let shutdownPromise: Promise<void> | undefined;
  return (signal: string): Promise<void> => {
    shutdownPromise ??= (async () => {
      opts.logger.event('shutdown', { signal });
      await opts.manager.closeAll();
      await closeServer(opts.server);
      await opts.control?.close();
      opts.exit(0);
    })();
    return shutdownPromise;
  };
}

export async function main(args: string[] = getCliArgs()): Promise<void> {
  const cli = parseCliArgs(args);
  const config = loadConfig(process.env, cli.port, cli.approvalsEnabled);
  if (cli.mode === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (cli.mode === 'stop') {
    const stopped = await stopRuntime(config.home);
    process.stdout.write(stopped ? 'mcpx-lite stopped\n' : 'mcpx-lite is not running\n');
    return;
  }
  if (cli.mode === 'logs') {
    await runLogsCommand({ home: config.home, workspace: cli.workspace, follow: cli.follow });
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
  if (cli.mode === 'daemon') {
    await startDaemon(args, config);
    return;
  }

  await stopRuntime(config.home);
  const prompts = await loadPrompts({ path: config.promptsPath });
  const auth = cli.noAuth
    ? { source: 'none' as const }
    : await loadAuthToken({ env: process.env, home: config.home });
  const { deps, logger } = createDeps(config, undefined, auth, prompts);
  const server = createHttpServer(deps);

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
    control = await startRuntimeControl(config.home, () => shutdown('CONTROL'));
  } catch (error) {
    await deps.mcpManager.closeAll();
    await closeServer(server);
    throw error;
  }

  logger.event('listening', {
    host: config.host,
    port: config.port,
    home: config.home,
    skills: config.globalSkillsDir,
    log: logger.level,
  });
  if (!config.approvalsEnabled) {
    logger.event('warning', {
      message: '审批已关闭：危险 shell、越界文件操作、trash 与 MCP 首次连接/调用将不再等待确认',
    });
  }
  if (cli.noAuth) {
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
    server,
    control,
    exit: (code) => process.exit(code),
  });
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
