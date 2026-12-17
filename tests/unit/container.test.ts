import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CSP } from '../../scripts/csp.ts';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');
const nginx = read('infra/container/nginx.conf');
const dockerfile = read('infra/container/Dockerfile');

/** The value of every `add_header NAME VALUE always;` line, keyed by name, with the quotes of a quoted value removed. */
const headers = new Map(
  [...nginx.matchAll(/^\s*add_header (\S+) ("[^"]*"|\S+) always;$/gm)].map(([, name = '', value = '']) => [
    name,
    value.replace(/^"|"$/g, ''),
  ]),
);

describe('the container image', () => {
  it('sends the CSP of scripts/csp.ts and the other security headers of infra/site.yaml, but HSTS', () => {
    expect(headers.get('Content-Security-Policy')).toBe(CSP);
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headers.get('X-Frame-Options')).toBe('DENY');
    expect(headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(headers.has('Strict-Transport-Security')).toBe(false);
  });

  it('listens on a port the accounts API accepts, and says so to docker run', () => {
    const port = /^\s*listen (\d+);$/m.exec(nginx)?.[1];
    const origins = /^ORIGINS = "([^"]*)"$/m.exec(read('api/wrangler.toml'))?.[1]?.split(',') ?? [];
    expect(origins).toContain(`http://localhost:${port}`);
    expect(dockerfile).toContain(`EXPOSE ${port}\n`);
    expect(dockerfile).toContain(`docker run --rm -p ${port}:${port} `);
  });

  it('serves the built site with this server config', () => {
    expect(dockerfile).toContain('COPY infra/container/nginx.conf /etc/nginx/conf.d/default.conf\n');
    expect(dockerfile).toContain('COPY dist/ /usr/share/nginx/html/\n');
    expect(dockerfile).not.toMatch(/^RUN /m);
  });
});
