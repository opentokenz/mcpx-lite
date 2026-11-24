import { boundedLogText, prepareObservation, privateEventFields, type ObservationCapture } from './log-privacy.js';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { displayWidth, paint, sanitizeTerminalText, truncateToWidth, wrapToWidth } from './ansi.js';

export type LogLevel = 'debug' | 'info' | 'off';

export type ToolPhase = 'call' | 'running' | 'reused' | 'done' | 'fail' | 'required' | 'approved' | 'declined';

export interface ToolLogEntry {
  /** 单调递增的调用序号，用于把同一次调用的各个阶段串起来 */
  id: number;
  runtimeId?: string;
  tool: string;
  phase: ToolPhase;
  ms?: number;
  error?: string;
  /** 安全确认事件的风险等级，用于区分 APPROVAL REQUIRED / RISK UNKNOWN */
  riskLevel?: 'dangerous' | 'unknown';
  /** call 阶段：对什么操作（命令首行 / 解析后的路径 / `action name`） */
  target?: string;
  /** session.workspace；用于把 workspace 内文件路径显示成相对路径 */
  workspace?: string;
  /** approved / declined 阶段：展示用的风险标签 `kind · reason` */
  riskLabel?: string;
  /** approved / declined 阶段：补充说明（拒绝原因等） */
  note?: string;
  /** 卡片字段（required / done / fail 阶段），按插入顺序渲染 */
  fields?: Record<string, unknown>;
}

export interface Logger {
  readonly level: LogLevel;
  /** 观测日志级别；与普通日志独立开关 */
  readonly observationLevel: LogLevel;
  readonly observationWriteFailed: boolean;
  tool(entry: ToolLogEntry): void;
  redact(text: string, limit?: number): string;
  /** `level` 默认 info；debug 级事件在 info 级别下不输出（例如原始 HTTP 请求） */
  event(name: string, fields?: Record<string, unknown>, level?: LogLevel): void;
}

export interface LoggerOptions {
  /** 普通日志级别（事件行，默认写 stderr）；默认 debug */
  level?: LogLevel;
  /** 观测日志级别（工具卡片，默认写 stdout）；默认与 level 相同 */
  observationLevel?: LogLevel;
  /** 普通日志 sink；默认 stderr */
  write?: (line: string) => void;
  /** 观测日志 sink；默认 stdout */
  writeObservation?: (line: string) => void;
  /** 可留存阶段（done / fail / required / approved / declined）的结构化记录回调 */
  record?: (entry: ToolLogEntry) => void;
  now?: () => Date;
  capture?: ObservationCapture;
  secrets?: readonly string[];
  /** 观测卡片强制开关 ANSI；默认按 stdout 的 TTY + NO_COLOR 判断 */
  colors?: boolean;
  /** 卡片宽度；默认取终端 columns 并夹在 [MIN_WIDTH, MAX_WIDTH] */
  columns?: number;
}

const MAX_VALUE_LENGTH = 400;
const STDOUT_PREVIEW_LENGTH = 800;
const OUTPUT_PREVIEW_LINES = 12;
const MIN_WIDTH = 40;
const MAX_WIDTH = 160;
const DEFAULT_WIDTH = 100;
const SLOW_MS = 3_000;

/** 工具调用 → agent transcript 动词。 */
const TOOL_VERBS: Record<string, string> = {
  session: 'Session',
  skills: 'Skills',
  mcp_tool: 'MCP',
  read: 'Read',
  write: 'Wrote',
  edit: 'Edited',
  trash: 'Trashed',
  shell: 'Ran',
  fetch: 'Fetched',
};

const HIDDEN_KEYS = new Set(['session', 'goal', 'reason', 'stdoutOmittedChars', 'stderrOmittedChars']);
const TARGET_KEYS = new Set(['command', 'path', 'paths']);
const OUTPUT_KEYS = new Set(['stdout', 'stderr']);
const RESULT_KEYS = new Set(['result', 'risk']);

/** 工具名 → 稳定颜色（同一工具跨调用颜色一致）。 */
const TOOL_COLORS: Record<string, string> = {
  session: '36',
  skills: '35',
  mcp_tool: '38;5;45',
  read: '34',
  write: '33',
  edit: '32',
  trash: '38;5;160',
  shell: '38;5;208',
  fetch: '38;5;141',
};

/** 需要渲染结果块的阶段；`call` / `approved` / `declined` 只占一行。 */
type CardPhase = 'done' | 'fail' | 'required';

const APPROVAL_REQUIRED_LABEL = 'APPROVAL REQUIRED';

export function resolveLogLevel(raw: string | undefined | null): LogLevel {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'off':
    case 'quiet':
      return 'off';
    case 'info':
      return 'info';
    default:
      return 'debug';
  }
}

/** 人类可读耗时：`42ms` / `1.8s` / `2m01s`。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;

  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return `${minutes + Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}

/** 颜色策略：`NO_COLOR` / `TERM=dumb` 优先于 TTY；非 TTY 不加 ANSI。 */
export function resolveColorMode(env: NodeJS.ProcessEnv, isTty: boolean): boolean {
  if (env['NO_COLOR'] !== undefined) return false;
  if (env['TERM'] === 'dumb') return false;
  return isTty;
}

function defaultColumns(): number {
  // 观测卡片默认写 stdout，宽度优先跟随 stdout
  const columns = process.stdout.columns ?? process.stderr.columns;
  return typeof columns === 'number' && Number.isFinite(columns) ? clamp(columns) : DEFAULT_WIDTH;
}

function clamp(value: number): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(value)));
}

/** 卡片字段值：字符串原样展示（不打印文件正文，正文由调用方替换成摘要）。 */
function fieldValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const json = JSON.stringify(value);
  return json === undefined ? undefined : json;
}

function truncate(value: string): string {
  return value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}…` : value;
}

/** 事件行字段：字符串 JSON 化（带引号），其它走 JSON，保持可读格式。 */
function formatEventFields(fields: Record<string, unknown> | undefined): string {
  if (!fields) return '';
  const parts: string[] = [];

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const text =
      typeof value === 'string'
        ? JSON.stringify(truncate(value))
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : truncate(JSON.stringify(value) ?? '');
    parts.push(`${key}=${text}`);
  }

  return parts.join(' ');
}

function toolVerb(tool: string): string {
  return TOOL_VERBS[tool] ?? tool;
}

function fieldText(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.map(String).join(', ');
  return fieldValue(value);
}

function targetText(entry: ToolLogEntry): string | undefined {
  if (entry.target?.trim()) return singleLine(displayTarget(entry, entry.target.trim()));
  const fields = entry.fields ?? {};
  for (const key of TARGET_KEYS) {
    const value = fieldText(fields[key]);
    if (value) return singleLine(displayTarget(entry, value));
  }
  return undefined;
}

function displayTarget(entry: ToolLogEntry, target: string): string {
  if (!entry.workspace || !isAbsolute(target)) return target;
  const rel = relative(entry.workspace, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return target;
  return rel;
}

function titleLine(entry: ToolLogEntry, columns: number, colors: boolean, showWorkspace = false): string {
  const target = targetText(entry);
  const bullet = paint('•', { dim: true }, colors);
  const verb = paint(toolVerb(entry.tool), { color: TOOL_COLORS[entry.tool] ?? '37', bold: true }, colors);
  const command = target ? `  ${paint(target, { color: '36' }, colors)}` : '';
  const title = truncateToWidth(`${bullet} ${verb}${command}`, columns);
  if (!showWorkspace || !entry.workspace) return title;

  // 多个 workspace 共享一份观测日志时，标题右侧标出归属；放不下就另起一行
  const suffix = paint(singleLine(entry.workspace), { dim: true }, colors);
  const inline = `${title}  ${suffix}`;
  if (displayWidth(inline) <= columns) return inline;
  return `${title}\n  ${truncateToWidth(suffix, Math.max(8, columns - 2))}`;
}

function segmentLines(segments: string[], columns: number, colors: boolean): string[] {
  if (segments.length === 0) return [];
  const separator = paint(' · ', { dim: true }, colors);
  const width = Math.max(8, columns - 2);
  const lines: string[] = [];
  let current = '';

  for (const segment of segments) {
    const candidate = current ? `${current}${separator}${segment}` : segment;
    if (displayWidth(candidate) <= width) {
      current = candidate;
      continue;
    }

    if (current) {
      lines.push(`  ${current}`);
      current = '';
    }

    const wrapped = wrapToWidth(segment, width);
    for (const line of wrapped.slice(0, -1)) lines.push(`  ${line}`);
    current = wrapped.at(-1) ?? '';
  }

  if (current) lines.push(`  ${current}`);
  return lines;
}

function detailLines(entry: ToolLogEntry, columns: number, colors: boolean): string[] {
  const fields = entry.fields ?? {};
  const segments: string[] = [];
  for (const [key, raw] of Object.entries(fields)) {
    if (HIDDEN_KEYS.has(key) || TARGET_KEYS.has(key) || OUTPUT_KEYS.has(key) || RESULT_KEYS.has(key)) continue;
    const value = fieldText(raw);
    if (value) segments.push(`${paint(key, { dim: true }, colors)} ${singleLine(value)}`);
  }
  return segmentLines(segments, columns, colors);
}

function outputLines(
  entry: ToolLogEntry,
  columns: number,
  colors: boolean,
  mode: 'default' | 'compact' = 'default',
): string[] {
  const fields = entry.fields ?? {};
  const lines: string[] = [];

  for (const [key, style] of [
    ['stdout', { dim: true }],
    ['stderr', entry.phase === 'fail' ? { color: '31' } : { dim: true }],
  ] as const) {
    const raw = fieldText(fields[key]);
    if (!raw) continue;

    const clean = sanitizeTerminalText(raw).replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    if (!clean) continue;

    const charLimit = mode === 'compact' ? 200 : STDOUT_PREVIEW_LENGTH;
    const firstLines = mode === 'compact' ? clean.split('\n').slice(0, 2).join('\n') : clean;
    const truncated = firstLines.length < clean.length || firstLines.length > charLimit;
    const preview = firstLines.slice(0, charLimit);
    const wrapWidth = Math.max(8, columns - 4 - (mode === 'compact' ? 4 : 0));
    const wrapped = wrapToWidth(preview, wrapWidth);
    const shown = wrapped.slice(0, mode === 'compact' ? 2 : OUTPUT_PREVIEW_LINES);
    const connector = paint(key === 'stderr' ? '!' : '└', { dim: true }, colors);
    const rows = shown.map((line, index) => `${index === 0 ? `  ${connector} ` : '    '}${paint(line, style, colors)}`);
    const omittedLines = wrapped.length - shown.length;
    const omittedChars = clean.length - preview.length;

    if (mode === 'compact' && (truncated || omittedLines > 0)) {
      const last = rows.pop() ?? `  ${connector} `;
      const truncation = ` ${paint('...', { dim: true }, colors)}`;
      rows.push(`${last}${truncation}`);
    } else if (mode === 'default' && omittedLines > 0) {
      const tail = truncated ? `（另有 ${omittedChars} 字符未展开）` : '';
      rows.push(`    ${paint(`… 共 ${wrapped.length} 行，省略 ${omittedLines} 行${tail}`, { dim: true }, colors)}`);
    } else if (mode === 'default' && truncated) {
      rows.push(`    ${paint(`… 省略 ${omittedChars} 字符`, { dim: true }, colors)}`);
    }

    lines.push(...rows);
  }

  if (fields.outputSuppressed === true) lines.push('    [output withheld: credential-like command]');
  return lines;
}

function statusLines(entry: ToolLogEntry, phase: CardPhase, columns: number, colors: boolean, includeCallId = false): string[] {
  const duration = entry.ms === undefined ? undefined : formatDuration(entry.ms);
  const slow = entry.ms !== undefined && entry.ms >= SLOW_MS;
  const durationText = duration === undefined ? '' : paint(duration, slow ? { color: '33', bold: true } : { dim: true }, colors);

  if (phase === 'required') {
    if (entry.fields?.status === 'waiting_input') return [paint('  … WAITING INPUT', { color: '33' }, colors)];
    const unknown = entry.riskLevel === 'unknown';
    const label = unknown ? 'RISK UNKNOWN' : APPROVAL_REQUIRED_LABEL;
    const risk = singleLine(fieldText(entry.fields?.['risk']) ?? entry.riskLabel ?? '');
    const line = [
      `  ${paint('!', { color: '33', bold: true }, colors)}`,
      paint(label, { color: '33', bold: true }, colors),
      ...(includeCallId ? [`#${entry.id}`] : []),
      ...(risk ? [`· ${risk}`] : []),
    ].join(' ');
    return wrapToWidth(truncate(line), columns);
  }

  if (phase === 'fail') {
    const error = paint(singleLine(entry.error ?? 'unknown error'), { color: '31' }, colors);
    const prefix = [includeCallId ? `#${entry.id}` : undefined, durationText].filter((part): part is string => Boolean(part)).join(' · ');
    return wrapToWidth(`  ${paint('✗', { color: '31', bold: true }, colors)} ${prefix ? `${prefix} · ` : ''}${error}`, columns);
  }

  const result = singleLine(fieldText(entry.fields?.['result']) ?? '');
  const parts = [includeCallId ? `#${entry.id}` : undefined, durationText, result].filter((part): part is string => Boolean(part));
  const suffix = parts.length > 0 ? ` ${parts.join(' · ')}` : '';
  return wrapToWidth(`  ${paint('✓', { color: '32', bold: true }, colors)}${suffix}`, columns);
}

function renderBlock(
  entry: ToolLogEntry,
  phase: CardPhase,
  columns: number,
  colors: boolean,
  includeHeader: boolean,
  showWorkspace = false,
): string[] {
  const lines: string[] = [];
  if (includeHeader) {
    lines.push(
      ...titleLine(entry, columns, colors, showWorkspace).split('\n'),
      ...detailLines(entry, columns, colors),
    );
  }
  lines.push(...outputLines(entry, columns, colors));
  lines.push(...statusLines(entry, phase, columns, colors));
  return lines;
}

export interface RenderToolOptions {
  columns?: number;
  colors?: boolean;
  /** 在标题行标出 workspace 归属，用于多 workspace 的观测日志 */
  showWorkspace?: boolean;

}

/** 把一条观测记录渲染成终端卡片；`logs` 命令复用它。 */
export function renderToolEntry(entry: ToolLogEntry, opts: RenderToolOptions = {}): string[] {
  const columns = opts.columns !== undefined ? clamp(opts.columns) : defaultColumns();
  const colors = opts.colors ?? false;
  const showWorkspace = opts.showWorkspace ?? false;

  if (entry.phase === 'reused') return [truncateToWidth(`  ↻ Reused operation ${singleLine(fieldText(entry.fields?.operationId) ?? '')}`, columns)];
  if (entry.phase === 'running') return runningLines(entry, columns, colors);
  if (entry.tool === 'report' && entry.phase === 'call') return [];
  if (entry.tool === 'report' && entry.phase === 'done') return reportLines(entry, columns, colors);
  if (entry.phase === 'approved' || entry.phase === 'declined') {
    return [progressLine(entry, colors, columns)];
  }
  if (entry.phase === 'call') return [titleLine(entry, columns, colors, showWorkspace)];
  return renderBlock(entry, entry.phase, columns, colors, true, showWorkspace);
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? 'debug';
  const observationLevel = opts.observationLevel ?? level;
  const eventSink = opts.write ?? ((line: string) => void process.stderr.write(line));
  const observationSink = opts.writeObservation ?? ((line: string) => void process.stdout.write(line));
  const now = opts.now ?? (() => new Date());
  // 自定义观测 sink（测试 / 重定向）默认不加 ANSI；终端里按 stdout 的 TTY 判断
  const colors =
    opts.colors ??
    (opts.writeObservation ? false : resolveColorMode(process.env, process.stdout.isTTY === true));
  const columns = opts.columns !== undefined ? clamp(opts.columns) : defaultColumns();

  const pendingCalls = new Map<number, ToolLogEntry>();
  let recordingFailed = false;
  const record = (entry: ToolLogEntry): void => {
    try {
      opts.record?.(entry);
      recordingFailed = false;
    } catch {
      if (!recordingFailed) eventSink(`${now().toISOString()} event observation-write-failed; tool execution unaffected\n`);
      recordingFailed = true;
    }
  };


  return {
    level,
    observationLevel,
    get observationWriteFailed() { return recordingFailed; },
    redact: (text, limit) => boundedLogText(text, limit, opts.secrets),
    tool(raw) {
      if (observationLevel === 'off') return;

      const entry = prepareObservation(raw, opts.capture, opts.secrets);
      const phase = entry.phase;

      if (entry.tool === 'report' && phase === 'call') return;
      if (entry.tool === 'report' && phase === 'done') {
        record(entry);
        for (const line of reportLines(entry, columns, colors, now().toISOString())) observationSink(`${line}\n`);
        return;
      }

      if (phase === 'reused') { record(entry); return; }
      if (phase === 'running') {
        record(entry);
        for (const line of runningLines(entry, columns, colors)) observationSink(`${line}\n`);
        return;
      }
      if (phase === 'call') {
        record(entry);
        pendingCalls.set(entry.id, entry);
        if (observationLevel === 'debug') {
          for (const line of [
            titleLine(entry, columns, colors),
            ...detailLines(entry, columns, colors),
          ]) {
            observationSink(`${line}\n`);
          }
        }
        return;
      }

      record(entry);

      if (phase === 'approved' || phase === 'declined') {
        observationSink(`${progressLine(entry, colors, columns)}\n`);
        return;
      }

      const hadPendingCall = pendingCalls.delete(entry.id);
      const includeHeader = observationLevel !== 'debug' || !hadPendingCall;
      for (const line of renderBlock(entry, phase, columns, colors, includeHeader)) observationSink(`${line}\n`);
    },
    event(name, fields, eventLevel = 'info') {
      if (level === 'off') return;
      if (eventLevel === 'debug' && level !== 'debug') return;

      const body = formatEventFields(privateEventFields(fields, opts.secrets ?? []));
      const label = eventLevel === 'debug' ? `· ${name}` : `event ${name}`;
      eventSink(`${now().toISOString()} ${label}${body ? ` ${body}` : ''}\n`);
    },
  };
}

/** 确认结果：单行状态，不重复结果块里的字段。 */
function progressLine(entry: ToolLogEntry, colors: boolean, width: number): string {
  const tool = paint(entry.tool.toUpperCase(), { color: TOOL_COLORS[entry.tool] ?? '37', bold: true }, colors);
  const id = paint(`#${entry.id}`, { dim: true }, colors);

  const approved = entry.phase === 'approved';
  const symbol = paint(approved ? '✓' : '✗', { color: approved ? '32' : '31', bold: true }, colors);
  // 拒绝时只留原因（风险标签已经在 required 卡片上给过了）；确认通过则留风险标签
  const detail = singleLine(entry.note ?? entry.riskLabel ?? '');
  return truncateToWidth(`${symbol} ${tool} ${id}${detail ? `  ${detail}` : ''}`, width);
}

export type LogView = 'compact' | 'normal' | 'debug';

function singleLine(value: string): string {
  return sanitizeTerminalText(value).replace(/[\r\n\t]+/g, ' ').trim();
}

function localClock(at?: string): string {
  if (!at) return '';
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString('en-GB', { hour12: false }) : '';
}

function reportLines(entry: ToolLogEntry, columns: number, colors: boolean, at?: string, scope?: string): string[] {
  const message = sanitizeTerminalText(fieldText(entry.fields?.['stdout']) ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  const context = [localClock(at), scope].filter(Boolean).join(' · ');
  const header = (context ? paint(truncateToWidth(context, columns - 9), { dim: true }, colors) + ' · ' : '') +
    paint('REPORT', { color: '36', bold: true }, colors);
  return ['', header, ...wrapToWidth(message, columns - (colors ? 2 : 0)).map(line =>
    (colors ? paint('│ ', { color: '36' }, colors) : '') + paint(line, { bold: true }, colors)), ''];
}

export function renderTranscriptEntry(entry: ToolLogEntry & { at?: string }, opts: {
  view?: LogView; columns?: number; colors?: boolean; showWorkspace?: boolean;
} = {}): string[] {
  const columns = opts.columns !== undefined ? clamp(opts.columns) : defaultColumns();
  const colors = opts.colors ?? false;
  const view = opts.view ?? 'compact';
  const scope = opts.showWorkspace && entry.workspace ? singleLine(basename(entry.workspace)) : '';
  if (entry.tool === 'report') {
    if (entry.phase === 'call') return [];
    if (entry.phase === 'done') return reportLines(entry, columns, colors, entry.at, scope);
  }
  if (entry.phase === 'reused') return view === 'debug' ? renderToolEntry(entry, { columns, colors }) : [];
  if (entry.phase === 'running') return runningLines(entry, columns, colors, scope);
  if (view === 'debug') {
    return renderToolEntry(entry, { columns, colors, showWorkspace: opts.showWorkspace });
  }
  const command = entry.tool === 'shell' ? fieldText(entry.fields?.['command']) : undefined;
  const target = command ? singleLine(command.split('\n').map(line => line.trim()).find(line =>
    line && !line.startsWith('#') && !/^set\s+-[a-zA-Z]+$/.test(line)) ?? command) : targetText(entry) ?? '';
  const label = entry.tool === 'shell' ? 'Shell' : toolVerb(entry.tool);
  const id = entry.runtimeId ? `${entry.runtimeId.slice(0, 6)}:${entry.id}` : String(entry.id);
  const duration = entry.ms === undefined ? '' : formatDuration(entry.ms);
  const status = {
    call: 'running',
    done: singleLine(fieldText(entry.fields?.['result']) ?? '').replace(/ · stderr \d+ chars/g, ''),
    fail: singleLine(entry.error ?? 'unknown error'),
    required: entry.fields?.status === 'waiting_input' ? 'waiting input' : 'approval required',
    approved: 'approved',
    declined: 'declined',
  }[entry.phase];
  const marker = entry.fields?.status === 'cancelled' ? '–' : {
    call: '…', done: '✓', fail: '✗', required: '!', approved: '✓', declined: '–',
  }[entry.phase];
  const color = entry.fields?.status === 'cancelled' ? '33' : entry.phase === 'fail' ? '31' : entry.phase === 'done' || entry.phase === 'approved' ? '32' : '33';
  const fixed = [duration, `#${id}`].filter(Boolean).join(' · ');
  const prefix = `  ${marker} `;
  const scopeText = scope ? `[${truncateToWidth(scope, 12)}] ` : '';
  const budget = Math.max(1, columns - displayWidth(fixed) - 3);
  const heading = scopeText + label + ' ';
  const shortHeading = truncateToWidth(heading, Math.min(displayWidth(heading), Math.max(1, budget - displayWidth(prefix) - 8)));
  const available = Math.max(1, budget - displayWidth(prefix) - displayWidth(shortHeading));
  const shortStatus = status ? truncateToWidth(status, Math.max(1, Math.min(28, Math.floor(available / 2)))) : '';
  const statusSuffix = shortStatus ? ` · ${shortStatus}` : '';
  const detail = truncateToWidth(target, Math.max(1, available - displayWidth(statusSuffix)));
  const headingText = shortHeading.startsWith(scopeText) ?
    paint(scopeText, { dim: true }, colors) + paint(shortHeading.slice(scopeText.length), { color: TOOL_COLORS[entry.tool] ?? '37', bold: true }, colors) :
    paint(shortHeading, { color: TOOL_COLORS[entry.tool] ?? '37', bold: true }, colors);
  const left = '  ' + paint(marker, { color }, colors) + ' ' + headingText +
    paint(detail, { color: '36' }, colors) + (shortStatus ? paint(' · ', { dim: true }, colors) + paint(shortStatus, { color, dim: entry.phase === 'done' }, colors) : '');
  const timing = duration ? paint(duration, entry.ms! >= SLOW_MS ? { color: '33', bold: true } : { dim: true }, colors) + paint(' · ', { dim: true }, colors) : '';
  const lines = [truncateToWidth(left, budget) + paint(' · ', { dim: true }, colors) + timing + paint(`#${id}`, { dim: true }, colors)];
  if (entry.phase === 'required') {
    const risk = entry.riskLabel ?? fieldText(entry.fields?.['risk']) ?? '';
    if (risk) lines.push(...wrapToWidth(singleLine(risk), columns - 4).map(line => `    ${paint(line, { color: '33' }, colors)}`));
  } else if (entry.phase === 'declined') {
    if (entry.note) lines.push(...wrapToWidth(singleLine(entry.note), columns - 4).map(line => `    ${line}`));
  } else if (entry.phase === 'fail') {
    // The useful diagnostic is usually at the end of a compiler/test log.
    if (status !== shortStatus) lines.push(...wrapToWidth(status, columns - 4).map(line => `    ${paint(line, { color: '31' }, colors)}`));
    if (entry.fields?.outputSuppressed === true) lines.push('    [output withheld: credential-like command]');
    for (const key of ['stdout', 'stderr']) {
      const raw = fieldText(entry.fields?.[key]);
      if (!raw) continue;
      const clean = sanitizeTerminalText(raw).replace(/\r\n?/g, '\n').trim();
      if (!clean) continue;
      const tail = clean.slice(-800);
      const wrapped = wrapToWidth(tail, columns - 4);
      const shown = wrapped.slice(-6);
      if (tail.length < clean.length || shown.length < wrapped.length) lines.push('    …');
      lines.push(...shown.map(line => `    ${paint(line, key === 'stderr' ? { color: '31' } : { dim: true }, colors)}`));
    }
  } else if (view === 'normal' && entry.phase === 'done') {
    lines.push(...outputLines(entry, columns, colors, 'compact'));
  }
  return lines;
}

function runningLines(entry: ToolLogEntry, columns: number, colors: boolean, scope = ''): string[] {
  const fields = entry.fields ?? {};
  const id = entry.runtimeId ? `${entry.runtimeId.slice(0, 6)}:${entry.id}` : String(entry.id);
  const bytes = Number(fields['stdoutBytes'] ?? 0) + Number(fields['stderrBytes'] ?? 0);
  const last = typeof fields['lastOutputAt'] === 'string' ? localClock(fields['lastOutputAt']) : 'none';
  const line = `  … ${scope ? '[' + truncateToWidth(scope, 12) + '] ' : ''}Shell #${id} · running ${formatDuration(entry.ms ?? 0)} · ${bytes} bytes · last output ${last}`;
  return wrapToWidth(line, columns).map(text => text.split(/(…|running)/).map(part =>
    paint(part, part === '…' || part === 'running' ? { color: '33' } : { dim: true }, colors)).join(''));
}
