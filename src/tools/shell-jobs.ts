import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ToolError, errorMessage } from '../errors.js';
import { childProcessEnv } from '../runtime-env.js';
import { buildShellLaunch, buildTreeKill } from './shell-runtime.js';

const OUTPUT_LIMIT = 100_000;
const ACTIVE_LIMIT = 16;
const CACHE_LIMIT = 64;
const LEDGER_LIMIT = 65_536;
const HEARTBEAT_MS = 5000;

export type JobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'unknown';
interface JobState {
  operationId: string;
  status: JobStatus;
  cwd: string;
  durationMs: number;
  stdoutBytes: number;
  stderrBytes: number;
  lastOutputAt: string | null;
  exitCode: number | null;
  signal: string | null;
  error?: string;
}
interface StoredJob {
  version: 1;
  fingerprint: string;
  state: JobState;
}
export interface JobResult extends JobState {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  outputAvailable: boolean;
  code: string;
  retryable: false;
  nextAction: string;
}
interface RunningJob {
  sessionId: string;
  recoverable: boolean;
  fingerprint: string;
  snapshot(): JobResult;
  completion: Promise<JobResult>;
  cancel(): void;
}
interface StartOptions {
  sessionId: string;
  operationId?: string;
  fingerprint: string;
  command: string;
  cwd: string;
  timeout: number;
  started(): void;
  progress(result: JobResult): void;
  finished(result: JobResult): Promise<void> | void;
}

function outputCollector() {
  let head = '';
  let tail = '';
  let length = 0;
  let bytes = 0;
  return {
    push(chunk: string) {
      length += chunk.length;
      bytes += Buffer.byteLength(chunk);
      if (head.length < OUTPUT_LIMIT) head += chunk.slice(0, OUTPUT_LIMIT - head.length);
      tail = (tail + chunk).slice(-OUTPUT_LIMIT / 2);
    },
    text: () => length <= OUTPUT_LIMIT ? head : head.slice(0, OUTPUT_LIMIT / 2) + tail,
    truncated: () => length > OUTPUT_LIMIT,
    bytes: () => bytes,
  };
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const strategy = buildTreeKill(child.pid);
  try {
    if ('command' in strategy) {
      const result = spawnSync(strategy.command, strategy.args, { stdio: 'ignore', windowsHide: true });
      if (result.error || result.status !== 0) child.kill('SIGKILL');
    } else {
      process.kill(strategy.processGroup, strategy.signal);
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

function result(state: JobState, output?: { stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean }): JobResult {
  return {
    ...state,
    stdout: output?.stdout ?? '', stderr: output?.stderr ?? '',
    stdoutTruncated: output?.stdoutTruncated ?? state.stdoutBytes > 0,
    stderrTruncated: output?.stderrTruncated ?? state.stderrBytes > 0,
    timedOut: state.status === 'timed_out',
    outputAvailable: output !== undefined,
    code: { running: 'RUNNING', succeeded: 'OK', failed: 'SHELL_FAILED', cancelled: 'CANCELLED',
      timed_out: 'TIMEOUT', unknown: 'OUTCOME_UNKNOWN' }[state.status],
    retryable: false,
    nextAction: state.status === 'running' ? 'wait' : state.status === 'unknown' ? 'inspect_side_effects' : 'none',
  };
}

/** The ledger stores only outcome metadata, never command text or output. A
 * reservation is written before spawn; an incomplete record is never replayed. */
export class ShellJobs {
  private readonly dir: string;
  private readonly active = new Map<string, RunningJob>();
  private readonly completed = new Map<string, { fingerprint: string; result: JobResult }>();
  private closing = false;

  constructor(home: string) {
    this.dir = join(home, 'shell-operations');
  }

  private key(sessionId: string, operationId: string): string {
    return createHash('sha256').update(JSON.stringify([sessionId, operationId])).digest('hex');
  }

  private file(key: string): string { return join(this.dir, key + '.json'); }

  private read(key: string): StoredJob | undefined {
    try {
      const record = JSON.parse(readFileSync(this.file(key), 'utf8')) as StoredJob;
      if (record.version !== 1 || typeof record.fingerprint !== 'string' || !record.state) throw new Error('invalid ledger');
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new ToolError('Cannot read operation ledger; do not replay this operation');
    }
  }

  lookup(sessionId: string, operationId: string, fingerprint?: string): RunningJob | JobResult | undefined {
    const key = this.key(sessionId, operationId);
    const live = this.active.get(key);
    const cached = this.completed.get(key);
    const stored = live || cached ? undefined : this.read(key);
    const expected = live?.fingerprint ?? cached?.fingerprint ?? stored?.fingerprint;
    if (fingerprint !== undefined && expected !== undefined && fingerprint !== expected) {
      throw new ToolError('OPERATION_CONFLICT: operationId already belongs to different command/cwd/timeout');
    }
    if (live) return live;
    if (cached) return cached.result;
    if (stored) return result(stored.state.status === 'running' ?
      { ...stored.state, status: 'unknown', error: 'Runtime restarted before a final result was recorded' } : stored.state);
    return undefined;
  }

  start(opts: StartOptions): RunningJob | JobResult {
    const operationId = opts.operationId ?? randomUUID();
    const key = this.key(opts.sessionId, operationId);
    if (opts.operationId) {
      const existing = this.lookup(opts.sessionId, operationId, opts.fingerprint);
      if (existing) return existing;
    }
    if (this.closing) throw new ToolError('RUNTIME_DRAINING: no new shell operations accepted');
    if (this.active.size >= ACTIVE_LIMIT) throw new ToolError('SHELL_BUSY: active operation limit reached');

    const state: JobState = {
      operationId, status: 'running', cwd: opts.cwd, durationMs: 0,
      stdoutBytes: 0, stderrBytes: 0, lastOutputAt: null, exitCode: null, signal: null,
    };
    if (opts.operationId) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (readdirSync(this.dir).filter(name => name.endsWith('.json')).length >= LEDGER_LIMIT) {
        throw new ToolError('OPERATION_LEDGER_FULL: inspect and archive old operation records before accepting new IDs');
      }
      // Synchronous exclusive creation closes the admission window before spawn.
      writeFileSync(this.file(key), JSON.stringify({ version: 1, fingerprint: opts.fingerprint, state }), { flag: 'wx', mode: 0o600 });
    }

    const start = performance.now();
    const stdout = outputCollector();
    const stderr = outputCollector();
    let settled: JobResult | undefined;
    const snapshot = (): JobResult => settled ?? result({
      ...state, durationMs: Math.round(performance.now() - start), stdoutBytes: stdout.bytes(), stderrBytes: stderr.bytes(),
    }, { stdout: stdout.text(), stderr: stderr.text(), stdoutTruncated: stdout.truncated(), stderrTruncated: stderr.truncated() });
    let resolveCompletion!: (value: JobResult) => void;
    const completion = new Promise<JobResult>(resolve => { resolveCompletion = resolve; });
    let child: ChildProcess | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    let stopping: 'cancelled' | 'timed_out' | undefined;
    const finish = (status: JobStatus, code: number | null, signal: string | null, error?: string): void => {
      if (state.status !== 'running') return;
      clearTimeout(timeout); clearInterval(heartbeat); clearTimeout(grace);
      Object.assign(state, { status, exitCode: code, signal, ...(error ? { error } : {}) });
      const final = snapshot();
      settled = final;
      if (opts.operationId) {
        try {
          const { stdout: _stdout, stderr: _stderr, stdoutTruncated: _st, stderrTruncated: _et,
            outputAvailable: _oa, timedOut: _to, code: _code, retryable: _r, nextAction: _na, ...metadata } = final;
          const temporary = this.file(key) + '.tmp';
          writeFileSync(temporary, JSON.stringify({ version: 1, fingerprint: opts.fingerprint, state: metadata }), { mode: 0o600 });
          renameSync(temporary, this.file(key));
        } catch {
          final.error = [final.error, 'Final ledger write failed; after restart outcome may be unknown'].filter(Boolean).join('; ');
        }
        this.completed.set(key, { fingerprint: opts.fingerprint, result: final });
        if (this.completed.size > CACHE_LIMIT) this.completed.delete(this.completed.keys().next().value!);
      }
      // History and observation are best-effort; execution result is authoritative.
      void Promise.resolve().then(() => opts.finished(final)).catch(() => {}).finally(() => { this.active.delete(key); resolveCompletion(final); });
    };
    const stop = (status: 'cancelled' | 'timed_out'): void => {
      if (stopping || state.status !== 'running') return;
      stopping = status;
      if (child) killTree(child);
      grace = setTimeout(() => finish('unknown', null, null, 'Process termination could not be confirmed'), 5000);
    };
    const job: RunningJob = { sessionId: opts.sessionId, recoverable: !!opts.operationId, fingerprint: opts.fingerprint, snapshot, completion, cancel: () => stop('cancelled') };
    this.active.set(key, job);
    try { opts.started(); } catch { /* optional observation */ }
    try {
      const launch = buildShellLaunch(opts.command);
      child = spawn(launch.command, launch.args, {
        cwd: opts.cwd, env: childProcessEnv(), detached: launch.detached,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => { stdout.push(chunk); state.lastOutputAt = new Date().toISOString(); });
      child.stderr?.on('data', (chunk: string) => { stderr.push(chunk); state.lastOutputAt = new Date().toISOString(); });
      child.once('error', error => finish('failed', null, null, 'could not start shell: ' + errorMessage(error)));
      child.once('close', (code, signal) => finish(stopping ?? (code === 0 ? 'succeeded' : 'failed'), code, signal));
      timeout = setTimeout(() => stop('timed_out'), opts.timeout);
      heartbeat = setInterval(() => { try { opts.progress(snapshot()); } catch { /* optional observation */ } }, HEARTBEAT_MS);
    } catch (error) {
      finish('failed', null, null, errorMessage(error));
    }
    return job;
  }

  get activeCount(): number { return this.active.size; }

  activeOperations() {
    return [...this.active.values()].map(job => {
      const value = job.snapshot();
      return { sessionId: job.sessionId, recoverable: job.recoverable, operationId: value.operationId,
        status: value.status, durationMs: value.durationMs, stdoutBytes: value.stdoutBytes,
        stderrBytes: value.stderrBytes, lastOutputAt: value.lastOutputAt };
    });
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    const jobs = [...this.active.values()];
    for (const job of jobs) job.cancel();
    await Promise.all(jobs.map(job => job.completion));
  }
}

export async function waitJob(job: RunningJob | JobResult, ms: number): Promise<JobResult> {
  if (!('completion' in job)) return job;
  if (ms === 0) return job.snapshot();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([job.completion, new Promise<JobResult>(resolve => {
      timer = setTimeout(() => resolve(job.snapshot()), ms);
    })]);
  } finally { clearTimeout(timer); }
}
