import { mkdir, writeFile } from 'node:fs/promises';
import { platform, arch, cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMcpConnection } from '../src/mcp-client.js';
import { McpManager } from '../src/mcp-manager.js';
import { createLogger } from '../src/log.js';
import { createObservationRecorder } from '../src/observation.js';
import { createHarness, expectOk } from '../test/harness.js';

const samples = Number(process.env['MCPX_BENCH_SAMPLES'] ?? 30);
const warmup = Number(process.env['MCPX_BENCH_WARMUP'] ?? 3);
if (!Number.isInteger(samples) || samples < 1 || !Number.isInteger(warmup) || warmup < 0) {
  throw new Error('MCPX_BENCH_SAMPLES must be positive and MCPX_BENCH_WARMUP non-negative integers');
}

const h = await createHarness({ approvalsEnabled: false });
const diskObservation = process.env['MCPX_BENCH_OBSERVATION'] === 'disk';
if (diskObservation) h.deps.logger = createLogger({
  record: createObservationRecorder(h.home), write: () => {}, writeObservation: () => {},
});
let connections = 0;
h.deps.mcpManager = new McpManager({ connect: async (server) => {
  connections++;
  return createMcpConnection(server);
} });
const http = await h.startHttpServer();
try {
  const config = join(h.home, '.agents', 'mcp.json');
  await mkdir(join(h.home, '.agents'), { recursive: true });
  await writeFile(config, JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [resolve('test/fixtures/downstream-mcp.mjs')],
  } } }));
  await writeFile(join(h.workspace, 'sample.txt'), 'alpha\n');
  const sessionId = expectOk(await http.client.callTool('session', { action: 'create', workspace: h.workspace }))['sessionId'] as string;
  let editValue = 'alpha';
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await http.client.callTool(tool, { sessionId, ...args });
    if (result.isError || (result.data as Record<string, unknown> | undefined)?.['resultType'] === 'approval_required') {
      throw new Error(`${tool}: ${result.text}`);
    }
  };
  const echo = () => call('mcp_tool', { action: 'call', server: 'fixture', name: 'echo', arguments: { text: 'benchmark' } });
  type Scenario = { name: string; prepare?: () => Promise<void>; run: () => Promise<void> };
  const scenarios: Scenario[] = [
    { name: 'read', run: () => call('read', { path: 'sample.txt' }) },
    { name: 'write', run: () => call('write', { path: 'write.txt', content: 'benchmark\n' }) },
    { name: 'edit', run: async () => {
      const next = editValue === 'alpha' ? 'bravo' : 'alpha';
      await call('edit', { edits: [{ path: 'sample.txt', replacements: [{ oldText: editValue, newText: next }] }] });
      editValue = next;
    } },
    { name: 'shell', run: () => call('shell', { command: 'echo benchmark' }) },
    { name: 'mcp-cold', prepare: () => h.deps.mcpManager.closeAll(), run: async () => {
      const previous = connections;
      await echo();
      if (connections !== previous + 1) throw new Error('cold scenario did not establish a connection');
    } },
    { name: 'mcp-warm', run: async () => {
      const previous = connections;
      await echo();
      if (connections !== previous) throw new Error('warm scenario did not reuse its connection');
    } },
  ];
  const results = [];
  for (const scenario of scenarios) {
    for (let i = 0; i < warmup; i++) {
      await scenario.prepare?.();
      await scenario.run();
    }
    const times: number[] = [];
    const cpuStart = process.cpuUsage();
    let maxPostCallRss = process.memoryUsage.rss();
    for (let i = 0; i < samples; i++) {
      await scenario.prepare?.();
      const start = performance.now();
      await scenario.run();
      times.push(performance.now() - start);
      maxPostCallRss = Math.max(maxPostCallRss, process.memoryUsage.rss());
    }
    const cpu = process.cpuUsage(cpuStart);
    times.sort((a, b) => a - b);
    const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
    results.push({ name: scenario.name, samples: times.length, latencyMs: { p50: percentile(0.5), p95: percentile(0.95) }, cpuMicros: cpu, memoryBytes: { maxPostCallRss } });
  }
  console.log(JSON.stringify({
    environment: { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model, totalMemoryBytes: totalmem(), observation: diskObservation ? 'debug; real JSONL sink' : 'debug; in-memory sink', approvals: 'off', transport: 'loopback HTTP', warmup, samples, resourceScope: 'benchmark and HTTP server share one process; child shell and MCP processes excluded; RSS sampled after each call' },
    scenarios: results,
  }, null, 2));
} finally {
  await http.close();
  await h.cleanup();
}
