/**
 * The live site on GitHub Pages, from this machine: each file the first visit loads, with its cache headers. The CDN
 * (Fastly) keeps a file for `max-age` and ignores query strings, so a miss cannot be forced: the first request of a run
 * is the cold one (a miss when no one fetched the file at this edge lately), and every sample is also sorted by the
 * edge's `x-cache` answer, so the miss figures (fetched from GitHub) and the hit figures (served by the edge) show apart.
 */
import { type CurlSample, curl } from '../lib/curl.ts';
import { PAGES_URL } from '../lib/environment.ts';
import { type Stats, statsOf } from '../lib/stats.ts';

export interface StaticFile {
  file: string;
  url: string;
  wireBytes: number;
  bodyBytes: number;
  encoding: string | null;
  headers: Record<string, string | undefined>;
  /** The first request of the run. */
  cold: Record<string, Stats>;
  coldCache: string;
  /** The rest, on new connections. */
  warm: Record<string, Stats>;
  /** Every sample the edge missed, and every one it hit. */
  miss: Record<string, Stats>;
  hit: Record<string, Stats>;
}

const PHASES = ['dns', 'tcp', 'tls', 'wait', 'transfer', 'total', 'ttfb'] as const;

function phaseStats(samples: readonly CurlSample[]): Record<string, Stats> {
  return Object.fromEntries(PHASES.map((p) => [p, statsOf(samples, (s) => s.phases[p])]));
}

const KEPT_HEADERS = [
  'cache-control',
  'etag',
  'last-modified',
  'content-type',
  'x-served-by',
  'x-cache',
  'age',
];

export async function runStatic(args: { samples: number; log: (line: string) => void }): Promise<{
  base: string;
  files: StaticFile[];
}> {
  const index = await curl({ method: 'GET', url: PAGES_URL });
  const html = index.body;
  const js = /<script type="module" crossorigin src="\.\/([^"]+)"/.exec(html)?.[1];
  const css = /<link rel="stylesheet" crossorigin href="\.\/([^"]+)"/.exec(html)?.[1];
  const contentIndex = /<meta name="ccp-content" content="([^"]+)"/.exec(html)?.[1];
  if (js === undefined || css === undefined || contentIndex === undefined) {
    throw new Error('the live index.html no longer names its script, stylesheet and content index');
  }
  const idx = JSON.parse((await curl({ method: 'GET', url: `${PAGES_URL}${contentIndex}` })).body) as {
    modules: { chunk: string }[];
  };
  const files: [string, string][] = [
    ['index.html', ''],
    ['entry JS', js],
    ['CSS', css],
    ['content index', contentIndex],
    ['module 1 chunk', idx.modules[0]?.chunk ?? ''],
    ['module 6 chunk (largest)', idx.modules[5]?.chunk ?? ''],
    ['sw.js', 'sw.js'],
  ];
  const out: StaticFile[] = [];
  for (const [file, path] of files) {
    const url = `${PAGES_URL}${path}`;
    const all: CurlSample[] = [];
    for (let i = 0; i < args.samples + 1; i++) all.push(await curl({ method: 'GET', url }));
    const [first, ...warm] = all;
    const edge = (s: CurlSample): string => (s.headers['x-cache'] ?? '').split(',').at(-1)?.trim() ?? '';
    out.push({
      file,
      url,
      wireBytes: first?.wireBytes ?? 0,
      bodyBytes: first?.bodyBytes ?? 0,
      encoding: first?.encoding ?? null,
      headers: Object.fromEntries(KEPT_HEADERS.map((h) => [h, first?.headers[h]])),
      cold: phaseStats(first === undefined ? [] : [first]),
      coldCache: first === undefined ? '' : edge(first),
      warm: phaseStats(warm),
      miss: phaseStats(all.filter((s) => edge(s) === 'MISS')),
      hit: phaseStats(all.filter((s) => edge(s) === 'HIT')),
    });
    args.log(
      `static ${file}: ${first?.wireBytes} B on the wire, warm p50 ${statsOf(warm, (s) => s.phases.total).p50} ms`,
    );
  }
  return { base: PAGES_URL, files: out };
}
