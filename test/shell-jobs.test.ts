import { access, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, expectApproval, expectError, expectOk, mcpHeaders, toolCallBody, type Harness } from './harness.js';
import { createLogger } from '../src/log.js';
import { createObservationRecorder, readObservationRecords } from '../src/observation.js';

let h: Harness;
let sessionId: string;
beforeEach(async () => {
  h = await createHarness({ approvalsEnabled: false });
  sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace })).sessionId as string;
});
afterEach(async () => { await h.cleanup(); });

const call = (args: Record<string, unknown>) => h.callTool('shell', { sessionId, ...args });
const run = (operationId: string, command: string, extra: Record<string, unknown> = {}) =>
  call({ action: 'run', operationId, command, waitMs: 0, ...extra });

describe.skipIf(process.platform === 'win32')('recoverable shell operations', () => {
  it('concurrent retries execute once, conflict on changed arguments, and persist only final metadata', async () => {
    h.deps.logger = createLogger({ record: createObservationRecorder(h.home), write: () => {}, writeObservation: () => {} });
    const op = 'once-operation';
    const command = "printf 'x' >> count.txt; sleep 0.3; printf 'result'";
    const replies = await Promise.all(Array.from({ length: 8 }, () => run(op, command)));
    expect(replies.map(expectOk).every(r => r.operationId === op && r.status === 'running')).toBe(true);
    expect(expectError(await run(op, 'echo different'))).toContain('OPERATION_CONFLICT');
    const final = expectOk(await call({ action: 'wait', operationId: op, waitMs: 3000 }));
    expect(final).toMatchObject({ status: 'succeeded', code: 'OK', stdout: 'result', stdoutBytes: 6, exitCode: 0 });
    expect(await readFile(join(h.workspace, 'count.txt'), 'utf8')).toBe('x');
    expect(expectOk(await run(op, command))).toMatchObject({ status: 'succeeded' });
    const history = expectOk(await h.callTool('session', { action: 'get', sessionId })).history as unknown[];
    expect(history).toHaveLength(1);
    const events = (await readObservationRecords(h.home)).filter(r => r.tool === 'shell');
    expect(events.filter(r => r.phase === 'done')).toHaveLength(1);
    expect(events.filter(r => r.phase === 'reused')).toHaveLength(8);

    const dir = join(h.home, 'shell-operations');
    const [name] = await readdir(dir);
    const ledger = join(dir, name!);
    expect((await stat(ledger)).mode & 0o777).toBe(0o600);
    expect(await readFile(ledger, 'utf8')).not.toContain(command);
    expect(await readFile(ledger, 'utf8')).not.toContain('"stdout":"result"');
    const restarted = await h.restart();
    try {
      const response = expectOk(await restarted.callTool('shell', { sessionId, action: 'run', operationId: op, command }));
      expect(response).toMatchObject({ status: 'succeeded', exitCode: 0, outputAvailable: false, stdout: '' });
      expect(await readFile(join(h.workspace, 'count.txt'), 'utf8')).toBe('x');
    } finally { await restarted.cleanup(); }
  });

  it('continues a real HTTP call after its client disconnects, then recovers by ID', async () => {
    const http = await h.startHttpServer();
    try {
      const operationId = 'disconnect-operation';
      const command = "printf x >> http-count; sleep 1; printf recovered";
      const body = toolCallBody('shell', { sessionId, action: 'run', operationId, command, waitMs: 5000 });
      const abort = new AbortController();
      const request = fetch(http.origin + '/mcp', { method: 'POST', headers: mcpHeaders(body), body: JSON.stringify(body), signal: abort.signal });
      const disconnected = expect(request).rejects.toThrow();
      for (let i = 0; i < 100; i++) {
        try { await access(join(h.workspace, 'http-count')); break; } catch { await delay(10); }
      }
      expect(await readFile(join(h.workspace, 'http-count'), 'utf8')).toBe('x');
      abort.abort();
      await disconnected;
      const finished = expectOk(await http.client.callTool('shell', { sessionId, action: 'wait', operationId, waitMs: 4000 }));
      expect(finished).toMatchObject({ status: 'succeeded', stdout: 'recovered' });
      expect(await readFile(join(h.workspace, 'http-count'), 'utf8')).toBe('x');
    } finally { await http.close(); }
  });

  it('cancels and times out real process groups, with no false success', async () => {
    const op = 'cancel-operation';
    expect(expectOk(await run(op, 'sleep 20')).status).toBe('running');
    expect(expectOk(await call({ action: 'cancel', operationId: op, waitMs: 3000 }))).toMatchObject({ status: 'cancelled', exitCode: null });
    const timeout = expectOk(await run('timeout-operation', 'sleep 20', { timeout: 150, waitMs: 3000 }));
    expect(timeout).toMatchObject({ status: 'timed_out', timedOut: true, code: 'TIMEOUT' });
    const failed = expectOk(await run('failure-operation', 'exit 9', { waitMs: 3000 }));
    expect(failed).toMatchObject({ status: 'failed', exitCode: 9 });
    expect(expectOk(await call({ action: 'status', operationId: 'unknown-operation' }))).toMatchObject({ status: 'unknown', code: 'OPERATION_NOT_FOUND' });
  });

  it('exposes an unfinished ledger as unknown to another runtime without replay', async () => {
    const op = 'interrupted-operation';
    const command = 'printf x >> unfinished-count; sleep 1';
    expect(expectOk(await run(op, command)).status).toBe('running');
    const other = await h.restart();
    try {
      const unknown = expectOk(await other.callTool('shell', { sessionId, action: 'run', operationId: op, command }));
      expect(unknown).toMatchObject({ status: 'unknown', nextAction: 'inspect_side_effects', outputAvailable: false });
      expect(expectOk(await call({ action: 'wait', operationId: op, waitMs: 4000 })).status).toBe('succeeded');
      expect(await readFile(join(h.workspace, 'unfinished-count'), 'utf8')).toBe('x');
    } finally { await other.cleanup(); }
  });

  it('emits real heartbeat metrics and terminal event once; output is a bounded snapshot', async () => {
    h.deps.logger = createLogger({ record: createObservationRecorder(h.home), write: () => {}, writeObservation: () => {} });
    const op = 'heartbeat-operation';
    const command = "printf first; sleep 5.5; printf last";
    const initial = expectOk(await run(op, command));
    expect(initial).not.toHaveProperty('stdout');
    const status = expectOk(await call({ action: 'status', operationId: op }));
    expect(status.status).toBe('running');
    const final = expectOk(await call({ action: 'wait', operationId: op, waitMs: 8000 }));
    expect(final).toMatchObject({ status: 'succeeded', stdout: 'firstlast' });
    const events = (await readObservationRecords(h.home)).filter(r => r.tool === 'shell');
    expect(events.map(r => r.phase)).toEqual(['call', 'running', 'done']);
    expect(new Set(events.map(r => r.id)).size).toBe(1);
    expect(events[1]?.fields).toMatchObject({ stdoutBytes: 5, stderrBytes: 0, operationId: op });
    expect(events[1]?.fields).not.toHaveProperty('stdout');
    const page = expectOk(await call({ action: 'output', operationId: op, offset: 5, limit: 2 }));
    expect(page).toMatchObject({ outputText: 'la', nextOffset: 7, hasMore: true });
    expect(page).not.toHaveProperty('content');
    const tail = expectOk(await call({ action: 'output', operationId: op, offset: 7, limit: 100 }));
    expect(tail).toMatchObject({ outputText: 'st', nextOffset: 9, hasMore: false, retainedChars: 9 });
    const empty = expectOk(await call({ action: 'output', operationId: op, stream: 'stderr' }));
    expect(empty).toMatchObject({ outputText: '', nextOffset: 0, hasMore: false, retainedChars: 0 });

  }, 12000);

  it('preserves real diagnostic tails and scopes IDs to the session', async () => {
    await mkdir(join(h.workspace, 'sub'));
    const op = 'diagnostic-tail';
    const command = `node -e "process.stdout.write('A'.repeat(150000) + 'LAST_STDOUT'); process.stderr.write('B'.repeat(150000) + 'LAST_STDERR'); process.exitCode=7"`;
    const value = expectOk(await run(op, command, { cwd: 'sub', waitMs: 4000 }));
    expect(value).toMatchObject({ status: 'failed', exitCode: 7, cwd: join(h.workspace, 'sub'),
      stdoutTruncated: true, stderrTruncated: true });
    expect(value.stdout).toHaveLength(100000);
    expect(value.stderr).toHaveLength(100000);
    expect(value.stdout).toMatch(/LAST_STDOUT$/);
    expect(value.stderr).toMatch(/LAST_STDERR$/);
    const other = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace })).sessionId;
    const unseen = expectOk(await h.callTool('shell', { sessionId: other, action: 'status', operationId: op }));
    expect(unseen).toMatchObject({ status: 'unknown', code: 'OPERATION_NOT_FOUND' });
  });

  it('requires explicit approval bound to the operation ID', async () => {
    const gated = await createHarness();
    try {
      const sid = expectOk(await gated.callTool('session', { action: 'create', workspace: gated.workspace })).sessionId;
      const args = { sessionId: sid, action: 'run', operationId: 'approval-operation', command: 'touch gated.txt' };
      const approval = expectApproval(await gated.callTool('shell', args));
      await expect(access(join(gated.workspace, 'gated.txt'))).rejects.toThrow();
      const altered = await gated.callTool('shell', { ...args, operationId: 'different-operation', approvalToken: approval.approvalToken, approvalDecision: 'approve' });
      expect(expectError(altered)).toContain('不匹配');
      const finished = expectOk(await gated.callTool('shell', { ...args, approvalToken: approval.approvalToken, approvalDecision: 'approve' }));
      expect(finished.status).toBe('succeeded');
      expect(expectOk(await gated.callTool('shell', args)).status).toBe('succeeded');
    } finally { await gated.cleanup(); }
  });
});
