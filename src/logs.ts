import { realpath } from 'node:fs/promises';
import { hasAuditInfo, renderToolEntry, resolveColorMode } from './log.js';
import { followObservationRecords, readObservationRecords, type ObservationRecord } from './observation.js';

export interface LogsCommandOptions {
  home: string;
  /** workspace 子串；输入部分路径即可过滤，路径存在时同时按 realpath 匹配 */
  workspace?: string;
  follow?: boolean;
  /** 测试注入；默认写 stdout */
  out?: (chunk: string) => void;
  /** 测试注入；默认取 stdout.isTTY */
  isTty?: boolean;
}

/** `mcpx-lite logs`：读取结构化观测记录，按 workspace 过滤后重新着色输出。 */
export async function runLogsCommand(opts: LogsCommandOptions): Promise<void> {
  const out = opts.out ?? ((chunk: string) => void process.stdout.write(chunk));
  const colors = resolveColorMode(process.env, opts.isTty ?? process.stdout.isTTY === true);
  const workspace = opts.workspace === undefined ? undefined : await resolveWorkspaceFilter(opts.workspace);
  let needsSeparator = false;

  const render = (record: ObservationRecord): void => {
    // 与终端一致：只有带 goal/reason 的卡片之间插空行
    if (needsSeparator && hasAuditInfo(record)) out('\n');
    out(`${renderToolEntry(record, { colors, showWorkspace: true }).join('\n')}\n`);
    needsSeparator = true;
  };

  if (!opts.follow) {
    for (const record of await readObservationRecords(opts.home, { workspace })) render(record);
    return;
  }

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  try {
    for await (const record of followObservationRecords(opts.home, { workspace, signal: controller.signal })) {
      render(record);
    }
  } finally {
    process.removeListener('SIGINT', stop);
  }
}

async function resolveWorkspaceFilter(workspace: string): Promise<string[]> {
  // 子串匹配：原文总是参与；路径存在时再补一条 realpath，覆盖 symlink 与尾斜杠
  const resolved = await realpath(workspace).catch(() => undefined);
  return resolved && resolved !== workspace ? [workspace, resolved] : [workspace];
}
