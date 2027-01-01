import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveUpdateExecutable, updateMcpxLite, type UpdateOptions } from '../src/update.js';

const ALL_ASSETS = ['mcpx-lite-linux-x64', 'mcpx-lite-win-x64.exe', 'mcpx-lite-macos-arm64'] as const;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface FixtureState {
  releaseStatus: number;
  release: unknown;
  assetsStatus: Record<string, number>;
  bodies: Record<string, Buffer>;
}

interface Fixture {
  apiUrl: string;
  origin: string;
  requests: string[];
  state: FixtureState;
  close: () => Promise<void>;
}

interface PublishOptions {
  tag?: string;
  files?: Partial<Record<string, Buffer>>;
  omitAssets?: string[];
  omitChecksums?: boolean;
  omitChecksumEntry?: string;
  duplicateChecksumEntry?: string;
  corruptChecksumFor?: string;
  checksumText?: string;
  releaseStatus?: number;
  rawRelease?: string;
  assetStatus?: Record<string, number>;
}

function publishRelease(fixture: Fixture, opts: PublishOptions = {}): Record<string, Buffer> {
  const tag = opts.tag ?? 'v0.3.0';
  const files: Record<string, Buffer> = {};
  for (const name of ALL_ASSETS) {
    files[name] = opts.files?.[name] ?? Buffer.from(`${name}:${tag}:new-binary`);
    fixture.state.bodies[name] = files[name]!;
  }
  const lines: string[] = [];
  for (const name of ALL_ASSETS) {
    if (opts.omitChecksumEntry === name) continue;
    const hash = opts.corruptChecksumFor === name ? '0'.repeat(64) : sha256(files[name]!);
    lines.push(`${hash}  ${name}`);
    if (opts.duplicateChecksumEntry === name) lines.push(`${hash}  ${name}`);
  }
  fixture.state.bodies['SHA256SUMS'] = Buffer.from(opts.checksumText ?? `${lines.join('\n')}\n`);

  const omitted = new Set(opts.omitAssets ?? []);
  if (opts.omitChecksums) omitted.add('SHA256SUMS');
  const assetNames: string[] = ALL_ASSETS.filter((name) => !omitted.has(name));
  if (!omitted.has('SHA256SUMS')) assetNames.push('SHA256SUMS');
  fixture.state.release = opts.rawRelease ?? {
    tag_name: tag,
    assets: assetNames.map((name) => ({
      name,
      browser_download_url: `${fixture.origin}/download/${encodeURIComponent(name)}`,
    })),
  };
  fixture.state.releaseStatus = opts.releaseStatus ?? 200;
  fixture.state.assetsStatus = opts.assetStatus ?? {};
  return files;
}

async function createFixture(): Promise<Fixture> {
  const state: FixtureState = { releaseStatus: 200, release: { tag_name: 'v0.1.0', assets: [] }, assetsStatus: {}, bodies: {} };
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    requests.push(pathname);
    if (pathname === '/releases/latest') {
      res.writeHead(state.releaseStatus, { 'content-type': 'application/json' });
      res.end(typeof state.release === 'string' ? state.release : JSON.stringify(state.release));
      return;
    }
    if (pathname.startsWith('/download/')) {
      const name = decodeURIComponent(pathname.slice('/download/'.length));
      const status = state.assetsStatus[name] ?? 200;
      if (status !== 200) {
        res.writeHead(status);
        res.end('failed');
        return;
      }
      const body = state.bodies[name];
      if (!body) {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.byteLength) });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    apiUrl: `${origin}/releases/latest`,
    origin,
    requests,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let fixture: Fixture;
let root: string;

beforeEach(async () => {
  fixture = await createFixture();
  root = await mkdtemp(join(tmpdir(), 'mcpx-lite-update-'));
});

afterEach(async () => {
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});

async function makeExecutable(name: string, content = 'old-binary'): Promise<string> {
  const path = join(root, name);
  await writeFile(path, content);
  if (process.platform !== 'win32') await chmod(path, 0o751);
  return path;
}

function updateOptions(executablePath: string, extra: Partial<UpdateOptions> = {}): UpdateOptions {
  return {
    currentVersion: '0.2.0',
    platform: 'linux',
    arch: 'x64',
    executablePath,
    releaseApiUrl: fixture.apiUrl,
    ...extra,
  };
}

describe('update 版本与平台', () => {
  it('当前版本等于或高于最新版本时返回 up-to-date 且不下载资产', async () => {
    publishRelease(fixture, { tag: 'v0.2.0' });
    const executable = await makeExecutable('mcpx-lite-linux-x64', 'old-binary');

    const same = await updateMcpxLite(updateOptions(executable, { currentVersion: '0.2.0' }));
    expect(same).toEqual({
      status: 'up-to-date',
      currentVersion: '0.2.0',
      latestVersion: '0.2.0',
      executablePath: await realpath(executable),
    });
    const newer = await updateMcpxLite(updateOptions(executable, { currentVersion: '0.3.0' }));
    expect(newer.status).toBe('up-to-date');
    expect(newer.latestVersion).toBe('0.2.0');
    expect(fixture.requests).toEqual(['/releases/latest', '/releases/latest']);
    expect(await readFile(executable, 'utf8')).toBe('old-binary');
  });

  it.each([
    { platform: 'linux', arch: 'x64', asset: 'mcpx-lite-linux-x64' },
    { platform: 'win32', arch: 'x64', asset: 'mcpx-lite-win-x64.exe' },
    { platform: 'darwin', arch: 'arm64', asset: 'mcpx-lite-macos-arm64' },
  ])('支持 $platform/$arch 并替换 $asset', async ({ platform, arch, asset }) => {
    const files = publishRelease(fixture, {
      tag: 'v0.3.0',
      files: { [asset]: Buffer.from(`new-binary-${asset}`) },
    });
    const executable = await makeExecutable(asset, 'old-binary');
    const expectedPath = await realpath(executable);

    const result = await updateMcpxLite(updateOptions(executable, { platform, arch }));

    expect(result).toEqual({
      status: 'updated',
      currentVersion: '0.2.0',
      latestVersion: '0.3.0',
      executablePath: expectedPath,
    });
    expect(await readFile(executable)).toEqual(files[asset]);
    if (platform !== 'win32' && process.platform !== 'win32') {
      expect((await stat(executable)).mode & 0o777).toBe(0o751);
    }
    expect(fixture.requests).toEqual([
      '/releases/latest',
      '/download/SHA256SUMS',
      `/download/${encodeURIComponent(asset)}`,
    ]);
    expect(await readdir(root)).toEqual([asset]);
  });

  it('不支持的平台/架构在发起网络请求前失败', async () => {
    publishRelease(fixture, { tag: 'v0.3.0' });
    const executable = await makeExecutable('mcpx-lite-linux-x64');

    for (const [platform, arch] of [
      ['darwin', 'x64'],
      ['linux', 'arm64'],
      ['win32', 'arm64'],
      ['freebsd', 'x64'],
    ]) {
      await expect(updateMcpxLite(updateOptions(executable, { platform, arch }))).rejects.toThrow(/Unsupported platform/);
    }
    expect(fixture.requests).toEqual([]);
    expect(await readFile(executable, 'utf8')).toBe('old-binary');
  });

  it('目标路径经 symlink 解析到真实文件并保留 symlink', async () => {
    const files = publishRelease(fixture, { tag: 'v0.3.0', files: { 'mcpx-lite-linux-x64': Buffer.from('linked-new') } });
    const realFile = await makeExecutable('real-binary', 'old-binary');
    const link = join(root, 'mcpx-lite-linux-x64');
    await symlink(realFile, link);

    const result = await updateMcpxLite(updateOptions(link));

    expect(result.executablePath).toBe(await realpath(realFile));
    expect(await readFile(realFile)).toEqual(files['mcpx-lite-linux-x64']);
    expect(await readFile(link)).toEqual(files['mcpx-lite-linux-x64']);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
  });
});

describe('update 完整性与错误路径', () => {
  it('缺少目标资产或 SHA256SUMS 时失败，原文件不变且无临时文件', async () => {
    const executable = await makeExecutable('mcpx-lite-linux-x64', 'old-binary');

    publishRelease(fixture, { tag: 'v0.3.0', omitAssets: ['mcpx-lite-linux-x64'] });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/missing asset mcpx-lite-linux-x64/);
    expect(fixture.requests).toEqual(['/releases/latest']);
    expect(await readFile(executable, 'utf8')).toBe('old-binary');
    expect(await readdir(root)).toEqual(['mcpx-lite-linux-x64']);

    fixture.requests.length = 0;
    publishRelease(fixture, { tag: 'v0.3.0', omitChecksums: true });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/missing SHA256SUMS/);
    expect(fixture.requests).toEqual(['/releases/latest']);
    expect(await readFile(executable, 'utf8')).toBe('old-binary');
    expect(await readdir(root)).toEqual(['mcpx-lite-linux-x64']);
  });

  it('SHA256SUMS 缺少条目、格式非法或重复时失败', async () => {
    const executable = await makeExecutable('mcpx-lite-linux-x64', 'old-binary');

    publishRelease(fixture, { tag: 'v0.3.0', omitChecksumEntry: 'mcpx-lite-linux-x64' });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/no entry for mcpx-lite-linux-x64/);
    expect(fixture.requests).toEqual(['/releases/latest', '/download/SHA256SUMS']);

    fixture.requests.length = 0;
    publishRelease(fixture, { tag: 'v0.3.0', checksumText: 'not-a-valid-checksum-line\n' });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/Invalid SHA256SUMS format/);

    fixture.requests.length = 0;
    publishRelease(fixture, { tag: 'v0.3.0', duplicateChecksumEntry: 'mcpx-lite-linux-x64' });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/Duplicate SHA256SUMS entry/);

    expect(await readFile(executable, 'utf8')).toBe('old-binary');
    expect(await readdir(root)).toEqual(['mcpx-lite-linux-x64']);
  });

  it('哈希不匹配时失败并清理临时文件', async () => {
    const executable = await makeExecutable('mcpx-lite-linux-x64', 'old-binary');
    publishRelease(fixture, { tag: 'v0.3.0', corruptChecksumFor: 'mcpx-lite-linux-x64' });

    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/SHA-256 mismatch/);

    expect(await readFile(executable, 'utf8')).toBe('old-binary');
    expect(await readdir(root)).toEqual(['mcpx-lite-linux-x64']);
    expect(fixture.requests).toEqual([
      '/releases/latest',
      '/download/SHA256SUMS',
      '/download/mcpx-lite-linux-x64',
    ]);
  });

  it('API 错误、非法 JSON、非法 tag 与资产 HTTP 错误均失败且不改原文件', async () => {
    const executable = await makeExecutable('mcpx-lite-linux-x64', 'old-binary');

    publishRelease(fixture, { releaseStatus: 404 });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/No published GitHub release found.*404/);

    fixture.requests.length = 0;
    publishRelease(fixture, { releaseStatus: 403 });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/HTTP 403.*rate limit/);

    fixture.requests.length = 0;
    publishRelease(fixture, { releaseStatus: 500 });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/HTTP 500/);

    fixture.requests.length = 0;
    publishRelease(fixture, { rawRelease: '{not json' });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/not valid JSON/);

    fixture.requests.length = 0;
    publishRelease(fixture, { tag: 'v0.3' });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/not a valid version/);

    fixture.requests.length = 0;
    publishRelease(fixture, { tag: 'v0.3.0', assetStatus: { 'mcpx-lite-linux-x64': 500 } });
    await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/HTTP 500/);

    expect(await readFile(executable, 'utf8')).toBe('old-binary');
    expect(await readdir(root)).toEqual(['mcpx-lite-linux-x64']);
  });

  it('可执行文件不存在时报错且无网络请求', async () => {
    publishRelease(fixture, { tag: 'v0.3.0' });
    await expect(
      updateMcpxLite(updateOptions(join(root, 'missing-binary'))),
    ).rejects.toThrow(/Could not resolve executable path/);
    expect(fixture.requests).toEqual([]);
  });

  it('Windows 分支清理残留 .old 文件并完成改名替换', async () => {
    const files = publishRelease(fixture, {
      tag: 'v0.3.0',
      files: { 'mcpx-lite-win-x64.exe': Buffer.from('windows-new-binary') },
    });
    const executable = await makeExecutable('mcpx-lite-win-x64.exe', 'windows-old-binary');
    await writeFile(`${executable}.old-stale`, 'stale');

    const result = await updateMcpxLite(
      updateOptions(executable, { platform: 'win32', arch: 'x64' }),
    );

    expect(result.status).toBe('updated');
    expect(await readFile(executable)).toEqual(files['mcpx-lite-win-x64.exe']);
    expect(await readdir(root)).toEqual(['mcpx-lite-win-x64.exe']);
  });

  it.skipIf(process.platform === 'win32')('目标目录不可写时报错且不保留临时文件', async () => {
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0) return;
    const executable = await makeExecutable('mcpx-lite-linux-x64', 'old-binary');
    publishRelease(fixture, { tag: 'v0.3.0' });

    await chmod(root, 0o555);
    try {
      await expect(updateMcpxLite(updateOptions(executable))).rejects.toThrow(/EACCES|permission denied/i);
      expect(await readFile(executable, 'utf8')).toBe('old-binary');
      expect(await readdir(root)).toEqual(['mcpx-lite-linux-x64']);
    } finally {
      await chmod(root, 0o755);
    }
  });
});

describe('update 可执行入口判断', () => {
  it('拒绝源码入口，接受 Bun standalone 入口', () => {
    expect(() => resolveUpdateExecutable('/usr/bin/node', '/repo/src/bin.ts')).toThrow(/installed standalone binary/);
    expect(() => resolveUpdateExecutable('/usr/bin/node', 'src/bin.ts')).toThrow(/installed standalone binary/);
    expect(resolveUpdateExecutable('/Users/me/.local/bin/mcpx-lite', '/$bunfs/root/mcpx-lite'))
      .toBe('/Users/me/.local/bin/mcpx-lite');
    expect(resolveUpdateExecutable('C:\\bin\\mcpx-lite.exe', 'B:/~BUN/root/mcpx-lite-win-x64.exe'))
      .toBe('C:\\bin\\mcpx-lite.exe');
  });
});
