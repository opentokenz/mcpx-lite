import * as z from 'zod/v4';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';

export const reportSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  message: z.string().min(1).max(1_000_000).describe('short progress note for the user, written in the language the user is using; never include passwords, tokens, or other secrets'),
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
