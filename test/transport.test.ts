import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, expectError, expectOk, skillFile, type Harness } from './harness.js';
import type { SessionFile } from '../src/session.js';

let h: Harness;

async function writeSkill(dir: string, name: string, content: string): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, name, 'SKILL.md'), content, 'utf8');
}

async function createSession(harness: Harness = h): Promise<Record<string, unknown>> {
  return expectOk(
    await harness.callTool('session', {
      action: 'create',
      workspace: harness.workspace,
    }),
  );
}

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.cleanup();
});

describe('tools/list', () => {
  it('11 个工具都提供最小参数示例，不再描述审计字段', async () => {
    const tools = await h.listTools();
    const names = tools.map((tool) => tool.name);

    expect(names).toContain('session');
    expect(names).toContain('skills');
    expect(names).toContain('mcp_tool');
    expect(names).toContain('trash');
    expect(names).toContain('upload');
    expect(names).toHaveLength(11);

    for (const tool of tools) {
      expect(tool.description).toMatch(/Examples/);
      expect(tool.description).not.toContain('goal / reason');
      expect(tool.description).not.toContain('"goal"');
      expect(tool.description).not.toContain('"reason"');
      expect(tool.inputSchema['type']).toBe('object');
    }
  });

  it('不再暴露 goal / reason 审计字段', async () => {
    const session = (await h.listTools()).find((tool) => tool.name === 'session');
    const required = (session?.inputSchema['required'] ?? []) as string[];
    const properties = (session?.inputSchema['properties'] ?? {}) as Record<string, unknown>;

    expect(required).toContain('action');
    expect(required).not.toContain('goal');
    expect(required).not.toContain('reason');
    expect(properties).not.toHaveProperty('goal');
    expect(properties).not.toHaveProperty('reason');
  });

  it('11 个工具显式暴露完整且准确的安全 annotations', async () => {
    const tools = Object.fromEntries((await h.listTools()).map((tool) => [tool.name, tool]));

    expect(tools['session']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools['skills']?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools['read']?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools['write']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(tools['trash']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(tools['edit']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(tools['shell']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(tools['fetch']?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools['upload']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(tools['mcp_tool']?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it('session close 的工具描述明确它只停用逻辑句柄且可以 resume，不删除数据或结束进程', async () => {
    const session = (await h.listTools()).find((tool) => tool.name === 'session');

    expect(session?.description).toMatch(/close.*logical session handle/s);
    expect(session?.description).toMatch(/deletes nothing.*no files/s);
    expect(session?.description).toMatch(/deletes nothing.*no history/s);
    expect(session?.description).toMatch(/kills no processes/);
    expect(session?.description).toMatch(/can be resumed/);
  });
});

describe('session 工具', () => {
  it('create 返回 sessionId / workspace / skills metadata / instructions，且不含 skill 正文', async () => {
    await writeSkill(h.globalSkillsDir, 'alpha', skillFile('# Alpha 正文\n', 'name: alpha\ndescription: 全局 alpha'));

    const created = await createSession();
    const skills = created['skills'] as { name: string; description: string; source: string }[];

    expect(created['sessionId']).toMatch(/^ses_[0-9a-f]{12}$/);
    expect(created['workspace']).toBe(h.workspace);
    expect(skills).toEqual([{ name: 'alpha', description: '全局 alpha', source: 'global' }]);
    expect(JSON.stringify(created)).not.toContain('# Alpha 正文');

    const instructions = created['instructions'] as string;
    expect(instructions).toContain('not a sandbox');
    expect(instructions).toContain('workspace');
    expect(instructions).toMatch(/user/);

    const stored = JSON.parse(
      await (await import('node:fs/promises')).readFile(
        join(h.home, 'sessions', `${created['sessionId'] as string}.json`),
        'utf8',
      ),
    ) as SessionFile;
    expect(stored.workspace).toBe(h.workspace);
    expect(stored.skills[0]?.path).toBe(join(h.globalSkillsDir, 'alpha', 'SKILL.md'));
    expect(stored.history).toEqual([]);
  });

  it('create 缺少 workspace 或不存在的 workspace 都是可读错误', async () => {
    expect(expectError(await h.callTool('session', { action: 'create' }))).toContain('workspace');

    expect(
      expectError(
        await h.callTool('session', {
          action: 'create',
          workspace: join(h.workspace, 'missing'),
        }),
      ),
    ).toContain('workspace does not exist');
  });

  it('get / list / close 行为正确，close 后其他工具拒绝执行', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    const got = expectOk(await h.callTool('session', { action: 'get', sessionId }));
    expect(got['id']).toBe(sessionId);
    expect(got['closedAt']).toBeNull();

    const listed = expectOk(await h.callTool('session', { action: 'list' }));
    expect((listed['sessions'] as Record<string, unknown>[])[0]).toMatchObject({
      sessionId,
      workspace: h.workspace,
      skillCount: 0,
      historyCount: 0,
      closedAt: null,
    });

    const closed = expectOk(await h.callTool('session', { action: 'close', sessionId }));
    expect(closed['closedAt']).toBeTypeOf('string');
    expect(expectError(await h.callTool('skills', { action: 'list', sessionId }))).toMatch(
      /closed/,
    );
  });

  it('paginates session lists and filters open/closed without deleting history', async () => {
    const first = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace })).sessionId;
    await h.callTool('session', { action: 'create', workspace: h.workspace });
    await h.callTool('session', { action: 'create', workspace: h.workspace });
    expectOk(await h.callTool('session', { action: 'close', sessionId: first }));
    const page = expectOk(await h.callTool('session', { action: 'list', status: 'open', limit: 1 }));
    expect(page).toMatchObject({ total: 2, offset: 0, nextOffset: 1, hasMore: true });
    const next = expectOk(await h.callTool('session', { action: 'list', status: 'open', limit: 1, offset: 1 }));
    expect(next).toMatchObject({ total: 2, nextOffset: 2, hasMore: false });
    expect(next.sessions).not.toEqual(page.sessions);
    const closed = expectOk(await h.callTool('session', { action: 'list', status: 'closed' }));
    expect(closed).toMatchObject({ total: 1, sessions: [expect.objectContaining({ sessionId: first })] });
  });

  it('重启后 resume 恢复 workspace 与 skill index', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;
    await writeSkill(join(h.workspace, '.agents', 'skills'), 'beta', skillFile('# Beta\n', 'name: beta\ndescription: 项目 beta'));

    const restarted = await h.restart();
    const resumed = expectOk(
      await restarted.callTool('session', {
        action: 'resume',
        sessionId,
      }),
    );

    expect(resumed['workspace']).toBe(h.workspace);
    expect(resumed['skills']).toEqual([{ name: 'beta', description: '项目 beta', source: 'project' }]);
    expect(resumed['instructions']).toContain('not a sandbox');
  });

  it('未知 sessionId 被拒绝，不静默新建会话', async () => {
    expect(expectError(await h.callTool('session', { action: 'get', sessionId: 'ses_000000000000' })))
      .toMatch(/unknown session/);
    expect(expectError(await h.callTool('skills', { action: 'list', sessionId: 'ses_000000000000' })))
      .toMatch(/unknown session/);
  });

  it('action 与参数不匹配时报错', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    expect(expectError(await h.callTool('session', { action: 'resume' }))).toContain('sessionId');
    expect(expectError(await h.callTool('session', { action: 'create', workspace: h.workspace, sessionId })))
      .toContain('sessionId');
    expect(expectError(await h.callTool('session', { action: 'unknown' }))).toBeTruthy();
  });
});

describe('skills 工具', () => {
  it('list 只返回 metadata，get 按需返回正文，reload 发现新增 skill', async () => {
    await writeSkill(h.globalSkillsDir, 'alpha', skillFile('# Alpha 正文\n', 'name: alpha\ndescription: 全局 alpha'));
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    const listed = expectOk(await h.callTool('skills', { action: 'list', sessionId }));
    expect(listed['skills']).toEqual([{ name: 'alpha', description: '全局 alpha', source: 'global' }]);

    const got = expectOk(
      await h.callTool('skills', { action: 'get', sessionId, name: 'alpha' }),
    );
    expect(got['skillText']).toBe('# Alpha 正文\n');
    expect(got).not.toHaveProperty('content');
    expect(got['source']).toBe('global');
    expect(got['path']).toBe(join(h.globalSkillsDir, 'alpha', 'SKILL.md'));

    await writeSkill(h.globalSkillsDir, 'gamma', skillFile('# Gamma\n', 'name: gamma\ndescription: 新增 gamma'));
    const reloaded = expectOk(await h.callTool('skills', { action: 'reload', sessionId }));
    expect((reloaded['skills'] as { name: string }[]).map((skill) => skill.name)).toEqual(['alpha', 'gamma']);
  });

  it('get 缺 name 或名字不存在时报错', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    expect(expectError(await h.callTool('skills', { action: 'get', sessionId }))).toContain('name');
    expect(
      expectError(await h.callTool('skills', { action: 'get', sessionId, name: 'nope' })),
    ).toMatch(/unknown skill/);
  });
});

describe('schema 与隔离', () => {
  it('sessionId 仍必填；省略 goal / reason 仍可执行，history 不写空字段', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    const missingSession = await h.callTool('skills', { action: 'list' });
    expect(missingSession.isError).toBe(true);
    expect(missingSession.text).toContain('sessionId');

    expectOk(await h.callTool('skills', { action: 'list', sessionId }));

    const session = expectOk(await h.callTool('session', { action: 'get', sessionId }));
    expect(session['history']).toHaveLength(1);

    const entry = (session['history'] as Record<string, unknown>[])[0]!;
    expect(entry).toMatchObject({ tool: 'skills', action: 'list', ok: true });
    expect(entry).not.toHaveProperty('goal');
    expect(entry).not.toHaveProperty('reason');
  });

  it('不同 session 的 workspace 与 history 互不串台', async () => {
    const otherWorkspace = join(h.workspace, '..', 'other-project');
    await mkdir(otherWorkspace, { recursive: true });

    const first = await createSession();
    const second = expectOk(
      await h.callTool('session', { action: 'create', workspace: otherWorkspace }),
    );

    expect(first['workspace']).toBe(h.workspace);
    expect(second['workspace']).toBe(otherWorkspace);

    expectOk(await h.callTool('skills', { action: 'list', sessionId: first['sessionId'] as string }));
    expectOk(await h.callTool('skills', { action: 'list', sessionId: second['sessionId'] as string }));

    const firstHistory = (expectOk(
      await h.callTool('session', { action: 'get', sessionId: first['sessionId'] as string }),
    )['history'] as unknown[]).length;
    const secondHistory = (expectOk(
      await h.callTool('session', { action: 'get', sessionId: second['sessionId'] as string }),
    )['history'] as unknown[]).length;

    expect(firstHistory).toBe(1);
    expect(secondHistory).toBe(1);
  });
});

describe('history 与终端日志', () => {
  it('工具调用写入 history（target / ok，不含审计字段）', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    expectError(
      await h.callTool('skills', { action: 'get', sessionId, name: 'missing' }),
    );

    const session = expectOk(await h.callTool('session', { action: 'get', sessionId }));
    const history = session['history'] as Record<string, unknown>[];

    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ tool: 'skills', action: 'get', ok: false });
    expect(history[0]).not.toHaveProperty('goal');
    expect(history[0]).not.toHaveProperty('reason');
    expect(history[0]?.['target']).toBe('get missing');
    expect(history[0]?.['error']).toMatch(/unknown skill/);
  });

  it('失败调用也留 history，且不包含文件正文 / 命令输出', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;
    const secret = 'TOPSECRET-CONTENT';

    expectError(
      await h.callTool('skills', { action: 'get', sessionId, name: secret }),
    );

    const session = expectOk(await h.callTool('session', { action: 'get', sessionId }));
    expect(JSON.stringify(session['history'])).not.toContain('content');
  });

  it('read 正文不进入日志，shell stdout 只展示截断预览', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;
    const secret = 'TOPSECRET-CARD-CONTENT';
    await writeFile(join(h.workspace, 'card-secret.txt'), secret, 'utf8');

    const read = expectOk(
      await h.callTool('read', { sessionId, path: 'card-secret.txt' }),
    );

    // 返回值里有正文，日志里只有行数摘要。
    const flat = h.logs.join('\n').replace(/\s+/g, '');
    expect(read['fileText']).toBe(secret);
    expect(flat).toContain('1/1lines');
    expect(flat).not.toContain(secret);

    const outputCommand =
      process.platform === 'win32' ? "Write-Output 'alpha'; Write-Output 'beta'" : "printf 'alpha\\nbeta\\n'";
    expectOk(
      await h.callTool('shell', {
        sessionId,
        command: outputCommand,
      }),
    );
    expect(h.logs.join('\n')).toContain('alpha');
    expect(h.logs.join('\n')).toContain('beta');
  });

  it('终端日志不包含旧审计字段，并显示结果与耗时', async () => {
    const created = await createSession();
    const sessionId = created['sessionId'] as string;

    expectOk(await h.callTool('skills', { action: 'list', sessionId }));

    expect(h.logs.some((line) => line.includes('event session-create') && line.includes(sessionId))).toBe(true);

    // 调用起点（debug 级）：单行标题。
    expect(h.logs.some((line) => line.includes('• Skills') && line.includes('list'))).toBe(true);

    const transcript = h.logs.join('\n');
    expect(transcript).not.toContain('goal 了解 skill');
    expect(transcript).not.toContain('reason 先看看');

    expect(transcript).toMatch(/✓ \d+ms(?:\.\d+s)? · \d+ skills/);
  });
});
