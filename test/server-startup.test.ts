import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMcpConnection } from '../src/mcp-client.js';
import type { ResolvedMcpServer } from '../src/mcp-config.js';
import { readObservationRecords } from '../src/observation.js';
import { createHttpClient } from './harness.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

describe('source runtime entry', () => {
  it('starts the MCP server from the shared CLI entry', async () => {
    await smokeRuntime(process.execPath, [
      join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      join(root, 'src', 'bin.ts'),
    ]);
  });

  it('clears orphan upload staging after startup, keeps them on duplicate start, and clears pending uploads on shutdown', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-upload-cleanup-'));
    const home = join(temp, 'home');
    const uploads = join(home, 'uploads');
    await mkdir(uploads, { recursive: true });
    await writeFile(join(uploads, 'upl_orphan.part'), 'stale');
    const port = await availablePort();
    const env = {
      ...process.env,
      MCPX_LITE_PORT: String(port),
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'off',
    };
    const child = spawn(process.execPath, [
      join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      join(root, 'src', 'bin.ts'),
    ], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await waitForServer(port, child, () => stderr);
      await expect.poll(async () => (await readdir(uploads)).length).toBe(0);

      await writeFile(join(uploads, 'upl_keep.part'), 'keep');
      const duplicate = await runCli(['--port', String(await availablePort())], env);
      expect(duplicate.code).not.toBe(0);
      expect(await readFile(join(uploads, 'upl_keep.part'), 'utf8')).toBe('keep');

      const client = createHttpClient(`http://127.0.0.1:${port}`);
      const created = await client.callTool('session', { action: 'create', workspace: temp });
      const sessionId = (created.data as { sessionId: string }).sessionId;
      const started = await client.callTool('upload', { sessionId, action: 'begin', path: 'pending.bin', size: 2 });
      expect(started.isError).toBe(false);
      const uploadId = (started.data as { uploadId: string }).uploadId;
      const chunk = await client.callTool('upload', { sessionId, action: 'chunk', uploadId, offset: 0, chunkBase64: 'eA==' });
      expect(chunk.isError).toBe(false);
      expect((await readdir(uploads)).filter((name) => name.endsWith('.part')).length).toBe(2);

      const stopped = await runCli(['--stop'], env);
      expect(stopped.code).toBe(0);
      await Promise.race([closed, delay(5_000)]);
      expect(await readdir(uploads)).toEqual([]);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await rm(temp, { recursive: true, force: true });
    }
  }, 20000);

  it.skipIf(!process.env['MCPX_LITE_BINARY'])('starts the packaged executable and serves MCP over HTTP', async () => {
    await smokeRuntime(process.env['MCPX_LITE_BINARY']!, []);
  });

  it.skipIf(!process.env['MCPX_LITE_BINARY'] || process.platform === 'linux')('moves a workspace file to system trash from the packaged executable', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-binary-trash-'));
    const home = join(temp, 'home');
    const workspace = join(temp, 'workspace');
    await mkdir(workspace, { recursive: true });
    const target = join(workspace, 'packaged-trash-target.txt');
    await writeFile(target, 'trash-smoke\n', 'utf8');
    const port = await availablePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_PORT: String(port),
      MCPX_LITE_APPROVALS: 'off',
      MCPX_LITE_OBS: 'off',
      MCPX_LITE_LOG: 'off',
    };
    const child = spawn(process.env['MCPX_LITE_BINARY']!, [], { env, stdio: 'ignore', windowsHide: true });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await waitForServer(port, child, () => '');
      const client = createHttpClient(`http://127.0.0.1:${port}`);
      const created = await client.callTool('session', { action: 'create', workspace });
      const sid = (created.data as { sessionId: string }).sessionId;
      const outcome = await client.callTool('trash', { sessionId: sid, paths: ['packaged-trash-target.txt'] });
      expect(outcome.isError).toBe(false);
      expect(outcome.data).toMatchObject({ succeeded: 1, failed: 0 });
      await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([closed, delay(3_000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await rm(temp, { recursive: true, force: true });
    }
  }, 15000);

  it.skipIf(!process.env['MCPX_LITE_BINARY'])('uploads binary files through the packaged executable over HTTP', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-binary-upload-'));
    const home = join(temp, 'home');
    await mkdir(join(temp, 'workspace'), { recursive: true });
    const workspace = await realpath(join(temp, 'workspace'));
    const port = await availablePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_PORT: String(port),
      MCPX_LITE_APPROVALS: 'off',
      MCPX_LITE_OBS: 'off',
      MCPX_LITE_LOG: 'off',
    };
    const child = spawn(process.env['MCPX_LITE_BINARY']!, [], { env, stdio: 'ignore', windowsHide: true });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await waitForServer(port, child, () => '');
      const client = createHttpClient(`http://127.0.0.1:${port}`);
      expect((await client.listTools()).map((tool) => tool.name)).toContain('upload');
      const created = await client.callTool('session', { action: 'create', workspace });
      expect(created.isError).toBe(false);
      const sessionId = (created.data as { sessionId: string }).sessionId;

      const bytes = Buffer.alloc(1024 * 1024 + 13);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
      const begin = await client.callTool('upload', { sessionId, action: 'begin', path: 'artifacts/pkg.bin', size: bytes.length });
      expect(begin.isError).toBe(false);
      const uploadId = (begin.data as { uploadId: string }).uploadId;
      const first = bytes.subarray(0, 1024 * 1024);
      const rest = bytes.subarray(1024 * 1024);
      const chunk1 = await client.callTool('upload', { sessionId, action: 'chunk', uploadId, offset: 0, chunkBase64: first.toString('base64') });
      expect(chunk1.isError).toBe(false);
      const chunk2 = await client.callTool('upload', { sessionId, action: 'chunk', uploadId, offset: first.length, chunkBase64: rest.toString('base64') });
      expect(chunk2.isError).toBe(false);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const finished = await client.callTool('upload', { sessionId, action: 'finish', uploadId, sha256: digest });
      expect(finished.isError).toBe(false);
      expect(finished.data).toMatchObject({ path: join(workspace, 'artifacts', 'pkg.bin'), bytes: bytes.length, created: true, sha256: digest });
      expect(await readFile(join(workspace, 'artifacts', 'pkg.bin'))).toEqual(bytes);
      expect(await readdir(join(workspace, 'artifacts'))).toEqual(['pkg.bin']);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([closed, delay(3_000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await rm(temp, { recursive: true, force: true });
    }
  }, 20000);

  it.skipIf(!process.env['MCPX_LITE_BINARY'])('manages a background process from the packaged executable', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-binary-daemon-'));
    const home = join(temp, 'home');
    const port = await availablePort();
    const env = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'off',
    };
    let activePid: number | undefined;

    try {
      const started = await runBinaryCli(['-d', '-p', String(port)], env);
      expect(started.code).toBe(0);
      const state = await readRuntimeState(home);
      activePid = state.pid;
      await waitForEndpoint(port);

      const stopped = await runBinaryCli(['--stop'], env);
      expect(stopped.code).toBe(0);
      expect(isProcessAlive(state.pid)).toBe(false);
    } finally {
      if (activePid && isProcessAlive(activePid)) process.kill(activePid, 'SIGTERM');
      await rm(temp, { recursive: true, force: true });
    }
  });

  it.skipIf(!process.env['MCPX_LITE_BINARY'] || process.platform === 'win32')('recovers completed operation metadata and refuses replay after an actual runtime crash', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-binary-recovery-'));
    const home = join(temp, 'home');
    const port = await availablePort();
    const env: NodeJS.ProcessEnv = { ...process.env, MCPX_LITE_HOME: home, MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_PORT: String(port), MCPX_LITE_APPROVALS: 'off', MCPX_LITE_OBS: 'off', MCPX_LITE_LOG: 'off' };
    const launch = () => spawn(env['MCPX_LITE_BINARY']!, [], { env, stdio: 'ignore' });
    let child = launch();
    let closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      await waitForServer(port, child, () => '');
      const client = createHttpClient(`http://127.0.0.1:${port}`);
      const sessionId = (await client.callTool('session', { action: 'create', workspace: temp })).data as { sessionId: string };
      const sid = sessionId.sessionId;
      const completed = { sessionId: sid, action: 'run', operationId: 'complete-before-crash', command: 'printf x >> completed-count' };
      expect((await client.callTool('shell', completed)).data).toMatchObject({ status: 'succeeded' });
      const busy = { sessionId: sid, action: 'run', operationId: 'busy-before-restart', command: 'sleep 8', waitMs: 0 };
      expect((await client.callTool('shell', busy)).data).toMatchObject({ status: 'running' });
      const live = await runBinaryCli(['logs', '--active', '--json'], env);
      expect(JSON.parse(live.stdout)).toMatchObject({ state: 'running', details: { activeOperations: [
        expect.objectContaining({ operationId: busy.operationId, recoverable: true, sessionId: sid }),
      ] } });
      const denied = await runBinaryCli(['--stop'], env);
      expect(denied.code).not.toBe(0);
      expect(denied.stderr).toMatch(/Runtime busy/);
      const restartDenied = await runBinaryCli(['--daemon', '--restart'], env);
      expect(restartDenied.code).not.toBe(0);
      expect((await client.callTool('shell', { sessionId: sid, action: 'cancel', operationId: busy.operationId })).data).toMatchObject({ status: 'cancelled' });
      const pending = { sessionId: sid, action: 'run', operationId: 'pending-before-crash', command: 'printf x >> pending-count; sleep 2', waitMs: 0 };
      expect((await client.callTool('shell', pending)).data).toMatchObject({ status: 'running' });
      for (let i = 0; i < 100; i++) {
        if (await readFile(join(temp, 'pending-count'), 'utf8').catch(() => '') === 'x') break;
        await delay(10);
      }
      expect(await readFile(join(temp, 'pending-count'), 'utf8')).toBe('x');
      // Only the isolated fixture process is killed. Its short-lived child may outlive it.
      child.kill('SIGKILL');
      await closed;
      child = launch();
      closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      await waitForServer(port, child, () => '');
      expect((await client.callTool('shell', completed)).data).toMatchObject({ status: 'succeeded', outputAvailable: false });
      expect((await client.callTool('shell', pending)).data).toMatchObject({ status: 'unknown', nextAction: 'inspect_side_effects' });
      expect(await readFile(join(temp, 'completed-count'), 'utf8')).toBe('x');
      expect(await readFile(join(temp, 'pending-count'), 'utf8')).toBe('x');
      await expect(readFile(join(home, 'observation.jsonl'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
      await delay(2100);
      await rm(temp, { recursive: true, force: true });
    }
  }, 15000);

  it('starts in the background, refuses implicit replacement, and explicitly restarts when idle', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-daemon-'));
    const home = join(temp, 'home');
    const port = await availablePort();
    const env = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'off',
    };
    let activePid: number | undefined;

    try {
      const first = await runCli(['-d', '--port', String(port)], env);
      expect(first.code).toBe(0);
      const firstState = await readRuntimeState(home);
      activePid = firstState.pid;
      await waitForEndpoint(port);

      const duplicate = await runCli(['--daemon', '-p', String(port)], env);
      expect(duplicate.code).not.toBe(0);
      expect((await readRuntimeState(home)).pid).toBe(firstState.pid);
      const status = await runCli(['status', '--json'], env);
      expect(JSON.parse(status.stdout)).toMatchObject({ state: 'running', pid: firstState.pid,
        details: { activeCalls: 0, draining: false, activeOperations: [] } });
      const doctor = await runCli(['doctor', '--json'], env);
      expect(JSON.parse(doctor.stdout)).toMatchObject({ healthy: true });
      expect(status.stdout).not.toContain('controlPort');
      expect(status.stdout).not.toContain('"token"');
      const client = createHttpClient(`http://127.0.0.1:${port}`);
      const created = await client.callTool('session', { action: 'create', workspace: temp });
      const sessionId = (created.data as { sessionId: string }).sessionId;
      const request = await client.callTool('shell', { sessionId,
        command: process.platform === 'win32' ? 'New-Item -ItemType File pending.txt' : 'touch pending.txt' });
      expect(request.data).toMatchObject({ approvalRequired: true });
      const busy = await runCli(['status', '--json'], env);
      expect(JSON.parse(busy.stdout).details.pendingApprovals).toBe(1);
      expect((await runCli(['--stop'], env)).code).not.toBe(0);
      // Closing the logical fixture session revokes its pending approval.
      expect((await client.callTool('session', { action: 'close', sessionId })).isError).toBe(false);
      const second = await runCli(['--daemon', '--restart', '-p', String(port)], env);
      expect(second.code).toBe(0);
      const secondState = await readRuntimeState(home);
      expect(secondState.pid).not.toBe(firstState.pid);
      activePid = secondState.pid;
      expect(isProcessAlive(firstState.pid)).toBe(false);

      const stopped = await runCli(['--stop'], env);
      expect(stopped.code).toBe(0);
      expect(isProcessAlive(secondState.pid)).toBe(false);
      await expect(readFile(join(home, 'runtime.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (activePid && isProcessAlive(activePid)) process.kill(activePid, 'SIGTERM');
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('审批关闭时 daemon 日志输出显式安全警告', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-no-approval-'));
    const home = join(temp, 'home');
    const port = await availablePort();
    const env = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'info',
    };
    let activePid: number | undefined;

    try {
      const started = await runCli(['--daemon', '--no-approval', '--port', String(port)], env);
      expect(started.code).toBe(0);
      const state = await readRuntimeState(home);
      activePid = state.pid;
      await waitForEndpoint(port);

      const log = await readFile(join(home, 'daemon.log'), 'utf8');
      expect(log).toMatch(/审批已关闭/);

      const stopped = await runCli(['--stop'], env);
      expect(stopped.code).toBe(0);
      activePid = undefined;
    } finally {
      if (activePid && isProcessAlive(activePid)) process.kill(activePid, 'SIGTERM');
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('daemon 分离普通日志与观测日志，并按 workspace 记录观测', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-daemon-split-'));
    const home = join(temp, 'home');
    const workspace = join(temp, 'workspace');
    await mkdir(workspace, { recursive: true });
    if (process.platform !== 'win32') {
      await mkdir(home, { recursive: true });
      for (const name of ['daemon.log', 'observation.log']) {
        await writeFile(join(home, name), 'legacy fixture\n');
        await chmod(join(home, name), 0o644);
      }
    }
    const port = await availablePort();
    const env = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'info',
    };
    let activePid: number | undefined;

    try {
      const started = await runCli(['--daemon', '--port', String(port)], env);
      expect(started.code).toBe(0);
      const state = await readRuntimeState(home);
      activePid = state.pid;
      await waitForEndpoint(port);

      const client = createHttpClient(`http://127.0.0.1:${port}`);
      const created = await client.callTool('session', { action: 'create', workspace });
      expect(created.isError).toBe(false);
      const sessionId = (created.data as { sessionId?: string }).sessionId;
      expect(sessionId).toBeTruthy();

      const listed = await client.callTool('skills', { action: 'list', sessionId });
      expect(listed.isError).toBe(false);

      const normal = await readFile(join(home, 'daemon.log'), 'utf8');
      expect(normal).toContain('event listening');
      expect(normal).not.toContain('• Skills');

      const observation = await readFile(join(home, 'observation.log'), 'utf8');
      expect(observation).toContain('• Skills');
      expect(observation).not.toContain('event listening');

      if (process.platform !== 'win32') {
        const names = await readdir(home);
        for (const name of ['daemon.log', 'observation.log']) {
          expect((await stat(join(home, name))).mode & 0o777).toBe(0o600);
          const archived = names.find(file => file.startsWith(name + '.legacy-'));
          expect(archived).toBeTruthy();
          expect(await readFile(join(home, archived!), 'utf8')).toBe('legacy fixture\n');
        }
      }

      const resolvedWorkspace = await realpath(workspace);
      const records = await readObservationRecords(home, { workspace: resolvedWorkspace });
      expect(records.some((entry) => entry.tool === 'session' && entry.phase === 'done')).toBe(true);
      expect(records.some((entry) => entry.tool === 'skills' && entry.phase === 'done')).toBe(true);
      expect(await readObservationRecords(home, { workspace: join(temp, 'other') })).toEqual([]);
    } finally {
      if (activePid && isProcessAlive(activePid)) process.kill(activePid, 'SIGTERM');
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('auth 打印 token 来源与 token', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-auth-cli-'));
    const home = join(temp, 'home');
    await mkdir(home, { recursive: true });
    const token = `mcp_${'c'.repeat(43)}`;
    await writeFile(join(home, 'auth.json'), JSON.stringify({ token }), { mode: 0o600 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'off',
    };
    delete env['MCPX_LITE_AUTH_TOKEN'];

    try {
      const shown = await runCli(['auth'], env);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain(token);
      expect(shown.stdout).toContain('auth.json');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('--no-auth 在已配置 token 时仍无鉴权启动', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-no-auth-'));
    const home = join(temp, 'home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), JSON.stringify({ token: `mcp_${'d'.repeat(43)}` }), {
      mode: 0o600,
    });
    const port = await availablePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'info',
    };
    delete env['MCPX_LITE_AUTH_TOKEN'];
    let activePid: number | undefined;

    try {
      const started = await runCli(['--daemon', '--no-auth', '--port', String(port)], env);
      expect(started.code).toBe(0);
      const state = await readRuntimeState(home);
      activePid = state.pid;
      await waitForEndpoint(port);

      // 已配置 token，但 --no-auth 应跳过校验
      const client = createHttpClient(`http://127.0.0.1:${port}`);
      expect(await client.listTools()).toHaveLength(11);

      const log = await readFile(join(home, 'daemon.log'), 'utf8');
      expect(log).toContain('auth-disabled');

      const stopped = await runCli(['--stop'], env);
      expect(stopped.code).toBe(0);
      activePid = undefined;
    } finally {
      if (activePid && isProcessAlive(activePid)) process.kill(activePid, 'SIGTERM');
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('auth.json 非法时拒绝启动并指出文件路径', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-auth-invalid-'));
    const home = join(temp, 'home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), 'not json', 'utf8');
    const port = await availablePort();

    try {
      const result = await runCli(['--port', String(port)], {
        ...process.env,
        MCPX_LITE_HOME: home,
        MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
        MCPX_LITE_LOG: 'off',
      });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('auth.json');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('--help 打印用法并退出，不启动服务', async () => {
    for (const args of [['--help'], ['--', '--help']]) {
      const result = await runCli(args, { ...process.env });

      expect(result.code, args.join(' ')).toBe(0);
      expect(result.stdout).toContain('用法');
      expect(result.stdout).toContain('mcpx-lite auth');
      expect(result.stderr).toBe('');
    }
  });

  it('绑定非回环地址且未配置 token 时仍可启动，并记录无鉴权警告', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-non-loopback-'));
    const home = join(temp, 'home');
    const port = await availablePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCPX_LITE_HOST: '0.0.0.0',
      MCPX_LITE_HOME: home,
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'info',
    };
    delete env['MCPX_LITE_AUTH_TOKEN'];
    let activePid: number | undefined;

    try {
      const started = await runCli(['--daemon', '--port', String(port)], env);
      expect(started.code).toBe(0);
      const state = await readRuntimeState(home);
      activePid = state.pid;
      await waitForEndpoint(port);

      const log = await readFile(join(home, 'daemon.log'), 'utf8');
      expect(log).toMatch(/无鉴权/);

      const stopped = await runCli(['--stop'], env);
      expect(stopped.code).toBe(0);
      activePid = undefined;
    } finally {
      if (activePid && isProcessAlive(activePid)) process.kill(activePid, 'SIGTERM');
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('leaves an unrelated listener running when its port is requested', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-port-in-use-'));
    const home = join(temp, 'home');
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('could not allocate a test port');

    try {
      const result = await runCli(['--port', String(address.port)], {
        ...process.env,
        MCPX_LITE_HOME: home,
        MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
        MCPX_LITE_LOG: 'off',
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/EADDRINUSE/);
      expect(listener.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
      await rm(temp, { recursive: true, force: true });
    }
  });
});

async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runCommand(process.execPath, [
    join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(root, 'src', 'bin.ts'),
    ...args,
  ], env);
}

async function runBinaryCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runCommand(env['MCPX_LITE_BINARY']!, args, env);
}

async function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI command did not exit: ${args.join(' ')}`));
    }, 8_000);
    child.once('close', (exitCode) => {
      clearTimeout(timeout);
      resolve(exitCode);
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
  return { code, stdout, stderr };
}

async function readRuntimeState(home: string): Promise<{ pid: number }> {
  return JSON.parse(await readFile(join(home, 'runtime.json'), 'utf8')) as { pid: number };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function smokeRuntime(command: string, args: string[]): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-startup-'));
  const port = await availablePort();
  const child = spawn(command, args, {
    cwd: root,
    env: {
      ...process.env,
      MCPX_LITE_PORT: String(port),
      MCPX_LITE_HOME: join(temp, 'home'),
      MCPX_LITE_GLOBAL_SKILLS: join(temp, 'skills'),
      MCPX_LITE_LOG: 'off',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

  try {
    await waitForServer(port, child, () => stderr);
    const server: ResolvedMcpServer = {
      name: 'source-smoke',
      source: 'global',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: {},
      display: { url: `http://127.0.0.1:${port}/mcp`, headers: [] },
      hash: 'source-smoke',
    };
    const connection = await createMcpConnection(server);
    try {
      expect(connection.info().serverInfo).toMatchObject({ name: 'mcpx-lite' });
    } finally {
      await connection.close();
    }
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([closed, delay(3_000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await rm(temp, { recursive: true, force: true });
  }
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('could not allocate a test port');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

async function waitForServer(
  port: number,
  child: ReturnType<typeof spawn>,
  getStderr: () => string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      await fetch(`http://127.0.0.1:${port}/startup-probe`);
      return;
    } catch {
      await delay(100);
    }
  }
  throw new Error(`MCP server did not start; exit code ${child.exitCode}; stderr: ${getStderr()}`);
}

async function waitForEndpoint(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/startup-probe`);
      return;
    } catch {
      await delay(100);
    }
  }
  throw new Error(`MCP server did not start on port ${port}`);
}
