export const OAUTH_PASSWORD_ENV = 'MCPX_LITE_OAUTH_PASSWORD';

/** Build an explicit child environment so Bun does not reuse its exec-time env. */
export function childProcessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const inherited = { ...env };
  delete inherited[OAUTH_PASSWORD_ENV];
  return inherited;
}
