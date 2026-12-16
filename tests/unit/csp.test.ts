import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreviewServer } from 'vite';
import { describe, expect, it } from 'vitest';
import { API_ORIGIN, apiOriginOf } from '../../api/origin.ts';
import {
  builtMetaCsp,
  CSP,
  cspFor,
  cspMetaPlugin,
  cspPreviewPlugin,
  headerCspOf,
  META_CSP,
  metaCspFor,
} from '../../scripts/csp.ts';

describe('META_CSP', () => {
  it('is the header policy without frame-ancestors, which a meta policy cannot carry', () => {
    expect(META_CSP).toBe(`default-src 'self'; img-src 'self' data:; connect-src 'self' ${API_ORIGIN}`);
    expect(CSP.startsWith(`${META_CSP}; `)).toBe(true);
  });

  it('lets the page connect to the accounts API a build calls, and nowhere else', () => {
    expect(cspFor('http://localhost:8787')).toBe(
      "default-src 'self'; img-src 'self' data:; connect-src 'self' http://localhost:8787; frame-ancestors 'none'",
    );
    expect(metaCspFor('http://localhost:8787')).toContain("connect-src 'self' http://localhost:8787");
  });
});

describe('apiOriginOf', () => {
  it('takes CCP_API_ORIGIN when set, else the deployed API', () => {
    expect(apiOriginOf({})).toBe(API_ORIGIN);
    expect(apiOriginOf({ CCP_API_ORIGIN: 'http://localhost:8787' })).toBe('http://localhost:8787');
    expect(() => apiOriginOf({ CCP_API_ORIGIN: 'http://localhost:8787/' })).toThrow('bare origin');
  });
});

describe('cspMetaPlugin', () => {
  const plugin = cspMetaPlugin();
  const hook = plugin.transformIndexHtml as { order: string; handler: (html: string) => string };
  const transform = (html: string): string => hook.handler(html);

  it('runs at build time only, before the other index.html transforms', () => {
    expect(plugin.apply).toBe('build');
    expect(hook.order).toBe('pre');
  });

  it('puts the policy right after the charset, ahead of every script', () => {
    const html = '<head>\n    <meta charset="utf-8" />\n    <script src="./a.js"></script>\n</head>';
    expect(transform(html)).toBe(
      `<head>\n    <meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${META_CSP}" />\n    <script src="./a.js"></script>\n</head>`,
    );
  });

  it('fails the build when index.html has no charset tag, or more than one', () => {
    expect(() => transform('<head></head>')).toThrow(
      'index.html must hold <meta charset="utf-8" /> exactly once',
    );
    expect(() => transform('<meta charset="utf-8" /><meta charset="utf-8" />')).toThrow('exactly once');
  });
});

describe('builtMetaCsp', () => {
  it('reads back the policy that cspMetaPlugin wrote', () => {
    const hook = cspMetaPlugin(metaCspFor('http://localhost:8787')).transformIndexHtml as {
      handler: (html: string) => string;
    };
    const built = hook.handler('<head>\n    <meta charset="utf-8" />\n</head>');
    expect(builtMetaCsp(built)).toBe(metaCspFor('http://localhost:8787'));
    expect(headerCspOf(builtMetaCsp(built))).toBe(cspFor('http://localhost:8787'));
  });

  it('fails on a page without the policy', () => {
    expect(() => builtMetaCsp('<head><meta charset="utf-8" /></head>')).toThrow(
      'no Content-Security-Policy meta tag',
    );
  });
});

describe('cspPreviewPlugin', () => {
  type Middleware = (
    req: unknown,
    res: { setHeader: (name: string, value: string) => void },
    next: () => void,
  ) => void;

  /** Runs the plugin over a build folder and returns the policy header of one request. */
  function headerFor(root: string): string | undefined {
    let middleware: Middleware | undefined;
    const server = {
      config: { root, build: { outDir: 'dist' } },
      middlewares: { use: (fn: Middleware) => (middleware = fn) },
    } as unknown as PreviewServer;
    const hook = cspPreviewPlugin().configurePreviewServer as (s: PreviewServer) => void;
    hook(server);
    const headers = new Map<string, string>();
    let passedOn = false;
    middleware?.({}, { setHeader: (name, value) => headers.set(name, value) }, () => (passedOn = true));
    expect(passedOn).toBe(true);
    return headers.get('Content-Security-Policy');
  }

  it('sends the policy of the build it serves, whatever the API origin of that build', () => {
    const root = mkdtempSync(join(tmpdir(), 'ccp-csp-'));
    try {
      const index = join(root, 'dist', 'index.html');
      const write = (origin: string): void => {
        writeFileSync(
          index,
          `<head>\n    <meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${metaCspFor(origin)}" />\n</head>`,
        );
      };
      mkdirSync(join(root, 'dist'));
      write('http://localhost:8787');
      expect(headerFor(root)).toBe(cspFor('http://localhost:8787'));
      // A rebuild under a running preview server changes the header with it.
      write(API_ORIGIN);
      expect(headerFor(root)).toBe(CSP);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
