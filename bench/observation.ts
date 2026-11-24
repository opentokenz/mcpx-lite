import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createObservationRecorder, followObservationRecords, OBSERVATION_RECORD_FILE } from '../src/observation.js';

const home = await mkdtemp(join(tmpdir(), 'mcpx-observation-bench-'));
const controller = new AbortController();
const path = join(home, OBSERVATION_RECORD_FILE);
const historyBytes = 100 * 1024 * 1024;
const sample = JSON.stringify({ at: '2026-01-01T00:00:00.000Z', id: 1, tool: 'shell', phase: 'done',
  workspace: '/fixture', ms: 10, fields: { stdout: 'x'.repeat(4096) } }) + '\n';
let size = 0;
const batch = sample.repeat(256);
let iterator: ReturnType<typeof followObservationRecords> | undefined;
try {
  while (size < historyBytes) { await appendFile(path, batch, { mode: 0o600 }); size += Buffer.byteLength(batch); }
  const beforeRss = process.memoryUsage.rss();
  iterator = followObservationRecords(home, { initialTail: 1, signal: controller.signal, intervalMs: 250 });
  const start = performance.now();
  const first = await iterator.next();
  if (first.value?.id !== 1) throw new Error('initial replay did not return the fixture');
  const replayMs = performance.now() - start;
  const afterReplayRss = process.memoryUsage.rss();

  let next = iterator.next();
  await delay(100);
  const cpuStart = process.cpuUsage();
  const idleStart = performance.now();
  await delay(2000);
  const idleMs = performance.now() - idleStart;
  const idleCpu = process.cpuUsage(cpuStart);
  const write = createObservationRecorder(home, 200 * 1024 * 1024);
  const latencies: number[] = [];
  const writeTimes: number[] = [];
  for (let i = 0; i < 12; i++) {
    const id = i + 2;
    const written = performance.now();
    write({ id, tool: 'shell', phase: 'done', ms: 1, workspace: '/fixture' });
    writeTimes.push(performance.now() - written);
    const observed = await next;
    if (observed.value?.id !== id) throw new Error('missing or duplicate event ' + id);
    latencies.push(performance.now() - written);
    next = iterator.next();
    await delay(60 + i * 13);
  }
  latencies.sort((a, b) => a - b);
  writeTimes.sort((a, b) => a - b);
  console.log(JSON.stringify({
    bytes: (await stat(path)).size, initialReplayMs: replayMs,
    memoryBytes: { before: beforeRss, afterReplay: afterReplayRss, afterFollow: process.memoryUsage.rss() },
    idleMs, idleCpuMicros: idleCpu, samples: latencies.length,
    followP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
    appendP95Ms: writeTimes[Math.ceil(writeTimes.length * 0.95) - 1],
    scope: 'real local JSONL; synthetic history; follower and writer share benchmark process; 250ms poll; no remote transport',
  }, null, 2));
  controller.abort();
  await next;
} finally {
  controller.abort();
  await iterator?.return(undefined);
  await rm(home, { recursive: true, force: true });
}
