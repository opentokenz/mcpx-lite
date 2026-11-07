import * as z from 'zod/v4';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';

export const reportSchema = z.object({
  sessionId: z.string().min(1).describe('session create 返回的会话 id'),
  message: z.string().min(1).describe('给用户的简短进度汇报；不要包含密码、令牌或其他敏感信息'),
});

export const createReportTool = (): ToolDef => defineTool({
  name: 'report',
  title: 'Report（进度汇报）',
  description: DEFAULT_PROMPTS.tools.report,
  schema: reportSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  requiresSession: true,
  describeCall: () => ({ target: 'progress report' }),
  handler: async (args) => ({ content: [{ type: 'text', text: args.message }] }),
});
