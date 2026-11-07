import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

describe('performance benchmark', () => {
  it('measures isolated file, shell and cold/warm MCP scenarios', async () => {
    const { stdout } = await execFileAsync('pnpm', ['exec', 'tsx', 'bench/performance.ts'], {
      env: { ...process.env, MCPX_BENCH_SAMPLES: '2', MCPX_BENCH_WARMUP: '1' },
      timeout: 60_000,
    });
    const result = JSON.parse(stdout);
    expect(result.environment.node).toBe(process.version);
    expect(result.environment.observation).toBe('debug; in-memory sink');
    expect(result.scenarios.map((scenario: { name: string }) => scenario.name)).toEqual([
      'read', 'write', 'edit', 'shell', 'mcp-cold', 'mcp-warm',
    ]);
    for (const scenario of result.scenarios) {
      expect(scenario.samples).toBe(2);
      expect(scenario.latencyMs.p50).toBeGreaterThanOrEqual(0);
      expect(scenario.latencyMs.p95).toBeGreaterThanOrEqual(scenario.latencyMs.p50);
      expect(scenario.cpuMicros.user).toBeGreaterThanOrEqual(0);
      expect(scenario.memoryBytes.maxPostCallRss).toBeGreaterThan(0);
    }
  }, 70_000);
});
