import { sanitizeTerminalText } from './ansi.js';
import type { ToolLogEntry } from './log.js';

export type ObservationCapture = 'preview' | 'full';

const REDACTED = '[redacted: credential-like content]';
// This is a conservative diagnostic filter, not a general secret detector.
// Entire matching lines are suppressed, including shell quoting and header values.
const CREDENTIAL = /\b(?:authorization|proxy-authorization|[\w-]{0,128}(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|token))\s*["']?\s*[:=]|--(?:password|passwd|token|api-key|secret)(?:[=\s]|$)|\b(?:bearer|basic)\s+[A-Za-z0-9+/_=-]{8,}|\b(?:apr_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b|\b[a-z][a-z0-9+.-]{0,32}:\/\/[^\s/@]+:[^\s/@]+@/i;
const PRIVATE_KEY = /-----BEGIN [^\r\n]*PRIVATE KEY-----/i;

export function redactLogText(raw: string, secrets: readonly string[] = []): string {
  let text = sanitizeTerminalText(raw).replace(/\r\n?/g, '\n');
  if (PRIVATE_KEY.test(text)) return REDACTED;
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text.split('\n').map(line => CREDENTIAL.test(line) ? REDACTED : line).join('\n');
}

export function boundedLogText(raw: string, limit = 2048, secrets: readonly string[] = []): string {
  const text = redactLogText(raw, secrets);
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

const SAFE_FIELDS = new Set([
  'session', 'operationId', 'action', 'uploadId', 'offset', 'command', 'path', 'paths', 'name', 'server', 'tool', 'source', 'transport',
  'argumentKeys', 'bytes', 'result', 'risk', 'status', 'code', 'stdoutBytes', 'stderrBytes', 'lastOutputAt',
  'stdout', 'stderr', 'stdoutOmittedChars', 'stderrOmittedChars', 'outputSuppressed',
]);

/** Called before either text or JSON output. Reports are an explicit opt-in
 * narrative and retain their original text, not the generic shell preview. */
export function prepareObservation(entry: ToolLogEntry, capture: ObservationCapture = 'preview', secrets: readonly string[] = []): ToolLogEntry {
  const fields: Record<string, unknown> = {};
  const source = entry.fields ?? {};
  const command = typeof source.command === 'string' ? source.command : '';
  const cleanCommand = redactLogText(command, secrets);
  const credentialCommand = cleanCommand.includes(REDACTED) || cleanCommand.includes('[redacted]');
  const suppressOutput = entry.tool === 'shell' &&
    (credentialCommand ||
      /(?:^|[;|&\n\s])(?:printenv|env|set)(?:\s*$|\s+(?!-[a-z]+\b))|(?:^|[\s/])\.env(?:\.[\w-]+)?\b/i.test(command));
  for (const [key, value] of Object.entries(source)) {
    if (!SAFE_FIELDS.has(key)) continue;
    if ((key === 'stdout' || key === 'stderr') && typeof value === 'string') {
      if (entry.tool === 'report' && key === 'stdout') { fields[key] = value; continue; }
      if (suppressOutput) { fields.outputSuppressed = true; continue; }
      const text = redactLogText(value, secrets);
      const limit = capture === 'full' ? 100000 : 4096;
      if (text.length > limit) {
        fields[key] = entry.phase === 'fail' ? '…\n' + text.slice(-(limit - 2)) :
          text.slice(0, (limit - 3) / 2) + '\n…\n' + text.slice(-Math.floor((limit - 3) / 2));
        fields[key + 'OmittedChars'] = (Number(source[key + 'OmittedChars']) || 0) + text.length - limit;
      } else fields[key] = text;
    } else if (typeof value === 'string') {
      fields[key] = key === 'command' && credentialCommand ? REDACTED : boundedLogText(value, key === 'command' ? (capture === 'full' ? 100000 : 1024) : 2048, secrets);
    } else if (Array.isArray(value)) {
      fields[key] = value.slice(0, 32).filter(v => typeof v === 'string').map(v => boundedLogText(v, 512, secrets));
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      fields[key] = key.endsWith('OmittedChars') && typeof value === 'number' ? Math.max(value, Number(fields[key]) || 0) : value;
    }
  }
  if (suppressOutput) fields.outputSuppressed = true;
  return {
    id: entry.id, runtimeId: entry.runtimeId === undefined ? undefined : boundedLogText(entry.runtimeId, 80, secrets), tool: boundedLogText(entry.tool, 100, secrets), phase: entry.phase,
    ms: entry.ms, workspace: entry.workspace === undefined ? undefined : boundedLogText(entry.workspace, 4096, secrets),
    target: credentialCommand ? REDACTED : entry.target === undefined ? undefined : boundedLogText(entry.target, 1024, secrets),
    error: entry.error === undefined ? undefined : boundedLogText(entry.error, 2048, secrets),
    note: entry.note === undefined ? undefined : boundedLogText(entry.note, 1024, secrets),
    riskLevel: entry.riskLevel, riskLabel: entry.riskLabel === undefined ? undefined : boundedLogText(entry.riskLabel, 1024, secrets),
    fields,
  };
}

export function privateEventFields(fields: Record<string, unknown> | undefined, secrets: readonly string[]) {
  if (!fields) return undefined;
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [
    key, /token|password|secret|authorization|header|private.?key/i.test(key) ? '[redacted]' :
      typeof value === 'string' ? boundedLogText(value, 2048, secrets) :
      typeof value === 'number' || typeof value === 'boolean' ? value : '[omitted]',
  ]));
}
