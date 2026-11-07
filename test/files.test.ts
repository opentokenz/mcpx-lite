import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectFetchable, mimeTypeFor } from '../src/files.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcpx-lite-files-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('inspectFetchable', () => {
  it('返回普通文件的 stat', async () => {
    const path = join(root, 'notes.txt');
    await writeFile(path, 'hello\n', 'utf8');

    const info = await inspectFetchable(path);

    expect(info.isFile()).toBe(true);
    expect(info.size).toBe(6);
  });

  it('目录报错，不返回 stat', async () => {
    await mkdir(join(root, 'adir'), { recursive: true });

    await expect(inspectFetchable(join(root, 'adir'))).rejects.toThrow(/not a regular file/);
  });

  it('不存在的文件报错', async () => {
    await expect(inspectFetchable(join(root, 'missing'))).rejects.toThrow(/does not exist/);
  });
});

describe('mimeTypeFor', () => {
  it('按扩展名推断 MIME', () => {
    expect(mimeTypeFor('report.pdf')).toBe('application/pdf');
    expect(mimeTypeFor('plan.xlsx')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  });

  it('未知扩展名兜底为 octet-stream', () => {
    expect(mimeTypeFor('blob.unknownext')).toBe('application/octet-stream');
  });
});
