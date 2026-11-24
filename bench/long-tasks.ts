import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createHttpClient, mcpHeaders, toolCallBody } from '../test/harness.js';
import type { ObservationRecord } from '../src/observation.js';

const binary = resolve(process.env.MCPX_LITE_BINARY ?? 'dist/mcpx-lite-macos-arm64');
const durations = (process.env.MCPX_BENCH_LONG_SECONDS ?? '120,270,300').split(',').map(Number);
assert(durations.length && durations.every(s => Number.isInteger(s) && s >= 6 && s <= 540));
const home = await mkdtemp(join(tmpdir(), 'mcpx-long-'));
const workspace = join(home, 'workspace');
const port = await new Promise<number>((resolve, reject) => {
  const socket = createServer();
  socket.once('error', reject);
  socket.listen(0, '127.0.0.1', () => {
    const address = socket.address();
    assert(address && typeof address !== 'string');
    socket.close(error => error ? reject(error) : resolve(address.port));
  });
});
const env = { ...process.env, MCPX_LITE_HOME: home, MCPX_LITE_HOST: '127.0.0.1',
  MCPX_LITE_PORT: String(port), MCPX_LITE_GLOBAL_SKILLS: join(home, 'skills'),
  MCPX_LITE_PROMPTS: join(home, 'prompts.json'), MCPX_LITE_APPROVALS: 'off',
  MCPX_LITE_OBS: 'debug', MCPX_LITE_LOG: 'debug', MCPX_LITE_AUTH_TOKEN: '',
};
const cli = (args: string[]) => promisify(execFile)(binary, args, { env, timeout: 15000 });
const origin = 'http://127.0.0.1:' + port;
const client = createHttpClient(origin);
const call = async (tool: string, args: Record<string, unknown>) => {
  const result = await client.callTool(tool, args);
  assert(!result.isError, result.text);
  return result.data as Record<string, unknown>;
};
const log = (value: object) => console.log(JSON.stringify({ at: new Date().toISOString(), ...value }));
const p95 = (values: number[]) => [...values].sort((a,b) => a-b)[Math.ceil(values.length * .95)-1];
await mkdir(workspace);
let runtime: ReturnType<typeof spawn> | undefined;
let follower: ReturnType<typeof spawn> | undefined;
let runtimeExited: Promise<unknown> | undefined;
let followerExited: Promise<unknown> | undefined;
let diagnostic = '';
const observed: { record: ObservationRecord; lagMs: number }[] = [];
const active: { sessionId: string; operationId: string }[] = [];
try {
  runtime = spawn(binary, ['--no-auth'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  runtimeExited = new Promise(resolve => runtime!.once('close', resolve));
  runtime.stderr?.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-100000); });
  for (let i=0;;i++) {
    try {
      if (JSON.parse((await cli(['status','--json'])).stdout).state === 'running') break;
    } catch { /* startup */ }
    assert(i < 100 && runtime.exitCode === null, 'Runtime failed to start: ' + diagnostic);
    await delay(100);
  }
  follower = spawn(binary, ['logs','-f','--json'], { env, stdio: ['ignore','pipe','ignore'] });
  followerExited = new Promise(resolve => follower!.once('close', resolve));
  follower.stdout?.setEncoding('utf8');
  let pending = '';
  follower.stdout?.on('data', (chunk: string) => {
    pending += chunk;
    let newline: number;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0,newline); pending = pending.slice(newline+1);
      if (line) {
        const record = JSON.parse(line) as ObservationRecord;
        observed.push({ record, lagMs: Date.now() - Date.parse(record.at) });
      }
    }
  });
  const schema = (await client.listTools()).find(t => t.name === 'shell')?.inputSchema;
  assert(schema && 'operationId' in (schema.properties as object));
  await delay(350);
  log({ event: 'started', home, port, pid: runtime.pid, durations });
  const results = await Promise.all(durations.map(async (seconds, index) => {
    const session = await call('session', { action: 'create', workspace });
    const sessionId = String(session.sessionId);
    const operationId = 'long-probe-' + seconds + '-' + index;
    active.push({ sessionId, operationId });
    const marker = join(workspace, operationId + '.count');
    const script = join(workspace, operationId + '.cjs');
    // Real elapsed time with output every 10s; a file side effect counts starts.
    await writeFile(script, `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(marker)},'x');console.log('START');const timer=setInterval(()=>console.log('TICK'),10000);setTimeout(()=>{clearInterval(timer);console.log('END')},${seconds*1000});`);
    // Quote each path for the actual shell, without invoking platform-specific sleep.
    const quote = (value: string) => process.platform === 'win32' ? "'" + value.replace(/'/g, "''") + "'" : "'" + value.replace(/'/g, "'\\''") + "'";
    const command = (process.platform === 'win32' ? '& ' : '') + quote(process.execPath) + ' ' + quote(script);
    const args = { sessionId, operationId, action: 'run', command, timeout: (seconds+30)*1000, waitMs: 5000 };
    const start = performance.now();
    const first = await call('shell', args);
    const admissionMs = performance.now()-start;
    assert.equal(first.status, 'running');
    assert(admissionMs <= 10000, 'admission > 10 seconds');
    assert(!('stdout' in first));
    const recovery = { sessionId, operationId };
    const body = toolCallBody('shell', { ...recovery, action: 'wait', waitMs: 10000 });
    const abort = new AbortController();
    const request = fetch(origin+'/mcp', { method: 'POST', headers: mcpHeaders(body), body: JSON.stringify(body), signal: abort.signal });
    const disconnected = assert.rejects(request, { name: 'AbortError' });
    await delay(150);
    abort.abort();
    await disconnected;
    const retry = await call('shell', { ...args, waitMs: 0 });
    assert.equal(retry.status,'running');
    assert.equal(await readFile(marker,'utf8'),'x');
    log({ event: 'admitted', operationId, admissionMs: Math.round(admissionMs), recovered: true });
    const latencies: number[] = [];
    let final: Record<string, unknown>;
    let nextReport = 30000;
    for (;;) {
      const stamp = performance.now();
      const status = await call('shell', { ...recovery, action: 'status' });
      latencies.push(performance.now()-stamp);
      assert(['running','succeeded'].includes(String(status.status)), JSON.stringify(status));
      const elapsed = performance.now()-start;
      if (elapsed >= nextReport) {
        log({ event: 'progress', operationId, durationMs: status.durationMs, stdoutBytes: status.stdoutBytes, lastOutputAt: status.lastOutputAt });
        nextReport += 30000;
      }
      const result = await call('shell', { ...recovery, action: 'wait', waitMs: 5000 });
      if (result.status !== 'running') { final = result; break; }
      assert(elapsed < (seconds+40)*1000, 'probe exceeded deadline');
    }
    assert.equal(final.status,'succeeded');
    assert.equal(final.exitCode,0);
    assert(Number(final.durationMs) >= seconds*1000-100);
    assert(String(final.stdout).endsWith('END\n'));
    assert.equal(await readFile(marker,'utf8'),'x');
    assert.equal((await call('shell',{...args,waitMs:0})).status,'succeeded');
    const history = await call('session',{ action:'get',sessionId });
    assert.equal((history.history as {tool:string}[]).filter(item=>item.tool==='shell').length,1);
    await delay(600);
    const events = observed.filter(item=>item.record.fields?.operationId===operationId);
    const heartbeats = events.filter(item=>item.record.phase==='running');
    assert.equal(events.filter(item=>item.record.phase==='call').length,1);
    assert.equal(events.filter(item=>item.record.phase==='done').length,1);
    assert(heartbeats.length >= Math.floor((seconds-1)/5));
    assert(heartbeats.every(item=>item.record.fields?.lastOutputAt));
    const gaps = heartbeats.slice(1).map((item,i)=>Date.parse(item.record.at)-Date.parse(heartbeats[i]!.record.at));
    assert(gaps.every(gap=>gap<=10000));
    const result = { operationId, seconds, durationMs: final.durationMs, admissionMs: Math.round(admissionMs),
      statusP95Ms: p95(latencies), statusSamples: latencies.length, heartbeats: heartbeats.length,
      heartbeatMaxGapMs: Math.max(0,...gaps), followerP95Ms: p95(events.map(item=>item.lagMs)),
      stdoutBytes: final.stdoutBytes, executions: 1, terminalEvents: 1 };
    assert(result.statusP95Ms! <= 50, 'status P95 > 50ms: ' + result.statusP95Ms);
    assert(result.followerP95Ms! <= 500, 'follower P95 > 500ms: ' + result.followerP95Ms);
    log({event:'completed',...result});
    return result;
  }));
  assert(diagnostic.includes('mcp-disconnected'),'missing actual server disconnect event');
  const status = JSON.parse((await cli(['status','--json'])).stdout);
  assert.deepEqual(status.details.activeOperations,[]);
  await cli(['--stop']);
  await runtimeExited;
  log({event:'PASS',results,scope:'packaged local loopback HTTP; not remote tunnel'});
} finally {
  // Only terminate processes started by this benchmark; no production control.
  if (runtime && runtime.exitCode===null && runtime.signalCode===null) {
    for (const recovery of active) await call('shell',{...recovery,action:'cancel',waitMs:1000}).catch(()=>{});
    runtime.kill('SIGTERM');
  }
  if (follower && follower.exitCode===null && follower.signalCode===null) follower.kill('SIGINT');
  await Promise.all([runtimeExited,followerExited]);
  await rm(home,{recursive:true,force:true});
}
