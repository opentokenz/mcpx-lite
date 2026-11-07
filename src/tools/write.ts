import { stat } from 'node:fs/promises';
import * as z from 'zod/v4';
import {
  APPROVAL_INPUT_FIELDS,
  enforceWorkspaceBoundary,
  hashArgs,
  type ApprovalCodec,
} from '../approval.js';
import { errorMessage, ToolError } from '../errors.js';
import { realpathDeep, writeFileAtomic } from '../paths.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, describePath, type ToolDef } from '../registry.js';
import { isPathWithin, resolvePath } from '../session.js';

export const writeSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  path: z.string().min(1).describe('relative paths resolve against session.workspace; absolute paths are used as-is; .. is allowed'),
  content: z.string().describe('complete file content to write (whole-file overwrite, not append)'),
  ...APPROVAL_INPUT_FIELDS,
});

export function createWriteTool(approvals: ApprovalCodec): ToolDef {
  return defineTool({
    name: 'write',
    title: 'Write（写文件）',
    description: DEFAULT_PROMPTS.tools.write,
    schema: writeSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    requiresSession: true,
    describeCall: (args, session) => {
      const info = describePath(session, args.path);
      return { ...info, fields: { ...info.fields, bytes: Buffer.byteLength(args.content, 'utf8') } };
    },
    handler: async (args, _ctx, session, observe) => {
      if (!session) throw new ToolError('write 需要有效 sessionId');

      const absolute = resolvePath(session.workspace, args.path);
      const existed = await exists(absolute);
      const bytes = Buffer.byteLength(args.content, 'utf8');

      // 目标可能尚不存在，用 realpathDeep 求「真实目标」；解析不出来就按 fail closed 处理
      const target = await realpathDeep(absolute);
      if (target === null || !isPathWithin(session.workspace, target)) {
        const approval = await enforceWorkspaceBoundary({
          codec: approvals,
          sessionId: session.id,
          tool: 'write',
          argsHash: hashArgs([args.path, args.content]),
          ...(args.approvalToken ? { approvalToken: args.approvalToken } : {}),
          ...(args.approvalDecision ? { approvalDecision: args.approvalDecision } : {}),
          action: '写入',
          path: absolute,
          target,
          workspace: session.workspace,
          fields: { bytes },
          observer: observe,
        });
        if (approval) return approval;
      }

      try {
        await writeFileAtomic(target ?? absolute, args.content);
      } catch (error) {
        throw new ToolError(`could not write ${absolute}: ${errorMessage(error)}`);
      }

      return { path: absolute, bytes, created: !existed };
    },
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (info.isDirectory()) throw new ToolError(`not a regular file (directory): ${path}`);
    return true;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    return false;
  }
}
