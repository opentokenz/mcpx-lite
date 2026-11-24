import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/log.js';
import { createObservationRecorder, OBSERVATION_RECORD_FILE } from '../src/observation.js';
import { runLogsCommand } from '../src/logs.js';
import { setTimeout as delay } from 'node:timers/promises';
import { expectOk, createHarness, type Harness } from './harness.js';

let harness: Harness | undefined;
afterEach(async () => { await harness?.cleanup(); harness = undefined; });

async function session(h: Harness): Promise<string> {
  return expectOk(await h.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
}

describe('report tool', () => {
  it('returns the submitted report and records it for logs -f when observation is enabled', async () => {
    harness = await createHarness();
    const h = harness;
    const tools = await h.listTools();
    const reportTool = tools.find((tool) => tool.name === 'report');
    expect(reportTool).toBeDefined();
    expect(reportTool?.description).toContain('30–60 seconds');
    expect(reportTool?.description).toContain('Chat messages alone');
    const input = reportTool?.inputSchema.properties as Record<string, unknown>;
    expect(input).toHaveProperty('message');
    expect(JSON.stringify(input)).not.toContain('goal');

    const home = h.home;
    h.deps.logger = createLogger({
      observationLevel: 'debug',
      record: createObservationRecorder(home),
      writeObservation: () => {}, write: () => {},
    });
    const sessionId = await session(h);
    const text = '界'.repeat(900);
    const outcome = await h.callTool('report', { sessionId, message: text });
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toContain(text);
    const records = (await readFile(join(home, OBSERVATION_RECORD_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.filter(record => record.tool === 'report')).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({ tool: 'report', phase: 'done', fields: { stdout: text } });
    const controller = new AbortController();
    let followed = '';
    const following = runLogsCommand({ home, follow: true, signal: controller.signal, out: (chunk) => { followed += chunk; } });
    try {
      for (let i = 0; i < 20 && (followed.match(/界/g)?.length ?? 0) < text.length; i++) await delay(50);
      expect(followed.match(/界/g)).toHaveLength(text.length);
      expect(followed).not.toContain('截断');
      expect(followed).toContain('REPORT');
      expect(followed).not.toContain('progress report');
      expect(followed).not.toContain('progress reported');
    } finally { controller.abort(); await following; }
    const savedSession = expectOk(await h.callTool('session', { action: 'get', sessionId: (records.at(-1) as { fields: { session: string } }).fields.session }));
    expect(JSON.stringify(savedSession.history)).not.toContain(text);
  });

  it('does not persist report text or observations when observation is off', async () => {
    harness = await createHarness();
    const h = harness;
    const home = h.home;
    h.deps.logger = createLogger({ observationLevel: 'off', record: createObservationRecorder(home), writeObservation: () => {}, write: () => {} });
    const text = 'private progress';
    const outcome = await h.callTool('report', { sessionId: await session(h), message: text });
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toContain(text);
    await expect(readFile(join(home, OBSERVATION_RECORD_FILE), 'utf8')).rejects.toThrow();
  });
});
