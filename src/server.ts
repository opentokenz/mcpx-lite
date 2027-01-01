import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { ApprovalCodec } from './approval.js';
import type { AuthState } from './auth.js';
import type { Logger } from './log.js';
import type { McpConnection } from './mcp-client.js';
import type { McpManager } from './mcp-manager.js';
import type { McpTrustStore } from './mcp-trust.js';
import { applyToolPrompts, createInstructions, type PromptConfig } from './prompts.js';
import { registerTools, type ToolDef } from './registry.js';
import type { SessionStore } from './session.js';
import type { SkillIndex } from './skills.js';
import type { TrashBackend } from './trash.js';
import { createMcpTool } from './tools/mcp-tool.js';
import { createSessionTool } from './tools/session.js';
import { createSkillsTool } from './tools/skills.js';
import type { ShellJobs } from './tools/shell-jobs.js';
import { createShellTool } from './tools/shell.js';
import { createFetchTool } from './tools/fetch.js';
import { createEditTool } from './tools/edit.js';
import { readTool } from './tools/read.js';
import { createWriteTool } from './tools/write.js';
import { createTrashTool } from './tools/trash.js';
import { createUploadTool } from './tools/upload.js';
import type { UploadStore } from './uploads.js';
import { createReportTool } from './tools/report.js';

const SERVER_INFO = { name: 'mcpx-lite', version: '0.1.0' };

export interface Deps {
  sessions: SessionStore;
  skills: SkillIndex;
  /** /mcp 的 Bearer 鉴权；未配置 token 时不校验 */
  auth: AuthState;
  logger: Logger;
  /** 进程级一次性 approval token 存储；所有按请求创建的 server 实例共享 */
  approvals: ApprovalCodec;
  shellJobs: ShellJobs;
  uploads: UploadStore;
  activity?: { active: number; draining: boolean };
  mcpManager: McpManager<McpConnection>;
  mcpTrust: McpTrustStore;
  mcpGlobalPath: string;
  trashBackend: TrashBackend;
  /** 网关提示词与工具描述；默认来自 prompts.json */
  prompts: PromptConfig;
  config: { host: string; port: number; approvalsEnabled: boolean };
}

/** MCP 工具装配点；工具模块只依赖自己需要的协作者。 */
export function createTools(deps: Deps): ToolDef[] {
  return applyToolPrompts(
    [
      createSessionTool(deps),
      createReportTool(),
      createSkillsTool(deps),
      createMcpTool({
        manager: deps.mcpManager,
        trust: deps.mcpTrust,
        approvals: deps.approvals,
        globalPath: deps.mcpGlobalPath,
      }),
      readTool,
      createWriteTool(deps.approvals),
      createTrashTool(deps.approvals, deps.trashBackend),
      createEditTool(deps.approvals),
      createShellTool(deps.approvals, deps.shellJobs),
      createFetchTool({ approvals: deps.approvals }),
      createUploadTool({ approvals: deps.approvals, uploads: deps.uploads }),
    ],
    deps.prompts,
  );
}

export function buildServer(deps: Deps): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions: createInstructions(deps.prompts, deps.config.approvalsEnabled),
  });
  registerTools(server, { tools: createTools(deps), sessions: deps.sessions, logger: deps.logger, approvals: deps.approvals, activity: deps.activity });
  return server;
}

/** Streamable HTTP 入口：每个请求构建一个实例，服务端不持有连接状态。 */
export function buildHandler(deps: Deps) {
  return createMcpHandler(() => buildServer(deps));
}
