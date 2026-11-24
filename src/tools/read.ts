import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import * as z from 'zod/v4';
import { ToolError } from '../errors.js';
import { DEFAULT_PROMPTS } from '../prompts.js';
import { defineTool, describePath } from '../registry.js';
import { resolvePath } from '../session.js';

const MAX_CHARS = 100_000;
const SNIFF_BYTES = 8192;

export const readSchema = z.object({
  sessionId: z.string().min(1).describe('session id returned by session create'),
  path: z.string().min(1).describe('relative paths resolve against session.workspace; absolute paths are used as-is; .. is allowed'),
  offset: z.number().int().min(0).default(0).describe('starting line number (0-based), default 0'),
  limit: z.number().int().min(1).max(2000).default(200).describe('max lines to return, 1-2000, default 200'),
});

export const readTool = defineTool({
  name: 'read',
  title: 'Read（读文本文件）',
  description: DEFAULT_PROMPTS.tools.read,
  schema: readSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  requiresSession: true,
  describeCall: (args, session) => describePath(session, args.path),
  handler: async (args, _ctx, session) => {
    if (!session) throw new ToolError('read 需要有效 sessionId');

    const absolute = resolvePath(session.workspace, args.path);

    let info;
    try {
      info = await stat(absolute);
    } catch {
      throw new ToolError(`file does not exist: ${absolute}`);
    }
    if (!info.isFile()) throw new ToolError(`not a regular file: ${absolute}`);

    const workspace = {
      path: absolute,
      offset: args.offset,
      limit: args.limit,
      returnedLines: 0,
      totalLines: 0,
      hasMore: false,
      truncated: false,
      fileText: '',
    };

    if (info.size === 0) return workspace;

    await assertTextFile(absolute, info.size);

    const lines: string[] = [];
    let totalLines = 0;
    let chars = 0;
    let truncated = false;

    const input = createReadStream(absolute, { encoding: 'utf8' });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        totalLines += 1;
        if (totalLines - 1 < args.offset) continue;
        if (truncated || lines.length >= args.limit) continue;

        const separator = lines.length > 0 ? 1 : 0;
        const remaining = MAX_CHARS - chars - separator;
        if (line.length > remaining) {
          if (remaining > 0) {
            lines.push(line.slice(0, remaining));
            chars += separator + remaining;
          }
          truncated = true;
          continue;
        }

        lines.push(line);
        chars += separator + line.length;
      }
    } finally {
      reader.close();
      input.destroy();
    }

    return {
      ...workspace,
      returnedLines: lines.length,
      totalLines,
      hasMore: args.offset + lines.length < totalLines,
      truncated,
      fileText: lines.join('\n'),
    };
  },
});

async function assertTextFile(path: string, size: number): Promise<void> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(SNIFF_BYTES, size));
    await handle.read(buffer, 0, buffer.length, 0);
    if (buffer.includes(0)) throw new ToolError(`binary file (use fetch instead): ${path}`);
  } finally {
    await handle.close();
  }
}
