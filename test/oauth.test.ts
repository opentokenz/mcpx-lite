import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyPassword } from 'better-auth/crypto';
import { createHarness, mcpHeaders, toolCallBody, type Harness } from './harness.js';
import { createHttpServer, main, parseCliArgs } from '../src/index.js';
import { createLogger } from '../src/log.js';
import { addOAuthRedirect, createOAuth, initializeOAuth, loadOAuthConfig, oauthClients, revokeOAuthClient } from '../src/oauth.js';
import { childProcessEnv, OAUTH_PASSWORD_ENV } from '../src/runtime-env.js';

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
const googleCallback = 'https://oauth-redirect.googleusercontent.com/r/fixture';
const geminiCallbacks = ['oauth-redirect', 'oauth-redirect-sandbox', 'oauth-redirect-test']
  .flatMap(host => ['r', 'a'].map(path => `https://${host}.googleusercontent.com/${path}/user_bound_custom-mcp-0123456789abcdef01234567`));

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
  const fixturePassword = randomBytes(24).toString('base64url');
  password = (await initializeOAuth(h.home, origin, callback, [], fixturePassword)).password;
  expect(password === fixturePassword).toBe(true);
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
    server = createHttpServer(h.deps, await createOAuth(h.home, h.logger));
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
const rpcResult = async (response: Response) => {
  const text = await response.text();
  return JSON.parse(response.headers.get('content-type')?.startsWith('text/event-stream')
    ? text.split('\n').find(line => line.startsWith('data: '))!.slice(6) : text);
};
const register = (redirectUris = [callback], authMethod: 'none' | 'client_secret_post' = 'none') => post('/api/auth/oauth2/register', {
  client_name: 'Fixture', redirect_uris: redirectUris, token_endpoint_auth_method: authMethod,
  ...(authMethod === 'client_secret_post' ? { require_pkce: false } : {}),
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
    expect((await rpcResult(rejected)).error.message).toContain('Retry the tool call');
    const metadata = await (await get('/.well-known/oauth-protected-resource/mcp')).json();
    expect(metadata).toMatchObject({ resource: origin + '/mcp', authorization_servers: [origin + '/api/auth'], scopes_supported: ['mcp:execute'] });
    const provider = await (await get('/.well-known/oauth-authorization-server/api/auth')).json();
    expect(provider).toMatchObject({ issuer: origin + '/api/auth', authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post'] });
    expect((await post('/api/auth/sign-up/email', { email: 'other@example.com', password: 'other-password', name: 'Other' })).status).toBe(404);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [], token_endpoint_auth_method: 'none' })).status).toBe(400);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [callback, 'http://evil.example/callback'], token_endpoint_auth_method: 'none' })).status).toBe(400);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [callback, 42], token_endpoint_auth_method: 'none' })).status).toBe(400);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [callback], jwks_uri: 'https://evil.example/jwks', token_endpoint_auth_method: 'private_key_jwt' })).status).toBe(400);
    expect((await get('/oauth/login')).status).toBe(400);
    expect((await get('/api/auth/token')).status).toBe(404);
    expect((await get('/.well-known/oauth-protected-resource', { origin: 'https://evil.example' })).status).toBe(403);
    const invalid = await rpc('session', { action: 'create', workspace: h.workspace }, 'invalid-token');
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toContain('invalid_token');
    expect((await rpcResult(invalid)).error.message).toContain('Retry the tool call');
    await expect(initializeOAuth(h.home, origin, callback)).rejects.toThrow();
    const stored = await readFile(join(h.home, 'oauth/config.json'), 'utf8');
    expect(stored).not.toContain(password);
    if (process.platform !== 'win32') expect((await stat(join(h.home, 'oauth/auth.sqlite'))).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!!binary)('logs OAuth auth failures without credentials and returns retry guidance', async () => {
    const missing = await rpc('session', { action: 'create', workspace: h.workspace });
    expect(missing.status).toBe(401);
    const invalidToken = 'invalid-token-fixture-value';
    const invalid = await rpc('session', { action: 'create', workspace: h.workspace }, invalidToken);
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toContain('error="invalid_token"');
    const logs = h.logs.join('\n');
    expect(logs).toContain('· mcp-unauthorized method="POST" status=401 reason="missing_credentials"');
    expect(logs).toContain('· mcp-unauthorized method="POST" status=401 reason="invalid_token"');
    expect(logs).not.toContain(invalidToken);
  });

  it.skipIf(!!binary)('logs only safe registration categories and HTTP outcomes', async () => {
    const marker = 'sensitive-fixture-value';
    const response = await post('/api/auth/oauth2/register', {
      redirect_uris: [`https://client.example/${marker}`], client_name: marker,
      token_endpoint_auth_method: 'client_secret_basic', client_secret: marker,
    });
    expect(response.status).toBe(400);
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [callback] }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await register([googleCallback])).status).toBe(201);
    const logs = h.logs.join('\n');
    expect(logs).toContain('oauth-registration ');
    expect(logs).toContain('stage="invalid_metadata"');
    expect(logs).toContain('authMethod="client_secret_basic"');
    expect(logs).toContain('redirectCount=1');
    expect(logs).toContain('stage="sdk"');
    expect(logs).toContain('oauth-registration-http status=403');
    expect(logs).not.toContain(marker);
    expect(logs).not.toContain(googleCallback);
  });

  it.skipIf(!!binary)('updates an existing owner only when the startup password differs and preserves sessions for the same password', async () => {
    const ownerPassword = randomBytes(24).toString('base64url');
    const seeded = await createOAuth(h.home, h.logger, ownerPassword);
    seeded.close();
    const clientResponse = await register();
    expect(clientResponse.status).toBe(201);
    const clientId = (await clientResponse.json() as { client_id: string }).client_id;
    const verifier = randomBytes(32).toString('base64url');
    const authorizationQuery = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code', scope: 'mcp:execute',
      state: 'fixture-state', resource: origin + '/mcp', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const authorization = await get('/api/auth/oauth2/authorize?' + authorizationQuery);
    const loginPageUrl = new URL(authorization.headers.get('location') ?? (await authorization.json() as {url:string}).url, origin);
    const login = await post('/api/auth/sign-in/email', { email: 'owner@mcpx-lite.local', password: ownerPassword, oauth_query: loginPageUrl.search.slice(1) });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const sessionBefore = await (await get('/api/auth/get-session', { cookie })).json();
    expect(sessionBefore).toMatchObject({ user: { email: 'owner@mcpx-lite.local' } });
    const same = await createOAuth(h.home, h.logger, ownerPassword);
    same.close();
    expect(await (await get('/api/auth/get-session', { cookie })).json()).toMatchObject({ user: { email: 'owner@mcpx-lite.local' } });
    const unchanged = await createOAuth(h.home, h.logger);
    unchanged.close();
    expect(await (await get('/api/auth/get-session', { cookie })).json()).toMatchObject({ user: { email: 'owner@mcpx-lite.local' } });
    const changed = randomBytes(24).toString('base64url');
    const updated = await createOAuth(h.home, h.logger, changed);
    updated.close();
    expect(await verifyOwnerPassword(h.home, changed)).toBe(true);
    expect(await verifyOwnerPassword(h.home, ownerPassword)).toBe(false);
    expect(await (await get('/api/auth/get-session', { cookie })).json()).toBeNull();
    const logs = h.logs.join('\n');
    expect(logs).toContain('oauth-password-updated');
    expect(logs).toContain('oauth-password-unchanged');
    expect(logs).not.toContain(ownerPassword);
    expect(logs).not.toContain(changed);
  });

  it.skipIf(!!binary)('rejects invalid startup password values without changing the existing owner or sessions', async () => {
    const before = await readFile(join(h.home, 'oauth/auth.sqlite'));
    for (const value of ['', 'short', 'x'.repeat(129)]) {
      await expect(createOAuth(h.home, h.logger, value)).rejects.toThrow(/8 to 128/);
    }
    expect(await readFile(join(h.home, 'oauth/auth.sqlite'))).toEqual(before);
    expect(await verifyOwnerPassword(h.home, password)).toBe(true);
  });

  it.skipIf(!!binary)('does not log registration diagnostics when observation is off', async () => {
    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    const lines: string[] = [];
    const silent = createLogger({ level: 'debug', observationLevel: 'off', write: line => lines.push(line) });
    server = createHttpServer({ ...h.deps, logger: silent }, await createOAuth(h.home, silent));
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(Number(new URL(transportOrigin).port), '127.0.0.1', resolve);
    });
    expect((await post('/api/auth/oauth2/register', { redirect_uris: [] })).status).toBe(400);
    expect(lines.join('\n')).not.toContain('oauth-registration');
  });

  it('registers an HTTPS callback without preconfiguration', async () => {
    const response = await register([googleCallback]);
    expect(response.status).toBe(201);
    expect((await response.json() as { redirect_uris: string[] }).redirect_uris).toEqual([googleCallback]);
  });

  it.each([
    { redirectUri: callback, redirectUris: [callback], authMethod: 'none' as const },
    { redirectUri: geminiCallbacks[0], redirectUris: geminiCallbacks, authMethod: 'none' as const },
    { redirectUri: geminiCallbacks[0], redirectUris: geminiCallbacks, authMethod: 'client_secret_post' as const },
  ])('authorizes $authMethod callback with PKCE and revokes access', async ({ redirectUri, redirectUris, authMethod }) => {
    const response = await register(redirectUris, authMethod);
    expect(response.status).toBe(201);
    const client = await response.json() as { client_id: string; redirect_uris: string[]; client_secret?: string };
    expect(client.redirect_uris).toEqual(redirectUris);
    const clientId = client.client_id;
    const clientSecret = client.client_secret;
    const credentials: Record<string, string> = {};
    if (authMethod === 'client_secret_post') {
      expect(typeof clientSecret === 'string' && clientSecret.length > 0).toBe(true);
      credentials.client_secret = clientSecret!;
      const db = new DatabaseSync(join(h.home, 'oauth/auth.sqlite'), { readOnly: true });
      try {
        const stored = db.prepare('select clientSecret from oauthClient where clientId = ?').get(clientId) as { clientSecret: string };
        expect(Boolean(stored.clientSecret) && stored.clientSecret !== clientSecret).toBe(true);
      } finally { db.close(); }
      expect(h.logs.join('\n').includes(clientSecret!)).toBe(false);
    } else expect(clientSecret).toBeUndefined();
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'mcp:execute offline_access',
      state: 'fixture-state', resource: origin + '/mcp', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const wrongRedirect = new URLSearchParams(query);
    wrongRedirect.set('redirect_uri', 'https://unregistered.example/callback');
    const wrongRedirectResponse = await get('/api/auth/oauth2/authorize?' + wrongRedirect);
    expect((wrongRedirectResponse.headers.get('location') ?? await wrongRedirectResponse.text())).toContain('invalid_redirect');
    const noPkce = new URLSearchParams(query);
    noPkce.delete('code_challenge');
    noPkce.delete('code_challenge_method');
    const noPkceResponse = await get('/api/auth/oauth2/authorize?' + noPkce);
    expect((noPkceResponse.headers.get('location') ?? await noPkceResponse.text()).toLowerCase()).toContain('pkce');
    const authorize = await get('/api/auth/oauth2/authorize?' + query);
    expect([200, 302]).toContain(authorize.status);
    const login = new URL(authorize.headers.get('location') ?? (await authorize.json() as {url:string}).url, origin);
    expect(login.pathname).toBe('/oauth/login');
    const page = await get(login.href);
    expect(page.status).toBe(200);
    const loginPage = await page.text();
    expect(loginPage).toContain('Unlock mcpx-lite');
    expect(loginPage).toContain(redirectUri);
    const tampered = new URL(login);
    tampered.searchParams.set('redirect_uri', 'https://evil.example/callback');
    expect((await get(tampered.href)).status).toBe(400);
    if (redirectUri === callback) {
      const incorrect = await post('/api/auth/sign-in/email', { email: 'owner@mcpx-lite.local', password: 'incorrect-fixture-password', oauth_query: login.search.slice(1) });
      expect(incorrect.status).toBe(401);
    }
    const loginResponse = await post('/api/auth/sign-in/email', {
      email: 'owner@mcpx-lite.local', password, oauth_query: login.search.slice(1),
    });
    expect(loginResponse.status).toBe(200);
    const cookie = loginResponse.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    expect(cookie).not.toBe('');
    if (redirectUri === callback) {
      expect((await get('/api/auth/get-session', { cookie })).status).toBe(200);
      expect(await (await get('/api/auth/get-session', { cookie })).json()).toMatchObject({ user: { email: 'owner@mcpx-lite.local' } });
    }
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
    expect(returned.origin + returned.pathname).toBe(redirectUri);
    expect(returned.searchParams.get('state')).toBe('fixture-state');
    expect(returned.searchParams.get('iss')).toBe(origin + '/api/auth');
    const args = { grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code: returned.searchParams.get('code')!, code_verifier: verifier, resource: origin + '/mcp' };
    if (clientSecret) {
      expect((await tokenRequest(args)).status).not.toBe(200);
      expect((await tokenRequest({ ...args, client_secret: 'wrong-fixture-client-secret' })).status).not.toBe(200);
      const { code_verifier: _omitted, ...withoutVerifier } = args;
      expect((await tokenRequest({ ...withoutVerifier, ...credentials })).status).not.toBe(200);
      expect((await tokenRequest({ ...args, ...credentials, code_verifier: randomBytes(32).toString('base64url') })).status).not.toBe(200);
    }
    const exchanged = await tokenRequest({ ...args, ...credentials });
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json() as {access_token:string;refresh_token:string};
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    const legacyHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + tokens.access_token };
    const initialize = await fetch(transportOrigin + '/mcp', { method: 'POST', headers: legacyHeaders, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
    }) });
    expect(initialize.status).toBe(200);
    expect(await rpcResult(initialize)).toMatchObject({ result: { protocolVersion: '2025-11-25' } });
    const tools = await fetch(transportOrigin + '/mcp', { method: 'POST', headers: { ...legacyHeaders, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
    expect(tools.status).toBe(200);
    expect(await rpcResult(tools)).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'session' })]) } });
    const legacyCall = await fetch(transportOrigin + '/mcp', { method: 'POST', headers: { ...legacyHeaders, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'session', arguments: { action: 'create', workspace: h.workspace } } }) });
    expect(legacyCall.status).toBe(200);
    const legacyResult = await rpcResult(legacyCall) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(legacyResult.result.isError).not.toBe(true);
    expect(JSON.parse(legacyResult.result.content[0].text).workspace).toBe(h.workspace);
    const call = await rpc('session', { action: 'create', workspace: h.workspace }, tokens.access_token);
    expect(call.status).toBe(200);
    const outcome = await call.json() as {result:{content:{text:string}[]}};
    expect(JSON.parse(outcome.result.content[0].text).workspace).toBe(h.workspace);
    if (clientSecret) {
      expect((await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource: origin + '/mcp' })).status).not.toBe(200);
    }
    const refreshed = await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource: origin + '/mcp', ...credentials });
    expect(refreshed.status, refreshed.status !== 200 ? await refreshed.clone().text() : undefined).toBe(200);
    const rotated = await refreshed.json() as {access_token:string;refresh_token:string};
    expect(rotated.access_token).toBeTruthy();
    expect(await oauthClients(h.home)).toEqual(expect.arrayContaining([expect.objectContaining({ clientId })]));
    if (binary) await promisify(execFile)(binary, ['oauth', 'revoke', clientId], {env:runtimeEnv});
    else await revokeOAuthClient(h.home, clientId);
    expect((await rpc('session', { action: 'list' }, rotated.access_token)).status).toBe(403);
    expect((await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: rotated.refresh_token, resource: origin + '/mcp', ...credentials })).status).not.toBe(200);
    expect((await tokenRequest({ ...args, ...credentials })).status).not.toBe(200);
    expect((await oauthClients(h.home)).find(client => client.clientId === clientId)?.disabled).toBe(1);
    if (clientSecret) expect(h.logs.join('\n').includes(clientSecret)).toBe(false);
  });
});

describe('OAuth redirect configuration', () => {
  it('adds an exact redirect to a legacy configuration without changing existing credentials', async () => {
    const path = join(h.home, 'oauth/config.json');
    const original = await loadOAuthConfig(h.home);
    const { additionalRedirectUris: _ignored, ...legacy } = original;
    await writeFile(path, JSON.stringify(legacy), { mode: 0o600 });
    if (binary) await promisify(execFile)(binary, ['oauth', 'add-redirect', googleCallback], { env: runtimeEnv });
    else await addOAuthRedirect(h.home, googleCallback);
    await addOAuthRedirect(h.home, googleCallback);
    expect(await loadOAuthConfig(h.home)).toEqual({ ...legacy, additionalRedirectUris: [googleCallback] });
    await expect(addOAuthRedirect(h.home, 'http://insecure.example/callback')).rejects.toThrow();
    expect((await loadOAuthConfig(h.home)).additionalRedirectUris).toEqual([googleCallback]);
  });
});

async function verifyOwnerPassword(home: string, password: string): Promise<boolean> {
  const db = new DatabaseSync(join(home, 'oauth/auth.sqlite'), { readOnly: true });
  try {
    const row = db.prepare("select password from account where providerId = 'credential'").get() as { password: string };
    return !!row.password && row.password !== password && await verifyPassword({ hash: row.password, password });
  } finally { db.close(); }
}

describe('OAuth CLI', () => {
  it('removes only the OAuth password variable from spawned child environments', () => {
    expect(childProcessEnv({ PATH: '/bin', [OAUTH_PASSWORD_ENV]: 'fixture-child-secret', OTHER: 'kept' })).toEqual({ PATH: '/bin', OTHER: 'kept' });
  });

  it('validates supplied passwords before creating OAuth state and keeps the generated default', async () => {
    for (const value of ['', 'short', 'x'.repeat(129)]) {
      const target = join(h.home, `invalid-${value.length}`);
      await expect(initializeOAuth(target, origin, callback, [], value)).rejects.toThrow(/8 to 128/);
      expect(existsSync(join(target, 'oauth'))).toBe(false);
    }
    const target = join(h.home, 'generated');
    const generated = await initializeOAuth(target, origin, callback);
    expect(generated.password.length).toBeGreaterThanOrEqual(8);
    expect(await verifyOwnerPassword(target, generated.password)).toBe(true);
  });

  it('uses the environment password without printing it or overwriting an initialized home', async () => {
    const target = join(h.home, 'environment');
    const secret = randomBytes(24).toString('base64url');
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    let output = '';
    vi.stubEnv('MCPX_LITE_HOME', target);
    vi.stubEnv('MCPX_LITE_OAUTH_PASSWORD', secret);
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { output += String(chunk); return true; });
    try {
      await main(['oauth', 'init', origin]);
      expect(output).toContain('supplied through environment');
      expect(output.includes(secret)).toBe(false);
      expect(await verifyOwnerPassword(target, secret)).toBe(true);
      const replacement = randomBytes(24).toString('base64url');
      vi.stubEnv('MCPX_LITE_OAUTH_PASSWORD', replacement);
      await expect(main(['oauth', 'init', origin])).rejects.toThrow();
      expect(await verifyOwnerPassword(target, secret)).toBe(true);
      expect(await verifyOwnerPassword(target, replacement)).toBe(false);
    } finally {
      write.mockRestore();
      if (ttyDescriptor) Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(!binary || process.platform !== 'darwin' || !process.stdin.isTTY)('uses the environment password in the packaged CLI without displaying it', async () => {
    const target = join(h.home, 'packaged-environment');
    const secret = randomBytes(24).toString('base64url');
    const output = await promisify(execFile)('/usr/bin/script', ['-q', '/dev/null', binary!, 'oauth', 'init', origin], {
      env: { ...process.env, MCPX_LITE_HOME: target, MCPX_LITE_OAUTH_PASSWORD: secret },
    });
    expect(output.stdout).toContain('supplied through environment');
    expect(output.stdout.includes(secret) || output.stderr.includes(secret)).toBe(false);
    expect(await verifyOwnerPassword(target, secret)).toBe(true);
  });

  it('requires explicit OAuth mode and rejects contradictory flags', () => {
    expect(parseCliArgs(['-d', '--auth', 'oauth'])).toMatchObject({ mode: 'daemon', oauth: true });
    expect(() => parseCliArgs(['--auth', 'oauth', '--no-auth'])).toThrow();
    expect(parseCliArgs(['--stop', '--auth', 'oauth'])).toEqual({ mode: 'stop', oauth: true });
  });
});
