import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { jwt } from 'better-auth/plugins';
import { mcp, requireMcpAuth } from '@better-auth/mcp';
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import * as z from 'zod/v4';
import type { Logger } from './log.js';

const OWNER_EMAIL = 'owner@mcpx-lite.local';
const EXECUTE_SCOPE = 'mcp:execute';
const SCOPES = [EXECUTE_SCOPE, 'offline_access'];
export const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const AUTH_PATH = '/api/auth';
const MAX_AUTH_BODY = 64 * 1024;
const configSchema = z.object({
  origin: z.string(), redirectUri: z.string(), additionalRedirectUris: z.array(z.string()).optional(), secret: z.string().min(64), ownerId: z.string().min(1),
}).strict();
type OAuthConfig = z.infer<typeof configSchema>;
type OAuthSettings = Omit<OAuthConfig, 'ownerId'>;

const directory = (home: string) => join(home, 'oauth');
const databasePath = (home: string) => join(directory(home), 'auth.sqlite');
const configPath = (home: string) => join(directory(home), 'config.json');

function validateOrigin(value: string): string {
  const url = new URL(value);
  if (url.origin === 'null' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('OAuth public URL must be an HTTPS origin (HTTP only on loopback for tests)');
  }
  return url.origin;
}

function validateRedirect(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('OAuth redirect must be an exact HTTPS URI without credentials or fragment');
  return url.href;
}

function options(settings: OAuthSettings, database: DatabaseSync, bootstrap = false) {
  return {
    baseURL: settings.origin,
    basePath: AUTH_PATH,
    secret: settings.secret,
    database,
    disabledPaths: ['/token'],
    emailAndPassword: { enabled: true, disableSignUp: !bootstrap },
    trustedOrigins: [settings.origin],
    logger: { disabled: true },
    rateLimit: { enabled: true, window: 60, max: 120, customRules: { '/sign-in/email': { window: 60, max: 5 }, '/oauth2/register': { window: 60, max: 10 } } },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: settings.origin + '/mcp',
        loginPage: '/oauth/login',
        consentPage: '/oauth/consent',
        scopes: SCOPES,
        clientRegistrationDefaultScopes: SCOPES,
        clientRegistrationAllowedScopes: SCOPES,
        grantTypes: ['authorization_code', 'refresh_token'],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationRequirePKCE: true,
        advertisedMetadata: { token_endpoint_auth_methods_supported: ['none', 'client_secret_post'] },
        accessTokenExpiresIn: 300,
        refreshTokenExpiresIn: 14 * 86400,
      }),
    ],
  } satisfies Parameters<typeof betterAuth>[0];
}

async function assertPrivate(path: string): Promise<void> {
  if (process.platform !== 'win32' && (await stat(path)).mode & 0o077) throw new Error('OAuth storage must be private: ' + path);
}

export async function initializeOAuth(home: string, origin: string, redirectUri = CHATGPT_REDIRECT, additionalRedirectUris: string[] = [], ownerPassword?: string) {
  const settings = { origin: validateOrigin(origin), redirectUri: validateRedirect(redirectUri),
    additionalRedirectUris: additionalRedirectUris.map(validateRedirect), secret: randomBytes(32).toString('hex') };
  // Match Better Auth's configured default password bounds before creating any OAuth state.
  if (ownerPassword !== undefined) validateOwnerPassword(ownerPassword);
  const password = ownerPassword ?? randomBytes(24).toString('base64url');
  await mkdir(home, { recursive: true, mode: 0o700 });
  // Exclusive directory creation prevents reinitialization over existing grants.
  await mkdir(directory(home), { mode: 0o700 });
  await (await open(databasePath(home), 'wx', 0o600)).close();
  const db = new DatabaseSync(databasePath(home));
  try {
    const opts = options(settings, db, true);
    await (await getMigrations(opts)).runMigrations();
    const auth = betterAuth(opts);
    const owner = await auth.api.signUpEmail({ body: { name: 'Device owner', email: OWNER_EMAIL, password } });
    const config: OAuthConfig = { ...settings, ownerId: owner.user.id };
    await writeFile(configPath(home), JSON.stringify(config) + '\n', { mode: 0o600, flag: 'wx' });
    return { password, origin: config.origin, redirectUri: config.redirectUri };
  } finally {
    db.close();
  }
}

export async function loadOAuthConfig(home: string): Promise<OAuthConfig> {
  await assertPrivate(directory(home));
  await assertPrivate(configPath(home));
  await assertPrivate(databasePath(home));
  const config = configSchema.parse(JSON.parse(await readFile(configPath(home), 'utf8')));
  if (validateOrigin(config.origin) !== config.origin ||
      [config.redirectUri, ...(config.additionalRedirectUris ?? [])].some(uri => validateRedirect(uri) !== uri)) {
    throw new Error('Invalid OAuth configuration');
  }
  return config;
}

export async function addOAuthRedirect(home: string, redirectUri: string): Promise<void> {
  const config = await loadOAuthConfig(home);
  const redirect = validateRedirect(redirectUri);
  if ([config.redirectUri, ...(config.additionalRedirectUris ?? [])].includes(redirect)) return;
  config.additionalRedirectUris = [...(config.additionalRedirectUris ?? []), redirect];
  const temporary = configPath(home) + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(config) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, configPath(home));
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function validateOwnerPassword(password: string): void {
  if (password.length < 8 || password.length > 128) throw new Error('OAuth owner password must be 8 to 128 characters');
}

async function syncOwnerPassword(auth: Awaited<ReturnType<typeof createOAuthAuth>>, ownerId: string, password: string): Promise<boolean> {
  validateOwnerPassword(password);
  const context = await auth.$context;
  const credential = await context.internalAdapter.findCredentialAccount(ownerId);
  if (!credential?.password) throw new Error('OAuth owner credentials missing; refusing to create a replacement silently');
  if (await context.password.verify({ hash: credential.password, password })) return false;
  await context.internalAdapter.updatePassword(ownerId, await context.password.hash(password));
  // Revoke native browser sessions on a real password change, not when the hash stores the same password.
  await context.internalAdapter.deleteUserSessions(ownerId);
  return true;
}

function createOAuthAuth(config: OAuthConfig, db: DatabaseSync) {
  return betterAuth(options(config, db));
}

export async function createOAuth(home: string, logger?: Logger, ownerPassword?: string) {
  const config = await loadOAuthConfig(home);
  if (ownerPassword !== undefined) validateOwnerPassword(ownerPassword);
  const db = new DatabaseSync(databasePath(home));
  try {
    const auth = createOAuthAuth(config, db);
    // Fail closed if initialization is incomplete. Never create an account at HTTP startup.
    if (!db.prepare('select id from user where id = ?').get(config.ownerId)) throw new Error('OAuth owner missing; inspect local initialization');
    if (ownerPassword !== undefined && !await syncOwnerPassword(auth, config.ownerId, ownerPassword)) {
      logger?.event('oauth-password-unchanged', { ownerSessionAction: 'preserved' });
    } else if (ownerPassword !== undefined) {
      logger?.event('oauth-password-updated', { ownerSessionAction: 'revoked' });
    }
    const resource = config.origin + '/mcp';
    const protect = requireMcpAuth(auth, (_request, claims) => {
      if (claims.sub !== config.ownerId || typeof claims.azp !== 'string') return new Response(null, { status: 403 });
      const client = db.prepare('select disabled from oauthClient where clientId = ?').get(claims.azp);
      if (!client || client.disabled) return new Response(null, { status: 403 });
      return new Response(null, { status: 204 });
    }, { resource, requiredScopes: [EXECUTE_SCOPE], challengeScopes: SCOPES });

    async function route(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;
      if (method === 'GET' && (path === '/oauth/login' || path === '/oauth/consent')) {
        const params = url.searchParams;
        const signed = new Set(['sig', 'ba_param', ...params.getAll('ba_param')]);
        const query = new URLSearchParams([...params].filter(([key]) => signed.has(key)));
        const redirectUri = query.get('redirect_uri');
        if (!(await verifyOAuthQueryParams(query.toString(), config.secret)) || !redirectUri) {
          return new Response('Invalid or expired authorization request', { status: 400 });
        }
        if (path === '/oauth/consent') {
          const session = await auth.api.getSession({ headers: request.headers });
          if (session?.user.id !== config.ownerId) return new Response('Login required', { status: 401 });
        }
        return authorizationPage(path === '/oauth/login', redirectUri, query.get('scope') ?? '');
      }
      if (method === 'POST' && path === AUTH_PATH + '/oauth2/register') {
        const body = await request.clone().json().catch(() => null) as Record<string, unknown> | null;
        const authMethod = body?.token_endpoint_auth_method;
        const methodCategory = authMethod === undefined ? 'omitted' :
          authMethod === 'none' || authMethod === 'client_secret_basic' || authMethod === 'client_secret_post' || authMethod === 'private_key_jwt' ? authMethod : 'other';
        // Only fixed categories and counts are logged; never copy request or response values.
        const report = (status: number, stage: string, errorCode?: string) => {
          if (logger && logger.observationLevel !== 'off') logger.event('oauth-registration', {
            status, stage, errorCode, authMethod: methodCategory,
            redirectCount: Array.isArray(body?.redirect_uris) ? body.redirect_uris.length : -1,
            hasJwks: body?.jwks !== undefined || body?.jwks_uri !== undefined,
          });
        };
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          report(400, 'invalid_body');
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        // The SDK binds authorization requests to the client's registered HTTPS callbacks.
        if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0 ||
            (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none' && body.token_endpoint_auth_method !== 'client_secret_post') ||
            body.jwks !== undefined || body.jwks_uri !== undefined) {
          report(400, 'invalid_metadata');
          return Response.json({ error: 'invalid_client_metadata', error_description: 'HTTPS redirect URIs and a supported PKCE client are required' }, { status: 400 });
        }
        try {
          for (const uri of body.redirect_uris) {
            if (typeof uri !== 'string') throw new Error('Invalid redirect URI');
            validateRedirect(uri);
          }
        } catch {
          report(400, 'invalid_redirect');
          return Response.json({ error: 'invalid_client_metadata', error_description: 'Invalid HTTPS redirect URI' }, { status: 400 });
        }
        const normalized = { redirect_uris: body.redirect_uris, client_name: body.client_name, scope: body.scope,
          token_endpoint_auth_method: body.token_endpoint_auth_method ?? 'none', grant_types: ['authorization_code', 'refresh_token'] };
        try {
          const response = await auth.handler(new Request(request.url, { method, headers: request.headers, body: JSON.stringify(normalized) }));
          let errorCode: string | undefined;
          if (!response.ok && logger && logger.observationLevel !== 'off') {
            const result = await response.clone().json().catch(() => null) as { error?: unknown } | null;
            const allowed = ['invalid_request', 'invalid_client_metadata', 'invalid_redirect_uri', 'invalid_scope', 'access_denied', 'server_error'];
            errorCode = typeof result?.error === 'string' && allowed.includes(result.error) ? result.error : 'other';
          }
          report(response.status, 'sdk', errorCode);
          return response;
        } catch (error) {
          report(500, 'sdk_exception');
          throw error;
        }
      }
      if (method === 'POST' && (path === AUTH_PATH + '/sign-in/email' || path === AUTH_PATH + '/oauth2/consent')) {
        const body = await request.clone().json().catch(() => null) as Record<string, unknown> | null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const redirectUri = typeof body.oauth_query === 'string' ? new URLSearchParams(body.oauth_query).get('redirect_uri') : null;
        if (typeof body.oauth_query !== 'string' || !(await verifyOAuthQueryParams(body.oauth_query, config.secret)) || !redirectUri) {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        if (path.endsWith('/sign-in/email') && body.email !== OWNER_EMAIL) return Response.json({ error: 'invalid_credentials' }, { status: 401 });
        if (path.endsWith('/oauth2/consent') && (await auth.api.getSession({ headers: request.headers }))?.user.id !== config.ownerId) return new Response(null, { status: 401 });
        return auth.handler(request);
      }
      const discovery = [
        '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-authorization-server' + AUTH_PATH, AUTH_PATH + '/.well-known/oauth-authorization-server',
        AUTH_PATH + '/jwks', AUTH_PATH + '/oauth2/authorize',
      ];
      if ((method === 'GET' || method === 'HEAD') && discovery.includes(path) ||
          method === 'GET' && path === AUTH_PATH + '/get-session' ||
          method === 'POST' && [AUTH_PATH + '/oauth2/token', AUTH_PATH + '/oauth2/revoke'].includes(path)) return auth.handler(request);
      return new Response('Not found', { status: 404 });
    }

    return {
      origin: config.origin,
      close: () => db.close(),
      async authorize(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
        const response = await protect(new Request(config.origin + (req.url ?? '/mcp'), { method: req.method, headers: requestHeaders(req) }));
        if (response.status === 204) return true;
        logger?.event('mcp-unauthorized', { method: req.method ?? '', status: response.status, reason: authFailureReason(response) }, 'debug');
        await sendResponse(res, await withRetryHint(response));
        return false;
      },
      async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const chunks: Buffer[] = [];
        let bytes = 0;
        if (req.method === 'POST') {
          for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > MAX_AUTH_BODY) {
              res.writeHead(413).end();
              return;
            }
            chunks.push(chunk);
          }
        }
        const request = new Request(config.origin + (req.url ?? '/'), {
          method: req.method, headers: requestHeaders(req),
          ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
        });
        await sendResponse(res, await route(request));
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function oauthClients(home: string) {
  await loadOAuthConfig(home);
  const db = new DatabaseSync(databasePath(home));
  try { return db.prepare('select clientId, name, disabled from oauthClient order by clientId').all(); }
  finally { db.close(); }
}

export async function revokeOAuthClient(home: string, clientId: string): Promise<void> {
  await loadOAuthConfig(home);
  const db = new DatabaseSync(databasePath(home));
  try {
    // Disable rather than delete to preserve audit and invalidate access at the resource boundary.
    const result = db.prepare('update oauthClient set disabled = 1 where clientId = ?').run(clientId);
    if (!result.changes) throw new Error('Unknown OAuth client');
  } finally { db.close(); }
}

export type OAuthRuntime = Awaited<ReturnType<typeof createOAuth>>;

const CHALLENGE_ERRORS = new Set(['invalid_token', 'insufficient_scope', 'invalid_request', 'invalid_client']);
const AUTH_RETRY_HINT = 'Retry the tool call; if it still fails, reconnect the MCP connector to refresh authorization.';

/** 只记录白名单原因，不复制 Authorization 头或原始挑战文案。 */
function authFailureReason(response: Response): string {
  const code = /\berror="([a-z_]+)"/.exec(response.headers.get('www-authenticate') ?? '')?.[1];
  const known = code && CHALLENGE_ERRORS.has(code) ? code : undefined;
  if (response.status === 403) return known === 'insufficient_scope' ? known : 'forbidden';
  return known ?? (response.status === 401 ? 'missing_credentials' : 'unauthorized');
}

/** 保持 401 的 OAuth 挑战语义不变，只在 JSON-RPC 错误文案里附带给 agent 的重试/重连指引。 */
async function withRetryHint(response: Response): Promise<Response> {
  if (response.status !== 401) return response;
  const body = await response.clone().json().catch(() => null) as { error?: { message?: unknown } } | null;
  const message = body?.error?.message;
  if (typeof message !== 'string' || message.includes(AUTH_RETRY_HINT)) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const updated = { ...body, error: { ...body!.error, message: `${message.replace(/\.\s*$/, '')}. ${AUTH_RETRY_HINT}` } };
  return new Response(JSON.stringify(updated), { status: response.status, statusText: response.statusText, headers });
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (key === 'host' || key === 'content-length' || key.startsWith('x-forwarded-') || key === 'x-real-ip' || key === 'forwarded' || key === 'cf-connecting-ip') continue;
    for (const part of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(key, part);
  }
  return headers;
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => { if (key !== 'set-cookie') headers[key] = value; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  headers['cache-control'] = 'no-store';
  res.writeHead(response.status, headers);
  res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function authorizationPage(login: boolean, callback: string, scopes: string): Response {
  const nonce = randomBytes(16).toString('base64');
  const title = login ? 'Unlock mcpx-lite' : 'Authorize device access';
  const form = login
    ? '<label>Owner password<input name="password" type="password" autocomplete="current-password" required autofocus></label><button>Continue</button>'
    : '<button name="decision" value="accept">Authorize</button><button name="decision" value="deny" class="secondary">Deny</button>';
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style nonce="${nonce}">*{box-sizing:border-box}body{font:16px system-ui,sans-serif;color:#15212b;background:#f4f6f8;margin:0;display:grid;place-items:center;min-height:100vh;padding:24px}main{width:min(100%,440px);background:white;padding:32px;border:1px solid #dce1e6;border-radius:16px}h1{font-size:24px;margin:0 0 16px}p{line-height:1.5;overflow-wrap:anywhere}label,input{display:block;width:100%;margin:12px 0}input{padding:12px;border:1px solid #9aa6b2;border-radius:8px;font:inherit}button{font:inherit;padding:12px 18px;border:0;border-radius:8px;background:#176c5e;color:white;margin:8px 8px 0 0;cursor:pointer}.secondary{background:#e7eaed;color:#15212b}#error{color:#a32222}</style>
<main><h1>${title}</h1><p>Callback: <strong>${escapeHtml(callback)}</strong></p><p>This client can read and modify local files, execute real Shell commands and invoke configured MCP tools. Only approve a connection you initiated.</p><p>Requested scopes: ${escapeHtml(scopes)}</p><form id="auth">${form}</form><p id="error" role="alert"></p></main>
<script nonce="${nonce}">document.getElementById('auth').addEventListener('submit',async e=>{e.preventDefault();const error=document.getElementById('error');error.textContent='';const form=e.currentTarget;const data=${login ? "{email:'owner@mcpx-lite.local',password:form.elements.password.value}" : "{accept:e.submitter?.value==='accept'}"};data.oauth_query=location.search.slice(1);for(const b of form.querySelectorAll('button'))b.disabled=true;try{const r=await fetch('${AUTH_PATH}/${login ? 'sign-in/email' : 'oauth2/consent'}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),credentials:'same-origin'});const result=await r.json();if(!r.ok||!result.redirect||typeof result.url!=='string')throw Error();location.assign(result.url)}catch{error.textContent='Authorization failed. Check the password or start a new connection.';for(const b of form.querySelectorAll('button'))b.disabled=false;}});</script></html>`;
  return new Response(html, { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  } });
}
