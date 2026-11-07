import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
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
import { buildShellLaunch, buildTreeKill } from './shell-runtime.js';

const MAX_OUTPUT_CHARS = 100_000;
const KILL_GRACE_MS = 5_000;

export const shellSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  command: z.string().min(1).describe('shell command to run; the default working directory is session.workspace'),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(600_000)
    .default(120_000)
    .describe('timeout in milliseconds, default 120000; on timeout the whole process tree is killed'),
  ...APPROVAL_INPUT_FIELDS,
});

export function createShellTool(approvals: ApprovalCodec): ToolDef {
  return defineTool({
    name: 'shell',
    title: 'Shell（真实 shell）',
    description: DEFAULT_PROMPTS.tools.shell,
    schema: shellSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    requiresSession: true,
    describeCall: (args) => ({ target: firstLine(args.command), fields: { command: args.command } }),
    handler: async (args, _ctx, session, observe) => {
      if (!session) throw new ToolError('shell 需要有效 sessionId');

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
          argsHash: hashArgs([args.command, args.timeout]),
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
        if (approval) return approval;
      }

      const startedAt = Date.now();
      const launch = buildShellLaunch(args.command);
      const child = spawn(launch.command, launch.args, {
        cwd: session.workspace,
        env: process.env,
        detached: launch.detached,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      const stdout = collector(MAX_OUTPUT_CHARS);
      const stderr = collector(MAX_OUTPUT_CHARS);
      child.stdout?.on('data', (chunk: string) => stdout.push(chunk));
      child.stderr?.on('data', (chunk: string) => stderr.push(chunk));

      let timedOut = false;
      const { code } = await waitForExit(child, args.timeout, () => {
        timedOut = true;
        killProcessTree(child);
      });

      return {
        stdout: stdout.text(),
        stderr: stderr.text(),
        exitCode: code,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdoutTruncated: stdout.truncated(),
        stderrTruncated: stderr.truncated(),
        cwd: session.workspace,
      };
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

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<{ code: number | null }> {
  return new Promise((resolve, reject) => {
    let graceTimer: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      onTimeout();
      // 极端情况下 SIGKILL 后仍未收到 close：不把工具调用挂死
      graceTimer = setTimeout(() => resolve({ code: null }), KILL_GRACE_MS);
    }, timeoutMs);

    child.once('error', (error) => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      reject(new ToolError(`could not start shell: ${error.message}`));
    });

    child.once('close', (code) => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve({ code });
    });
  });
}

function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) return;

  const strategy = buildTreeKill(child.pid);
  if ('command' in strategy) {
    const result = spawnSync(strategy.command, strategy.args, { stdio: 'ignore', windowsHide: true });
    if (result.error || result.status !== 0) child.kill('SIGKILL');
    return;
  }

  try {
    process.kill(strategy.processGroup, strategy.signal);
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // 进程已经退出
    }
  }
}

function collector(limit: number) {
  let text = '';
  let wasTruncated = false;

  return {
    push(chunk: string) {
      if (wasTruncated) return;

      if (text.length + chunk.length > limit) {
        text += chunk.slice(0, limit - text.length);
        wasTruncated = true;
        return;
      }

      text += chunk;
    },
    text: () => text,
    truncated: () => wasTruncated,
  };
}

function firstLine(command: string): string {
  const line = command.split('\n')[0]?.trim() ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}
