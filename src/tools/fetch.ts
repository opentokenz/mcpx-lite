import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import * as z from 'zod/v4';
import {
  APPROVAL_INPUT_FIELDS,
  enforceWorkspaceBoundary,
  hashArgs,
  type ApprovalCodec,
} from '../approval.js';
import { ToolError } from '../errors.js';
import { inspectFetchable, mimeTypeFor } from '../files.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, describePath } from '../registry.js';
import { isPathWithin, resolvePath } from '../session.js';

export const fetchSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  path: z.string().min(1).describe('relative paths resolve against session.workspace; absolute paths are used as-is; .. is allowed'),
  ...APPROVAL_INPUT_FIELDS,
}).strict();

export function createFetchTool(deps: { approvals: ApprovalCodec }) {
  const { approvals } = deps;

  return defineTool({
    name: 'fetch',
    title: 'Fetch（获取文件）',
    description: DEFAULT_PROMPTS.tools.fetch,
    schema: fetchSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    requiresSession: true,
    describeCall: (args, session) => describePath(session, args.path),
    handler: async (args, _ctx, session, observe) => {
      if (!session) throw new ToolError('fetch 需要有效 sessionId');

      const absolute = resolvePath(session.workspace, args.path);

      // 确认之前先做无副作用的前置检查，不让用户为一个不存在的文件确认
      await inspectFetchable(absolute);

      const target = await realpath(absolute);
      if (!isPathWithin(session.workspace, target)) {
        const approval = await enforceWorkspaceBoundary({
          codec: approvals,
          sessionId: session.id,
          tool: 'fetch',
          argsHash: hashArgs([args.path]),
          ...(args.approvalToken ? { approvalToken: args.approvalToken } : {}),
          ...(args.approvalDecision ? { approvalDecision: args.approvalDecision } : {}),
          action: '获取',
          path: absolute,
          target,
          workspace: session.workspace,
          observer: observe,
        });
        if (approval) return approval;
      }

      const bytes = await readFile(target);
      const mimeType = mimeTypeFor(target);

      return {
        content: [
          {
            type: 'resource',
            resource: { uri: `file://${target}`, mimeType, blob: bytes.toString('base64') },
          },
          {
            type: 'text',
            text: JSON.stringify(
              {
                name: basename(target),
                mimeType,
                size: bytes.byteLength,
                path: target,
                encoding: 'base64',
                sha256: createHash('sha256').update(bytes).digest('hex'),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  });
}
