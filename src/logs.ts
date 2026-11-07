import { realpath } from 'node:fs/promises';
import { renderToolEntry, resolveColorMode } from './log.js';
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
  /** 可选的跟踪中止信号。 */
  signal?: AbortSignal;
}

/** `mcpx-lite logs`：读取结构化观测记录，按 workspace 过滤后重新着色输出。 */
export async function runLogsCommand(opts: LogsCommandOptions): Promise<void> {
  const out = opts.out ?? ((chunk: string) => void process.stdout.write(chunk));
  const colors = resolveColorMode(process.env, opts.isTty ?? process.stdout.isTTY === true);
  const workspace = opts.workspace === undefined ? undefined : await resolveWorkspaceFilter(opts.workspace);
  const startedCalls = new Set<number>();
  const render = (record: ObservationRecord): void => {
    const started = startedCalls.has(record.id);
    if (record.phase === 'call') startedCalls.add(record.id);
    out(`${renderToolEntry(record, { colors, compact: opts.follow, omitTitle: started }).join('\n')}\n`);
    if (record.phase === 'done' || record.phase === 'fail' || record.phase === 'required' || record.phase === 'declined') {
      startedCalls.delete(record.id);
    }
  };

  if (!opts.follow) {
    for (const record of await readObservationRecords(opts.home, { workspace })) render(record);
    return;
  }

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  if (opts.signal?.aborted) stop();
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  try {
    for await (const record of followObservationRecords(opts.home, { workspace, signal: controller.signal })) {
      render(record);
    }
  } finally {
    process.removeListener('SIGINT', stop);
    opts.signal?.removeEventListener('abort', stop);
  }
}

async function resolveWorkspaceFilter(workspace: string): Promise<string[]> {
  // 子串匹配：原文总是参与；路径存在时再补一条 realpath，覆盖 symlink 与尾斜杠
  const resolved = await realpath(workspace).catch(() => undefined);
  return resolved && resolved !== workspace ? [workspace, resolved] : [workspace];
}
