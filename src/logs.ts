import { createLogStats, formatStats, logFilter, matchingDetails, type LogFilter } from './log-query.js';
import { boundedLogText, prepareObservation } from './log-privacy.js';
import { realpath } from 'node:fs/promises';
import { renderTranscriptEntry, resolveColorMode, type LogView } from './log.js';
import { followObservationRecords, observationStorage, scanObservationRecords, type ObservationRecord } from './observation.js';

export interface LogsCommandOptions extends LogFilter {
  command?: 'show' | 'stats';
  reference?: string;
  json?: boolean;
  home: string;
  /** workspace 子串；输入部分路径即可过滤，路径存在时同时按 realpath 匹配 */
  workspace?: string;
  follow?: boolean;
  view?: LogView;
  reportsOnly?: boolean;
  tail?: number;
  /** 测试注入；默认写 stdout */
  out?: (chunk: string) => void;
  /** 测试注入；默认取 stdout.isTTY */
  isTty?: boolean;
  /** 可选的跟踪中止信号。 */
  signal?: AbortSignal;
}

/** `mcpx-lite logs`：读取结构化观测记录，按 workspace 过滤后重新着色输出。 */
export async function runLogsCommand(opts: LogsCommandOptions): Promise<void> {
  const out = opts.out ?? ((chunk: string) => void process.stdout.write(chunk));
  const colors = resolveColorMode(process.env, opts.isTty ?? process.stdout.isTTY === true);
  const workspace = opts.workspace === undefined ? undefined : await resolveWorkspaceFilter(opts.workspace);
  const view = opts.view ?? 'compact';
  const matches = logFilter(opts);
  const selected = (record: ObservationRecord) => matches(record) && (!opts.reportsOnly || record.tool === 'report');
  const safe = (record: ObservationRecord): ObservationRecord => ({
    ...prepareObservation(record, 'full'), at: record.at, schemaVersion: record.schemaVersion,
  });
  const renderRecord = (record: ObservationRecord, selectedView: LogView = view): void => {
    const sanitized = safe(record);
    if (opts.json) { out(JSON.stringify(sanitized) + '\n'); return; }
    const lines = renderTranscriptEntry(sanitized, { colors, view: selectedView, showWorkspace: opts.workspace === undefined });
    if (lines.length) out(`${lines.join('\n')}\n`);
  };

  if (opts.command === 'stats') {
    const stats = createLogStats();
    for await (const record of scanObservationRecords(opts.home, { workspace })) {
      if (selected(record)) stats.add(record);
    }
    const storage = await observationStorage(opts.home);
    const value = { ...stats.finish(), filters: { workspace: opts.workspace, session: opts.session, tool: opts.tool, status: opts.status, since: opts.since }, storage };
    out(opts.json ? JSON.stringify(value, null, 2) + '\n' : formatStats(value) + `Storage: ${storage.segments} segments · ${(storage.bytes / (1024 * 1024)).toFixed(2)} MiB\n` +
      (storage.nonPrivateFiles.length ? `Warning: ${storage.nonPrivateFiles.length} observation files are accessible by group/others (historical permissions unchanged).\n` : ''));
    return;
  }
  if (opts.command === 'show') {
    if (!opts.reference) throw new Error('logs show requires an operationId or runtimeId:callId');
    const reference = opts.reference.replace(/^#/, '');
    const candidates: ObservationRecord[] = [];
    for await (const record of scanObservationRecords(opts.home, { workspace })) {
      if (!selected(record)) continue;
      if (record.fields?.operationId === reference ||
          (record.runtimeId && [record.runtimeId + ':' + record.id, record.runtimeId.slice(0, 6) + ':' + record.id].includes(reference)) ||
          (!record.runtimeId && String(record.id) === reference)) candidates.push(record);
    }
    const details = matchingDetails(candidates, opts.reference);
    if (!details.length) throw new Error('No matching observation records (logs may be disabled or absent)');
    for (const record of details) {
      if (!opts.json) out(`\n${boundedLogText(record.at, 64)} · ${record.phase} · #${boundedLogText(record.runtimeId ?? 'legacy', 80)}:${record.id}\n`);
      renderRecord(record, record.phase === 'fail' ? 'normal' : 'debug');
    }
    return;
  }

  const historicalVisible = (record: ObservationRecord) => selected(record) &&
    (opts.json || opts.status !== undefined || view === 'debug' || (record.phase !== 'call' && record.phase !== 'running' && record.phase !== 'reused'));
  if (!opts.json && opts.status && ['running', 'waiting_approval', 'waiting_input'].includes(opts.status)) {
    out('Historical status events (not a live task list).\n');
  }
  const pending = new Map<string, NodeJS.Timeout>();
  const liveSince = Date.now();
  const emit = (record: ObservationRecord): void => renderRecord(record);
  const render = (record: ObservationRecord): void => {
    if (!selected(record)) return;
    if (record.phase === 'reused' && !opts.json && view !== 'debug') return;
    if (opts.json || opts.status !== undefined) { emit(record); return; }
    const key = `${record.runtimeId ?? 'legacy'}:${record.id}`;
    if (record.phase === 'call') {
      if (record.tool === 'report') return;
      if (view === 'debug') { emit(record); return; }
      // Fast calls produce just a completion line. Replay starts are not live tasks.
      if (opts.follow && Date.parse(record.at) >= liveSince) {
        const previous = pending.get(key);
        if (previous) clearTimeout(previous);
        const timer = setTimeout(() => { pending.delete(key); emit(record); }, 1000);
        pending.set(key, timer);
      }
      return;
    }
    const timer = pending.get(key);
    if (timer && record.phase !== 'approved') { clearTimeout(timer); pending.delete(key); }
    emit(record);
  };

  if (!opts.follow) {
    const recent: ObservationRecord[] = [];
    for await (const record of scanObservationRecords(opts.home, { workspace })) {
      if (!historicalVisible(record)) continue;
      recent.push(record);
      if (recent.length > (opts.tail ?? 100)) recent.shift();
    }
    for (const record of recent) render(record);
    return;
  }

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  if (opts.signal?.aborted) stop();
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  try {
    for await (const record of followObservationRecords(opts.home, { workspace, signal: controller.signal, initialTail: opts.tail ?? 100,
      initialFilter: record => historicalVisible(record) || (selected(record) && Date.parse(record.at) >= liveSince) })) {
      render(record);
    }
  } finally {
    for (const timer of pending.values()) clearTimeout(timer);
    process.removeListener('SIGINT', stop);
    opts.signal?.removeEventListener('abort', stop);
  }
}

async function resolveWorkspaceFilter(workspace: string): Promise<string[]> {
  // 子串匹配：原文总是参与；路径存在时再补一条 realpath，覆盖 symlink 与尾斜杠
  const resolved = await realpath(workspace).catch(() => undefined);
  return resolved && resolved !== workspace ? [workspace, resolved] : [workspace];
}
