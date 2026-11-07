import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const AUTH_ENV = 'MCPX_LITE_AUTH_TOKEN';
export const AUTH_FILE = 'auth.json';

/** token 必须是可放进 HTTP header 的可见 ASCII，不含空白。 */
const TOKEN_PATTERN = /^[\x21-\x7E]{16,512}$/;

export type AuthSource = 'env' | 'file' | 'none';

export interface AuthState {
  token?: string;
  source: AuthSource;
}

export function generateToken(): string {
  return `mcp_${randomBytes(32).toString('base64url')}`;
}

function assertToken(value: unknown, origin: string): string {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    throw new Error(`${origin} must be 16-512 visible ASCII characters without spaces`);
  }
  return value;
}

/**
 * 读取鉴权配置：环境变量优先，其次 `~/.mcpx-lite/auth.json`。
 *
 * 文件存在但内容非法时直接抛错（fail closed），不静默降级为无鉴权——
 * 否则一次手误就会把本机文件能力暴露出去。
 */
export async function loadAuthToken(opts: { env: NodeJS.ProcessEnv; home: string }): Promise<AuthState> {
  const fromEnv = opts.env[AUTH_ENV]?.trim();
  if (fromEnv) return { token: assertToken(fromEnv, AUTH_ENV), source: 'env' };

  const path = join(opts.home, AUTH_FILE);
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { source: 'none' };
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Invalid auth file ${path}: expected JSON`, { cause: error });
  }
  if (typeof value !== 'object' || value === null || !('token' in value)) {
    throw new Error(`Invalid auth file ${path}: missing token`);
  }

  return {
    token: assertToken((value as { token: unknown }).token, `Invalid auth file ${path}: token`),
    source: 'file',
  };
}

/** 生成并持久化 token（0600）。先写临时文件再 rename，避免半截写入留下损坏的 auth.json。 */
export async function writeAuthToken(
  home: string,
  token = generateToken(),
): Promise<{ token: string; path: string }> {
  const path = join(home, AUTH_FILE);
  const tmp = `${path}.tmp`;
  await mkdir(home, { recursive: true });
  await writeFile(tmp, `${JSON.stringify({ token })}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  return { token, path };
}

/**
 * 校验 `Authorization: Bearer <token>`。
 *
 * 只接受 header 凭证（MCP 授权规范禁止把 token 放进 query string）；
 * 先做 SHA-256 再定长比较，避免长度差异和逐字节短路泄露信息。
 */
export function checkBearer(headerValue: string | undefined, token: string): boolean {
  if (!headerValue) return false;

  const parts = headerValue.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0]!.toLowerCase() !== 'bearer') return false;

  return timingSafeEqual(sha256(parts[1]!), sha256(token));
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
