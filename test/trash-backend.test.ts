import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSystemTrashBackend } from '../src/trash.js';

describe('system trash backend', () => {
  it('macOS 直接调用原生 /usr/bin/trash -s 且不展开通配符', async () => {
    const execFile = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const backend = createSystemTrashBackend({ platform: 'darwin', execFile });

    const target = resolve('/tmp/a*');
    await backend.trash(target);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledWith('/usr/bin/trash', ['-s', target]);
  });

  it('macOS 缺少 /usr/bin/trash 时回退到原生 osascript JXA', async () => {
    const execFile = vi.fn(async (file: string) => {
      if (file === '/usr/bin/trash') {
        const error = new Error('spawn /usr/bin/trash ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return { stdout: '', stderr: '' };
    });
    const backend = createSystemTrashBackend({ platform: 'darwin', execFile });

    const target = resolve('/tmp/older-macos.txt');
    await backend.trash(target);

    expect(execFile).toHaveBeenNthCalledWith(1, '/usr/bin/trash', ['-s', target]);
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      '/usr/bin/osascript',
      expect.arrayContaining(['-l', 'JavaScript', '-e', '--', target]),
    );
  });

  it('macOS /usr/bin/trash 非 ENOENT 错误直接透传', async () => {
    const execFile = vi.fn(async () => {
      const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    });
    const backend = createSystemTrashBackend({ platform: 'darwin', execFile });

    await expect(backend.trash('/tmp/protected.txt')).rejects.toThrow('EACCES');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('Windows 直接调用 PowerShell 原生回收站 API', async () => {
    const execFile = vi.fn(async (_file: string, _args: string[], _opts?: { windowsHide?: boolean }) => ({ stdout: '', stderr: '' }));
    const backend = createSystemTrashBackend({ platform: 'win32', execFile });

    await backend.trash('/tmp/win-item*.txt');

    expect(execFile).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execFile.mock.calls[0]!;
    expect(file).toBe('powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(opts).toEqual({ windowsHide: true });
    const decoded = Buffer.from(args[3]!, 'base64').toString('utf16le');
    expect(decoded).toContain('SendToRecycleBin');
    expect(decoded).toContain('Test-Path -LiteralPath');
  });

  it('Linux 优先调用 gio trash --', async () => {
    const execFile = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const backend = createSystemTrashBackend({ platform: 'linux', execFile });

    const target = resolve('/tmp/linux-item.txt');
    await backend.trash(target);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledWith('gio', ['trash', '--', target]);
  });

  it('Linux 缺少 gio 时按 FreeDesktop Trash 规范移动到 XDG_DATA_HOME/Trash', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'mcpx-lite-xdg-trash-'));
    const xdgData = join(temp, 'xdg-data');
    const target = join(temp, 'sample file.txt');
    await writeFile(target, 'hello-trash\n', 'utf8');

    const execFile = vi.fn(async () => {
      const error = new Error('spawn gio ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    });

    try {
      const backend = createSystemTrashBackend({
        platform: 'linux',
        execFile,
        env: { XDG_DATA_HOME: xdgData },
        homeDir: temp,
      });

      await backend.trash(target);

      await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' });
      const files = await readdir(join(xdgData, 'Trash', 'files'));
      const infos = await readdir(join(xdgData, 'Trash', 'info'));
      expect(files).toHaveLength(1);
      expect(infos).toEqual([`${files[0]}.trashinfo`]);
      expect(await readFile(join(xdgData, 'Trash', 'files', files[0]!), 'utf8')).toBe('hello-trash\n');
      const infoText = await readFile(join(xdgData, 'Trash', 'info', infos[0]!), 'utf8');
      expect(infoText).toContain('[Trash Info]');
      expect(infoText).toContain(`Path=${encodeURI(target)}`);
      expect(infoText).toMatch(/DeletionDate=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
