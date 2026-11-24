import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolLogEntry } from './log.js';

export const OBSERVATION_RECORD_FILE = 'observation.jsonl';
const ARCHIVE_PATTERN = /^observation\.\d{13}-[0-9a-f-]+\.jsonl$/;
const SEGMENT_BYTES = 50 * 1024 * 1024;

export interface ObservationRecord extends ToolLogEntry {
  schemaVersion?: 1;
  /** 写入时间（ISO 8601），用于排查和排序 */
  at: string;
}

/**
 * 结构化观测记录：daemon 的 stdout 被重定向成纯文本日志，`logs` 命令需要可重新渲染的数据。
 * 写入是同步的，保证工具调用返回时记录已经落盘。
 */
export function createObservationRecorder(home: string, segmentBytes = SEGMENT_BYTES): (entry: ToolLogEntry) => void {
  const path = join(home, OBSERVATION_RECORD_FILE);
  mkdirSync(home, { recursive: true, mode: 0o700 });

  let lastArchiveTime = 0;
  return (entry) => {
    const record: ObservationRecord = { schemaVersion: 1, at: new Date().toISOString(), ...entry };
    const line = JSON.stringify(record) + '\n';
    const existing = statSync(path, { throwIfNoEntry: false });
    const size = existing?.size ?? 0;
    const legacyPermissions = existing && process.platform !== 'win32' && (existing.mode & 0o077) !== 0;
    // Archive rather than delete. The user controls retention; a single
    // unusually large report may exceed the segment target.
    if (legacyPermissions || (size > 0 && size + Buffer.byteLength(line) > segmentBytes)) {
      lastArchiveTime = Math.max(Date.now(), lastArchiveTime + 1);
      renameSync(path, join(home, `observation.${lastArchiveTime}-${randomUUID()}.jsonl`));
    }
    appendFileSync(path, line, { mode: 0o600 });
  };
}

async function observationFiles(home: string): Promise<string[]> {
  const names = await readdir(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return [...names.filter(name => ARCHIVE_PATTERN.test(name)).sort(), OBSERVATION_RECORD_FILE];
}

export async function observationStorage(home: string) {
  const files = [];
  for (const name of await observationFiles(home)) {
    const info = await stat(join(home, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (info) files.push({ name, bytes: info.size, private: process.platform === 'win32' ? null : (info.mode & 0o077) === 0 });
  }
  return { segments: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0),
    nonPrivateFiles: files.filter(f => f.private === false).map(f => f.name) };
}

export async function* scanObservationRecords(
  home: string,
  opts: { workspace?: string | readonly string[] } = {},
): AsyncGenerator<ObservationRecord> {
  for (const name of await observationFiles(home)) {
    const file = await open(join(home, name), 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!file) continue;
    try {
      const size = (await file.stat()).size;
      for await (const record of readRecords(file, 0, size, new RecordReader())) {
        if (matchesWorkspace(record, opts.workspace)) yield record;
      }
    } finally { await file.close(); }
  }
}

export async function readObservationRecords(
  home: string,
  opts: { workspace?: string | readonly string[] } = {},
): Promise<ObservationRecord[]> {
  const records: ObservationRecord[] = [];
  for await (const record of scanObservationRecords(home, opts)) records.push(record);
  return records;
}

const MAX_RECORD_BYTES = 8 * 1024 * 1024;

/** Bound even a corrupt unterminated line. A complete line is decoded once,
 * preserving UTF-8 characters split between chunks. */
class RecordReader {
  private parts: Buffer[] = [];
  private length = 0;
  private dropping = false;

  *push(chunk: Buffer): Generator<ObservationRecord> {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (!this.dropping) {
        const length = end - start;
        if (this.length + length > MAX_RECORD_BYTES) {
          this.parts = []; this.length = 0; this.dropping = true;
        } else if (length > 0) {
          this.parts.push(Buffer.from(chunk.subarray(start, end)));
          this.length += length;
        }
      }
      if (newline < 0) break;
      const record = this.dropping ? undefined : parseRecord(Buffer.concat(this.parts, this.length).toString('utf8'));
      this.parts = []; this.length = 0; this.dropping = false;
      if (record) yield record;
      start = end + 1;
    }
  }
}

async function* readRecords(file: Awaited<ReturnType<typeof open>>, offset: number, size: number, reader: RecordReader,
  onRead?: (offset: number) => void, signal?: AbortSignal): AsyncGenerator<ObservationRecord> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  while (offset < size && !signal?.aborted) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) break;
    offset += bytesRead;
    onRead?.(offset);
    yield* reader.push(buffer.subarray(0, bytesRead));
  }
}

/**
 * Read only appended bytes. Replay is bounded and a partial UTF-8 line is
 * retained until its newline arrives. Reopen the path on each poll so rename
 * rotation is detected even when the replacement is larger than the old file.
 */
export async function* followObservationRecords(
  home: string,
  opts: { workspace?: string | readonly string[]; intervalMs?: number; signal?: AbortSignal;
    initialTail?: number; initialFilter?: (record: ObservationRecord) => boolean } = {},
): AsyncGenerator<ObservationRecord> {
  const intervalMs = opts.intervalMs ?? 250;
  const positions = new Map<string, { offset: number; reader: RecordReader }>();
  const finishedArchives = new Set<string>();
  let initial = true;
  const replay: ObservationRecord[] = [];

  while (!opts.signal?.aborted) {
    for (const name of await observationFiles(home)) {
      const archived = name !== OBSERVATION_RECORD_FILE;
      if (finishedArchives.has(name) || opts.signal?.aborted) continue;
      const file = await open(join(home, name), 'r').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!file) continue;
      try {
        const stat = await file.stat();
        const identity = `${stat.dev}:${stat.ino}`;
        let position = positions.get(identity);
        if (!position || stat.size < position.offset) {
          position = { offset: 0, reader: new RecordReader() };
          positions.set(identity, position);
        }
        for await (const record of readRecords(file, position.offset, stat.size, position.reader, next => { position.offset = next; }, opts.signal)) {
          if (!matchesWorkspace(record, opts.workspace)) continue;
          if (initial && opts.initialTail !== undefined) {
            if (opts.initialFilter && !opts.initialFilter(record)) continue;
            replay.push(record);
            if (replay.length > opts.initialTail) replay.shift();
          } else {
            yield record;
          }
        }
        if (archived) {
          finishedArchives.add(name);
          positions.delete(identity);
        }
      } finally { await file.close(); }
    }
    // External non-mcpx rotations may remove a file entirely. Keep only a few
    // recently seen offsets, while retaining the just-read current position.
    while (positions.size > 8) positions.delete(positions.keys().next().value!);
    if (initial) {
      initial = false;
      for (const record of replay) yield record;
      replay.length = 0;
    }
    try {
      await delay(intervalMs, undefined, opts.signal ? { signal: opts.signal } : undefined);
    } catch {
      return;
    }
  }
}

function parseRecord(line: string): ObservationRecord | undefined {
  if (!line.trim()) return undefined;
  try {
    const value = JSON.parse(line) as ObservationRecord | null;
    if (!value || typeof value !== 'object' || typeof value.tool !== 'string' ||
        !Number.isSafeInteger(value.id) || typeof value.at !== 'string' ||
        (value.schemaVersion !== undefined && value.schemaVersion !== 1) ||
        (value.ms !== undefined && (typeof value.ms !== 'number' || !Number.isFinite(value.ms) || value.ms < 0)) ||
        !Number.isFinite(Date.parse(value.at)) ||
        (value.workspace !== undefined && typeof value.workspace !== 'string') ||
        (value.runtimeId !== undefined && typeof value.runtimeId !== 'string') ||
        (value.target !== undefined && typeof value.target !== 'string') ||
        (value.error !== undefined && typeof value.error !== 'string') ||
        (value.note !== undefined && typeof value.note !== 'string') ||
        (value.riskLabel !== undefined && typeof value.riskLabel !== 'string') ||
        (value.fields !== undefined && (!value.fields || typeof value.fields !== 'object' || Array.isArray(value.fields))) ||
        !['call', 'running', 'reused', 'done', 'fail', 'required', 'approved', 'declined'].includes(value.phase)) return undefined;
    return value;
  } catch {
    // 并发追加或手工编辑可能留下半行；跳过该行，不让整份日志读取失败
    return undefined;
  }
}

/** 子串匹配：传多个模式时任一命中即可。 */
function matchesWorkspace(
  record: Pick<ToolLogEntry, 'workspace'>,
  filter: string | readonly string[] | undefined,
): boolean {
  if (filter === undefined) return true;
  if (!record.workspace) return false;

  const candidate = normalizeSeparators(record.workspace);
  const patterns = typeof filter === 'string' ? [filter] : filter;
  return patterns.some((pattern) => candidate.includes(normalizeSeparators(pattern)));
}

/** Windows 的 workspace 用反斜杠；允许用任意分隔符过滤 */
function normalizeSeparators(value: string): string {
  return sep === '\\' ? value.replace(/\\/g, '/') : value;
}
