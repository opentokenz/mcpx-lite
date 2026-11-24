import { sanitizeTerminalText } from './ansi.js';
import type { ObservationRecord } from './observation.js';

export const LOG_STATUSES = ['succeeded', 'failed', 'cancelled', 'timed_out', 'unknown', 'waiting_approval', 'waiting_input', 'running'] as const;
export type LogStatus = typeof LOG_STATUSES[number];
export interface LogFilter {
  session?: string;
  tool?: string;
  status?: LogStatus;
  since?: string;
}

export function sinceTimestamp(value: string, now = Date.now()): number {
  const relative = /^(\d+)([smhd])$/.exec(value);
  if (relative) {
    const scale = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[relative[2] as 's' | 'm' | 'h' | 'd'];
    const time = now - Number(relative[1]) * scale;
    if (Number.isFinite(time) && time >= 0) return time;
  } else if (/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  throw new Error('--since requires a duration such as 1h or an ISO date/time');
}

export function eventStatus(record: ObservationRecord): LogStatus | undefined {
  if (record.phase === 'call' || record.phase === 'running') return 'running';
  if (record.phase === 'required') return record.fields?.status === 'waiting_input' ? 'waiting_input' : 'waiting_approval';
  if (record.phase === 'approved' || record.phase === 'reused') return undefined;
  if (record.phase === 'declined') return 'cancelled';
  const explicit = record.fields?.['status'];
  if (typeof explicit === 'string' && LOG_STATUSES.includes(explicit as LogStatus)) return explicit as LogStatus;
  if (record.error === 'timed out') return 'timed_out';
  if (record.error === 'cancelled') return 'cancelled';
  if (record.error === 'unknown') return 'unknown';
  return record.phase === 'done' ? 'succeeded' : 'failed';
}

export function logFilter(filter: LogFilter, now = Date.now()) {
  const since = filter.since === undefined ? undefined : sinceTimestamp(filter.since, now);
  return (record: ObservationRecord): boolean =>
    (filter.session === undefined || record.fields?.['session'] === filter.session) &&
    (filter.tool === undefined || record.tool === filter.tool) &&
    (filter.status === undefined || eventStatus(record) === filter.status) &&
    (since === undefined || Date.parse(record.at) >= since);
}

/** Short call references identify an attempt, operation IDs identify logical
 * work within a session. Legacy numeric IDs can be reused after a restart. */
export function matchingDetails(records: ObservationRecord[], query: string): ObservationRecord[] {
  const id = query.replace(/^#/, '');
  const calls = records.filter(r => r.runtimeId &&
    (id === r.runtimeId + ':' + r.id || id === r.runtimeId.slice(0, 6) + ':' + r.id));
  if (calls.length) {
    if (new Set(calls.map(r => r.runtimeId)).size > 1) throw new Error('Ambiguous call reference; use the full runtimeId:id');
    return calls;
  }
  const operations = records.filter(r => r.fields?.['operationId'] === id);
  if (operations.length) {
    if (new Set(operations.map(r => r.fields?.['session'] ?? '')).size > 1) {
      throw new Error('Ambiguous operationId; use --session to select one session');
    }
    return operations;
  }
  if (/^\d+$/.test(id)) {
    const legacy = records.filter(r => !r.runtimeId && r.id === Number(id));
    if (legacy.length) throw new Error('Legacy call IDs are not unique across restarts; use --json with filters to inspect historical records');
  }
  return [];
}

interface Counts { succeeded: number; failed: number; cancelled: number; timed_out: number; unknown: number }
interface Group { counts: Counts; durations: number[] }
function group(): Group {
  return { counts: { succeeded: 0, failed: 0, cancelled: 0, timed_out: 0, unknown: 0 }, durations: [] };
}

function summarize(g: Group) {
  const durations = g.durations.sort((a, b) => a - b);
  const percentile = (p: number) => durations.length ? durations[Math.ceil(p * durations.length) - 1] : null;
  return { ...g.counts, total: Object.values(g.counts).reduce((a, b) => a + b, 0),
    measured: durations.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    maxMs: durations.at(-1) ?? null, slow: durations.filter(ms => ms >= 30000).length };
}

export function createLogStats() {
  const total = group();
  const tools = new Map<string, Group>();
  let reports = 0;
  let approvalRequests = 0;
  let approvalDeclines = 0;
  let legacy = 0;
  let reused = 0;
  let inputRequests = 0;
  return {
    add(record: ObservationRecord) {
      if (record.phase === 'reused') reused++;
      if (record.phase === 'required' && eventStatus(record) === 'waiting_approval') approvalRequests++;
      if (record.phase === 'required' && eventStatus(record) === 'waiting_input') inputRequests++;
      if (record.phase === 'declined') approvalDeclines++;
      if (record.tool === 'report') {
        if (record.phase === 'done') reports++;
        return;
      }
      if (record.phase !== 'done' && record.phase !== 'fail') return;
      const status = eventStatus(record);
      if (!status || !(status in total.counts)) return;
      if (!record.runtimeId) legacy++;
      let tool = tools.get(record.tool);
      if (!tool) { tool = group(); tools.set(record.tool, tool); }
      for (const g of [total, tool]) {
        g.counts[status as keyof Counts]++;
        if (typeof record.ms === 'number' && Number.isFinite(record.ms) && record.ms >= 0) g.durations.push(record.ms);
      }
    },
    finish() {
      return { basis: 'recorded terminal events (not delivery rate or unique historical operations)',
        ...summarize(total), reports, approvalRequests, approvalDeclines, inputRequests, reused, legacy,
        tools: [...tools].sort(([a], [b]) => a.localeCompare(b)).map(([tool, g]) => ({ tool, ...summarize(g) })) };
    },
  };
}

export function formatStats(stats: ReturnType<ReturnType<typeof createLogStats>['finish']>): string {
  const duration = (ms: number | null) => ms === null ? '—' : ms + 'ms';
  const rows = [
    'Recorded terminal events',
    `${stats.total} total · ${stats.succeeded} succeeded · ${stats.failed} failed · ${stats.cancelled} cancelled · ${stats.timed_out} timed out · ${stats.unknown} unknown`,
    `P50 ${duration(stats.p50Ms)} · P95 ${duration(stats.p95Ms)} · max ${duration(stats.maxMs)} · ≥30s ${stats.slow} (n=${stats.measured})`,
    `Reports ${stats.reports} · approval requests ${stats.approvalRequests} · declines ${stats.approvalDeclines} · input requests ${stats.inputRequests} · reused ${stats.reused} · legacy terminal events ${stats.legacy}`,
    '',
    ...stats.tools.map(t => `${sanitizeTerminalText(t.tool)}: ${t.total} total · ${t.succeeded} ok · ${t.failed} failed · ${t.cancelled} cancelled · ${t.timed_out} timeout · ${t.unknown} unknown · P95 ${duration(t.p95Ms)} (n=${t.measured})`),
    'Counts are recorded terminal events, not remote delivery success; legacy IDs are not deduplicated.',
  ];
  return rows.join('\n') + '\n';
}
