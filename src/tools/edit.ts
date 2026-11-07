import * as z from 'zod/v4';
import { APPROVAL_INPUT_FIELDS, enforceApproval, hashArgs, type ApprovalCodec } from '../approval.js';
import { commitPreparedEdits, prepareBatchEdits } from '../edit-batch.js';
import { ToolError } from '../errors.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';
import { isPathWithin, resolvePath } from '../session.js';

const replacementSchema = z.object({
  oldText: z.string().min(1).describe('literal text to replace; must match exactly once at apply time'),
  newText: z.string().describe('replacement text; empty string deletes the matched text'),
});

const fileEditSchema = z.object({
  path: z.string().min(1).describe('relative paths resolve against session.workspace; absolute paths are used as-is; .. is allowed'),
  replacements: z.array(replacementSchema).min(1).describe('ordered exact literal replacements'),
});

export const editSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  edits: z.array(fileEditSchema).min(1).max(100).describe('file edits applied together as one batch'),
  ...APPROVAL_INPUT_FIELDS,
});

export function createEditTool(approvals: ApprovalCodec): ToolDef {
  return defineTool({
    name: 'edit',
    title: 'Edit（批量精确替换）',
    description: DEFAULT_PROMPTS.tools.edit,
    schema: editSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    requiresSession: true,
    describeCall: (args, session) => ({
      target: `${args.edits.length} files`,
      files: session ? args.edits.map((edit) => resolvePath(session.workspace, edit.path)) : [],
      fields: { paths: args.edits.map((edit) => edit.path) },
    }),
    handler: async (args, _ctx, session, observe) => {
      if (!session) throw new ToolError('edit 需要有效 sessionId');

      const prepared = await prepareBatchEdits(session.workspace, args.edits);

      const outsideTargets = prepared.filter((file) => !isPathWithin(session.workspace, file.target));
      if (outsideTargets.length > 0) {
        const contextHash = hashArgs(prepared.map((file) => [file.target, file.originalHash]));
        const approval = await enforceApproval({
          codec: approvals,
          sessionId: session.id,
          tool: 'edit',
          argsHash: hashArgs(args.edits),
          contextHash,
          contextMismatchMessage: `concurrent_modification: target changed while awaiting approval`,
          ...(args.approvalToken ? { approvalToken: args.approvalToken } : {}),
          ...(args.approvalDecision ? { approvalDecision: args.approvalDecision } : {}),
          observer: observe,
          prompt: {
            risk: 'dangerous',
            riskLabel: 'edit.outside-workspace · 批次包含 session.workspace 外真实目标',
            summary: `批量编辑 ${prepared.length} 个文件`,
            message: [
              '这个批量编辑包含 session.workspace 之外的真实目标：',
              '',
              ...outsideTargets.map((file) => `- ${file.target}`),
              '',
              `workspace：${session.workspace}`,
            ].join('\n'),
            fields: { paths: outsideTargets.map((file) => file.target) },
          },
        });
        if (approval) return approval;
      }

      await commitPreparedEdits(prepared);
      return {
        files: prepared.length,
        replacements: prepared.reduce((total, file) => total + file.replacements, 0),
      };
    },
  });
}
