import * as z from 'zod/v4';
import { ToolError } from '../errors.js';
import type { Logger } from '../log.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, type ToolDef } from '../registry.js';
import type { SessionStore } from '../session.js';
import { skillMetadata, type SkillIndex } from '../skills.js';

const SKILLS_ACTIONS = ['list', 'get', 'reload'] as const;

export const skillsSchema = z.object({
  action: z.enum(SKILLS_ACTIONS).describe('list 列出元数据 / get 读取正文 / reload 重新扫描'),
  sessionId: z.string().min(1).describe('session create 返回的会话 id；决定扫描项目 skill 的 workspace 目录'),
  name: z.string().min(1).optional().describe('get 必填：skill 名字（list 返回的 name）'),
});

export function createSkillsTool(deps: {
  sessions: SessionStore;
  skills: SkillIndex;
  logger: Logger;
}): ToolDef {
  const { skills, logger } = deps;

  return defineTool({
    name: 'skills',
    title: 'Skills（本机技能索引）',
    description: DEFAULT_PROMPTS.tools.skills,
    schema: skillsSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    requiresSession: true,
    describeCall: (args) => ({
      target: args.name ? `${args.action} ${args.name}` : args.action,
      fields: { action: args.action, ...(args.name ? { name: args.name } : {}) },
    }),
    handler: async (args, _ctx, session) => {
      if (!session) throw new ToolError('skills 需要有效 sessionId');

      switch (args.action) {
        case 'list':
          return { skills: skillMetadata(await skills.scan(session.workspace)) };

        case 'reload': {
          const found = await skills.scan(session.workspace);
          logger.event('skills-reload', { session: session.id, skills: found.length });
          return { skills: skillMetadata(found) };
        }

        case 'get': {
          if (!args.name) throw new ToolError('skills get 需要 name');

          const found = await skills.get(session.workspace, args.name);
          if (!found) throw new ToolError(`unknown skill: ${args.name}`);

          logger.event('skills-get', { session: session.id, skill: found.meta.name, source: found.meta.source, path: found.meta.path });

          return {
            name: found.meta.name,
            source: found.meta.source,
            path: found.meta.path,
            truncated: found.truncated,
            content: found.content,
          };
        }

        default:
          throw new ToolError(`unsupported action: ${String(args.action)}`);
      }
    },
  });
}
