import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createHttpClient } from '../test/harness.js';
import { scanObservationRecords } from '../src/observation.js';

const seconds = Number(process.env.MCPX_SOAK_SECONDS ?? 86400);
const interval = Number(process.env.MCPX_SOAK_INTERVAL_SECONDS ?? 30);
assert(Number.isInteger(seconds) && seconds > 0 && Number.isInteger(interval) && interval >= 1);
// One managed operation per cycle; stay below the current 4096-record ledger.
assert(Math.ceil(seconds / interval) <= 4000, 'soak would exceed ledger capacity');
const binary = resolve(process.env.MCPX_LITE_BINARY ?? 'dist/mcpx-lite-macos-arm64');
const home = await mkdtemp(join(tmpdir(), 'mcpx-soak-'));
const workspace = join(home, 'workspace');
const port = await new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    assert(address && typeof address !== 'string');
    server.close(error => error ? reject(error) : resolve(address.port));
  });
});
const env = { ...process.env, MCPX_LITE_HOME: home, MCPX_LITE_HOST: '127.0.0.1',
  MCPX_LITE_PORT: String(port), MCPX_LITE_GLOBAL_SKILLS: join(home, 'skills'),
  MCPX_LITE_PROMPTS: join(home, 'prompts.json'), MCPX_LITE_OBS: 'debug', MCPX_LITE_LOG: 'debug',
};
const cli = (args: string[]) => promisify(execFile)(binary, args, { env, timeout: 15000 });
const client = createHttpClient('http://127.0.0.1:' + port);
const call = async (tool: string, args: Record<string, unknown>) => {
  const result = await client.callTool(tool, args);
  assert(!result.isError, result.text);
  return result.data as Record<string, unknown>;
};
const log = (value: object) => console.log(JSON.stringify({ at: new Date().toISOString(), ...value }));
const controller = new AbortController();
const stop = () => controller.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await mkdir(workspace);
let runtime: ReturnType<typeof spawn> | undefined;
let follower: ReturnType<typeof spawn> | undefined;
let runtimeExit: Promise<unknown> | undefined;
let followerExit: Promise<unknown> | undefined;
let diagnostics = '';
let lines = 0;
let pending = '';
try {
  runtime = spawn(binary, ['--no-auth', '--no-approval'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  runtimeExit = new Promise(resolve => runtime!.once('close', resolve));
  runtime.stderr?.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-8000); });
  for (let i = 0;; i++) {
    try { if (JSON.parse((await cli(['status','--json'])).stdout).state === 'running') break; }
    catch { /* startup */ }
    assert(i < 100 && runtime.exitCode === null, diagnostics);
    await delay(100);
  }
  follower = spawn(binary, ['logs','-f','--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  followerExit = new Promise(resolve => follower!.once('close', resolve));
  follower.stdout?.setEncoding('utf8');
  follower.stdout?.on('data', (chunk: string) => {
    pending += chunk;
    let newline: number;
    while ((newline = pending.indexOf('\n')) >= 0) {
      if (pending.slice(0, newline)) lines++;
      pending = pending.slice(newline + 1);
    }
  });
  const sessionId = String((await call('session', { action: 'create', workspace })).sessionId);
  const script = join(workspace, 'step.cjs');
  const marker = join(workspace, 'count.txt');
  await writeFile(script, "require('node:fs').appendFileSync(" + JSON.stringify(marker) + ",'x');console.log('ok')");
  const quote = (s: string) => process.platform === 'win32' ? "'" + s.replace(/'/g, "''") + "'" : "'" + s.replace(/'/g, "'\\''") + "'";
  const command = (process.platform === 'win32' ? '& ' : '') + quote(process.execPath) + ' ' + quote(script);
  const start = performance.now();
  const rss: number[] = [];
  const latencies: number[] = [];
  let cycles = 0;
  log({ event: 'started', seconds, interval, pid: runtime.pid, home });
  while (!controller.signal.aborted && performance.now() - start < seconds * 1000) {
    cycles++;
    const operationId = 'soak-cycle-' + String(cycles).padStart(6,'0');
    const args = { sessionId, action: 'run', operationId, command, timeout: 10000, waitMs: 5000 };
    const stamp = performance.now();
    const first = await call('shell', args);
    assert.equal(first.status, 'succeeded');
    assert.equal(first.stdout, 'ok\n');
    const reused = await call('shell', args);
    assert.equal(reused.status, 'succeeded');
    assert.equal(reused.durationMs, first.durationMs);
    assert.equal(await readFile(marker, 'utf8'), 'x'.repeat(cycles));
    const read = await call('read', { sessionId, path: 'count.txt' });
    assert.equal(read.fileText, 'x'.repeat(cycles));
    latencies.push(performance.now() - stamp);
    const state = JSON.parse((await cli(['status','--json'])).stdout);
    assert.equal(state.state, 'running');
    assert.equal(state.details.activeOperations.length, 0);
    assert.equal(state.details.observationWriteFailed, false);
    assert.equal(follower.exitCode, null);
    rss.push(state.details.rssBytes);
    if (cycles === 1 || cycles % 20 === 0) log({ event: 'sample', cycles, rssBytes: rss.at(-1), followerLines: lines });
    const remaining = seconds * 1000 - (performance.now() - start);
    if (remaining > 0) await delay(Math.min(interval * 1000, remaining), undefined, { signal: controller.signal }).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
  }
  await delay(500);
  let terminal = 0, reused = 0, failures = 0;
  for await (const event of scanObservationRecords(home)) {
    if (event.tool !== 'shell') continue;
    if (event.phase === 'done') terminal++;
    if (event.phase === 'reused') reused++;
    if (event.phase === 'fail') failures++;
  }
  assert.equal(terminal, cycles);
  assert.equal(reused, cycles);
  assert.equal(failures, 0);
  assert(lines >= cycles * 3);
  await call('session', { action: 'close', sessionId });
  await cli(['--stop']);
  await runtimeExit;
  const window = Math.max(1, Math.floor(rss.length / 4));
  const sorted = [...latencies].sort((a,b) => a-b);
  log({ event: controller.signal.aborted ? 'interrupted' : 'PASS', cycles,
    elapsedMs: Math.round(performance.now() - start), terminal, reused, failures, followerLines: lines,
    rssBytes: { first: rss[0], peak: Math.max(...rss), last: rss.at(-1),
      firstQuarterMax: Math.max(...rss.slice(0,window)), lastQuarterMax: Math.max(...rss.slice(-window)) },
    cycleP95Ms: sorted[Math.ceil(sorted.length*.95)-1], scope: 'isolated packaged local runtime; not remote tunnel' });
  if (controller.signal.aborted) process.exitCode = 130;
} finally {
  if (runtime && runtime.exitCode === null && runtime.signalCode === null) runtime.kill('SIGTERM');
  if (follower && follower.exitCode === null && follower.signalCode === null) follower.kill('SIGINT');
  await Promise.all([runtimeExit, followerExit]);
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  await rm(home, { recursive: true, force: true });
}
