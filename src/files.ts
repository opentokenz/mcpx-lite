import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { lookup } from 'mime-types';
import { ToolError } from './errors.js';

/** 按扩展名推断 MIME（fetch 内联交付使用）。 */
export function mimeTypeFor(path: string): string {
  return lookup(path) || 'application/octet-stream';
}

/**
 * 校验获取目标：必须存在且是普通文件；返回 stat 结果。
 * 无副作用，fetch 工具在向用户确认之前先用它做前置检查。
 */
export async function inspectFetchable(path: string): Promise<Stats> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new ToolError(`file does not exist: ${path}`);
  }
  if (!info.isFile()) throw new ToolError(`not a regular file: ${path}`);
  return info;
}
