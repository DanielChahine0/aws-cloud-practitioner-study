import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import { API_ORIGIN } from '../api/origin.ts';

/**
 * The Content-Security-Policy of the site (spec 1.4) as a `<meta>` tag carries it, for a build that calls the accounts
 * API at `apiOrigin`: `connect-src` allows the site itself and that API, nothing else.
 * GitHub Pages cannot send headers, so every build carries it in its `index.html`.
 */
export function metaCspFor(apiOrigin: string): string {
  return `default-src 'self'; img-src 'self' data:; connect-src 'self' ${apiOrigin}`;
}

/**
 * The header form of a meta policy, which adds `frame-ancestors`: browsers ignore it in a meta policy and log an error
 * for it, so only a header can carry it.
 */
export function headerCspOf(meta: string): string {
  return `${meta}; frame-ancestors 'none'`;
}

/** The header policy for a build that calls the accounts API at `apiOrigin`. */
export function cspFor(apiOrigin: string): string {
  return headerCspOf(metaCspFor(apiOrigin));
}

/** The policy of the deployed site, which CloudFront sends from infra/site.yaml. */
export const CSP = cspFor(API_ORIGIN);
export const META_CSP = metaCspFor(API_ORIGIN);

/** The charset tag of `index.html`, which the policy goes right after. */
const CHARSET = '<meta charset="utf-8" />';

const metaTag = (meta: string): string => `<meta http-equiv="Content-Security-Policy" content="${meta}" />`;

/**
 * Writes the meta policy into the built `index.html` right after the charset, ahead of every script and stylesheet,
 * so the policy holds on any host.
 * Build only: Vite's dev server injects inline styles that the policy would block.
 */
export function cspMetaPlugin(meta: string = META_CSP): Plugin {
  return {
    name: 'ccp-csp-meta',
    apply: 'build',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (html.split(CHARSET).length !== 2) throw new Error(`index.html must hold ${CHARSET} exactly once`);
        return html.replace(CHARSET, `${CHARSET}\n    ${metaTag(meta)}`);
      },
    },
  };
}

/** The meta policy that cspMetaPlugin wrote into a built `index.html`. */
export function builtMetaCsp(html: string): string {
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/.exec(html)?.[1];
  if (meta === undefined) throw new Error('the built index.html has no Content-Security-Policy meta tag');
  return meta;
}

/**
 * Makes `vite preview` send the policy as a header too, like CloudFront, so the end-to-end tests run under the
 * production policy.
 * It reads the policy from the build it serves, on every request, so the header always matches that build: one made
 * with `CCP_API_ORIGIN` previews with the API it calls, whatever the environment `vite preview` runs in.
 */
export function cspPreviewPlugin(): Plugin {
  return {
    name: 'ccp-csp-preview',
    configurePreviewServer(server) {
      const index = resolve(server.config.root, server.config.build.outDir, 'index.html');
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', headerCspOf(builtMetaCsp(readFileSync(index, 'utf8'))));
        next();
      });
    },
  };
}
