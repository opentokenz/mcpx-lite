import { describe, expect, it } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SKILLS_SUBDIR } from '../src/skills.js';

describe('runtime CLI arguments', () => {
  it('omits Bun standalone entrypoint paths from runtime arguments', async () => {
    const { getCliArgs } = await import('../src/index.js');

    expect(getCliArgs(['/tmp/mcpx-lite', '/$bunfs/root/mcpx-lite', '--daemon', '--port', '3000']))
      .toEqual(['--daemon', '--port', '3000']);
    expect(getCliArgs(['C:\\mcpx-lite.exe', 'B:/~BUN/root/mcpx-lite-win-x64.exe', '--daemon', '--port', '3000']))
      .toEqual(['--daemon', '--port', '3000']);
  });

  it('uses an explicit CLI port before the environment and default port', async () => {
    const { loadConfig } = await import('../src/index.js');

    expect(loadConfig({}, 12345).port).toBe(12345);
    expect(loadConfig({ MCPX_LITE_PORT: '9000' }).port).toBe(9000);
    expect(loadConfig({}).port).toBe(29090);
  });

  it('uses mcpx-lite configuration names and its new default home', async () => {
    const { loadConfig } = await import('../src/index.js');

    expect(loadConfig({
      MCPX_LITE_HOST: '0.0.0.0',
      MCPX_LITE_PORT: '9300',
      MCPX_LITE_HOME: '/tmp/mcpx-home',
      MCPX_LITE_GLOBAL_SKILLS: '/tmp/mcpx-skills',
      MCPX_LITE_LOG: 'off',
      MCPX_LITE_OBS: 'info',
    })).toMatchObject({
      host: '0.0.0.0',
      port: 9300,
      home: '/tmp/mcpx-home',
      globalSkillsDir: '/tmp/mcpx-skills',
      logLevel: 'off',
      observationLevel: 'info',
    });
    expect(loadConfig({}).home).toBe(join(homedir(), '.mcpx-lite'));
    expect(loadConfig({}).promptsPath).toBe(join(homedir(), '.mcpx-lite', 'prompts.json'));
    expect(loadConfig({ MCPX_LITE_HOME: '/tmp/mcpx-home' }).promptsPath).toBe(join('/tmp/mcpx-home', 'prompts.json'));
    expect(loadConfig({ MCPX_LITE_HOME: '/tmp/mcpx-home', MCPX_LITE_PROMPTS: '/tmp/custom.json' }).promptsPath)
      .toBe('/tmp/custom.json');
    expect(loadConfig({}).observationLevel).toBe('debug');
    expect(loadConfig({}).approvalsEnabled).toBe(true);
    expect(loadConfig({ MCPX_LITE_APPROVALS: 'off' }).approvalsEnabled).toBe(false);
  });

  it('selects independent OAuth defaults without environment variables', async () => {
    const { loadConfig, parseCliArgs } = await import('../src/index.js');
    expect(loadConfig({}, undefined, undefined, true)).toMatchObject({
      home: join(homedir(), '.mcpx-lite-oauth'), port: 29091,
      promptsPath: join(homedir(), '.mcpx-lite-oauth', 'prompts.json'), approvalsEnabled: true,
    });
    expect(loadConfig({ MCPX_LITE_HOME: '/tmp/custom', MCPX_LITE_PORT: '3001' }, 3002, undefined, true))
      .toMatchObject({ home: '/tmp/custom', port: 3002 });
    expect(parseCliArgs(['-d', '--oauth', '--restart'])).toEqual({mode:'daemon', oauth:true, restart:true});
    expect(parseCliArgs(['doctor', '--oauth'])).toEqual({mode:'doctor', oauth:true});
    expect(parseCliArgs(['status', '--oauth', '--json'])).toEqual({mode:'status', oauth:true, json:true});
    expect(parseCliArgs(['logs', '--oauth', '-f'])).toEqual({mode:'logs', oauth:true, follow:true});
    expect(parseCliArgs(['logs', '--oauth', '--active'])).toEqual({mode:'logs', oauth:true, activeOnly:true});
    expect(parseCliArgs(['--stop', '--oauth'])).toEqual({mode:'stop', oauth:true});
    expect(() => parseCliArgs(['--oauth', '--no-auth'])).toThrow(/cannot be combined/);
    expect(() => parseCliArgs(['auth', '--oauth'])).toThrow(/cannot be combined/);
  });

  it('ignores legacy MINI_PI_MCP configuration names', async () => {
    const { loadConfig } = await import('../src/index.js');

    expect(loadConfig({
      MINI_PI_MCP_HOST: '0.0.0.0',
      MINI_PI_MCP_PORT: '9300',
      MINI_PI_MCP_HOME: '/tmp/old-home',
      MINI_PI_MCP_GLOBAL_SKILLS: '/tmp/old-skills',
      MINI_PI_MCP_LOG: 'off',
    })).toMatchObject({
      host: '127.0.0.1',
      port: 29090,
      home: join(homedir(), '.mcpx-lite'),
      globalSkillsDir: join(homedir(), SKILLS_SUBDIR),
      logLevel: 'debug',
    });
  });

  it('supports foreground, daemon (-d/--daemon), and stop modes', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(parseCliArgs([])).toEqual({ mode: 'foreground' });
    expect(parseCliArgs(['--daemon'])).toEqual({ mode: 'daemon' });
    expect(parseCliArgs(['-d'])).toEqual({ mode: 'daemon' });
    expect(parseCliArgs(['--stop'])).toEqual({ mode: 'stop' });
    expect(parseCliArgs(['-d', '--restart'])).toEqual({ mode: 'daemon', restart: true });
    expect(parseCliArgs(['status', '--json'])).toEqual({ mode: 'status', json: true });
    expect(parseCliArgs(['doctor'])).toEqual({ mode: 'doctor' });
    expect(parseCliArgs(['logs', '--active', '--json'])).toEqual({ mode: 'logs', activeOnly: true, json: true });
    expect(() => parseCliArgs(['logs', '--active', '-f'])).toThrow(/live query/);
    expect(() => parseCliArgs(['doctor', '--restart'])).toThrow(/--restart/);

    expect(parseCliArgs(['--port', '3000'])).toEqual({ mode: 'foreground', port: 3000 });
    expect(parseCliArgs(['-p', '4000'])).toEqual({ mode: 'foreground', port: 4000 });
    expect(parseCliArgs(['-d', '-p', '5000'])).toEqual({ mode: 'daemon', port: 5000 });
    expect(parseCliArgs(['--no-approval'])).toEqual({ mode: 'foreground', approvalsEnabled: false });
    expect(parseCliArgs(['-d', '--no-approval', '-p', '5000'])).toEqual({
      mode: 'daemon',
      port: 5000,
      approvalsEnabled: false,
    });
  });

  it('supports update mode and rejects combined runtime or log arguments', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(parseCliArgs(['update'])).toEqual({ mode: 'update' });
    expect(parseCliArgs(['--', 'update'])).toEqual({ mode: 'update' });
    for (const args of [
      ['update', '--port', '3000'],
      ['update', '--daemon'],
      ['--stop', 'update'],
      ['update', '--oauth'],
      ['update', '--no-auth'],
      ['update', '--no-approval'],
      ['update', '--restart'],
      ['update', '--json'],
      ['update', '--since', '1h'],
      ['update', 'logs'],
      ['logs', 'update'],
    ]) {
      expect(() => parseCliArgs(args), args.join(' ')).toThrow(/cannot be combined|only apply|only applies|do not accept/i);
    }
  });

  it('rejects update from a source-code entrypoint before any network access', async () => {
    const { main } = await import('../src/index.js');
    await expect(main(['update'])).rejects.toThrow(/installed standalone binary/);
  });

  it('rejects conflicting and unknown runtime arguments', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(() => parseCliArgs(['--daemon', '--stop'])).toThrow(/cannot be combined/i);
    expect(() => parseCliArgs(['--unknown'])).toThrow(/unknown argument/i);
    expect(() => parseCliArgs(['--port'])).toThrow(/requires a value/i);
    expect(() => parseCliArgs(['--port', 'abc'])).toThrow(/valid port/i);
    expect(() => parseCliArgs(['--port', '65536'])).toThrow(/valid port/i);
    expect(() => parseCliArgs(['logs', '-w'])).toThrow(/requires a value/i);
    expect(() => parseCliArgs(['-w', '/tmp/ws'])).toThrow(/logs/i);
  });

  it('supports logs with workspace filter and follow mode', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(parseCliArgs(['logs'])).toEqual({ mode: 'logs' });
    expect(parseCliArgs(['logs', '-w', '/tmp/ws'])).toEqual({ mode: 'logs', workspace: '/tmp/ws' });
    expect(parseCliArgs(['logs', '--workspace', '/tmp/ws', '-f'])).toEqual({
      mode: 'logs',
      workspace: '/tmp/ws',
      follow: true,
    });
    expect(() => parseCliArgs(['logs', '--daemon'])).toThrow(/cannot be combined/i);
    expect(parseCliArgs(['logs', '-f', '--view', 'normal', '--reports-only', '--tail', '20']))
      .toEqual({ mode: 'logs', follow: true, view: 'normal', reportsOnly: true, tail: 20 });
    expect(() => parseCliArgs(['logs', '--view', 'verbose'])).toThrow(/compact/);
    expect(() => parseCliArgs(['logs', '--tail', '0'])).toThrow(/--tail/);
    expect(() => parseCliArgs(['--reports-only'])).toThrow(/logs/);
    expect(parseCliArgs(['logs', 'show', 'build-001', '--session', 'ses_a', '--json']))
      .toEqual({ mode: 'logs', command: 'show', reference: 'build-001', session: 'ses_a', json: true });
    expect(parseCliArgs(['logs', 'stats', '--since', '1h', '--tool', 'shell', '--status', 'failed']))
      .toEqual({ mode: 'logs', command: 'stats', since: '1h', tool: 'shell', status: 'failed' });
    expect(() => parseCliArgs(['logs', 'show'])).toThrow(/requires/);
    expect(() => parseCliArgs(['logs', 'stats', '-f'])).toThrow(/do not accept/);
    expect(() => parseCliArgs(['logs', '--since', 'nonsense'])).toThrow(/--since/);
    expect(() => parseCliArgs(['logs', '--status', 'ok'])).toThrow(/Invalid/);
    expect(() => parseCliArgs(['--json'])).toThrow(/logs/);


  });

  it('supports --no-auth and no longer accepts --rotate', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(parseCliArgs(['--no-auth'])).toEqual({ mode: 'foreground', noAuth: true });
    expect(parseCliArgs(['-d', '--no-auth'])).toEqual({ mode: 'daemon', noAuth: true });
    expect(() => parseCliArgs(['auth', '--no-auth'])).toThrow(/cannot be combined/i);
    expect(() => parseCliArgs(['logs', '--no-auth'])).toThrow(/cannot be combined/i);
    expect(() => parseCliArgs(['--stop', '--no-auth'])).toThrow(/cannot be combined/i);
    expect(() => parseCliArgs(['--rotate'])).toThrow(/unknown argument/i);
  });

  it('supports --help / -h and ignores other arguments', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(parseCliArgs(['--help'])).toEqual({ mode: 'help' });
    expect(parseCliArgs(['-h'])).toEqual({ mode: 'help' });
    expect(parseCliArgs(['--daemon', '--help'])).toEqual({ mode: 'help' });
    expect(parseCliArgs(['--help', '--unknown'])).toEqual({ mode: 'help' });
  });

  it('accepts the -- separator forwarded by pnpm', async () => {
    const { parseCliArgs } = await import('../src/index.js');

    expect(parseCliArgs(['--', '--help'])).toEqual({ mode: 'help' });
    expect(parseCliArgs(['--', '--stop'])).toEqual({ mode: 'stop' });
    expect(parseCliArgs(['--', 'logs', '-w', '/tmp/ws'])).toEqual({ mode: 'logs', workspace: '/tmp/ws' });
  });
});
