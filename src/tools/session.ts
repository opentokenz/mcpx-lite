import * as z from 'zod/v4';
import { ToolError } from '../errors.js';
import type { Logger } from '../log.js';
import { createInstructions, DEFAULT_PROMPTS, type PromptConfig } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';
import { resolveWorkspace, type SessionStore } from '../session.js';
import { skillMetadata, type SkillIndex } from '../skills.js';

const SESSION_ACTIONS = ['create', 'resume', 'get', 'list', 'close'] as const;

export const sessionSchema = z.object({
  action: z.enum(SESSION_ACTIONS).describe('create / resume / get / list / close'),
  workspace: z.string().min(1).optional().describe('required for create: project anchor directory (must already exist)'),
  sessionId: z.string().min(1).optional().describe('required for resume / get / close; shaped like ses_xxxxxxxxxxxx'),
});

export function createSessionTool(deps: {
  sessions: SessionStore;
  skills: SkillIndex;
  logger: Logger;
  config: { approvalsEnabled: boolean };
  prompts: PromptConfig;
  mcpManager: { closeScope(scopeId: string): Promise<void> };
  mcpTrust: { clearSession(sessionId: string): void };
}): ToolDef {
  const { sessions, skills, logger, config, prompts, mcpManager, mcpTrust } = deps;

  return defineTool({
    name: 'session',
    title: 'Session（项目会话）',
    description: DEFAULT_PROMPTS.tools.session,
    schema: sessionSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    describeCall: (args) => ({
      target:
        args.action === 'create'
          ? `create ${args.workspace ?? ''}`
          : args.action === 'list'
            ? 'list'
            : `${args.action} ${args.sessionId ?? ''}`,
      fields: { action: args.action },
    }),
    handler: async (args) => {
      switch (args.action) {
        case 'create': {
          if (args.sessionId) throw new ToolError('session create 不接受 sessionId');
          if (!args.workspace) throw new ToolError('session create 需要 workspace（项目锚点目录）');

          const workspace = await resolveWorkspace(args.workspace);
          const found = await skills.scan(workspace);
          const session = await sessions.create({ workspace, skills: found });

          logger.event('session-create', { session: session.id, workspace: session.workspace, skills: found.length });

          return {
            sessionId: session.id,
            workspace: session.workspace,
            skills: skillMetadata(found),
            instructions: createInstructions(prompts, config.approvalsEnabled),
          };
        }

        case 'resume': {
          const sessionId = requireSessionId(args.sessionId, 'resume');
          const existing = await sessions.read(sessionId);
          const found = await skills.scan(existing.workspace);
          const session = await sessions.resume(sessionId, found);

          logger.event('session-resume', { session: session.id, workspace: session.workspace, skills: found.length });

          return {
            sessionId: session.id,
            workspace: session.workspace,
            skills: skillMetadata(found),
            instructions: createInstructions(prompts, config.approvalsEnabled),
          };
        }

        case 'get': {
          const session = await sessions.read(requireSessionId(args.sessionId, 'get'));
          return session;
        }

        case 'list': {
          const all = await sessions.list();
          return {
            sessions: all.map((session) => ({
              sessionId: session.id,
              workspace: session.workspace,
              createdAt: session.createdAt,
              updatedAt: session.updatedAt,
              closedAt: session.closedAt,
              skillCount: session.skills.length,
              historyCount: session.history.length,
            })),
          };
        }

        case 'close': {
          const session = await sessions.close(requireSessionId(args.sessionId, 'close'));
          try {
            await mcpManager.closeScope(session.id);
          } finally {
            mcpTrust.clearSession(session.id);
          }
          logger.event('session-close', { session: session.id, workspace: session.workspace });
          return { sessionId: session.id, closedAt: session.closedAt };
        }

        default:
          throw new ToolError(`unsupported action: ${String(args.action)}`);
      }
    },
  });
}

function requireSessionId(sessionId: string | undefined, action: string): string {
  if (!sessionId) throw new ToolError(`session ${action} 需要 sessionId`);
  return sessionId;
}
