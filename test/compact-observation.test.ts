import { describe, expect, it } from 'vitest';
import { displayWidth, stripAnsi } from '../src/ansi.js';
import { createLogger, renderTranscriptEntry, type ToolLogEntry } from '../src/log.js';
import { createHarness, expectOk } from './harness.js';
import { createObservationRecorder } from '../src/observation.js';
import { runLogsCommand } from '../src/logs.js';
import { setTimeout as delay } from 'node:timers/promises';

describe('compact observations', () => {
  it('records start events so followers can see calls before completion', () => {
    const recorded: ToolLogEntry[] = [];
    const logger = createLogger({ record: (entry) => recorded.push(entry), writeObservation: () => {} });
    logger.tool({ id: 41, phase: 'call', tool: 'read', target: 'a.txt', workspace: '/repo' });
    expect(recorded).toMatchObject([{ id: 41, phase: 'call', tool: 'read' }]);
  });

  it('streams start before a real long-running call completes', async () => {
    const h = await createHarness({ approvalsEnabled: false });
    const controller = new AbortController();
    h.deps.logger = createLogger({ record: createObservationRecorder(h.home), write: () => {}, writeObservation: () => {} });
    let output = '';
    const following = runLogsCommand({ home: h.home, workspace: h.workspace, follow: true, signal: controller.signal, out: (text) => { output += text; } });
    try {
      const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
      await delay(300);
      const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 3' : 'sleep 3';
      const pending = h.callTool('shell', { sessionId, command });
      for (let i = 0; i < 50 && !output.includes(command); i++) await delay(50);
      expect(output).toContain(command);
      expect(output).not.toContain('exit 0');
      expectOk(await pending);
      for (let i = 0; i < 20 && !output.includes('exit 0'); i++) await delay(50);
      expect(output).toContain('exit 0');
      expect(output.split(command)).toHaveLength(3);
      expect(output).toMatch(/… Shell .*running/);
      expect(output).toMatch(/✓ Shell .*exit 0/);
      // Filtered compact output must not add the workspace scope label; the session create target
      // may legitimately contain the workspace path when it is short enough not to be truncated.
      expect(output).not.toMatch(/\[[^\]]*\]\s+(?:Session|Shell)\b/);
    } finally { controller.abort(); await following; await h.cleanup(); }
  }, 10_000);

  it('classifies nonzero shell exits as failures in observations', async () => {
    const h = await createHarness();
    try {
      const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
      expectOk(await h.callTool('shell', { sessionId, command: 'exit 7' }));
      expect(h.logs.join('\n')).toContain('✗');
      const saved = expectOk(await h.callTool('session', { action: 'get', sessionId }));
      expect(saved.history).toContainEqual(expect.objectContaining({ tool: 'shell', ok: false, error: 'exit 7' }));
    } finally { await h.cleanup(); }
  });

  it('keeps an operation ID and result visible on narrow terminals', () => {
    const entry: ToolLogEntry = { id: 46, runtimeId: 'abcd1234', phase: 'done', tool: 'shell',
      target: 'printf ' + 'x'.repeat(200), ms: 12, fields: { result: 'exit 0' } };
    const [line] = renderTranscriptEntry(entry, { columns: 40 });
    expect(displayWidth(line!)).toBeLessThanOrEqual(40);
    expect(line).toContain('#abcd12:46');
  });

  it('defaults to one line and uses normal view for neutral output previews', () => {
    const entry: ToolLogEntry = { id: 42, phase: 'done', tool: 'shell', target: 'set -eu', ms: 12,
      fields: { command: 'set -eu\npnpm test', result: 'exit 0 · stderr 220 chars',
        stdout: 'first\nsecond\nthird', stderr: 'x'.repeat(220) } };
    const compact = renderTranscriptEntry(entry, { columns: 100, colors: false });
    expect(compact).toHaveLength(1);
    expect(compact[0]).toContain('Shell pnpm test');
    expect(compact[0]).toContain('exit 0');
    expect(compact[0]).not.toContain('stderr');
    expect(compact[0]).not.toContain('first');
    const normal = renderTranscriptEntry(entry, { view: 'normal', columns: 100, colors: true }).join('\n');
    expect(normal).toContain('second');
    expect(normal).not.toContain('third');
    expect(normal).not.toContain('\u001b[31m');
    expect(normal).toContain('...');
  });

  it('uses semantic colors without changing text or terminal width', () => {
    const entry: ToolLogEntry = { id: 42, phase: 'done', tool: 'shell', target: 'pnpm test',
      ms: 4600, fields: { result: 'exit 0' } };
    const plain = renderTranscriptEntry(entry, { columns: 80, colors: false });
    const colored = renderTranscriptEntry(entry, { columns: 80, colors: true });
    expect(colored.map(stripAnsi)).toEqual(plain);
    expect(colored[0]).toContain('\u001b[1;38;5;208mShell ');
    expect(colored[0]).toContain('\u001b[36mpnpm test');
    expect(colored[0]).toContain('\u001b[1;33m4.6s');
    for (const columns of [40, 60, 80, 160]) {
      const rows = renderTranscriptEntry({ ...entry, runtimeId: 'abcdef12', workspace: '/long/workspace/中文测试',
        target: '中文'.repeat(100) }, { columns, showWorkspace: true, colors: true });
      expect(displayWidth(rows[0]!)).toBeLessThanOrEqual(columns);
      expect(stripAnsi(rows[0]!)).toContain('#abcdef:42');
    }
  });

  it('shows error tails and approval risk instead of hiding them', () => {
    const failure = renderTranscriptEntry({ id: 43, phase: 'fail', tool: 'shell', target: 'run command',
      error: 'exit 7', fields: { stdout: 'X'.repeat(3000) + '\nactual failure' } }, { columns: 100 }).join('\n');
    expect(failure).toContain('actual failure');
    expect(failure).toContain('exit 7');
    expect(failure).toContain('#43');
    const approval = renderTranscriptEntry({ id: 44, phase: 'required', tool: 'shell',
      target: 'rm -rf build', riskLevel: 'dangerous', riskLabel: 'fs.rm · 会删除文件' }, { columns: 100 }).join('\n');
    expect(approval).toContain('rm -rf build');
    expect(approval).toContain('fs.rm · 会删除文件');
    expect(approval).toContain('approval required');
  });
});

it('observation recording failure cannot turn an executed write into failure', async () => {
  const h = await createHarness({ approvalsEnabled: false });
  try {
    const events: string[] = [];
    h.deps.logger = createLogger({ record: () => { throw new Error('disk full'); },
      write: text => events.push(text), writeObservation: () => {} });
    const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
    expectOk(await h.callTool('write', { sessionId, path: 'actual.txt', content: 'persisted' }));
    expect(expectOk(await h.callTool('read', { sessionId, path: 'actual.txt' })).fileText).toBe('persisted');
    expect(events.filter(text => text.includes('observation-write-failed'))).toHaveLength(1);
  } finally { await h.cleanup(); }
});
