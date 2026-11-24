import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyToolPrompts,
  createInstructions,
  DEFAULT_PROMPTS,
  loadPrompts,
  TOOL_NAMES,
  type PromptConfig,
} from '../src/prompts.js';
import { createHarness, expectOk } from './harness.js';

let root: string;
let promptsPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcpx-lite-prompts-'));
  promptsPath = join(root, 'prompts.json');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const writePrompts = (value: unknown) => writeFile(promptsPath, JSON.stringify(value), 'utf8');

describe('createInstructions', () => {
  it('默认提示词说明这是真实机器网关、workspace 边界与危险操作确认', () => {
    const instructions = createInstructions(DEFAULT_PROMPTS, true);

    expect(instructions).toContain('mcpx-lite');
    expect(instructions).toContain('not a sandbox');
    expect(instructions).toContain('real machine');
    expect(instructions).toContain('workspace');
    expect(instructions).toMatch(/let the user (choose|decide)/);
    expect(instructions).toMatch(/rm -rf|git/);
    expect(instructions).toContain('State intent before acting');
    expect(instructions).toMatch(/valuable findings/);
    expect(instructions).toMatch(/user's language/);
    expect(instructions).toContain('approval_required');
  });

  it('关闭审批后换成 approvalsOff 段落，common 保持不变', () => {
    const instructions = createInstructions(DEFAULT_PROMPTS, false);

    expect(instructions).toContain('Approvals are off');
    expect(instructions).toContain('Obtain explicit user consent');
    expect(instructions).toContain('Never bypass a gate');
    expect(instructions).toContain('caller-generated operationId');
    expect(instructions).toContain('AGENTS.md');
    expect(instructions).toContain('Chat messages alone');
    expect(instructions).not.toMatch(/let the user (choose|decide)|explain to the user/);
    expect(instructions).toContain('not a sandbox');
  });
});

describe('loadPrompts', () => {
  it('文件不存在时使用内置默认值', async () => {
    expect(await loadPrompts({ path: promptsPath })).toEqual(DEFAULT_PROMPTS);
  });

  it('只覆盖部分字段时，其余沿用默认值', async () => {
    await writePrompts({
      instructions: { common: '自定义开头' },
      tools: { read: '自定义 read 描述' },
    });

    const prompts = await loadPrompts({ path: promptsPath });

    expect(prompts.instructions.common).toEqual(['自定义开头']);
    expect(prompts.instructions.approvalsOn).toEqual(DEFAULT_PROMPTS.instructions.approvalsOn);
    expect(prompts.tools.read).toBe('自定义 read 描述');
    expect(prompts.tools.write).toBe(DEFAULT_PROMPTS.tools.write);
  });

  it('字符串数组按换行拼接，字符串原样保留', async () => {
    await writePrompts({
      instructions: { approvalsOff: ['第一行', '第二行'] },
      tools: { shell: ['命令 A', '', '示例 B'] },
    });

    const prompts = await loadPrompts({ path: promptsPath });

    expect(prompts.instructions.approvalsOff).toEqual(['第一行', '第二行']);
    expect(prompts.tools.shell).toBe('命令 A\n\n示例 B');
  });

  it('拒绝未知字段与未知工具名，并在错误里带上文件路径', async () => {
    await writePrompts({ instruction: {} });
    await expect(loadPrompts({ path: promptsPath })).rejects.toThrow(
      /unknown prompts field "instruction".*prompts\.json/s,
    );

    await writePrompts({ instructions: { approvals: [] } });
    await expect(loadPrompts({ path: promptsPath })).rejects.toThrow(/unknown instructions field "approvals"/);

    await writePrompts({ tools: { reed: '拼错的名字' } });
    await expect(loadPrompts({ path: promptsPath })).rejects.toThrow(/unknown tool prompt "reed"/);
  });

  it('JSON 非法时报出文件路径', async () => {
    await writeFile(promptsPath, '{ not json', 'utf8');
    await expect(loadPrompts({ path: promptsPath })).rejects.toThrow(/invalid prompts JSON .*prompts\.json/);
  });
});

describe('applyToolPrompts', () => {
  it('用配置替换每个工具描述，且不修改传入的工具', () => {
    const tools = [
      { name: 'read', description: '旧描述' },
      { name: 'write', description: '旧描述' },
    ];
    const prompts: PromptConfig = {
      ...DEFAULT_PROMPTS,
      tools: { ...DEFAULT_PROMPTS.tools, read: '新描述' },
    };

    const applied = applyToolPrompts(tools, prompts);

    expect(applied.map((tool) => tool.description)).toEqual(['新描述', DEFAULT_PROMPTS.tools.write]);
    expect(tools[0]?.description).toBe('旧描述');
  });
});

describe('提示词注入', () => {
  it('每个注册工具都有对应的提示词键', async () => {
    const harness = await createHarness();

    try {
      const names = (await harness.listTools()).map((tool) => tool.name).sort();
      expect(names).toEqual([...TOOL_NAMES].sort());
    } finally {
      await harness.cleanup();
    }
  });

  it('published tool descriptions and managed schema expose conditional gates and recovery', async () => {
    const harness = await createHarness({ approvalsEnabled: false });
    try {
      const tools = await harness.listTools();
      const shell = tools.find(tool => tool.name === 'shell')!;
      expect(shell.description).toContain('PREFERRED: managed run');
      expect(shell.description).toContain('When approvals enabled');
      expect(shell.description).toContain('never automatically replay');
      expect(shell.inputSchema.properties).toHaveProperty('operationId');
      expect(shell.inputSchema.properties).toHaveProperty('waitMs');
      const trash = tools.find(tool => tool.name === 'trash')!;
      expect(trash.description).toContain('when server approvals are enabled');
      const report = tools.find(tool => tool.name === 'report')!;
      expect(report.description).toContain('before the first work batch');
    } finally { await harness.cleanup(); }
  });

  it('session create 与 tools/list 都使用注入的提示词', async () => {
    const prompts: PromptConfig = {
      ...DEFAULT_PROMPTS,
      instructions: { ...DEFAULT_PROMPTS.instructions, common: ['自定义网关提示'] },
      tools: { ...DEFAULT_PROMPTS.tools, read: '自定义 read 描述' },
    };
    const harness = await createHarness({ prompts });

    try {
      const created = expectOk(
        await harness.callTool('session', { action: 'create', workspace: harness.workspace }),
      );
      expect(created['instructions']).toBe(createInstructions(prompts, true));

      const read = (await harness.listTools()).find((tool) => tool.name === 'read');
      expect(read?.description).toBe('自定义 read 描述');
    } finally {
      await harness.cleanup();
    }
  });
});
