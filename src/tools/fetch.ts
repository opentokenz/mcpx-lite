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
import { defineTool, describePath, withGoalReason } from '../registry.js';
import { isPathWithin, resolvePath } from '../session.js';

export const fetchSchema = withGoalReason({
  sessionId: z.string().min(1).describe('session create 返回的会话 id'),
  path: z.string().min(1).describe('相对路径基于 session.workspace 解析；绝对路径直接使用；允许 ..'),
  ...APPROVAL_INPUT_FIELDS,
}).strict();

export const FETCH_DESCRIPTION = `把真实机器上的指定文件交给 MCP 调用方（原始字节，不经过模型上下文）。

交付方式只有一种：把文件内容内联在返回结果里（embedded resource 的 blob + 一段 JSON 摘要）。
没有下载链接，也没有大小上限；大文件会显著增大响应体和进程内存占用，调用前请自行确认目标大小。

用途：需要拿到真实文件本身时——构建产物（zip / tar / apk）、PDF、图片、Excel / Word、音频、
二进制数据、体量太大不适合读进上下文的日志或数据文件。
要"看内容"请用 read（文本）；read 拒绝的二进制文件应该用 fetch。

参数：
- sessionId：必填
- path：相对路径基于 session.workspace 解析；绝对路径直接使用；允许 ..
- approvalToken / approvalDecision：workspace 外文件确认后回传，其他情况不需要
- goal / reason：可选审计字段；提供时写入 session history

返回：
- embedded resource（base64）+ 文件摘要（name / mimeType / size / path / encoding / sha256）

workspace 边界门禁（服务端强制执行）：
- workspace 内真实目标直接获取。
- workspace 外真实目标先返回 approval_required；确认前不读取内容。
- 用户确认后用原 path 携带 approvalToken + approvalDecision=approve 重试。

示例：
{ "sessionId": "ses_ab12cd34ef56", "path": "dist/report.pdf" }
{ "sessionId": "ses_ab12cd34ef56", "path": "dist/plan.xlsx" }`;

export function createFetchTool(deps: { approvals: ApprovalCodec }) {
  const { approvals } = deps;

  return defineTool({
    name: 'fetch',
    title: 'Fetch（获取文件）',
    description: FETCH_DESCRIPTION,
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
