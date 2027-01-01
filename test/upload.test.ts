import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { uploadSchema } from '../src/tools/upload.js';
import { MAX_TOTAL_ACTIVE_BYTES, MAX_UPLOAD_BYTES } from '../src/uploads.js';
import {
  approvalRetryBody,
  createHarness,
  expectApproval,
  expectError,
  expectOk,
  toOutcome,
  type Harness,
} from './harness.js';

const schemaBase = { sessionId: 'ses_abc123def456', action: 'begin', path: 'a.bin', size: 4 };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('upload 入参', () => {
  it('接受四种动作的最小参数', () => {
    expect(uploadSchema.safeParse(schemaBase).success).toBe(true);
    expect(
      uploadSchema.safeParse({ sessionId: 'ses_abc123def456', action: 'chunk', uploadId: 'upl_x', offset: 0, chunkBase64: 'AAECAw==' }).success,
    ).toBe(true);
    expect(
      uploadSchema.safeParse({ sessionId: 'ses_abc123def456', action: 'finish', uploadId: 'upl_x', sha256: 'a'.repeat(64) }).success,
    ).toBe(true);
    expect(uploadSchema.safeParse({ sessionId: 'ses_abc123def456', action: 'abort', uploadId: 'upl_x' }).success).toBe(true);
  });

  it('拒绝未知字段、旧式 content/delivery、非法 sha256 与越界 size', () => {
    expect(uploadSchema.safeParse({ ...schemaBase, content: 'x' }).success).toBe(false);
    expect(uploadSchema.safeParse({ ...schemaBase, delivery: 'base64' }).success).toBe(false);
    expect(uploadSchema.safeParse({ ...schemaBase, action: 'status' }).success).toBe(false);
    expect(uploadSchema.safeParse({ ...schemaBase, size: -1 }).success).toBe(false);
    expect(uploadSchema.safeParse({ ...schemaBase, size: MAX_UPLOAD_BYTES + 1 }).success).toBe(false);
    expect(uploadSchema.safeParse({ sessionId: 'ses_abc123def456', action: 'finish', uploadId: 'upl_x', sha256: 'not-hex' }).success).toBe(false);
  });
});

let h: Harness;
let sessionId: string;

const outsideName = (name: string) => `${basename(h.workspace)}-${name}`;
const outsideFile = (name: string) => join(h.workspace, '..', outsideName(name));

const callUpload = (args: Record<string, unknown>) => h.callTool('upload', { sessionId, ...args });
const uploadsDir = () => join(h.home, 'uploads');
const partFiles = async () => {
  try {
    return (await readdir(uploadsDir())).filter((name) => name.endsWith('.part'));
  } catch {
    return [];
  }
};

async function uploadViaTool(path: string, bytes: Buffer, chunkSize = 4) {
  const started = expectOk(await callUpload({ action: 'begin', path, size: bytes.length }));
  const uploadId = started['uploadId'] as string;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    const chunk = expectOk(
      await callUpload({ action: 'chunk', uploadId, offset, chunkBase64: slice.toString('base64') }),
    );
    expect(chunk['receivedBytes']).toBe(Math.min(offset + slice.length, bytes.length));
  }
  const finished = expectOk(
    await callUpload({ action: 'finish', uploadId, sha256: sha256(bytes) }),
  );
  return { uploadId, started, finished };
}

beforeEach(async () => {
  h = await createHarness();
  const created = expectOk(
    await h.callTool('session', { action: 'create', workspace: h.workspace }),
  );
  sessionId = created['sessionId'] as string;
});

afterEach(async () => {
  await h.cleanup();
});

describe('upload 工具基础行为', () => {
  it('工具列表包含 upload，描述与 inputSchema 暴露动作和分块参数', async () => {
    const tools = await h.listTools();
    const upload = tools.find((tool) => tool.name === 'upload');
    expect(upload).toBeDefined();
    expect(upload?.description).toContain('chunkBase64');
    expect(upload?.description).toContain('maxChunkBytes');
    expect(upload?.description).toContain('sha256');
    expect(upload?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    const properties = upload?.inputSchema['properties'] as Record<string, unknown>;
    expect(properties).toHaveProperty('action');
    expect(properties).toHaveProperty('chunkBase64');
    expect(tools.map((tool) => tool.name)).toContain('write');
    expect(tools.map((tool) => tool.name)).toContain('fetch');
  });

  it('workspace 内分块上传二进制文件，日志与 history 不记录载荷', async () => {
    const bytes = Buffer.from('UPLOAD-SECRET-PAYLOAD-1234');
    const encoded = bytes.toString('base64');
    const { uploadId, started, finished } = await uploadViaTool('secret.bin', bytes);

    expect(uploadId).toMatch(/^upl_/);
    expect(started).toMatchObject({
      path: join(h.workspace, 'secret.bin'),
      size: bytes.length,
      receivedBytes: 0,
      maxChunkBytes: 1024 * 1024,
    });
    expect(finished).toEqual({
      path: join(h.workspace, 'secret.bin'),
      bytes: bytes.length,
      created: true,
      sha256: sha256(bytes),
    });
    expect(await readFile(join(h.workspace, 'secret.bin'))).toEqual(bytes);
    expect(await partFiles()).toEqual([]);

    const session = expectOk(await h.callTool('session', { action: 'get', sessionId }));
    const history = JSON.stringify(session['history']);
    expect(history).toContain('upload');
    expect(history).not.toContain('UPLOAD-SECRET-PAYLOAD-1234');
    expect(history).not.toContain(encoded);
    expect(h.logs.join('\n')).not.toContain('UPLOAD-SECRET-PAYLOAD-1234');
    expect(h.logs.join('\n')).not.toContain(encoded);
  });

  it('0 字节文件可 begin 后直接 finish', async () => {
    const started = expectOk(await callUpload({ action: 'begin', path: 'empty.bin', size: 0 }));
    const finished = expectOk(await callUpload({ action: 'finish', uploadId: started['uploadId'] }));
    expect(finished).toEqual({
      path: join(h.workspace, 'empty.bin'),
      bytes: 0,
      created: true,
      sha256: sha256(Buffer.alloc(0)),
    });
    expect(await readFile(join(h.workspace, 'empty.bin'))).toEqual(Buffer.alloc(0));
  });

  it('目标是目录时 begin 报错且不创建暂存目录', async () => {
    await mkdir(join(h.workspace, 'adir'));
    expect(expectError(await callUpload({ action: 'begin', path: 'adir', size: 1 }))).toMatch(/directory/);
    expect(await partFiles()).toEqual([]);
  });

  it('拒绝与动作无关的字段', async () => {
    expect(
      expectError(await callUpload({ action: 'begin', path: 'x.bin', size: 1, uploadId: 'upl_early' })),
    ).toMatch(/does not accept: uploadId/);

    const started = expectOk(await callUpload({ action: 'begin', path: 'x.bin', size: 1 }));
    const uploadId = started['uploadId'] as string;
    expect(
      expectError(await callUpload({ action: 'chunk', uploadId, offset: 0, chunkBase64: 'eA==', path: 'y.bin' })),
    ).toMatch(/does not accept: path/);
    expect(
      expectError(await callUpload({ action: 'finish', uploadId, chunkBase64: 'eA==' })),
    ).toMatch(/does not accept: chunkBase64/);
    expect(
      expectError(await callUpload({ action: 'abort', uploadId, offset: 0 })),
    ).toMatch(/does not accept: offset/);
  });

  it('session close 清理该会话未完成上传，resume 后 uploadId 失效', async () => {
    const started = expectOk(await callUpload({ action: 'begin', path: 'pending.bin', size: 4 }));
    const uploadId = started['uploadId'] as string;
    expectOk(await callUpload({ action: 'chunk', uploadId, offset: 0, chunkBase64: Buffer.from('ab').toString('base64') }));
    expect(await partFiles()).toHaveLength(1);

    expectOk(await h.callTool('session', { action: 'close', sessionId }));
    expect(await partFiles()).toEqual([]);

    expectOk(await h.callTool('session', { action: 'resume', sessionId }));
    expect(
      expectError(await callUpload({ action: 'chunk', uploadId, offset: 2, chunkBase64: Buffer.from('cd').toString('base64') })),
    ).toMatch(/not found or expired/);
  });

  it('上传期间目标真实路径变化时 finish fail closed', async () => {
    const other = join(h.workspace, 'other.bin');
    await writeFile(other, 'secure');
    const started = expectOk(await callUpload({ action: 'begin', path: 'link.bin', size: 1 }));
    const uploadId = started['uploadId'] as string;
    expectOk(await callUpload({ action: 'chunk', uploadId, offset: 0, chunkBase64: Buffer.from('x').toString('base64') }));
    await symlink(other, join(h.workspace, 'link.bin'));

    expect(expectError(await callUpload({ action: 'finish', uploadId }))).toMatch(/target path changed/);
    expect(await readFile(other, 'utf8')).toBe('secure');
    expectOk(await callUpload({ action: 'abort', uploadId }));
    expect(await partFiles()).toEqual([]);
  });
});

describe('upload workspace 边界审批', () => {
  it('workspace 外 begin 需审批；取消无副作用；确认后分块完成且不再审批', async () => {
    const outsideDir = join(h.workspace, '..', outsideName('upload-outside-dir'));
    const outside = join(outsideDir, 'file.bin');
    const bytes = Buffer.from([0, 1, 2, 255]);
    const beginArgs = { action: 'begin', path: outside, size: bytes.length };

    const first = await callUpload(beginArgs);
    const card = expectApproval(first);
    const flat = h.logs.join('\n').replace(/[│\s]+/g, '');
    expect(flat).toContain('upload.outside-workspace');
    expect(flat).toContain(`bytes${bytes.length}`);
    await expect(access(outsideDir)).rejects.toThrow();
    expect(await partFiles()).toEqual([]);

    const cancelled = toOutcome(
      await h.client.send(approvalRetryBody('upload', { sessionId, ...beginArgs }, card.approvalToken, { decision: 'cancel' })),
    );
    expect(cancelled.isError).toBe(true);
    expect(cancelled.text).toMatch(/取消/);
    await expect(access(outside)).rejects.toThrow();
    expect(await partFiles()).toEqual([]);

    const approved = expectOk(await h.callToolApproving('upload', { sessionId, ...beginArgs }));
    const uploadId = approved['uploadId'] as string;
    expect(approved['path']).toBe(outside);

    for (let offset = 0; offset < bytes.length; offset += 2) {
      const slice = bytes.subarray(offset, offset + 2);
      const chunk = await callUpload({ action: 'chunk', uploadId, offset, chunkBase64: slice.toString('base64') });
      expect(expectOk(chunk)['receivedBytes']).toBe(Math.min(offset + slice.length, bytes.length));
    }
    const finished = expectOk(await callUpload({ action: 'finish', uploadId, sha256: sha256(bytes) }));
    expect(finished).toMatchObject({ path: outside, bytes: bytes.length, created: true });
    expect(await readFile(outside)).toEqual(bytes);
    expect(await partFiles()).toEqual([]);

    await rm(outsideDir, { recursive: true, force: true });
  });

  it('修改 path/size 使旧 approvalToken 失效', async () => {
    const outside = outsideFile('upload-tamper.bin');
    const token = expectApproval(await callUpload({ action: 'begin', path: outside, size: 4 })).approvalToken;

    const changed = { sessionId, action: 'begin', path: outside, size: 5 };
    const retry = toOutcome(await h.client.send(approvalRetryBody('upload', changed, token)));

    expect(retry.isError).toBe(true);
    expect(retry.text).toMatch(/不匹配/);
    await expect(access(outside)).rejects.toThrow();
    expect(await partFiles()).toEqual([]);
  });

  it('配额不足在审批前直接拒绝，不返回审批卡片', async () => {
    const count = Math.floor(MAX_TOTAL_ACTIVE_BYTES / MAX_UPLOAD_BYTES);
    for (let index = 0; index < count; index += 1) {
      expectOk(await callUpload({ action: 'begin', path: `quota-${index}.bin`, size: MAX_UPLOAD_BYTES }));
    }
    const outside = outsideFile('upload-quota.bin');
    expect(expectError(await callUpload({ action: 'begin', path: outside, size: 1 }))).toMatch(/quota exceeded/);
    await expect(access(outside)).rejects.toThrow();
  });
});

describe('upload 真实 HTTP 传输', () => {
  it('1 MiB 块通过真实 /mcp 传输且不触发 4 MiB 请求体上限；workspace 外审批后完成上传', async () => {
    const http = await h.startHttpServer();
    const outsideDir = join(h.workspace, '..', outsideName('upload-http-outside-dir'));
    const outside = join(outsideDir, 'artifact.bin');
    try {
      const large = Buffer.alloc(1024 * 1024 + 37);
      for (let index = 0; index < large.length; index += 1) large[index] = index % 251;
      const beginLarge = expectOk(
        await http.client.callTool('upload', { sessionId, action: 'begin', path: 'http-large.bin', size: large.length }),
      );
      const largeId = beginLarge['uploadId'] as string;
      const first = large.subarray(0, 1024 * 1024);
      const rest = large.subarray(1024 * 1024);
      const chunk1 = expectOk(
        await http.client.callTool('upload', {
          sessionId,
          action: 'chunk',
          uploadId: largeId,
          offset: 0,
          chunkBase64: first.toString('base64'),
        }),
      );
      expect(chunk1['receivedBytes']).toBe(first.length);
      expectOk(
        await http.client.callTool('upload', {
          sessionId,
          action: 'chunk',
          uploadId: largeId,
          offset: first.length,
          chunkBase64: rest.toString('base64'),
        }),
      );
      const finishedLarge = expectOk(
        await http.client.callTool('upload', { sessionId, action: 'finish', uploadId: largeId, sha256: sha256(large) }),
      );
      expect(finishedLarge).toMatchObject({ bytes: large.length, created: true });
      expect(await readFile(join(h.workspace, 'http-large.bin'))).toEqual(large);

      const outsideBytes = Buffer.from([0, 255, 1, 2, 3]);
      const beginArgs = { sessionId, action: 'begin', path: outside, size: outsideBytes.length };
      const card = expectApproval(await http.client.callTool('upload', beginArgs));
      await expect(access(outsideDir)).rejects.toThrow();
      expect(await partFiles()).toEqual([]);

      const approved = expectOk(
        toOutcome(await http.client.send(approvalRetryBody('upload', beginArgs, card.approvalToken))),
      );
      const outsideId = approved['uploadId'] as string;
      expectOk(
        await http.client.callTool('upload', {
          sessionId,
          action: 'chunk',
          uploadId: outsideId,
          offset: 0,
          chunkBase64: outsideBytes.toString('base64'),
        }),
      );
      const finishedOutside = expectOk(
        await http.client.callTool('upload', {
          sessionId,
          action: 'finish',
          uploadId: outsideId,
          sha256: sha256(outsideBytes),
        }),
      );
      expect(finishedOutside).toMatchObject({ path: outside, bytes: outsideBytes.length, created: true });
      expect(await readFile(outside)).toEqual(outsideBytes);
      expect(await partFiles()).toEqual([]);
    } finally {
      await http.close();
      await rm(outsideDir, { recursive: true, force: true });
    }
  }, 30000);
});
