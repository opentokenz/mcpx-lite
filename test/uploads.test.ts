import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_ACTIVE_UPLOADS,
  MAX_CHUNK_BYTES,
  MAX_TOTAL_ACTIVE_BYTES,
  MAX_UPLOAD_BYTES,
  UPLOAD_ABSOLUTE_TTL_MS,
  UPLOAD_COMPLETED_TTL_MS,
  UPLOAD_IDLE_TTL_MS,
  UploadStore,
} from '../src/uploads.js';

const SESSION = 'ses_uploadtest0001';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString('base64');

let root: string;
let home: string;
let workspace: string;
let now: number;
let store: UploadStore;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'mcpx-lite-uploads-')));
  home = join(root, 'home');
  workspace = join(root, 'workspace');
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  now = 1_000_000;
  store = new UploadStore(home, { now: () => now });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const uploadsDir = () => join(home, 'uploads');
const partFiles = async () => {
  try {
    return (await readdir(uploadsDir())).filter((name) => name.endsWith('.part')).sort();
  } catch {
    return [];
  }
};

function begin(name: string, size: number, sessionId = SESSION) {
  const path = join(workspace, name);
  return store.begin({ sessionId, absolutePath: path, resolvedTarget: path, size });
}

async function uploadBytes(name: string, bytes: Buffer, chunkSize = 4, sessionId = SESSION) {
  const started = await begin(name, bytes.length, sessionId);
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    await store.chunk({
      sessionId,
      uploadId: started.uploadId,
      offset,
      chunkBase64: b64(slice),
    });
  }
  const finished = await store.finish({ sessionId, uploadId: started.uploadId, sha256: sha256(bytes) });
  return { started, finished };
}

describe('UploadStore 正常上传', () => {
  it('分块上传保留任意二进制字节，finish 后原子落盘且无临时文件残留', async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x80, 0xfe, 0x7f, 0x00, 0x41, 0x42, 0x43]);
    const { finished } = await uploadBytes('artifact.bin', bytes, 4);

    const target = join(workspace, 'artifact.bin');
    expect(finished).toEqual({
      path: target,
      bytes: bytes.length,
      created: true,
      sha256: sha256(bytes),
    });
    expect(await readFile(target)).toEqual(bytes);
    expect(await readdir(workspace)).toEqual(['artifact.bin']);
    expect(await partFiles()).toEqual([]);
  });

  it('覆盖已有文件 created=false；0 字节文件可上传', async () => {
    const target = join(workspace, 'existing.bin');
    await writeFile(target, 'old');
    const bytes = Buffer.from([0, 255, 1]);
    const { finished } = await uploadBytes('existing.bin', bytes, 2);
    expect(finished.created).toBe(false);
    expect(await readFile(target)).toEqual(bytes);

    const empty = await uploadBytes('empty.bin', Buffer.alloc(0));
    expect(empty.finished).toEqual({
      path: join(workspace, 'empty.bin'),
      bytes: 0,
      created: true,
      sha256: sha256(Buffer.alloc(0)),
    });
    expect(await readFile(join(workspace, 'empty.bin'))).toEqual(Buffer.alloc(0));
  });

  it('finish 才创建缺失的父目录，并保留路径中的空格', async () => {
    const bytes = Buffer.from('hello binary\n');
    const { started } = await uploadBytes('nested/dir with spaces/file name.bin', bytes);
    expect(started.path).toBe(join(workspace, 'nested', 'dir with spaces', 'file name.bin'));
    expect(await readFile(join(workspace, 'nested', 'dir with spaces', 'file name.bin'))).toEqual(bytes);
  });

  it.skipIf(process.platform === 'win32')('暂存目录权限为 0700、暂存文件权限为 0600', async () => {
    const started = await begin('perm.bin', 1);
    const dirInfo = await stat(uploadsDir());
    expect(dirInfo.mode & 0o777).toBe(0o700);
    const parts = await partFiles();
    expect(parts).toEqual([`${started.uploadId}.part`]);
    const fileInfo = await stat(join(uploadsDir(), parts[0]!));
    expect(fileInfo.mode & 0o777).toBe(0o600);
    await store.abort({ sessionId: SESSION, uploadId: started.uploadId });
    expect(await partFiles()).toEqual([]);
  });
});

describe('UploadStore 块校验与幂等', () => {
  it('拒绝非法 base64、空块、超限块，且不推进 receivedBytes', async () => {
    const started = await begin('invalid.bin', 8);
    const uploadId = started.uploadId;

    for (const bad of ['', 'not base64!', 'AAA', ' AA==', 'AA==\n', 'AB==']) {
      await expect(
        store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: bad }),
      ).rejects.toThrow(/chunkBase64|base64/);
    }

    const oversized = Buffer.alloc(MAX_CHUNK_BYTES + 1, 0x61);
    const big = await begin('big.bin', MAX_CHUNK_BYTES + 100);
    await expect(
      store.chunk({ sessionId: SESSION, uploadId: big.uploadId, offset: 0, chunkBase64: b64(oversized) }),
    ).rejects.toThrow(/maxChunkBytes/);

    // 前面的失败没有推进状态：offset 0 仍然可用
    const ok = await store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: b64('abcd') });
    expect(ok.receivedBytes).toBe(4);
  });

  it('拒绝偏移跳跃、部分重叠和超过声明大小，错误中带期望偏移', async () => {
    const started = await begin('offset.bin', 8);
    const uploadId = started.uploadId;

    await expect(
      store.chunk({ sessionId: SESSION, uploadId, offset: 2, chunkBase64: b64('ab') }),
    ).rejects.toThrow(/offset mismatch: expected 0/);

    const over = await begin('declared.bin', 4);
    await expect(
      store.chunk({ sessionId: SESSION, uploadId: over.uploadId, offset: 0, chunkBase64: b64('abcde') }),
    ).rejects.toThrow(/exceeds declared size 4/);

    await store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: b64('abcd') });

    await expect(
      store.chunk({ sessionId: SESSION, uploadId, offset: 2, chunkBase64: b64('cdef') }),
    ).rejects.toThrow(/overlaps already received bytes; expected offset 4/);

    await expect(
      store.chunk({ sessionId: SESSION, uploadId, offset: 4, chunkBase64: b64('efgh') }),
    ).resolves.toMatchObject({ receivedBytes: 8 });
  });

  it('重复提交相同块幂等成功，内容不同则报错', async () => {
    const started = await begin('retry.bin', 8);
    const uploadId = started.uploadId;

    await store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: b64('abcd') });

    const retry = await store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: b64('abcd') });
    expect(retry).toMatchObject({ offset: 0, chunkBytes: 4, receivedBytes: 4 });

    await expect(
      store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: b64('abce') }),
    ).rejects.toThrow(/does not match already received bytes/);

    await store.chunk({ sessionId: SESSION, uploadId, offset: 4, chunkBase64: b64('efgh') });
    const finished = await store.finish({ sessionId: SESSION, uploadId });
    expect(finished.sha256).toBe(sha256(Buffer.from('abcdefgh')));
    expect(await readFile(join(workspace, 'retry.bin'), 'utf8')).toBe('abcdefgh');
  });
});

describe('UploadStore finish 完整性、路径变化与幂等', () => {
  it('未收齐或 sha256 不匹配时报错且不修改目标，暂存保留', async () => {
    const target = join(workspace, 'existing.txt');
    await writeFile(target, 'old-content');

    const started = await begin('existing.txt', 4);
    await store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 0, chunkBase64: b64('ab') });

    await expect(store.finish({ sessionId: SESSION, uploadId: started.uploadId })).rejects.toThrow(
      /upload incomplete: received 2 of 4 bytes/,
    );
    expect(await readFile(target, 'utf8')).toBe('old-content');

    await store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 2, chunkBase64: b64('cd') });

    await expect(
      store.finish({ sessionId: SESSION, uploadId: started.uploadId, sha256: '0'.repeat(64) }),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(await readFile(target, 'utf8')).toBe('old-content');
    expect(await readdir(workspace)).toEqual(['existing.txt']);
    expect(await partFiles()).toHaveLength(1);

    const finished = await store.finish({ sessionId: SESSION, uploadId: started.uploadId });
    expect(finished.sha256).toBe(sha256(Buffer.from('abcd')));
    expect(await readFile(target, 'utf8')).toBe('abcd');
  });

  it('目标真实路径在上传期间变化时 finish fail closed', async () => {
    const other = join(workspace, 'other.bin');
    await writeFile(other, 'secure');
    const started = await begin('link.bin', 4);
    await store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 0, chunkBase64: b64('abcd') });

    await symlink(other, join(workspace, 'link.bin'));

    await expect(store.finish({ sessionId: SESSION, uploadId: started.uploadId })).rejects.toThrow(
      /target path changed during upload/,
    );
    expect(await readFile(other, 'utf8')).toBe('secure');
    expect(await readdir(workspace)).toEqual(['link.bin', 'other.bin']);
  });

  it('finish 时目标是目录则报错且保留目录与暂存', async () => {
    const started = await begin('adir', 1);
    await store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 0, chunkBase64: b64('x') });
    await mkdir(join(workspace, 'adir'));

    await expect(store.finish({ sessionId: SESSION, uploadId: started.uploadId })).rejects.toThrow(
      /not a regular file \(directory\)/,
    );
    expect((await stat(join(workspace, 'adir'))).isDirectory()).toBe(true);
    expect(await partFiles()).toHaveLength(1);
  });

  it('完成后的重复 finish 返回缓存结果，chunk/abort 与过期后明确报错', async () => {
    const bytes = Buffer.from('done');
    const { started, finished } = await uploadBytes('done.bin', bytes, 2);
    const uploadId = started.uploadId;

    expect(await store.finish({ sessionId: SESSION, uploadId, sha256: sha256(bytes) })).toEqual(finished);
    await expect(
      store.finish({ sessionId: SESSION, uploadId, sha256: 'f'.repeat(64) }),
    ).rejects.toThrow(/does not match the completed upload/);
    await expect(
      store.chunk({ sessionId: SESSION, uploadId, offset: 0, chunkBase64: b64('x') }),
    ).rejects.toThrow(/already completed/);
    await expect(store.abort({ sessionId: SESSION, uploadId })).rejects.toThrow(/already completed/);

    now += UPLOAD_COMPLETED_TTL_MS + 1;
    await expect(store.finish({ sessionId: SESSION, uploadId })).rejects.toThrow(/not found or expired/);
    expect(await readFile(join(workspace, 'done.bin'))).toEqual(bytes);
  });
});

describe('UploadStore 上限、TTL 与清理', () => {
  it('活跃上传达到并发上限后拒绝新 begin，finish/abort 释放名额', async () => {
    const ids: string[] = [];
    for (let index = 0; index < MAX_ACTIVE_UPLOADS; index += 1) {
      ids.push((await begin(`many-${index}.bin`, 0)).uploadId);
    }
    await expect(begin('overflow.bin', 0)).rejects.toThrow(/too many active uploads/);
    await store.finish({ sessionId: SESSION, uploadId: ids[0]! });
    await expect(begin('after-finish.bin', 0)).resolves.toMatchObject({ uploadId: expect.stringMatching(/^upl_/) });
    await store.abort({ sessionId: SESSION, uploadId: ids[1]! });
    await expect(begin('after-abort.bin', 0)).resolves.toMatchObject({ uploadId: expect.stringMatching(/^upl_/) });
  });

  it('全局暂存配额按声明大小预留，abort/过期后释放', async () => {
    const perFile = MAX_UPLOAD_BYTES; // 256 MiB × 4 = 1 GiB 配额上限
    const full = Math.floor(MAX_TOTAL_ACTIVE_BYTES / perFile);
    const ids: string[] = [];
    for (let index = 0; index < full; index += 1) {
      ids.push((await begin(`quota-${index}.bin`, perFile)).uploadId);
    }
    await expect(begin('quota-over.bin', 1)).rejects.toThrow(/quota exceeded/);
    await expect(store.assertCanBegin(MAX_UPLOAD_BYTES)).rejects.toThrow(/quota exceeded/);

    await store.abort({ sessionId: SESSION, uploadId: ids[0]! });
    await expect(begin('quota-after-abort.bin', perFile)).resolves.toMatchObject({ size: perFile });
  });

  it('空闲 30 分钟后过期，清理暂存并释放额度', async () => {
    const started = await begin('idle.bin', 8);
    await store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 0, chunkBase64: b64('abcd') });
    expect(await partFiles()).toHaveLength(1);

    now += UPLOAD_IDLE_TTL_MS + 1;
    await expect(
      store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 4, chunkBase64: b64('efgh') }),
    ).rejects.toThrow(/not found or expired/);
    expect(await partFiles()).toEqual([]);
  });

  it('持续发块也不能超过 2 小时绝对寿命', async () => {
    const started = await begin('absolute.bin', 10);
    // 每 20 分钟发 1 字节，持续刷新 lastActivityAt，但 createdAt 不变
    for (let index = 0; index < 5; index += 1) {
      now += 20 * 60 * 1000;
      await store.chunk({
        sessionId: SESSION,
        uploadId: started.uploadId,
        offset: index,
        chunkBase64: b64(Buffer.from([index + 1])),
      });
    }
    now = 1_000_000 + UPLOAD_ABSOLUTE_TTL_MS + 1;
    await expect(
      store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 5, chunkBase64: b64(Buffer.from([6])) }),
    ).rejects.toThrow(/not found or expired/);
    expect(await partFiles()).toEqual([]);
  });

  it('session 隔离：其他 session 不能操作上传；clearSession 只清理该会话', async () => {
    const sessionA = 'ses_uploadtest000A';
    const sessionB = 'ses_uploadtest000B';
    const a1 = await begin('a1.bin', 2, sessionA);
    const a2 = await begin('a2.bin', 2, sessionA);
    const b1 = await begin('b1.bin', 2, sessionB);

    await expect(
      store.chunk({ sessionId: sessionB, uploadId: a1.uploadId, offset: 0, chunkBase64: b64('xx') }),
    ).rejects.toThrow(/does not belong to this session/);

    await store.clearSession(sessionA);
    await expect(
      store.chunk({ sessionId: sessionA, uploadId: a1.uploadId, offset: 0, chunkBase64: b64('xx') }),
    ).rejects.toThrow(/not found or expired/);
    await expect(
      store.chunk({ sessionId: sessionA, uploadId: a2.uploadId, offset: 0, chunkBase64: b64('xx') }),
    ).rejects.toThrow(/not found or expired/);

    await store.chunk({ sessionId: sessionB, uploadId: b1.uploadId, offset: 0, chunkBase64: b64('ok') });
    const finished = await store.finish({ sessionId: sessionB, uploadId: b1.uploadId });
    expect(finished.bytes).toBe(2);
    expect(await partFiles()).toEqual([]);
  });

  it('clearAll 清空内存状态与目录中的孤儿 .part 文件', async () => {
    const started = await begin('active.bin', 4);
    await mkdir(uploadsDir(), { recursive: true });
    await writeFile(join(uploadsDir(), 'upl_orphan.part'), 'stale');
    await writeFile(join(uploadsDir(), 'notes.txt'), 'keep');

    await store.clearAll();

    expect(await partFiles()).toEqual([]);
    expect(await readdir(uploadsDir())).toEqual(['notes.txt']);
    await expect(
      store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 0, chunkBase64: b64('x') }),
    ).rejects.toThrow(/not found or expired/);
  });

  it('暂存文件缺失时 chunk 返回受控错误，abort 仍可收尾', async () => {
    const started = await begin('missing.bin', 1);
    await rm(join(uploadsDir(), `${started.uploadId}.part`));
    await expect(
      store.chunk({ sessionId: SESSION, uploadId: started.uploadId, offset: 0, chunkBase64: b64('x') }),
    ).rejects.toThrow(/could not write upload chunk/);
    const aborted = await store.abort({ sessionId: SESSION, uploadId: started.uploadId });
    expect(aborted).toEqual({ uploadId: started.uploadId, aborted: true, removedBytes: 0 });
    await expect(access(join(workspace, 'missing.bin'))).rejects.toThrow();
  });
});
