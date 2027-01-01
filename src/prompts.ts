import { readFile } from 'node:fs/promises';
import defaults from '../prompts.json' with { type: 'json' };
import { errorMessage, ToolError } from './errors.js';

export interface PromptInstructions {
  common: string[];
  approvalsOn: string[];
  approvalsOff: string[];
}

/** 可配置的工具描述：键就是 MCP 工具名。 */
export const TOOL_NAMES = [
  'session',
  'report',
  'skills',
  'mcp_tool',
  'read',
  'write',
  'edit',
  'trash',
  'shell',
  'fetch',
  'upload',
] as const;

export type ToolPrompts = Record<(typeof TOOL_NAMES)[number], string>;

export interface PromptConfig {
  instructions: PromptInstructions;
  tools: ToolPrompts;
}

const INSTRUCTION_KEYS = ['common', 'approvalsOn', 'approvalsOff'] as const;

/**
 * 仓库根目录的 prompts.json 是唯一默认值来源：构建时内联进可执行文件，
 * 安装时创建稀疏覆盖文件 `~/.mcpx-lite/prompts.json`，用户只写需要覆盖的字段。
 */
export const DEFAULT_PROMPTS: PromptConfig = normalize(defaults, 'bundled prompts.json');

/** 网关提示词：审批开关只决定追加哪一段，common 两段共用。 */
export function createInstructions(prompts: PromptConfig = DEFAULT_PROMPTS, approvalsEnabled = true): string {
  const { common, approvalsOn, approvalsOff } = prompts.instructions;
  return [...common, ...(approvalsEnabled ? approvalsOn : approvalsOff)].join('\n');
}

/** 用配置里的描述覆盖工具默认描述，返回新数组，不修改传入的工具定义。 */
export function applyToolPrompts<T extends { name: string; description: string }>(
  tools: T[],
  prompts: PromptConfig,
): T[] {
  return tools.map((tool) => ({
    ...tool,
    description: prompts.tools[tool.name as keyof ToolPrompts] ?? tool.description,
  }));
}

/** 读取用户配置；文件不存在时使用内置默认值，存在但非法时拒绝启动。 */
export async function loadPrompts(opts: { path: string }): Promise<PromptConfig> {
  let text: string;
  try {
    text = await readFile(opts.path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return DEFAULT_PROMPTS;
    throw new ToolError(`could not read prompts file ${opts.path}: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ToolError(`invalid prompts JSON ${opts.path}: ${errorMessage(error)}`);
  }

  return normalize(parsed, opts.path, DEFAULT_PROMPTS);
}

/**
 * 校验并合并配置：只允许覆盖已知字段，未知字段直接报错（拼错名字比静默失效好排查）。
 * 内置默认值必须自带全部字段，用户配置可以只写要覆盖的部分。
 */
function normalize(value: unknown, path: string, base?: PromptConfig): PromptConfig {
  if (!isRecord(value)) throw new ToolError(`invalid prompts ${path}: expected a JSON object`);

  for (const key of Object.keys(value)) {
    if (key !== 'instructions' && key !== 'tools') {
      throw new ToolError(`unknown prompts field "${key}" in ${path}`);
    }
  }

  return {
    instructions: normalizeInstructions(value['instructions'], path, base?.instructions),
    tools: normalizeTools(value['tools'], path, base?.tools),
  };
}

function normalizeInstructions(
  value: unknown,
  path: string,
  base?: PromptInstructions,
): PromptInstructions {
  if (value === undefined) {
    if (!base) throw new ToolError(`prompts ${path} is missing "instructions"`);
    return base;
  }
  if (!isRecord(value)) throw new ToolError(`invalid prompts ${path}: instructions must be an object`);

  for (const key of Object.keys(value)) {
    if (!(INSTRUCTION_KEYS as readonly string[]).includes(key)) {
      throw new ToolError(`unknown instructions field "${key}" in ${path}`);
    }
  }

  return {
    common: textLines(value['common'], base?.common, 'instructions.common', path),
    approvalsOn: textLines(value['approvalsOn'], base?.approvalsOn, 'instructions.approvalsOn', path),
    approvalsOff: textLines(value['approvalsOff'], base?.approvalsOff, 'instructions.approvalsOff', path),
  };
}

function normalizeTools(value: unknown, path: string, base?: ToolPrompts): ToolPrompts {
  if (value === undefined) {
    if (!base) throw new ToolError(`prompts ${path} is missing "tools"`);
    return base;
  }
  if (!isRecord(value)) throw new ToolError(`invalid prompts ${path}: tools must be an object`);

  const tools = base ? { ...base } : ({} as ToolPrompts);
  for (const [name, raw] of Object.entries(value)) {
    if (!(TOOL_NAMES as readonly string[]).includes(name)) {
      throw new ToolError(`unknown tool prompt "${name}" in ${path}`);
    }
    tools[name as keyof ToolPrompts] = text(raw, `tools.${name}`, path);
  }

  if (!base) {
    const missing = TOOL_NAMES.filter((name) => !(name in tools));
    if (missing.length > 0) throw new ToolError(`prompts ${path} is missing tools: ${missing.join(', ')}`);
  }

  return tools;
}

/** 字符串或字符串数组（数组按换行拼接，便于在 JSON 里一行一行维护）。 */
function text(value: unknown, field: string, path: string): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.join('\n');
  throw new ToolError(`invalid prompts ${path}: ${field} must be a string or string array`);
}

function textLines(value: unknown, base: string[] | undefined, field: string, path: string): string[] {
  if (value === undefined) {
    if (!base) throw new ToolError(`prompts ${path} is missing ${field}`);
    return base;
  }
  return text(value, field, path).split('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'ENOENT';
}
