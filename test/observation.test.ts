import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripAnsi } from '../src/ansi.js';
import { renderToolEntry, type ToolLogEntry } from '../src/log.js';
import { runLogsCommand } from '../src/logs.js';
import {
  OBSERVATION_RECORD_FILE,
  createObservationRecorder,
  followObservationRecords,
  readObservationRecords,
  observationStorage,
} from '../src/observation.js';

function card(overrides: Partial<ToolLogEntry> = {}): ToolLogEntry {
  return {
    id: 1,
    tool: 'skills',
    phase: 'done',
    ms: 3,
    target: 'list',
    workspace: '/repo/a',
    fields: { session: 'ses_1', result: '1 skill' },
    ...overrides,
  };
}

describe('观测日志记录', () => {
  it('把可留存阶段写入 JSONL，并按 workspace 过滤读取', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-observation-'));

    try {
      const record = createObservationRecorder(home);
      record(card());
      record(card({ id: 2, tool: 'read', target: 'a.ts', workspace: '/repo/b' }));

      const all = await readObservationRecords(home);
      expect(all).toHaveLength(2);
      expect(all[0]).toMatchObject({ tool: 'skills', workspace: '/repo/a' });
      expect(Number.isNaN(Date.parse(all[0]!.at))).toBe(false);

      const filtered = await readObservationRecords(home, { workspace: '/repo/b' });
      expect(filtered.map((entry) => entry.tool)).toEqual(['read']);
      expect(await readObservationRecords(home, { workspace: '/repo/c' })).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('文件不存在返回空列表，损坏行被跳过', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-observation-'));

    try {
      expect(await readObservationRecords(home)).toEqual([]);
      await writeFile(
        join(home, OBSERVATION_RECORD_FILE),
        `not json\n${JSON.stringify({ at: new Date().toISOString(), ...card() })}\n`,
        'utf8',
      );

      expect(await readObservationRecords(home)).toHaveLength(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('子串匹配：输入部分路径即可过滤', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-observation-'));
    const workspaceA = join(home, 'workspace-a');
    const workspaceB = join(home, 'workspace-b');
    await mkdir(workspaceA, { recursive: true });
    await mkdir(workspaceB, { recursive: true });

    try {
      const record = createObservationRecorder(home);
      record(card({ workspace: workspaceA }));
      record(card({ id: 2, tool: 'read', target: 'b.ts', workspace: workspaceB }));

      const all = await readObservationRecords(home, { workspace: 'workspace' });
      expect(all.map((entry) => entry.tool)).toEqual(['skills', 'read']);

      const onlyA = await readObservationRecords(home, { workspace: 'workspace-a' });
      expect(onlyA.map((entry) => entry.tool)).toEqual(['skills']);

      expect(await readObservationRecords(home, { workspace: 'nothing' })).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('logs 不渲染 goal/reason，且记录间不插空行', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-observation-'));

    try {
      const record = createObservationRecorder(home);
      record(card());
      record(card({ id: 2, tool: 'read', target: 'b.ts', fields: { session: 'ses_2', goal: '读文件', result: '1 line' } }));

      const out: string[] = [];
      await runLogsCommand({ home, out: (chunk) => void out.push(chunk), isTty: false });
      const text = stripAnsi(out.join(''));

      expect(text.includes('Skills list')).toBe(true);
      expect(text).not.toContain('goal 读文件');
      expect(text).not.toContain('\n\n');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('logs 渲染保留卡片配色，并在标题行标注 workspace', () => {
    const lines = renderToolEntry(card(), { colors: true, showWorkspace: true, columns: 120 });
    const plain = lines.map(stripAnsi);

    expect(plain[0]).toContain('• Skills  list');
    expect(plain[0]).toContain('/repo/a');
    expect(lines[0]).toContain('\u001b[');
  });

  it('logs 不显示 workspace 路径但仍可过滤，并按终端能力着色', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-observation-'));
    const workspaceA = join(home, 'workspace-a');
    const workspaceB = join(home, 'workspace-b');
    await mkdir(workspaceA, { recursive: true });
    await mkdir(workspaceB, { recursive: true });
    // session 里记录的是 realpath；过滤时可以传原始 symlink 路径
    const resolvedB = await realpath(workspaceB);

    try {
      const record = createObservationRecorder(home);
      record(card({ workspace: workspaceA }));
      record(card({ id: 2, tool: 'read', target: 'b.ts', workspace: resolvedB }));

      const all: string[] = [];
      await runLogsCommand({ home, out: (chunk) => void all.push(chunk), isTty: true });
      expect(stripAnsi(all.join(''))).not.toContain(workspaceA);
      expect(stripAnsi(all.join(''))).not.toContain(resolvedB);
      expect(all.join('')).not.toContain('\n\n');
      expect(all.join('')).toContain('\u001b[');

      const onlyB: string[] = [];
      await runLogsCommand({ home, workspace: workspaceB, out: (chunk) => void onlyB.push(chunk), isTty: false });
      const onlyBText = stripAnsi(onlyB.join(''));
      expect(onlyBText).toContain('✓ Read b.ts');
      expect(onlyBText).not.toContain(resolvedB);
      expect(onlyBText).not.toContain('Skills list');
      expect(onlyB.join('')).not.toContain('\u001b[');

      const partial: string[] = [];
      await runLogsCommand({ home, workspace: 'workspace-b', out: (chunk) => void partial.push(chunk), isTty: false });
      expect(stripAnsi(partial.join(''))).toContain('✓ Read b.ts');
      expect(stripAnsi(partial.join(''))).not.toContain('Skills list');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('incremental observation follower', () => {
  it('replays only the tail, handles split UTF-8 records and detects file replacement', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-follow-'));
    const path = join(home, OBSERVATION_RECORD_FILE);
    const controller = new AbortController();
    const record = createObservationRecorder(home);
    for (let id = 1; id <= 20; id++) record(card({ id }));
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    const iterator = followObservationRecords(home, { initialTail: 2, intervalMs: 10, signal: controller.signal });
    try {
      expect((await iterator.next()).value?.id).toBe(19);
      expect((await iterator.next()).value?.id).toBe(20);
      const bytes = Buffer.from(JSON.stringify({ ...card({ id: 21, target: '中文' }), at: new Date().toISOString() }) + '\n');
      const split = bytes.indexOf(Buffer.from('中')) + 1;
      await appendFile(path, bytes.subarray(0, split));
      const next = iterator.next();
      await new Promise(resolve => setTimeout(resolve, 50));
      await appendFile(path, bytes.subarray(split));
      expect((await next).value).toMatchObject({ id: 21, target: '中文' });
      await rename(path, path + '.old');
      record(card({ id: 22 }));
      expect((await iterator.next()).value?.id).toBe(22);
      await writeFile(path, '');
      const afterTruncate = iterator.next();
      await new Promise(resolve => setTimeout(resolve, 50));
      record(card({ id: 23 }));
      expect((await afterTruncate).value?.id).toBe(23);
    } finally {
      controller.abort();
      await iterator.return(undefined);
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('archives legacy permissive logs unchanged before writing private records', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-observation-mode-'));
    try {
      const path = join(home, OBSERVATION_RECORD_FILE);
      const old = JSON.stringify({ at: new Date().toISOString(), ...card({ id: 1 }) }) + '\n';
      await writeFile(path, old);
      await chmod(path, 0o644);
      createObservationRecorder(home)(card({ id: 2 }));
      const storage = await observationStorage(home);
      expect(storage.segments).toBe(2);
      expect(storage.nonPrivateFiles).toHaveLength(1);
      expect(await readFile(join(home, storage.nonPrivateFiles[0]!), 'utf8')).toBe(old);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await readObservationRecords(home)).map(r => r.id)).toEqual([1, 2]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it('skips oversized corrupt records without losing the following event', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-observation-corrupt-'));
    try {
      await writeFile(join(home, OBSERVATION_RECORD_FILE), 'x'.repeat(9 * 1024 * 1024) + '\n');
      createObservationRecorder(home)(card({ id: 3 }));
      expect((await readObservationRecords(home)).map(r => r.id)).toEqual([3]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it('follows unread bytes across managed segment rotation without replay or deletion', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-segment-'));
    const controller = new AbortController();
    const record = createObservationRecorder(home, 600);
    record(card({ id: 1 }));
    const iterator = followObservationRecords(home, { intervalMs: 10, signal: controller.signal });
    try {
      expect((await iterator.next()).value?.id).toBe(1);
      for (let id = 2; id <= 10; id++) record(card({ id }));
      const observed = [];
      for (let i = 2; i <= 10; i++) observed.push((await iterator.next()).value?.id);
      expect(observed).toEqual([2,3,4,5,6,7,8,9,10]);
      expect((await readObservationRecords(home)).map(r => r.id)).toEqual([1,2,3,4,5,6,7,8,9,10]);
      expect((await observationStorage(home)).segments).toBeGreaterThan(1);
      let output = '';
      await runLogsCommand({ home, json: true, tail: 2, out: chunk => { output += chunk; } });
      expect(output.trim().split('\n').map(line => JSON.parse(line).id)).toEqual([9, 10]);
    } finally {
      controller.abort();
      await iterator.return(undefined);
      await rm(home, { recursive: true, force: true });
    }
  }, 5000);

  it('filters before limiting the tail, and reports-only hides tool noise', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-narrative-'));
    try {
      const record = createObservationRecorder(home);
      record(card({ id: 1, tool: 'report', fields: { stdout: '第一阶段完成' } }));
      for (let id = 2; id < 130; id++) record(card({ id, tool: 'shell', target: 'noise' }));
      record(card({ id: 130, tool: 'report', fields: { stdout: '第二阶段完成' } }));
      let output = '';
      await runLogsCommand({ home, reportsOnly: true, tail: 1, isTty: false, out: text => { output += text; } });
      expect(output).toContain('第二阶段完成');
      expect(output).not.toContain('第一阶段完成');
      expect(output).not.toContain('noise');
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});
