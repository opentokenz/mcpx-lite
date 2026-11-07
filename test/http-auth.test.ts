import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, createHttpClient, type Harness } from './harness.js';

const TOKEN = `mcp_${'b'.repeat(43)}`;
const RPC_BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.cleanup();
});

function postMcp(origin: string, opts: { headers?: Record<string, string>; path?: string } = {}): Promise<Response> {
  return fetch(`${origin}${opts.path ?? '/mcp'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...opts.headers,
    },
    body: RPC_BODY,
  });
}

describe('/mcp Bearer 鉴权', () => {
  it('缺少 Authorization 时返回 401 与 WWW-Authenticate 挑战', async () => {
    const server = await h.startHttpServer({ authToken: TOKEN });

    try {
      const response = await postMcp(server.origin);

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer realm="mcpx-lite"');
      expect(await response.json()).toEqual({ error: 'unauthorized' });
    } finally {
      await server.close();
    }
  });

  it('错误 token 返回 401，不进入 MCP 处理', async () => {
    const server = await h.startHttpServer({ authToken: TOKEN });

    try {
      const response = await postMcp(server.origin, {
        headers: { authorization: `Bearer ${TOKEN.slice(0, -1)}c` },
      });

      expect(response.status).toBe(401);
      expect(await response.text()).toBe('{"error":"unauthorized"}');
    } finally {
      await server.close();
    }
  });

  it('正确 token 可以正常调用 MCP', async () => {
    const server = await h.startHttpServer({ authToken: TOKEN });

    try {
      const client = createHttpClient(server.origin, { authorization: `Bearer ${TOKEN}` });
      expect(await client.listTools()).toHaveLength(10);
    } finally {
      await server.close();
    }
  });

  it('query string 里的 token 不被接受', async () => {
    const server = await h.startHttpServer({ authToken: TOKEN });

    try {
      const response = await postMcp(server.origin, {
        path: `/mcp?access_token=${encodeURIComponent(TOKEN)}`,
      });

      expect(response.status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it('未配置 token 时不鉴权，行为与改动前一致', async () => {
    const server = await h.startHttpServer();

    try {
      const client = createHttpClient(server.origin);
      expect(await client.listTools()).toHaveLength(10);
    } finally {
      await server.close();
    }
  });

  it('token 不出现在服务日志里', async () => {
    const server = await h.startHttpServer({ authToken: TOKEN });

    try {
      await postMcp(server.origin);
      const client = createHttpClient(server.origin, { authorization: `Bearer ${TOKEN}` });
      expect(await client.listTools()).toHaveLength(10);

      expect(h.logs.join('\n')).not.toContain(TOKEN);
    } finally {
      await server.close();
    }
  });
});
