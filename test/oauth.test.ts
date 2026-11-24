import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, mcpHeaders, toolCallBody, type Harness } from './harness.js';
import { createHttpServer, parseCliArgs } from '../src/index.js';
import { createOAuth, initializeOAuth, oauthClients, revokeOAuthClient } from '../src/oauth.js';

let h: Harness;
let server: Server | undefined;
let runtime: ReturnType<typeof spawn> | undefined;
let runtimeExit: Promise<unknown> | undefined;
const binary = process.env.MCPX_LITE_OAUTH_PACKAGED;
let runtimeEnv: NodeJS.ProcessEnv;
let origin: string;
let transportOrigin: string;
let password: string;
const callback = 'https://client.example.com/callback';

beforeEach(async () => {
  h = await createHarness({ approvalsEnabled: false });
  const port = await new Promise<number>((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      if (!address || typeof address === 'string') return reject(new Error('missing address'));
      socket.close(error => error ? reject(error) : resolve(address.port));
    });
  });
  transportOrigin = 'http://127.0.0.1:' + port;
  origin = process.env.MCPX_LITE_OAUTH_PUBLIC_ORIGIN ?? transportOrigin;
  password = (await initializeOAuth(h.home, origin, callback)).password;
  if (binary) {
    runtimeEnv = { ...process.env, MCPX_LITE_HOME: h.home, MCPX_LITE_PORT: String(port), MCPX_LITE_HOST: '127.0.0.1', MCPX_LITE_GLOBAL_SKILLS: h.globalSkillsDir,
      MCPX_LITE_PROMPTS: join(h.home, 'prompts.json'), MCPX_LITE_OBS: 'off', MCPX_LITE_LOG: 'off' };
    runtime = spawn(binary, ['--oauth', '--no-approval'], { env: runtimeEnv, stdio: 'ignore' });
    runtimeExit = new Promise(resolve => runtime!.once('close', resolve));
    for (let i = 0;; i++) {
      try { if ((await fetch(transportOrigin + '/.well-known/oauth-protected-resource/mcp')).status === 200) break; }
      catch { /* starting */ }
      if (i >= 100 || runtime.exitCode !== null) throw new Error('Packaged OAuth runtime failed to start');
      await delay(50);
    }
  } else {
    server = createHttpServer(h.deps, await createOAuth(h.home));
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(port, '127.0.0.1', resolve);
    });
  }
});

afterEach(async () => {
  if (runtime) {
    if (runtime.exitCode === null && runtime.signalCode === null) runtime.kill('SIGTERM');
    await runtimeExit;
    runtime = undefined;
  }
  if (server) {
    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
  }
  await h.cleanup();
});

const localUrl = (value: string) => { const url = new URL(value, origin); if (url.origin !== origin) throw new Error('Fixture must not request an external host'); return transportOrigin + url.pathname + url.search; };
const get = (url: string, headers?: Record<string,string>) => fetch(localUrl(url), { redirect: 'manual', headers: { accept: 'text/html', ...headers } });
const post = (url: string, body: object, headers?: Record<string,string>) => fetch(localUrl(url), {
  method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body),
});
const tokenRequest = (body: Record<string,string>) => fetch(transportOrigin + '/api/auth/oauth2/token', {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body),
});
const rpc = async (name: string, args: Record<string, unknown>, token?: string) => {
  const body = toolCallBody(name, args);
  return fetch(transportOrigin + '/mcp', { method: 'POST', headers: { ...mcpHeaders(body), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
};
const register = () => post('/api/auth/oauth2/register', {
  client_name: 'Fixture', redirect_uris: [callback], token_endpoint_auth_method: 'none',
  scope: 'mcp:execute offline_access', grant_types: ['authorization_code', 'refresh_token'],
});

describe('single-owner OAuth MCP', () => {
  it('requires authentication and serves canonical OAuth discovery without public user creation', async () => {
    if (binary) {
      const cli = promisify(execFile);
      const status = JSON.parse((await cli(binary, ['status', '--oauth', '--json'], {env: runtimeEnv})).stdout);
      expect(status.details.authentication).toBe('oauth');
      await expect(cli(binary, ['--no-auth', '--restart'], {env: runtimeEnv})).rejects.toThrow(/OAuth storage exists/);
      expect((await cli(binary, ['oauth', 'clients'], {env: runtimeEnv})).stdout.trim()).toBe('[]');
    }
    const rejected = await rpc('session', { action: 'create', workspace: h.workspace });
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get('www-authenticate')).toContain('resource_metadata');
    const metadata = await (await get('/.well-known/oauth-protected-resource/mcp')).json();
    expect(metadata).toMatchObject({ resource: origin + '/mcp', authorization_servers: [origin + '/api/auth'], scopes_supported: ['mcp:execute'] });
    const provider = await (await get('/.well-known/oauth-authorization-server/api/auth')).json();
    expect(provider).toMatchObject({ issuer: origin + '/api/auth', authorization_response_iss_parameter_supported: true, code_challenge_methods_supported: ['S256'] });
    expect((await post('/api/auth/sign-up/email', { email: 'other@example.com', password: 'other-password', name: 'Other' })).status).toBe(404);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: ['https://evil.example/callback'], token_endpoint_auth_method: 'none' })).status).toBe(400);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [callback], jwks_uri: 'https://evil.example/jwks', token_endpoint_auth_method: 'private_key_jwt' })).status).toBe(400);
    expect((await get('/oauth/login')).status).toBe(400);
    expect((await get('/api/auth/token')).status).toBe(404);
    expect((await get('/.well-known/oauth-protected-resource', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await rpc('session', { action: 'create', workspace: h.workspace }, 'invalid-token')).status).toBe(401);
    await expect(initializeOAuth(h.home, origin, callback)).rejects.toThrow();
    const stored = await readFile(join(h.home, 'oauth/config.json'), 'utf8');
    expect(stored).not.toContain(password);
    if (process.platform !== 'win32') expect((await stat(join(h.home, 'oauth/auth.sqlite'))).mode & 0o777).toBe(0o600);
  });

  it('uses real SDK PKCE, login, consent, refresh, MCP calls and immediate local client revocation', async () => {
    const response = await register();
    expect(response.status).toBe(201);
    const client = await response.json() as { client_id: string };
    const clientId = client.client_id as string;
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: callback, response_type: 'code', scope: 'mcp:execute offline_access',
      state: 'fixture-state', resource: origin + '/mcp', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const authorize = await get('/api/auth/oauth2/authorize?' + query);
    expect([200, 302]).toContain(authorize.status);
    const login = new URL(authorize.headers.get('location') ?? (await authorize.json() as {url:string}).url, origin);
    expect(login.pathname).toBe('/oauth/login');
    const page = await get(login.href);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Unlock mcpx-lite');
    const tampered = new URL(login);
    tampered.searchParams.set('redirect_uri', 'https://evil.example/callback');
    expect((await get(tampered.href)).status).toBe(400);
    const incorrect = await post('/api/auth/sign-in/email', { email: 'owner@mcpx-lite.local', password: 'incorrect-fixture-password', oauth_query: login.search.slice(1) });
    expect(incorrect.status).toBe(401);
    const loginResponse = await post('/api/auth/sign-in/email', {
      email: 'owner@mcpx-lite.local', password, oauth_query: login.search.slice(1),
    });
    expect(loginResponse.status).toBe(200);
    const cookie = loginResponse.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    expect(cookie).not.toBe('');
    if (origin.startsWith('https:')) expect(loginResponse.headers.getSetCookie().some(value => /; secure/i.test(value))).toBe(true);
    const consent = new URL((await loginResponse.json() as { url: string }).url, origin);
    expect(consent.pathname).toBe('/oauth/consent');
    expect((await get(consent.href)).status).toBe(401);
    const consentPage = await get(consent.href, { cookie });
    expect(consentPage.status).toBe(200);
    expect(await consentPage.text()).toContain('execute real Shell commands');
    const accepted = await post('/api/auth/oauth2/consent', { accept: true, oauth_query: consent.search.slice(1) }, { cookie });
    expect(accepted.status).toBe(200);
    const returned = new URL((await accepted.json() as { url: string }).url);
    expect(returned.origin + returned.pathname).toBe(callback);
    expect(returned.searchParams.get('state')).toBe('fixture-state');
    expect(returned.searchParams.get('iss')).toBe(origin + '/api/auth');
    const args = { grant_type: 'authorization_code', client_id: clientId, redirect_uri: callback, code: returned.searchParams.get('code')!, code_verifier: verifier, resource: origin + '/mcp' };
    const exchanged = await tokenRequest(args);
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json() as {access_token:string;refresh_token:string};
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    const call = await rpc('session', { action: 'create', workspace: h.workspace }, tokens.access_token);
    expect(call.status).toBe(200);
    const outcome = await call.json() as {result:{content:{text:string}[]}};
    expect(JSON.parse(outcome.result.content[0].text).workspace).toBe(h.workspace);
    const refreshed = await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource: origin + '/mcp' });
    expect(refreshed.status, refreshed.status !== 200 ? await refreshed.clone().text() : undefined).toBe(200);
    const rotated = await refreshed.json() as {access_token:string;refresh_token:string};
    expect(rotated.access_token).toBeTruthy();
    expect(await oauthClients(h.home)).toEqual(expect.arrayContaining([expect.objectContaining({ clientId })]));
    if (binary) await promisify(execFile)(binary, ['oauth', 'revoke', clientId], {env:runtimeEnv});
    else await revokeOAuthClient(h.home, clientId);
    expect((await rpc('session', { action: 'list' }, rotated.access_token)).status).toBe(403);
    expect((await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: rotated.refresh_token, resource: origin + '/mcp' })).status).not.toBe(200);
    expect((await tokenRequest(args)).status).not.toBe(200);
    expect((await oauthClients(h.home)).find(client => client.clientId === clientId)?.disabled).toBe(1);
  });
});

describe('OAuth CLI', () => {
  it('requires explicit OAuth mode and rejects contradictory flags', () => {
    expect(parseCliArgs(['-d', '--auth', 'oauth'])).toMatchObject({ mode: 'daemon', oauth: true });
    expect(() => parseCliArgs(['--auth', 'oauth', '--no-auth'])).toThrow();
    expect(parseCliArgs(['--stop', '--auth', 'oauth'])).toEqual({ mode: 'stop', oauth: true });
  });
});
