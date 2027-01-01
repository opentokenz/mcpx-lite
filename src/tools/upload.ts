import { stat } from 'node:fs/promises';
import * as z from 'zod/v4';
import {
  APPROVAL_INPUT_FIELDS,
  enforceWorkspaceBoundary,
  hashArgs,
  type ApprovalCodec,
} from '../approval.js';
import { ToolError } from '../errors.js';
import { realpathDeep } from '../paths.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, describePath, type ToolDef } from '../registry.js';
import { isPathWithin, resolvePath } from '../session.js';
import { MAX_UPLOAD_BYTES, type UploadStore } from '../uploads.js';

const UPLOAD_ACTIONS = ['begin', 'chunk', 'finish', 'abort'] as const;
const COMMON_FIELDS = ['sessionId', 'action', 'approvalToken', 'approvalDecision'] as const;

export const uploadSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  action: z.enum(UPLOAD_ACTIONS).describe('begin / chunk / finish / abort'),
  uploadId: z.string().min(1).optional().describe('id returned by begin; required for chunk / finish / abort'),
  path: z
    .string()
    .min(1)
    .optional()
    .describe('begin: relative paths resolve against session.workspace; absolute paths are used as-is; .. is allowed'),
  size: z
    .number()
    .int()
    .min(0)
    .max(MAX_UPLOAD_BYTES)
    .optional()
    .describe('begin: total decoded byte size of the complete file'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('chunk: decoded byte offset; must equal receivedBytes for new data'),
  chunkBase64: z
    .string()
    .optional()
    .describe('chunk: canonical standard base64 of 1..maxChunkBytes decoded bytes, no whitespace'),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional()
    .describe('finish: optional expected SHA-256 hex digest of the complete file'),
  ...APPROVAL_INPUT_FIELDS,
}).strict();

export function createUploadTool(deps: { approvals: ApprovalCodec; uploads: UploadStore }): ToolDef {
  const { approvals, uploads } = deps;

  return defineTool({
    name: 'upload',
    title: 'Upload（上传文件）',
    description: DEFAULT_PROMPTS.tools.upload,
    schema: uploadSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    requiresSession: true,
    describeCall: (args, session) => {
      if (args.action === 'begin' && typeof args.path === 'string') {
        const info = describePath(session, args.path);
        return {
          ...info,
          fields: {
            ...info.fields,
            action: 'begin',
            ...(typeof args.size === 'number' ? { bytes: args.size } : {}),
          },
        };
      }
      return {
        target: `${args.action}${args.uploadId ? ` ${args.uploadId}` : ''}`,
        fields: {
          action: args.action,
          ...(args.uploadId ? { uploadId: args.uploadId } : {}),
          ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        },
      };
    },
    handler: async (args, _ctx, session, observe) => {
      if (!session) throw new ToolError('upload 需要有效 sessionId');

      switch (args.action) {
        case 'begin': {
          rejectExtraFields(args, [...COMMON_FIELDS, 'path', 'size'], 'begin');
          if (args.path === undefined) throw new ToolError('upload begin requires path');
          if (args.size === undefined) throw new ToolError('upload begin requires size');
          const size = args.size;
          if (!Number.isInteger(size) || size < 0 || size > MAX_UPLOAD_BYTES) {
            throw new ToolError(`size must be an integer between 0 and ${MAX_UPLOAD_BYTES} bytes`);
          }

          const absolute = resolvePath(session.workspace, args.path);
          await assertNotDirectory(absolute);
          const target = await realpathDeep(absolute);
          await uploads.assertCanBegin(size);

          if (target === null || !isPathWithin(session.workspace, target)) {
            const approval = await enforceWorkspaceBoundary({
              codec: approvals,
              sessionId: session.id,
              tool: 'upload',
              argsHash: hashArgs([args.path, size]),
              ...(args.approvalToken ? { approvalToken: args.approvalToken } : {}),
              ...(args.approvalDecision ? { approvalDecision: args.approvalDecision } : {}),
              action: '上传',
              path: absolute,
              target,
              workspace: session.workspace,
              fields: { bytes: size },
              observer: observe,
            });
            if (approval) return approval;
          }

          return uploads.begin({
            sessionId: session.id,
            absolutePath: absolute,
            resolvedTarget: target,
            size,
          });
        }

        case 'chunk': {
          rejectExtraFields(args, [...COMMON_FIELDS, 'uploadId', 'offset', 'chunkBase64'], 'chunk');
          if (args.uploadId === undefined) throw new ToolError('upload chunk requires uploadId');
          if (args.offset === undefined) throw new ToolError('upload chunk requires offset');
          if (args.chunkBase64 === undefined) throw new ToolError('upload chunk requires chunkBase64');
          return uploads.chunk({
            sessionId: session.id,
            uploadId: args.uploadId,
            offset: args.offset,
            chunkBase64: args.chunkBase64,
          });
        }

        case 'finish': {
          rejectExtraFields(args, [...COMMON_FIELDS, 'uploadId', 'sha256'], 'finish');
          if (args.uploadId === undefined) throw new ToolError('upload finish requires uploadId');
          return uploads.finish({
            sessionId: session.id,
            uploadId: args.uploadId,
            ...(args.sha256 ? { sha256: args.sha256 } : {}),
          });
        }

        case 'abort': {
          rejectExtraFields(args, [...COMMON_FIELDS, 'uploadId'], 'abort');
          if (args.uploadId === undefined) throw new ToolError('upload abort requires uploadId');
          return uploads.abort({ sessionId: session.id, uploadId: args.uploadId });
        }

        default:
          throw new ToolError(`unsupported action: ${String(args.action)}`);
      }
    },
  });
}

function rejectExtraFields(args: Record<string, unknown>, allowed: readonly string[], action: string): void {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new ToolError(`upload ${action} does not accept: ${extra.join(', ')}`);
}

async function assertNotDirectory(path: string): Promise<void> {
  try {
    const info = await stat(path);
    if (info.isDirectory()) throw new ToolError(`not a regular file (directory): ${path}`);
  } catch (error) {
    if (error instanceof ToolError) throw error;
  }
}
