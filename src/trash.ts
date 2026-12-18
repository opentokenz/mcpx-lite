import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCallback);

export interface TrashBackend {
  trash(path: string): Promise<void>;
}

export type TrashExecFile = (
  file: string,
  args: string[],
  options?: { windowsHide?: boolean },
) => Promise<unknown>;

export interface SystemTrashBackendOptions {
  platform?: NodeJS.Platform;
  execFile?: TrashExecFile;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

const MACOS_JXA_TRASH = [
  "ObjC.import('Foundation');",
  'function run(argv) {',
  '  const url = $.NSURL.fileURLWithPath(argv[0]);',
  '  const err = Ref();',
  '  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, err)) {',
  '    throw new Error(ObjC.unwrap(err[0].localizedDescription));',
  '  }',
  '}',
].join('\n');

function isEnoentCode(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT');
}

function buildWindowsRecycleBinCommand(targetPath: string): string {
  const pathBase64 = Buffer.from(targetPath, 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${pathBase64}'))`,
    'if (Test-Path -LiteralPath $p) {',
    '  if (Test-Path -LiteralPath $p -PathType Container) {',
    "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '  } else {',
    "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '  }',
    '}',
  ].join('\n');
  return Buffer.from(script, 'utf16le').toString('base64');
}

function formatTrashDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function moveToXdgTrash(target: string, env: NodeJS.ProcessEnv, homeDir: string): Promise<void> {
  const dataHome = env['XDG_DATA_HOME']?.trim() || join(homeDir, '.local', 'share');
  const trashDir = join(dataHome, 'Trash');
  const filesDir = join(trashDir, 'files');
  const infoDir = join(trashDir, 'info');
  await mkdir(filesDir, { recursive: true });
  await mkdir(infoDir, { recursive: true });

  const name = `${basename(target)}.${randomUUID()}`;
  const destination = join(filesDir, name);
  const infoPath = join(infoDir, `${name}.trashinfo`);
  const infoContent = [
    '[Trash Info]',
    `Path=${encodeURI(target)}`,
    `DeletionDate=${formatTrashDate(new Date())}`,
    '',
  ].join('\n');

  await writeFile(infoPath, infoContent, { encoding: 'utf8', flag: 'wx' });
  try {
    await rename(target, destination);
  } catch (error) {
    await unlink(infoPath).catch(() => {});
    throw error;
  }
}

export function createSystemTrashBackend(options: SystemTrashBackendOptions = {}): TrashBackend {
  const platform = options.platform ?? process.platform;
  const execFile = options.execFile ?? execFileAsync;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();

  return {
    trash: async (path) => {
      const target = resolve(path);

      if (platform === 'darwin') {
        try {
          await execFile('/usr/bin/trash', ['-s', target]);
          return;
        } catch (error) {
          if (!isEnoentCode(error)) throw error;
        }
        await execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MACOS_JXA_TRASH, '--', target]);
        return;
      }

      if (platform === 'win32') {
        const encoded = buildWindowsRecycleBinCommand(target);
        await execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { windowsHide: true },
        );
        return;
      }

      try {
        await execFile('gio', ['trash', '--', target]);
        return;
      } catch (error) {
        if (!isEnoentCode(error)) throw error;
      }
      await moveToXdgTrash(target, env, homeDir);
    },
  };
}
