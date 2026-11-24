import * as z from 'zod/v4';
import {
  APPROVAL_INPUT_FIELDS,
  enforceApproval,
  hashArgs,
  type ApprovalCodec,
} from '../approval.js';
import { ToolError } from '../errors.js';
import { analyzePowerShellCommand } from '../powershell-risk.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';
import { analyzeShellCommand, summarizeRisk } from '../risk.js';
import { ShellJobs, waitJob, type JobResult } from './shell-jobs.js';
import { resolvePath, resolveWorkspace } from '../session.js';

export const shellSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  action: z.enum(['run', 'status', 'wait', 'output', 'cancel']).optional().describe('run starts or reuses a managed operation; status/wait/output/cancel require its original operationId'),
  operationId: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/).optional().describe('generate and remember before run; required for explicit run and recovery; retry the same intended operation with this exact ID'),
  command: z.string().min(1).optional().describe('shell command for run; default cwd is session.workspace'),
  cwd: z.string().min(1).optional().describe('existing working directory for run; relative to workspace or absolute; does not change session.workspace'),
  waitMs: z.number().int().min(0).max(10000).optional().describe('client wait budget for managed run/wait, default 5000ms'),
  offset: z.number().int().min(0).default(0).describe('output only: zero-based character offset in the retained snapshot'),
  limit: z.number().int().min(1).max(20000).default(10000).describe('output only: maximum characters in the page'),
  stream: z.enum(['stdout', 'stderr']).default('stdout').describe('output only: retained stream to read'),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(600_000)
    .default(120_000)
    .describe('execution deadline in milliseconds (default 120000); independent of waitMs; attempts process-tree termination on timeout'),
  ...APPROVAL_INPUT_FIELDS,
});

export function createShellTool(approvals: ApprovalCodec, jobs: ShellJobs): ToolDef {
  return defineTool({
    name: 'shell',
    title: 'Shell（真实 shell）',
    description: DEFAULT_PROMPTS.tools.shell,
    schema: shellSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    requiresSession: true,
    describeCall: (args) => ({ target: args.command ? firstLine(args.command) : `${args.action} ${args.operationId}`,
      fields: { ...(args.command ? { command: args.command } : {}), ...(args.operationId ? { operationId: args.operationId } : {}) } }),
    handler: async (args, _ctx, session, observe) => {
      if (!session) throw new ToolError('shell 需要有效 sessionId');

      const action = args.action ?? 'run';
      if (action !== 'run') {
        if (!args.operationId) throw new ToolError('operationId required');
        if (args.command !== undefined || args.approvalToken !== undefined || args.approvalDecision !== undefined) throw new ToolError('Recovery actions do not accept command or approval arguments');
        const job = jobs.lookup(session.id, args.operationId);
        if (!job) return { operationId: args.operationId, status: 'unknown', code: 'OPERATION_NOT_FOUND',
          retryable: false, nextAction: 'inspect_side_effects' };
        if (action === 'cancel' && 'completion' in job) job.cancel();
        const value = await waitJob(job, action === 'wait' || action === 'cancel' ? args.waitMs ?? 5000 : 0);
        const { stdout, stderr, ...metadata } = value;
        if (action === 'output') {
          const text = args.stream === 'stdout' ? stdout : stderr;
          const outputText = text.slice(args.offset, args.offset + args.limit);
          return { ...metadata, stream: args.stream, outputText, offset: args.offset,
            nextOffset: args.offset + outputText.length, hasMore: args.offset + outputText.length < text.length,
            retainedChars: text.length };
        }
        return action === 'status' || value.status === 'running' ? metadata : value;
      }
      if (!args.command) throw new ToolError('command required for run');
      if ((args.action || args.waitMs !== undefined) && !args.operationId) throw new ToolError('operationId required for managed run');
      const cwd = args.cwd ? await resolveWorkspace(resolvePath(session.workspace, args.cwd)) : session.workspace;
      const fingerprint = hashArgs([args.command, cwd, args.timeout, args.operationId]);
      if (args.operationId) {
        const previous = jobs.lookup(session.id, args.operationId, fingerprint);
        if (previous) {
          const value = await waitJob(previous, args.waitMs ?? 5000);
          observe.operation?.('reused', value);
          return managedResult(value);
        }
      }

      const analysis =
        process.platform === 'win32'
          ? await analyzePowerShellCommand(args.command)
          : analyzeShellCommand(args.command);
      if (analysis.risk === 'dangerous') {
        const { kind, reason } = summarizeRisk(analysis);
        const triggered = analysis.findings.filter((finding) => finding.risk !== 'safe');
        const approval = await enforceApproval({
          codec: approvals,
          sessionId: session.id,
          tool: 'shell',
          argsHash: fingerprint,
          ...(args.approvalToken ? { approvalToken: args.approvalToken } : {}),
          ...(args.approvalDecision ? { approvalDecision: args.approvalDecision } : {}),
          prompt: {
            risk: analysis.risk,
            riskLabel: `${kind} · ${reason}`,
            summary: firstLine(args.command),
            message: approvalMessage(args.command, triggered),
            fields: { command: args.command },
          },
          observer: observe,
        });
        if (approval) return args.operationId ? { ...approval, operationId: args.operationId, status: 'waiting_approval' } : approval;
      }

      let admitted = false;
      const job = jobs.start({
        sessionId: session.id, operationId: args.operationId, fingerprint,
        command: args.command, cwd, timeout: args.timeout,
        started: () => { admitted = true; if (args.operationId) observe.operation?.('call'); },
        progress: value => observe.operation?.('running', value),
        finished: value => { if (args.operationId) return observe.operation?.('finished', value); },
      });
      // Old clients that cannot supply a recovery key keep the synchronous
      // contract. Explicit managed runs always release the HTTP request quickly.
      const value = await waitJob(job, args.operationId ? args.waitMs ?? 5000 : args.timeout + 6000);
      if (!admitted && args.operationId) observe.operation?.('reused', value);
      return args.operationId ? managedResult(value) : value;
    },
  });
}

/** 确认文案：把触发风险的子命令与原因逐条列出，附上完整命令。 */
function approvalMessage(command: string, triggered: ReturnType<typeof analyzeShellCommand>['findings']): string {
  const details = triggered.map((finding) => `- ${finding.command}（${finding.kind}：${finding.reason}）`);
  return [
    '这条命令包含需要确认的操作，确认后会在真实机器上执行（没有沙箱、没有回滚）：',
    '',
    ...details,
    '',
    '完整命令：',
    command,
  ].join('\n');
}

function firstLine(command: string): string {
  const line = command.split('\n')[0]?.trim() ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function managedResult(value: JobResult) {
  if (value.status !== 'running') return value;
  const { stdout: _stdout, stderr: _stderr, ...metadata } = value;
  return metadata;
}
