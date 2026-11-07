import * as z from 'zod/v4';
import { APPROVAL_INPUT_FIELDS, enforceApproval, hashArgs, type ApprovalCodec } from '../approval.js';
import { commitPreparedEdits, prepareBatchEdits } from '../edit-batch.js';
import { ToolError } from '../errors.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';
import { isPathWithin, resolvePath } from '../session.js';

const replacementSchema = z.object({
  oldText: z.string().min(1).describe('要被替换的原文；每一步必须恰好匹配一次'),
  newText: z.string().describe('替换后的内容；空串表示删除'),
});

const fileEditSchema = z.object({
  path: z.string().min(1).describe('相对路径基于 session.workspace 解析；绝对路径直接使用；允许 ..'),
  replacements: z.array(replacementSchema).min(1).describe('按数组顺序应用的精确字面量替换'),
});

export const editSchema = z.object({
  sessionId: z.string().min(1).describe('session create 返回的会话 id'),
  edits: z.array(fileEditSchema).min(1).max(100).describe('要作为一个批次执行的文件编辑'),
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
