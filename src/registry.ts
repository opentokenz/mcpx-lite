import { randomUUID } from 'node:crypto';
import {
  isCallToolResult,
  isInputRequiredResult,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { isApprovalRequiredResult, type ApprovalCodec, type ToolObserver } from './approval.js';
import { errorMessage, ToolError } from './errors.js';
import type { Logger } from './log.js';
import { resolvePath } from './session.js';
import type { HistoryEntry, SessionFile, SessionStore } from './session.js';

export interface ToolCallInfo {
  /** history 与日志里的「对什么操作」：解析后的路径 / 命令首行 / `action name` */
  target: string;
  /** 本次调用涉及的文件（日志用） */
  files?: string[];
  /** 卡片上展示的工具专属字段（command / path / action 等），保持插入顺序 */
  fields?: Record<string, unknown>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  schema: z.ZodObject<any>;
  annotations?: ToolAnnotations;
  /** 是否要求有效 sessionId（除 session 工具外的 6 个工具都是 true） */
  requiresSession?: boolean;
  describeCall?: (args: any, session: SessionFile | undefined) => ToolCallInfo;
  handler: (
    args: any,
    ctx: ServerContext,
    session: SessionFile | undefined,
    observe: ToolObserver,
  ) => Promise<unknown>;
}

/**
 * 定义工具：对工具模块保留完整的入参类型推导，对注册表只暴露一个统一形状。
 */
export function defineTool<S extends z.ZodObject<any>>(def: {
  name: string;
  title: string;
  description: string;
  schema: S;
  annotations?: ToolAnnotations;
  requiresSession?: boolean;
  describeCall?: (args: z.output<S>, session: SessionFile | undefined) => ToolCallInfo;
  handler: (
    args: z.output<S>,
    ctx: ServerContext,
    session: SessionFile | undefined,
    observe: ToolObserver,
  ) => Promise<unknown>;
}): ToolDef {
  return def as unknown as ToolDef;
}

export const runtimeId = randomUUID();
let callSequence = 0;

/** 路径类工具（read / write / edit / fetch）共用的 history 与日志目标。 */
export function describePath(session: SessionFile | undefined, path: string): ToolCallInfo {
  const fields = { path };
  try {
    const absolute = session ? resolvePath(session.workspace, path) : path;
    return absolute ? { target: absolute, files: [absolute], fields } : { target: '', fields };
  } catch {
    return { target: String(path ?? ''), fields };
  }
}

export function registerTools(
  server: McpServer,
  opts: { tools: ToolDef[]; sessions: SessionStore; logger: Logger; approvals: ApprovalCodec; activity?: { active: number; draining: boolean } },
): void {
  const { tools, sessions, logger, approvals } = opts;

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const activity = opts.activity;
        if (activity?.draining) return { isError: true, content: [{ type: 'text' as const, text: 'RUNTIME_DRAINING: retry only after restart' }] };
        if (activity) activity.active++;
        try { return await executeTool({ tool, args, ctx, sessions, logger, approvals }); }
        finally { if (activity) activity.active--; }
      },
    );
  }
}

/**
 * 一次工具调用的统一包装：观测卡片 + 安全确认事件 + history 审计 + 错误收敛。
 * 工具本身不写日志，也不处理「预期失败 → isError」的转换。
 */
async function executeTool(opts: {
  tool: ToolDef;
  args: Record<string, unknown>;
  ctx: ServerContext;
  sessions: SessionStore;
  logger: Logger;
  approvals: ApprovalCodec;
}): Promise<CallToolResult | InputRequiredResult> {
  const { tool, args, ctx, sessions, logger, approvals } = opts;
  const id = (callSequence += 1);
  const startedAt = Date.now();
  const managedShell = tool.name === 'shell' && (args['operationId'] !== undefined || args['action'] !== undefined);

  let info: ToolCallInfo = { target: '' };
  let sessionWorkspace: string | undefined;
  let observedSessionId = typeof args['sessionId'] === 'string' ? args['sessionId'] : undefined;
  let declined = false;
  const fields = (): Record<string, unknown> => ({
    ...auditFields(args),
    ...(observedSessionId ? { session: observedSessionId } : {}),
    ...(info.fields ?? {}),
  });

  const observer: ToolObserver = {
    operation(phase, value) {
      if (phase === 'call') {
        logger.tool({ runtimeId, id, tool: tool.name, phase, target: info.target, workspace: sessionWorkspace, fields: fields() });
        return;
      }
      if (!value) return;
      const metrics = { operationId: value.operationId, stdoutBytes: value.stdoutBytes,
        stderrBytes: value.stderrBytes, lastOutputAt: value.lastOutputAt, status: value.status };
      const error = observationError(value);
      logger.tool({ runtimeId, id, tool: tool.name,
        phase: phase === 'running' || phase === 'reused' ? phase : error ? 'fail' : 'done',
        ms: value.durationMs, target: info.target, workspace: sessionWorkspace,
        ...(error ? { error } : {}),
        fields: { ...(phase === 'finished' ? fields() : auditFields(args)), ...metrics,
          ...(phase === 'finished' ? summarizeResult(value) : {}) },
      });
      if (phase === 'finished') return recordHistory({ sessions, logger, tool, args, info, ok: !error,
        ...(error ? { error } : {}), summary: `${value.status} · operation ${value.operationId}` });
    },
    approval(event) {
      if (event.phase === 'declined') declined = true;
      // required 是用户做决定的那一刻：给完整卡片；approved / declined 只留一行审计
      logger.tool({
        runtimeId, id,
        tool: tool.name,
        phase: event.phase,
        riskLevel: event.risk,
        riskLabel: event.riskLabel,
        target: info.target,
        workspace: sessionWorkspace,
        ...(event.note ? { note: event.note } : {}),
        fields: { ...fields(), ...(event.phase === 'required' ? { ...(event.fields ?? {}), risk: event.riskLabel } : {}) },
      });
    },
  };

  try {
    const session = tool.requiresSession ? await sessions.load(String(args['sessionId'] ?? '')) : undefined;
    sessionWorkspace = session?.workspace;
    info = tool.describeCall?.(args, session) ?? { target: '' };

    if (!managedShell) logger.tool({ runtimeId, id, tool: tool.name, phase: 'call', target: info.target, workspace: sessionWorkspace, fields: fields() });

    const token = args['approvalToken'];
    const decision = args['approvalDecision'];
    if ((token === undefined) !== (decision === undefined)) {
      throw new ToolError('approvalToken and approvalDecision must be supplied together');
    }
    if (decision === 'cancel' && typeof token === 'string') {
      // Cancellation revokes the pending request, regardless of whether its
      // submitted arguments would still trigger the original risk gate.
      const state = await approvals.verify(token);
      if (state.sessionId !== session?.id || state.tool !== tool.name) {
        throw new ToolError('approvalToken 与当前调用不匹配，请重新发起审核');
      }
      await approvals.consume(token);
      observer.approval({ phase: 'declined', risk: state.risk, riskLabel: 'approval.cancel', note: '用户取消执行' });
      throw new ToolError('用户取消执行');
    }

    const result = await tool.handler(args, ctx, session, observer);

    // session create / resume / get 的返回里带规范化后的 workspace，补进观测记录供 logs -w 过滤
    sessionWorkspace ??= resultWorkspace(result);
    if (tool.name === 'session' && result && typeof result === 'object' && 'sessionId' in result && typeof result.sessionId === 'string') {
      observedSessionId = result.sessionId;
    }


    if (isApprovalRequiredResult(result)) {
      // 等待用户在审核卡片中做决定：还没有任何副作用，不写 history
      return toCallToolResult(result);
    }

    if (isInputRequiredResult(result)) {
      logger.tool({ runtimeId, id, tool: tool.name, phase: 'required', target: info.target, workspace: sessionWorkspace,
        fields: { ...fields(), status: 'waiting_input', result: 'downstream input required' } });
      return result;
    }

    if (managedShell) return toCallToolResult(result);

    const resultError = observationError(result);
    logger.tool({
      runtimeId, id,
      tool: tool.name,
      phase: resultError ? 'fail' : 'done',
      ...(resultError ? { error: resultError } : {}),
      ms: Date.now() - startedAt,
      target: info.target,
      workspace: sessionWorkspace,
      fields: { ...fields(), ...resultFields(tool, result) },
    });
    await recordHistory({
      sessions,
      logger,
      tool,
      args,
      info,
      ok: !resultError,
      ...(resultError ? { error: resultError } : {}),
      summary: historySummary(result, info),
    });

    return toCallToolResult(result);
  } catch (error) {
    const message = errorMessage(error);
    logger.tool({
      runtimeId, id,
      tool: tool.name,
      phase: 'fail',
      ms: Date.now() - startedAt,
      error: message,
      target: info.target,
      workspace: sessionWorkspace,
      fields: { ...fields(), ...(declined ? { status: 'cancelled' } : {}) },
    });
    if (!(error instanceof ToolError)) {
      logger.event('tool-error', {
        tool: tool.name,
        stack: error instanceof Error ? (error.stack ?? message) : String(error),
      });
    }
    if (!managedShell) await recordHistory({ sessions, logger, tool, args, info, ok: false, error: message });

    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

async function recordHistory(opts: {
  sessions: SessionStore;
  logger: Logger;
  tool: ToolDef;
  args: Record<string, unknown>;
  info: ToolCallInfo;
  ok: boolean;
  summary?: string | undefined;
  error?: string;
}): Promise<void> {
  if (!opts.tool.requiresSession) return;

  const sessionId = typeof opts.args['sessionId'] === 'string' ? opts.args['sessionId'] : undefined;
  if (!sessionId) return;

  const entry: HistoryEntry = {
    at: new Date().toISOString(),
    tool: opts.tool.name,
    target: opts.logger.redact(opts.info.target, 1024),
    ok: opts.ok,
    ...(opts.summary ? { summary: opts.logger.redact(opts.summary) } : {}),
    ...(typeof opts.args['action'] === 'string' ? { action: opts.args['action'] } : {}),
    ...(opts.error ? { error: opts.logger.redact(opts.error) } : {}),
  };

  try {
    await opts.sessions.appendHistory(sessionId, entry);
  } catch (error) {
    // history 只是审计，写失败不能影响工具结果
    opts.logger.event('history-write-failed', { session: sessionId, error: errorMessage(error) });
  }
}

function historySummary(result: unknown, info: ToolCallInfo): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const value = result as Record<string, unknown>;
  const parts: string[] = [];
  const files = info.files ?? [];

  if (files.length > 0) parts.push(`${files.length} paths`);
  if (typeof value['files'] === 'number') parts.push(`${value['files']} files`);
  if (typeof value['replacements'] === 'number') parts.push(`${value['replacements']} replacements`);
  if (typeof value['succeeded'] === 'number') parts.push(`${value['succeeded']} succeeded`);
  if (typeof value['failed'] === 'number') parts.push(`${value['failed']} failed`);

  if (parts.length === 0) return undefined;
  if (files.length > 0) {
    const shown = files.slice(0, 3);
    const remaining = files.length - shown.length;
    parts.push(`${shown.join(', ')}${remaining > 0 ? `, +${remaining} more` : ''}`);
  }
  return parts.join('; ');
}

export function toCallToolResult(result: unknown): CallToolResult | InputRequiredResult {
  if (isCallToolResult(result) || isInputRequiredResult(result)) return result;
  if (isApprovalRequiredResult(result)) {
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  }
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
}

/** 保留会话标识用于日志关联；不写入 goal / reason。 */
function auditFields(args: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};

  const session = args['sessionId'];
  if (typeof session === 'string' && session) fields['session'] = session;

  return fields;
}

function observationError(result: unknown): string | undefined {
  if (isCallToolResult(result) && result.isError) return '下游工具调用失败';
  if (typeof result === 'object' && result !== null) {
    const value = result as Record<string, unknown>;
    if (value['timedOut'] === true) return 'timed out';
    if (value['status'] === 'cancelled' || value['status'] === 'unknown') return String(value['status']);
    if (value['status'] === 'failed' && value['exitCode'] == null) return String(value['error'] ?? value['signal'] ?? 'failed');
    if (typeof value['exitCode'] === 'number' && value['exitCode'] !== 0) return `exit ${value['exitCode']}`;
  }
  return undefined;
}

function resultFields(tool: ToolDef, result: unknown): Record<string, unknown> {
  if (tool.name === 'report' && isCallToolResult(result)) {
    const text = result.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    return { stdout: text, result: 'progress reported' };
  }
  return summarizeResult(result);
}

function resultWorkspace(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const workspace = (result as Record<string, unknown>)['workspace'];
  return typeof workspace === 'string' ? workspace : undefined;
}

function summarizeResult(result: unknown): Record<string, unknown> {
  if (isCallToolResult(result)) {
    const types = result.content.map((block) => (block as { type?: string }).type ?? 'unknown');
    const count = result.content.length;
    return { result: `${count} block${count === 1 ? '' : 's'} · ${types.join(', ')}` };
  }

  if (typeof result === 'object' && result !== null) {
    const value = result as Record<string, unknown>;
    const stdout = typeof value['stdout'] === 'string' ? value['stdout'] : undefined;
    const stderr = typeof value['stderr'] === 'string' ? value['stderr'] : undefined;

    if (stdout !== undefined || stderr !== undefined || typeof value['exitCode'] === 'number') {
      const parts: string[] = [];
      if (typeof value['exitCode'] === 'number') parts.push(`exit ${value['exitCode']}`);
      if (value['timedOut'] === true) parts.push('timed out');
      if (typeof value['status'] === 'string' && !['succeeded', 'timed_out', 'failed'].includes(value['status'])) parts.push(value['status']);
      parts.push(`stderr ${stderr?.length ?? 0} chars`);
      if (value['stdoutTruncated'] === true) parts.push('stdout truncated');
      if (value['stderrTruncated'] === true) parts.push('stderr truncated');
      return {
        result: parts.join(' · '),
        ...(stdout ? { stdout } : {}),
        ...(stderr ? { stderr } : {}),
      };
    }

    if (typeof value['files'] === 'number' && typeof value['replacements'] === 'number') {
      return { result: `files ${value['files']} · replacements ${value['replacements']}` };
    }
    if (typeof value['succeeded'] === 'number' && typeof value['failed'] === 'number') {
      return { result: `${value['succeeded']} succeeded · ${value['failed']} failed` };
    }
    if (Array.isArray(value['skills'])) return { result: `${value['skills'].length} skills` };
    if (Array.isArray(value['servers'])) return { result: `${value['servers'].length} servers` };
    if (typeof value['returnedLines'] === 'number') {
      const total = typeof value['totalLines'] === 'number' ? `/${value['totalLines']}` : '';
      return { result: `${value['returnedLines']}${total} lines` };
    }
    if (typeof value['bytes'] === 'number') return { result: `${value['bytes']} bytes` };

    if (Array.isArray(value['sessions'])) return { result: `${value['sessions'].length} sessions` };
    return { result: 'completed' };
  }

  return { result: 'completed' };
}
