import { createHash, randomBytes } from 'node:crypto';
import { chmod, open, readdir, realpath, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { errorMessage } from './errors.js';

export const RELEASE_API_URL = 'https://api.github.com/repos/opentokenz/mcpx-lite/releases/latest';
export const SUPPORTED_UPDATE_ASSETS: Record<string, string> = {
  'darwin:arm64': 'mcpx-lite-macos-arm64',
  'linux:x64': 'mcpx-lite-linux-x64',
  'win32:x64': 'mcpx-lite-win-x64.exe',
};

const COMPILED_ENTRY = /(?:^|[/\\])(?:\$bunfs|~BUN)[/\\]root[/\\]/i;

export interface UpdateOptions {
  currentVersion: string;
  platform: string;
  arch: string;
  executablePath: string;
  /** test override; production uses the GitHub Releases API */
  releaseApiUrl?: string;
}

export interface UpdateResult {
  status: 'up-to-date' | 'updated';
  currentVersion: string;
  latestVersion: string;
  executablePath: string;
}

export function resolveUpdateExecutable(execPath: string, argv1: string): string {
  if (!COMPILED_ENTRY.test(argv1)) {
    throw new Error(
      'mcpx-lite update only supports the installed standalone binary; run ./install.sh from the repository to update a source checkout',
    );
  }
  return execPath;
}

export function assetNameFor(platform: string, arch: string): string {
  const name = SUPPORTED_UPDATE_ASSETS[`${platform}:${arch}`];
  if (!name) {
    throw new Error(
      `Unsupported platform for mcpx-lite update: ${platform}/${arch} (supported: macOS arm64, Linux x64, Windows x64)`,
    );
  }
  return name;
}

export function parseUpdateVersion(value: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let index = 0; index < 3; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left !== right) return left - right;
  }
  return 0;
}

export async function updateMcpxLite(options: UpdateOptions): Promise<UpdateResult> {
  const currentParsed = parseUpdateVersion(options.currentVersion);
  if (!currentParsed) throw new Error(`Invalid current version: ${options.currentVersion}`);
  const assetName = assetNameFor(options.platform, options.arch);
  const targetPath = await resolveExecutableTarget(options.executablePath);
  const userAgent = `mcpx-lite/${options.currentVersion}`;

  const releaseResponse = await fetchChecked(
    options.releaseApiUrl ?? RELEASE_API_URL,
    { 'user-agent': userAgent, accept: 'application/vnd.github+json' },
    'release metadata',
  );
  let releaseJson: unknown;
  try {
    releaseJson = await releaseResponse.json();
  } catch {
    throw new Error('Release metadata is not valid JSON');
  }
  const release = parseRelease(releaseJson);
  const latestParsed = parseUpdateVersion(release.tag);
  if (!latestParsed) throw new Error(`Release tag is not a valid version: ${release.tag}`);
  const latestVersion = release.tag.trim().replace(/^v/, '');

  if (compareVersions(currentParsed, latestParsed) >= 0) {
    return {
      status: 'up-to-date',
      currentVersion: options.currentVersion,
      latestVersion,
      executablePath: targetPath,
    };
  }

  const assetUrl = release.assets.get(assetName);
  if (!assetUrl) throw new Error(`Release ${release.tag} is missing asset ${assetName}`);
  const checksumUrl = release.assets.get('SHA256SUMS');
  if (!checksumUrl) throw new Error(`Release ${release.tag} is missing SHA256SUMS`);

  const checksumResponse = await fetchChecked(
    checksumUrl,
    { 'user-agent': userAgent, accept: 'text/plain' },
    'SHA256SUMS',
  );
  const checksumText = await checksumResponse.text();
  if (checksumText.length > 1024 * 1024) throw new Error('SHA256SUMS is too large');
  const checksums = parseChecksums(checksumText);
  const expectedHash = checksums.get(assetName);
  if (!expectedHash) throw new Error(`SHA256SUMS has no entry for ${assetName}`);

  const originalMode = (await stat(targetPath)).mode & 0o777;
  const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.update-${randomBytes(6).toString('hex')}`);
  try {
    const actualHash = await downloadAsset(assetUrl, tempPath, userAgent, assetName);
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}`);
    }
    if (options.platform !== 'win32' && originalMode !== 0) {
      await chmod(tempPath, originalMode);
    }
    try {
      await replaceExecutable(tempPath, targetPath, options.platform);
    } catch (error) {
      const hint = options.platform === 'win32' ? '; stop running mcpx-lite processes and retry' : '';
      throw new Error(`Could not replace ${targetPath}: ${errorMessage(error)}${hint}`);
    }
    return {
      status: 'updated',
      currentVersion: options.currentVersion,
      latestVersion,
      executablePath: targetPath,
    };
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function resolveExecutableTarget(path: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(path);
  } catch (error) {
    throw new Error(`Could not resolve executable path ${path}: ${errorMessage(error)}`);
  }
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    throw new Error(`Could not inspect executable ${resolved}: ${errorMessage(error)}`);
  }
  if (!info.isFile()) throw new Error(`Executable path is not a regular file: ${resolved}`);
  return resolved;
}

function parseRelease(value: unknown): { tag: string; assets: Map<string, string> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Release metadata is invalid');
  }
  const record = value as Record<string, unknown>;
  const tag = record['tag_name'];
  if (typeof tag !== 'string' || !tag) throw new Error('Release metadata is missing tag_name');
  const rawAssets = record['assets'];
  if (!Array.isArray(rawAssets)) throw new Error('Release metadata is missing assets');
  const assets = new Map<string, string>();
  for (const item of rawAssets) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const name = entry['name'];
    const url = entry['browser_download_url'];
    if (typeof name === 'string' && typeof url === 'string' && name && url) assets.set(name, url);
  }
  return { tag, assets };
}

function parseChecksums(text: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue;
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error('Invalid SHA256SUMS format');
    const hash = match[1]!.toLowerCase();
    const name = match[2]!;
    if (!name || name.includes('/') || name.includes('\\')) {
      throw new Error(`Invalid SHA256SUMS filename: ${name}`);
    }
    if (checksums.has(name)) throw new Error(`Duplicate SHA256SUMS entry: ${name}`);
    checksums.set(name, hash);
  }
  return checksums;
}

async function fetchChecked(url: string, headers: Record<string, string>, what: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { headers });
  } catch (error) {
    throw new Error(`Could not fetch ${what}: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404 && what === 'release metadata') {
      throw new Error('No published GitHub release found for opentokenz/mcpx-lite (HTTP 404)');
    }
    const hint = response.status === 403 || response.status === 429 ? ' (access denied or GitHub API rate limit exceeded)' : '';
    throw new Error(`Failed to fetch ${what}: HTTP ${response.status}${hint}`);
  }
  return response;
}

async function downloadAsset(
  url: string,
  tempPath: string,
  userAgent: string,
  assetName: string,
): Promise<string> {
  const response = await fetchChecked(
    url,
    { 'user-agent': userAgent, accept: 'application/octet-stream' },
    assetName,
  );
  if (!response.body) throw new Error(`Download for ${assetName} has no body`);

  const hash = createHash('sha256');
  const reader = response.body.getReader();
  let handle: FileHandle | undefined;
  let position = 0;
  try {
    handle = await open(tempPath, 'wx', 0o700);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      hash.update(value);
      await writeAll(handle, value, position);
      position += value.byteLength;
    }
    await handle.close();
    handle = undefined;
  } catch (error) {
    await reader.cancel().catch(() => {});
    await handle?.close().catch(() => {});
    throw error;
  }
  return hash.digest('hex');
}

async function writeAll(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written, position + written);
    if (bytesWritten <= 0) throw new Error('short write');
    written += bytesWritten;
  }
}

async function replaceExecutable(tempPath: string, targetPath: string, platform: string): Promise<void> {
  if (platform !== 'win32') {
    await rename(tempPath, targetPath);
    return;
  }

  const dir = dirname(targetPath);
  const base = basename(targetPath);
  try {
    for (const entry of await readdir(dir)) {
      if (entry.startsWith(`${base}.old-`)) await rm(join(dir, entry), { force: true }).catch(() => {});
    }
  } catch {
    // Best-effort cleanup of stale Windows old binaries; replacement errors surface below.
  }

  const oldPath = `${targetPath}.old-${randomBytes(4).toString('hex')}`;
  await rename(targetPath, oldPath);
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await rename(oldPath, targetPath).catch(() => {});
    throw error;
  }
  await rm(oldPath, { force: true }).catch(() => {});
}
