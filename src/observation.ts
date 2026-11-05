import { appendFileSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolLogEntry } from './log.js';

export const OBSERVATION_RECORD_FILE = 'observation.jsonl';

export interface ObservationRecord extends ToolLogEntry {
  /** 写入时间（ISO 8601），用于排查和排序 */
  at: string;
}

/**
 * 结构化观测记录：daemon 的 stdout 被重定向成纯文本日志，`logs` 命令需要可重新渲染的数据。
 * 写入是同步的，保证工具调用返回时记录已经落盘。
 */
export function createObservationRecorder(home: string): (entry: ToolLogEntry) => void {
  const path = join(home, OBSERVATION_RECORD_FILE);
  mkdirSync(home, { recursive: true });

  return (entry) => {
    const record: ObservationRecord = { at: new Date().toISOString(), ...entry };
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  };
}

export async function readObservationRecords(
  home: string,
  opts: { workspace?: string | readonly string[] } = {},
): Promise<ObservationRecord[]> {
  const text = await readFile(join(home, OBSERVATION_RECORD_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });

  return parseRecords(text).filter((record) => matchesWorkspace(record, opts.workspace));
}

/** 持续读取新增记录；文件被截断时从头重读，`signal` 中止后返回。 */
export async function* followObservationRecords(
  home: string,
  opts: { workspace?: string | readonly string[]; intervalMs?: number; signal?: AbortSignal } = {},
): AsyncGenerator<ObservationRecord> {
  const path = join(home, OBSERVATION_RECORD_FILE);
  const intervalMs = opts.intervalMs ?? 250;
  let offset = 0;
  let pending = Buffer.alloc(0);

  while (!opts.signal?.aborted) {
    const chunk = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });

    if (chunk) {
      if (chunk.length < offset) {
        offset = 0;
        pending = Buffer.alloc(0);
      }

      if (chunk.length > offset) {
        pending = Buffer.concat([pending, chunk.subarray(offset)]);
        offset = chunk.length;

        let newline: number;
        while ((newline = pending.indexOf(0x0a)) >= 0) {
          const line = pending.subarray(0, newline).toString('utf8');
          pending = pending.subarray(newline + 1);
          const record = parseRecord(line);
          if (record && matchesWorkspace(record, opts.workspace)) yield record;
        }
      }
    }

    try {
      await delay(intervalMs, undefined, opts.signal ? { signal: opts.signal } : undefined);
    } catch {
      return;
    }
  }
}

function parseRecords(text: string): ObservationRecord[] {
  const records: ObservationRecord[] = [];
  for (const line of text.split('\n')) {
    const record = parseRecord(line);
    if (record) records.push(record);
  }
  return records;
}

function parseRecord(line: string): ObservationRecord | undefined {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line) as ObservationRecord;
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
