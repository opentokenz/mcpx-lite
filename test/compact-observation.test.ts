import { describe, expect, it } from 'vitest';
import { displayWidth } from '../src/ansi.js';
import { createLogger, renderToolEntry, type ToolLogEntry } from '../src/log.js';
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
    const following = runLogsCommand({ home: h.home, follow: true, signal: controller.signal, out: (text) => { output += text; } });
    try {
      const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
      const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 2' : 'sleep 2';
      const pending = h.callTool('shell', { sessionId, command });
      for (let i = 0; i < 20 && !output.includes(command); i++) await delay(50);
      expect(output).toContain(command);
      expect(output).not.toContain('exit 0');
      expectOk(await pending);
      for (let i = 0; i < 20 && !output.includes('exit 0'); i++) await delay(50);
      expect(output).toContain('exit 0');
      expect(output.split(command)).toHaveLength(2);
      expect(output).toMatch(/✓ #\d+ ·/);
      expect(output).not.toContain(h.workspace);
    } finally { controller.abort(); await following; await h.cleanup(); }
  }, 10_000);

  it('classifies nonzero shell exits as failures in observations', async () => {
    const h = await createHarness();
    try {
      const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
      expectOk(await h.callTool('shell', { sessionId, command: 'exit 7' }));
      expect(h.logs.join('\n')).toContain('✗');
    } finally { await h.cleanup(); }
  });

  it('does not repeat the call id on the start line', () => {
    const entry: ToolLogEntry = { id: 45, phase: 'call', tool: 'shell', target: 'echo hi' };

    expect(renderToolEntry(entry, { columns: 100, compact: true })).toEqual(['• Ran  echo hi']);
    expect(renderToolEntry(entry, { columns: 100 })).toEqual(['• Ran  echo hi']);
  });

  it('keeps the start line within the terminal width', () => {
    const entry: ToolLogEntry = {
      id: 46,
      phase: 'call',
      tool: 'shell',
      target: `printf '${'x'.repeat(200)}'`,
    };

    const [line] = renderToolEntry(entry, { columns: 60, compact: true });

    expect(line).toBeDefined();
    expect(displayWidth(line!)).toBeLessThanOrEqual(60);
    expect(line).not.toContain('#46');
  });

  it('shows compact success and marks limited output with an ellipsis', () => {
    const entry: ToolLogEntry = { id: 42, phase: 'done', tool: 'shell', target: 'echo hi', ms: 12,
      fields: { result: 'exit 0', stdout: `first\nsecond\nsecret-third`, stderr: 'x'.repeat(220) } };
    const text = renderToolEntry(entry, { columns: 100, compact: true }).join('\n');
    expect(text).toContain('#42');
    expect(text).toContain('echo hi');
    expect(text).toContain('12ms');
    expect(text).toContain('exit 0');
    expect(text).toContain('second');
    expect(text).not.toContain('secret-third');
    expect(text).not.toContain('x'.repeat(201));
    expect(text.match(/\.\.\./g)).toHaveLength(2);
    expect(text).not.toContain('截断');
    expect(text.split('\n').filter((line) => line.includes('first') || line.includes('second') || line.includes('x'.repeat(10)))).toHaveLength(4);
  });

  it('keeps failures and approval requests expanded in compact mode', () => {
    const output = 'X'.repeat(300);
    const failure = renderToolEntry({ id: 43, phase: 'fail', tool: 'shell', target: 'run command', error: 'exit 7', fields: { stdout: output } }, { columns: 100, compact: true }).join('\n');
    expect(failure.match(/X/g)).toHaveLength(300);
    expect(failure).toContain('exit 7');
    expect(failure).not.toContain('截断');

    const approval = renderToolEntry({ id: 44, phase: 'required', tool: 'shell', target: 'rm -rf build', riskLevel: 'dangerous', riskLabel: 'fs.rm · 会删除文件', fields: { command: 'rm -rf build' } }, { columns: 100, compact: true }).join('\n');
    expect(approval).toContain('rm -rf build');
    expect(approval).toContain('fs.rm · 会删除文件');
    expect(approval).toContain('APPROVAL REQUIRED');
  });
});
