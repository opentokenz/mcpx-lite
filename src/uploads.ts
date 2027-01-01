import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { errorMessage, ToolError } from './errors.js';
import { realpathDeep } from './paths.js';

export const MAX_CHUNK_BYTES = 1024 * 1024;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
export const MAX_ACTIVE_UPLOADS = 16;
export const MAX_TOTAL_ACTIVE_BYTES = 1024 * 1024 * 1024;
export const UPLOAD_IDLE_TTL_MS = 30 * 60 * 1000;
export const UPLOAD_ABSOLUTE_TTL_MS = 2 * 60 * 60 * 1000;
export const UPLOAD_COMPLETED_TTL_MS = 30 * 60 * 1000;

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface UploadBeginInput {
  sessionId: string;
  /** resolvePath 之后的请求路径 */
  absolutePath: string;
  /** realpathDeep(absolutePath) 的结果；null 表示无法解析（已审批） */
  resolvedTarget: string | null;
  size: number;
}

export interface UploadBeginResult {
  uploadId: string;
  path: string;
  size: number;
  receivedBytes: number;
  maxChunkBytes: number;
  expiresAt: string;
}

export interface UploadChunkResult {
  uploadId: string;
  offset: number;
  chunkBytes: number;
  receivedBytes: number;
  size: number;
}

export interface UploadFinishResult {
  path: string;
  bytes: number;
  created: boolean;
  sha256: string;
}

export interface UploadAbortResult {
  uploadId: string;
  aborted: true;
  removedBytes: number;
}

interface UploadRecord {
  uploadId: string;
  sessionId: string;
  absolutePath: string;
  resolvedTarget: string | null;
  finalPath: string;
  declaredSize: number;
  receivedBytes: number;
  stagingPath: string;
  createdAt: number;
  lastActivityAt: number;
  completedAt?: number;
  status: 'uploading' | 'completed';
  result?: UploadFinishResult;
}

/**
 * 客户端二进制上传的状态与暂存文件管理。
 *
 * 状态只在内存中；暂存文件位于 `<home>/uploads/<uploadId>.part`（目录 0700、文件 0600）。
 * 上传进度只在 `finish` 时原子提交到目标路径，失败或中断不会留下半成品目标文件。
 */
export class UploadStore {
  private readonly dir: string;
  private readonly records = new Map<string, UploadRecord>();
  private readonly now: () => number;

  constructor(home: string, opts: { now?: () => number } = {}) {
    this.dir = join(home, 'uploads');
    this.now = opts.now ?? (() => Date.now());
  }

  /** 无副作用的 `begin` 前置检查：参数、额度与并发上限。 */
  async assertCanBegin(size: number): Promise<void> {
    if (!Number.isInteger(size) || size < 0 || size > MAX_UPLOAD_BYTES) {
      throw new ToolError(`size must be an integer between 0 and ${MAX_UPLOAD_BYTES} bytes`);
    }
    await this.sweepExpired();
    const active = this.activeRecords();
    if (active.length >= MAX_ACTIVE_UPLOADS) {
      throw new ToolError(`too many active uploads (maximum ${MAX_ACTIVE_UPLOADS}); finish or abort one first`);
    }
    const reserved = active.reduce((sum, record) => sum + record.declaredSize, 0);
    if (reserved + size > MAX_TOTAL_ACTIVE_BYTES) {
      throw new ToolError(`upload staging quota exceeded (maximum ${MAX_TOTAL_ACTIVE_BYTES} bytes across active uploads)`);
    }
  }

  async begin(input: UploadBeginInput): Promise<UploadBeginResult> {
    await this.assertCanBegin(input.size);

    const uploadId = this.newId();
    const stagingPath = join(this.dir, `${uploadId}.part`);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(stagingPath, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      throw new ToolError(`could not create upload staging file: ${errorMessage(error)}`);
    }

    const now = this.now();
    const record: UploadRecord = {
      uploadId,
      sessionId: input.sessionId,
      absolutePath: input.absolutePath,
      resolvedTarget: input.resolvedTarget,
      finalPath: input.resolvedTarget ?? input.absolutePath,
      declaredSize: input.size,
      receivedBytes: 0,
      stagingPath,
      createdAt: now,
      lastActivityAt: now,
      status: 'uploading',
    };
    this.records.set(uploadId, record);

    return {
      uploadId,
      path: record.finalPath,
      size: record.declaredSize,
      receivedBytes: 0,
      maxChunkBytes: MAX_CHUNK_BYTES,
      expiresAt: new Date(this.deadline(record)).toISOString(),
    };
  }

  async chunk(input: {
    sessionId: string;
    uploadId: string;
    offset: number;
    chunkBase64: string;
  }): Promise<UploadChunkResult> {
    await this.sweepExpired();
    const record = this.requireRecord(input.sessionId, input.uploadId);
    if (record.status !== 'uploading') {
      throw new ToolError(`upload ${input.uploadId} is already completed`);
    }
    if (!Number.isInteger(input.offset) || input.offset < 0) {
      throw new ToolError('offset must be a non-negative integer');
    }

    const maxChars = Math.ceil(MAX_CHUNK_BYTES / 3) * 4;
    if (input.chunkBase64.length === 0) {
      throw new ToolError('chunkBase64 must not be empty');
    }
    if (input.chunkBase64.length > maxChars) {
      throw new ToolError(`chunk exceeds maxChunkBytes (${MAX_CHUNK_BYTES} bytes)`);
    }
    if (!BASE64_PATTERN.test(input.chunkBase64)) {
      throw new ToolError('chunkBase64 must be canonical standard base64 without whitespace');
    }
    const data = Buffer.from(input.chunkBase64, 'base64');
    if (data.length === 0) {
      throw new ToolError('chunkBase64 must decode to at least one byte');
    }
    if (data.toString('base64') !== input.chunkBase64) {
      throw new ToolError('chunkBase64 must be canonical standard base64 without whitespace');
    }
    if (data.length > MAX_CHUNK_BYTES) {
      throw new ToolError(`chunk exceeds maxChunkBytes (${MAX_CHUNK_BYTES} bytes)`);
    }

    if (input.offset > record.receivedBytes) {
      throw new ToolError(`offset mismatch: expected ${record.receivedBytes}, received ${input.offset}`);
    }
    if (input.offset + data.length > record.declaredSize) {
      throw new ToolError(`chunk exceeds declared size ${record.declaredSize} bytes`);
    }

    if (input.offset < record.receivedBytes) {
      const end = input.offset + data.length;
      if (end > record.receivedBytes) {
        throw new ToolError(
          `offset mismatch: chunk overlaps already received bytes; expected offset ${record.receivedBytes}`,
        );
      }
      let existing: Buffer;
      try {
        existing = await readRange(record.stagingPath, input.offset, data.length);
      } catch (error) {
        throw new ToolError(`could not read upload staging file: ${errorMessage(error)}`);
      }
      if (!existing.equals(data)) {
        throw new ToolError(`chunk content does not match already received bytes at offset ${input.offset}`);
      }
      record.lastActivityAt = this.now();
      return {
        uploadId: record.uploadId,
        offset: input.offset,
        chunkBytes: data.length,
        receivedBytes: record.receivedBytes,
        size: record.declaredSize,
      };
    }

    let handle: FileHandle | undefined;
    try {
      handle = await open(record.stagingPath, 'r+');
      await writeAll(handle, data, input.offset);
    } catch (error) {
      if (handle) {
        await handle.truncate(record.receivedBytes).catch(() => {});
      }
      throw new ToolError(`could not write upload chunk: ${errorMessage(error)}`);
    } finally {
      await handle?.close().catch(() => {});
    }

    record.receivedBytes += data.length;
    record.lastActivityAt = this.now();
    return {
      uploadId: record.uploadId,
      offset: input.offset,
      chunkBytes: data.length,
      receivedBytes: record.receivedBytes,
      size: record.declaredSize,
    };
  }

  async finish(input: {
    sessionId: string;
    uploadId: string;
    sha256?: string;
  }): Promise<UploadFinishResult> {
    await this.sweepExpired();
    const record = this.requireRecord(input.sessionId, input.uploadId);
    const expected = input.sha256?.toLowerCase();

    if (record.status === 'completed') {
      const result = record.result!;
      if (expected && expected !== result.sha256) {
        throw new ToolError(`sha256 does not match the completed upload (${result.sha256})`);
      }
      return { ...result };
    }

    if (record.receivedBytes !== record.declaredSize) {
      throw new ToolError(`upload incomplete: received ${record.receivedBytes} of ${record.declaredSize} bytes`);
    }

    const current = await realpathDeep(record.absolutePath);
    if (current !== record.resolvedTarget) {
      throw new ToolError(`target path changed during upload: ${record.absolutePath}; abort and restart`);
    }

    let sha256: string;
    try {
      sha256 = await hashFile(record.stagingPath);
    } catch (error) {
      throw new ToolError(`could not read upload staging file: ${errorMessage(error)}`);
    }
    if (expected && expected !== sha256) {
      throw new ToolError(`sha256 mismatch: expected ${expected}, actual ${sha256}`);
    }

    const finalPath = record.finalPath;
    let existed = false;
    try {
      const info = await stat(finalPath);
      if (info.isDirectory()) throw new ToolError(`not a regular file (directory): ${finalPath}`);
      existed = true;
    } catch (error) {
      if (error instanceof ToolError) throw error;
    }

    const tempPath = `${finalPath}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await mkdir(dirname(finalPath), { recursive: true });
      await copyToExclusive(record.stagingPath, tempPath);
      await rename(tempPath, finalPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw new ToolError(`could not commit upload to ${finalPath}: ${errorMessage(error)}`);
    }

    await rm(record.stagingPath, { force: true }).catch(() => {});
    const result: UploadFinishResult = {
      path: finalPath,
      bytes: record.declaredSize,
      created: !existed,
      sha256,
    };
    record.status = 'completed';
    record.result = result;
    record.completedAt = this.now();
    record.lastActivityAt = record.completedAt;
    return { ...result };
  }

  async abort(input: { sessionId: string; uploadId: string }): Promise<UploadAbortResult> {
    await this.sweepExpired();
    const record = this.requireRecord(input.sessionId, input.uploadId);
    if (record.status === 'completed') {
      throw new ToolError(`upload ${input.uploadId} is already completed; nothing to abort`);
    }
    const removedBytes = record.receivedBytes;
    try {
      await rm(record.stagingPath, { force: true });
    } catch (error) {
      throw new ToolError(`could not remove upload staging file: ${errorMessage(error)}`);
    }
    this.records.delete(record.uploadId);
    return { uploadId: record.uploadId, aborted: true, removedBytes };
  }

  /** session close 清理该会话的未完成上传与完成结果缓存。 */
  async clearSession(sessionId: string): Promise<void> {
    const records = [...this.records.values()].filter((record) => record.sessionId === sessionId);
    for (const record of records) {
      this.records.delete(record.uploadId);
      await rm(record.stagingPath, { force: true }).catch(() => {});
    }
  }

  /** 启动成功取得 home 所有权后、以及正常关闭时清空全部暂存文件与内存状态。 */
  async clearAll(): Promise<void> {
    for (const record of this.records.values()) {
      await rm(record.stagingPath, { force: true }).catch(() => {});
    }
    this.records.clear();
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name.endsWith('.part')) continue;
      await rm(join(this.dir, name), { force: true }).catch(() => {});
    }
  }

  private activeRecords(): UploadRecord[] {
    return [...this.records.values()].filter((record) => record.status === 'uploading');
  }

  private deadline(record: UploadRecord): number {
    if (record.status === 'completed') {
      return (record.completedAt ?? record.lastActivityAt) + UPLOAD_COMPLETED_TTL_MS;
    }
    return Math.min(record.lastActivityAt + UPLOAD_IDLE_TTL_MS, record.createdAt + UPLOAD_ABSOLUTE_TTL_MS);
  }

  private async sweepExpired(): Promise<void> {
    const now = this.now();
    const expired = [...this.records.values()].filter((record) => this.deadline(record) <= now);
    for (const record of expired) {
      this.records.delete(record.uploadId);
      await rm(record.stagingPath, { force: true }).catch(() => {});
    }
  }

  private requireRecord(sessionId: string, uploadId: string): UploadRecord {
    const record = this.records.get(uploadId);
    if (!record) throw new ToolError(`upload not found or expired: ${uploadId}`);
    if (record.sessionId !== sessionId) {
      throw new ToolError(`upload ${uploadId} does not belong to this session`);
    }
    return record;
  }

  private newId(): string {
    let id: string;
    do {
      id = `upl_${randomBytes(16).toString('base64url')}`;
    } while (this.records.has(id));
    return id;
  }
}

async function writeAll(handle: FileHandle, data: Buffer, position: number): Promise<void> {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await handle.write(data, written, data.length - written, position + written);
    if (bytesWritten <= 0) throw new Error('short write');
    written += bytesWritten;
  }
}

async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
      if (bytesRead <= 0) break;
      read += bytesRead;
    }
    if (read !== length) throw new Error('unexpected end of staging file');
    return buffer;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest('hex');
}

async function copyToExclusive(sourcePath: string, destinationPath: string): Promise<void> {
  const source = await open(sourcePath, 'r');
  let destination: FileHandle | undefined;
  try {
    destination = await open(destinationPath, 'wx');
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await destination.write(buffer, written, bytesRead - written, position + written);
        if (result.bytesWritten <= 0) throw new Error('short write');
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
  } finally {
    await source.close().catch(() => {});
    await destination?.close().catch(() => {});
  }
}
