/**
 * Where the accounts API (api/src/index.ts) is deployed: the site calls it, and the site's CSP allows it.
 * `wrangler deploy` prints this URL; a build with `CCP_API_ORIGIN` set calls another, such as `wrangler dev` on
 * http://localhost:8787.
 */
export const API_ORIGIN = 'https://ccp-study-api.chahinedaniel0.workers.dev';

/** The origin a build calls: `CCP_API_ORIGIN` when set, else `API_ORIGIN`. */
export function apiOriginOf(env: Readonly<Record<string, string | undefined>>): string {
  const origin = env.CCP_API_ORIGIN ?? API_ORIGIN;
  if (new URL(origin).origin !== origin)
    throw new Error(`CCP_API_ORIGIN must be a bare origin, not '${origin}'`);
  return origin;
}
