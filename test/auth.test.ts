import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_ENV, AUTH_FILE, checkBearer, loadAuthToken } from '../src/auth.js';

const TOKEN = `mcp_${'a'.repeat(43)}`;

let home: string;

async function writeAuthFile(contents: string): Promise<string> {
  const path = join(home, AUTH_FILE);
  await writeFile(path, contents, { mode: 0o600 });
  return path;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'mcpx-lite-auth-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('loadAuthToken', () => {
  it('没有环境变量和文件时返回未配置', async () => {
    expect(await loadAuthToken({ env: {}, home })).toEqual({ source: 'none' });
  });

  it('环境变量优先于文件', async () => {
    await writeAuthFile(JSON.stringify({ token: `mcp_${'b'.repeat(43)}` }));

    expect(await loadAuthToken({ env: { [AUTH_ENV]: TOKEN }, home })).toEqual({
      token: TOKEN,
      source: 'env',
    });
  });

  it('环境变量只有空白时视为未配置，回退到文件', async () => {
    await writeAuthFile(JSON.stringify({ token: TOKEN }));

    expect(await loadAuthToken({ env: { [AUTH_ENV]: '   ' }, home })).toEqual({
      token: TOKEN,
      source: 'file',
    });
  });

  it('从 auth.json 读取 token', async () => {
    await writeAuthFile(`${JSON.stringify({ token: TOKEN })}\n`);

    expect(await loadAuthToken({ env: {}, home })).toEqual({ token: TOKEN, source: 'file' });
  });

  it('auth.json 不是合法 JSON 时启动失败，并指出文件路径', async () => {
    const path = await writeAuthFile('not json');

    await expect(loadAuthToken({ env: {}, home })).rejects.toThrow(path);
  });

  it('auth.json 缺少 token 或 token 格式非法时启动失败', async () => {
    await writeAuthFile(JSON.stringify({ token: '' }));
    await expect(loadAuthToken({ env: {}, home })).rejects.toThrow(/token/);

    await writeAuthFile(JSON.stringify({ token: 'has space in it' }));
    await expect(loadAuthToken({ env: {}, home })).rejects.toThrow(/token/);

    await writeAuthFile(JSON.stringify({ notToken: TOKEN }));
    await expect(loadAuthToken({ env: {}, home })).rejects.toThrow(/token/);
  });

  it('环境变量里的 token 格式非法时也启动失败', async () => {
    await expect(loadAuthToken({ env: { [AUTH_ENV]: 'short' }, home })).rejects.toThrow(AUTH_ENV);
    await expect(loadAuthToken({ env: { [AUTH_ENV]: 'has space in it' }, home })).rejects.toThrow(AUTH_ENV);
  });
});

describe('checkBearer', () => {
  it('接受正确的 Bearer 凭证', () => {
    expect(checkBearer(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  it('scheme 大小写不敏感，多个空格也算合法分隔', () => {
    expect(checkBearer(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(checkBearer(`BEARER   ${TOKEN}`, TOKEN)).toBe(true);
    expect(checkBearer(`  Bearer ${TOKEN}  `, TOKEN)).toBe(true);
  });

  it('错误 token、错误 scheme、缺少凭证都拒绝', () => {
    expect(checkBearer(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(checkBearer(`Basic ${TOKEN}`, TOKEN)).toBe(false);
    expect(checkBearer('Bearer', TOKEN)).toBe(false);
    expect(checkBearer('Bearer ', TOKEN)).toBe(false);
    expect(checkBearer(undefined, TOKEN)).toBe(false);
    expect(checkBearer('', TOKEN)).toBe(false);
  });

  it('多余的分段不算合法凭证', () => {
    expect(checkBearer(`Bearer ${TOKEN} extra`, TOKEN)).toBe(false);
    expect(checkBearer(`Bearer ${TOKEN}, Bearer ${TOKEN}`, TOKEN)).toBe(false);
  });
});
