import { randomBytes } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import * as z from 'zod/v4';
import { ToolError } from './errors.js';
import { writeFileAtomic } from './paths.js';
import type { SkillMeta } from './skills.js';

const SESSION_ID_PATTERN = /^ses_[0-9a-f]{12}$/;
export const SESSIONS_SUBDIR = 'sessions';
const DEFAULT_HISTORY_LIMIT = 200;


const skillMetaSchema = z.object({
  name: z.string(),
  description: z.string(),
  source: z.enum(['global', 'project']),
  path: z.string(),
});

const historyEntrySchema = z.object({
  at: z.string(),
  tool: z.string(),
  action: z.string().optional(),
  goal: z.string().optional(),
  reason: z.string().optional(),
  target: z.string(),
  ok: z.boolean(),
  summary: z.string().optional(),
  error: z.string().optional(),
});

const sessionFileSchema = z.object({
  id: z.string(),
  workspace: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().nullable(),
  skills: z.array(skillMetaSchema),
  history: z.array(historyEntrySchema),
});

export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export type SessionFile = z.infer<typeof sessionFileSchema>;

function normalizeSessionFile(value: unknown): SessionFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('session file must be an object');
  }

  const record = value as Record<string, unknown>;
  const workspace = typeof record['workspace'] === 'string' ? record['workspace'] : record['base'];
  if (typeof workspace !== 'string') throw new Error('session file is missing workspace');

  const normalized: Record<string, unknown> = { ...record, workspace };
  delete normalized['base'];
  return sessionFileSchema.parse(normalized);
}

/**
 * 把工具收到的 path 解析成绝对路径：相对路径基于 `session.workspace`，绝对路径直接使用。
 * 不做任何「必须位于 workspace 内」的限制——workspace 是定位锚点，不是安全边界。
 */
export function resolvePath(workspace: string, path: string): string {
  if (typeof path !== 'string' || !path.trim()) throw new ToolError('path is required');
  return isAbsolute(path) ? normalize(path) : resolve(workspace, path);
}

/** 校验并规范化 session 的 workspace：必须存在、必须是目录，返回 realpath。 */
export async function resolveWorkspace(workspace: string): Promise<string> {
  if (typeof workspace !== 'string' || !workspace.trim()) throw new ToolError('workspace is required');

  const absolute = resolve(workspace);
  let info;
  try {
    info = await stat(absolute);
  } catch {
    throw new ToolError(`workspace does not exist: ${absolute}`);
  }
  if (!info.isDirectory()) throw new ToolError(`workspace is not a directory: ${absolute}`);

  return realpath(absolute);
}

/** 目标是否是 parent 的严格后代路径；用 relative 判断，避免字符串前缀误判。 */
export function isPathWithin(parent: string, target: string): boolean {
  const rel = relative(parent, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Session 持久化：一个 session 一个 JSON 文件，写入用「临时文件 + rename」原子替换，
 * 并且同一 sessionId 的读改写串行化，避免并发工具调用互相覆盖 history。
 */
export class SessionStore {
  readonly home: string;
  readonly sessionsDir: string;
  private readonly historyLimit: number;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(opts: { home: string; now?: () => Date; historyLimit?: number }) {
    this.home = opts.home;
    this.sessionsDir = join(opts.home, SESSIONS_SUBDIR);
    this.historyLimit = opts.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.now = opts.now ?? (() => new Date());
  }

  filePath(id: string): string {
    return join(this.sessionsDir, `${id}.json`);
  }

  async create(opts: { workspace: string; skills?: SkillMeta[] }): Promise<SessionFile> {
    const workspace = await resolveWorkspace(opts.workspace);
    const timestamp = this.now().toISOString();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = `ses_${randomBytes(6).toString('hex')}`;
      if (await pathExists(this.filePath(id))) continue;

      const session: SessionFile = {
        id,
        workspace,
        createdAt: timestamp,
        updatedAt: timestamp,
        closedAt: null,
        skills: opts.skills ?? [],
        history: [],
      };
      await this.save(session);
      return session;
    }

    throw new ToolError('could not allocate a session id');
  }

  /** 原始读取：不关心 closedAt（`session get` / `close` / `resume` 用这个）。 */
  async read(id: string): Promise<SessionFile> {
    if (!SESSION_ID_PATTERN.test(id)) throw new ToolError(`invalid session id: ${id}`);

    let raw: string;
    try {
      raw = await readFile(this.filePath(id), 'utf8');
    } catch {
      throw new ToolError(`unknown session ${id}`);
    }

    try {
      return normalizeSessionFile(JSON.parse(raw));
    } catch {
      throw new ToolError(`session ${id} file is corrupt: ${this.filePath(id)}`);
    }
  }

  /** 正常工具调用前的载入：已关闭的 session 必须显式 resume 才能继续用。 */
  async load(id: string): Promise<SessionFile> {
    const session = await this.read(id);
    if (session.closedAt) throw new ToolError(`session ${id} is closed; call session resume first`);
    return session;
  }

  async resume(id: string, skills: SkillMeta[]): Promise<SessionFile> {
    return this.queue(id, async () => {
      const session = await this.read(id);
      return this.save({ ...session, skills, closedAt: null, updatedAt: this.timestamp() });
    });
  }

  async close(id: string): Promise<SessionFile> {
    return this.queue(id, async () => {
      const session = await this.read(id);
      return this.save({ ...session, closedAt: session.closedAt ?? this.timestamp(), updatedAt: this.timestamp() });
    });
  }

  async list(): Promise<SessionFile[]> {
    const files = await readdir(this.sessionsDir).catch(() => [] as string[]);
    const sessions: SessionFile[] = [];

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        sessions.push(await this.read(file.slice(0, -'.json'.length)));
      } catch {
        // 损坏或不合规的文件不参与列表；调用方仍可通过 session get 拿到具体错误
      }
    }

    return sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  async appendHistory(id: string, entry: HistoryEntry): Promise<SessionFile> {
    return this.queue(id, async () => {
      const session = await this.read(id);
      const history = [...session.history, entry].slice(-this.historyLimit);
      return this.save({ ...session, history, updatedAt: this.timestamp() });
    });
  }

  async save(session: SessionFile): Promise<SessionFile> {
    await writeFileAtomic(this.filePath(session.id), `${JSON.stringify(session, null, 2)}\n`, 0o600);
    return session;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private queue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    let chain: Promise<void>;
    const cleanup = () => {
      if (this.chains.get(id) === chain) this.chains.delete(id);
    };
    chain = next.then(cleanup, cleanup);
    this.chains.set(id, chain);
    return next;
  }
}
