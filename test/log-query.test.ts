import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/log.js';
import { runLogsCommand, type LogsCommandOptions } from '../src/logs.js';
import { OBSERVATION_RECORD_FILE, createObservationRecorder, readObservationRecords, type ObservationRecord } from '../src/observation.js';
import { createHarness, expectOk } from './harness.js';

async function logs(home: string, options: Partial<LogsCommandOptions> = {}) {
  let output = '';
  await runLogsCommand({ home, isTty: false, out: chunk => { output += chunk; }, ...options });
  return output;
}

describe('observation queries', () => {
  it('filters before tail, reports terminal-event stats and rejects ambiguous references', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-query-'));
    try {
      const runtimeId = 'abcdef12-3456-7890-abcd-123456789012';
      const at = new Date().toISOString();
      const base: ObservationRecord = { at, runtimeId, id: 1, tool: 'shell', phase: 'call',
        workspace: '/repo/a', fields: { session: 'ses_a', operationId: 'build-1234', command: 'pnpm test' } };
      const records: ObservationRecord[] = [
        base, { ...base, phase: 'running', ms: 5000 },
        { ...base, phase: 'done', ms: 9000, fields: { ...base.fields, status: 'succeeded', result: 'exit 0' } },
        { ...base, id: 2, phase: 'reused', ms: 9000 },
        { ...base, id: 3, phase: 'fail', ms: 30000, error: 'exit 7', fields: { session: 'ses_a', stdout: 'diagnostic-tail' } },
        { ...base, id: 4, phase: 'required', fields: { session: 'ses_a' } },
        { ...base, id: 5, phase: 'required', fields: { session: 'ses_a', status: 'waiting_input' } },
        { ...base, id: 6, phase: 'fail', ms: 100, fields: { session: 'ses_a', status: 'cancelled' } },
        { ...base, id: 7, tool: 'report', phase: 'done', fields: { session: 'ses_a', stdout: '阶段成果' } },
        { ...base, id: 8, phase: 'fail', ms: 10, fields: { session: 'ses_b', operationId: 'build-1234', status: 'timed_out' } },
        { ...base, runtimeId: undefined, id: 9, phase: 'done', at: '2020-01-01T00:00:00Z', ms: 1, fields: { session: 'ses_a' } },
      ];
      await writeFile(join(home, OBSERVATION_RECORD_FILE), records.map(r => JSON.stringify(r)).join('\n') + '\n');
      const filtered = await logs(home, { session: 'ses_a', tool: 'shell', status: 'failed', since: '1h', tail: 1, json: true });
      expect(JSON.parse(filtered)).toMatchObject({ id: 3, phase: 'fail' });
      const stats = JSON.parse(await logs(home, { command: 'stats', session: 'ses_a', since: '1h', json: true }));
      expect(stats).toMatchObject({ total: 3, succeeded: 1, failed: 1, cancelled: 1, timed_out: 0,
        measured: 3, p50Ms: 9000, p95Ms: 30000, slow: 1, reports: 1, reused: 1, approvalRequests: 1, inputRequests: 1, legacy: 0 });
      const detail = (await logs(home, { command: 'show', reference: 'abcdef:1', json: true })).trim().split('\n').map(line => JSON.parse(line));
      expect(detail.map(r => r.phase)).toEqual(['call', 'running', 'done']);
      const logical = (await logs(home, { command: 'show', reference: 'build-1234', session: 'ses_a', json: true })).trim().split('\n').map(line => JSON.parse(line));
      expect(logical.map(r => r.phase)).toEqual(['call', 'running', 'done', 'reused']);
      await expect(logs(home, { command: 'show', reference: 'build-1234' })).rejects.toThrow(/Ambiguous/);
      await expect(logs(home, { command: 'show', reference: '9' })).rejects.toThrow(/Legacy/);
      await expect(logs(home, { command: 'show', reference: 'missing' })).rejects.toThrow(/No matching/);
      expect(await logs(home, { command: 'show', reference: 'abcdef:3' })).toContain('diagnostic-tail');
      expect(await logs(home, { tail: 20 })).not.toContain('Reused operation');
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it('redacts old records when rendering JSON without mutating historical files', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-legacy-privacy-'));
    try {
      const secret = 'old-secret-value-1234';
      const path = join(home, OBSERVATION_RECORD_FILE);
      const text = JSON.stringify({ at: new Date().toISOString(), id: 1, tool: 'shell', phase: 'done',
        target: 'curl -H "Authorization: Bearer ' + secret + '"',
        fields: { command: 'curl -H "Authorization: Bearer ' + secret + '"', stdout: secret, approvalToken: 'apr_not-for-logs' } }) + '\n';
      await writeFile(path, text);
      const rendered = await logs(home, { json: true });
      expect(rendered).not.toContain(secret);
      expect(rendered).not.toContain('apr_not-for-logs');
      expect(JSON.parse(rendered).fields.outputSuppressed).toBe(true);
      expect(await readFile(path, 'utf8')).toBe(text);
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});

describe('private observation capture', () => {
  it('bounds previews, preserves failure tail and explicit reports, hides credential fields', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcpx-privacy-'));
    try {
      const output: string[] = [];
      const record = createObservationRecorder(home);
      const logger = createLogger({ record, write: line => output.push(line), writeObservation: line => output.push(line), secrets: ['fixture-auth-secret'] });
      logger.tool({ id: 1, tool: 'shell', phase: 'fail', target: 'test',
        fields: { command: 'test', stdout: 'x'.repeat(100000) + '\nFINAL_ERROR',
          stderr: 'API_KEY=fixture-credential-secret\nfixture-auth-secret', approvalToken: 'apr_hidden' } });
      logger.tool({ id: 2, tool: 'shell', phase: 'done', target: 'export ACCESS_TOKEN=fixture-credential-secret',
        fields: { command: 'export ACCESS_TOKEN=fixture-credential-secret\necho fixture-credential-secret', stdout: 'fixture-credential-secret' } });
      const report = '中文阶段汇报\n' + '完整正文'.repeat(1500);
      logger.tool({ id: 3, tool: 'report', phase: 'done', fields: { stdout: report } });
      logger.event('fixture', { authorization: 'fixture-credential-secret', note: 'fixture-auth-secret' });
      const records = await readObservationRecords(home);
      expect(records[0]?.fields?.stdout).toMatch(/FINAL_ERROR$/);
      expect((records[0]?.fields?.stdout as string).length).toBeLessThanOrEqual(4096);
      expect(records[0]?.fields?.stdoutOmittedChars).toBeGreaterThan(90000);
      expect(records[1]?.fields).toMatchObject({ outputSuppressed: true });
      expect(records[1]?.fields).not.toHaveProperty('stdout');
      expect(records[2]?.fields?.stdout).toBe(report);
      const persisted = await readFile(join(home, OBSERVATION_RECORD_FILE), 'utf8');
      for (const secret of ['fixture-credential-secret', 'fixture-auth-secret', 'apr_hidden']) {
        expect(persisted).not.toContain(secret);
        expect(output.join('')).not.toContain(secret);
      }
      const full = createLogger({ capture: 'full', record, write: () => {}, writeObservation: () => {} });
      full.tool({ id: 4, tool: 'shell', phase: 'done', fields: { stdout: 'x'.repeat(10000) } });
      expect((await readObservationRecords(home)).at(-1)?.fields?.stdout).toHaveLength(10000);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === 'win32')('preserves actual shell results while sanitizing persisted history and logs', async () => {
    const h = await createHarness({ approvalsEnabled: false });
    try {
      const secret = 'fixture-configured-auth-value';
      h.deps.logger = createLogger({ secrets: [secret], record: createObservationRecorder(h.home), write: () => {}, writeObservation: () => {} });
      const sessionId = expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace })).sessionId as string;
      const result = expectOk(await h.callTool('shell', { sessionId, command: "printf '%s' '" + secret + "'" }));
      expect(result.stdout).toBe(secret);
      const records = await readObservationRecords(h.home);
      expect(records.find(r => r.tool === 'session' && r.phase === 'done')?.fields?.session).toBe(sessionId);
      expect(JSON.stringify(records)).not.toContain(secret);
      const file = h.sessions.filePath(sessionId);
      expect(await readFile(file, 'utf8')).not.toContain(secret);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally { await h.cleanup(); }
  });
});
