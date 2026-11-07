import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripAnsi } from '../src/ansi.js';
import { renderToolEntry, type ToolLogEntry } from '../src/log.js';
import { runLogsCommand } from '../src/logs.js';
import {
  OBSERVATION_RECORD_FILE,
  createObservationRecorder,
  readObservationRecords,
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

  it('logs 只在带 goal/reason 的记录前插空行', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-lite-observation-'));

    try {
      const record = createObservationRecorder(home);
      record(card());
      record(card({ id: 2, tool: 'read', target: 'b.ts', fields: { session: 'ses_2', goal: '读文件', result: '1 line' } }));

      const out: string[] = [];
      await runLogsCommand({ home, out: (chunk) => void out.push(chunk), isTty: false });
      const text = stripAnsi(out.join(''));

      expect(text.startsWith('• Skills  list')).toBe(true);
      const auditIndex = text.indexOf('goal 读文件');
      expect(auditIndex).toBeGreaterThan(2);
      expect(text.slice(auditIndex - 4, auditIndex - 2)).toBe('\n\n');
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

  it('logs 命令按 workspace 过滤，并按终端能力着色', async () => {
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
      expect(stripAnsi(all.join(''))).toContain(workspaceA);
      expect(stripAnsi(all.join(''))).toContain(resolvedB);
      expect(all.join('')).not.toContain('\n\n');
      expect(all.join('')).toContain('\u001b[');

      const onlyB: string[] = [];
      await runLogsCommand({ home, workspace: workspaceB, out: (chunk) => void onlyB.push(chunk), isTty: false });
      const onlyBText = stripAnsi(onlyB.join(''));
      expect(onlyBText).toContain('• Read  b.ts');
      expect(onlyBText).toContain(resolvedB);
      expect(onlyBText).not.toContain('• Skills');
      expect(onlyB.join('')).not.toContain('\u001b[');

      const partial: string[] = [];
      await runLogsCommand({ home, workspace: 'workspace-b', out: (chunk) => void partial.push(chunk), isTty: false });
      expect(stripAnsi(partial.join(''))).toContain('• Read  b.ts');
      expect(stripAnsi(partial.join(''))).not.toContain('• Skills');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
