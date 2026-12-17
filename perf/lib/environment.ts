/** What a run measured on: the machine, the tools, the code, and the network path to Cloudflare and GitHub Pages. */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { BENCH_URL, ORIGIN, PERF_DIR, ROOT_DIR, WRANGLER } from './bench.ts';
import type { BuiltContent } from './content.ts';
import { coloOf, curl } from './curl.ts';
import { stats } from './stats.ts';

const exec = promisify(execFile);

const out = async (cmd: string, args: readonly string[], cwd = ROOT_DIR): Promise<string> => {
  try {
    return (await exec(cmd, args, { cwd })).stdout.trim();
  } catch {
    return '';
  }
};

export const PAGES_URL = 'https://danielchahine0.github.io/aws-cloud-practitioner-study/';

export async function environment(content: BuiltContent): Promise<Record<string, unknown>> {
  const require = createRequire(import.meta.url);
  const playwrightVersion = (
    JSON.parse(readFileSync(require.resolve('@playwright/test/package.json'), 'utf8')) as { version: string }
  ).version;
  const browser = await chromium.launch();
  const chromiumVersion = browser.version();
  await browser.close();

  // Ten preflights to the bench: the colo that answers and the round trip to it (the TCP connect time).
  const probes = [];
  for (let i = 0; i < 10; i++) {
    probes.push(
      await curl({
        method: 'OPTIONS',
        url: `${BENCH_URL}/sync`,
        headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
      }),
    );
  }
  const pages = [];
  for (let i = 0; i < 10; i++) pages.push(await curl({ method: 'GET', url: PAGES_URL }));

  return {
    machine: {
      model: await out('sysctl', ['-n', 'hw.model']),
      cpu: await out('sysctl', ['-n', 'machdep.cpu.brand_string']),
      cores: Number(await out('sysctl', ['-n', 'hw.ncpu'])),
      memoryGb: Math.round(Number(await out('sysctl', ['-n', 'hw.memsize'])) / 2 ** 30),
      os: `macOS ${await out('sw_vers', ['-productVersion'])}`,
    },
    tools: {
      node: process.version,
      playwright: playwrightVersion,
      chromium: chromiumVersion,
      curl: (await out('curl', ['--version'])).split('\n')[0],
      wrangler: await out('npx', ['--yes', WRANGLER, '--version'], PERF_DIR),
    },
    code: {
      commit: await out('git', ['rev-parse', '--short', 'HEAD']),
      dirtyFiles: (await out('git', ['status', '--porcelain'])).split('\n').filter((l) => l !== '').length,
      contentIndex: content.indexName,
    },
    cloudflare: {
      colo: coloOf(probes[0]?.headers ?? {}),
      isolate: probes[0]?.headers['x-bench-isolate'] ?? null,
      http: probes[0]?.httpVersion,
      tcpConnectMs: stats(probes.map((p) => p.phases.tcp)),
      tlsMs: stats(probes.map((p) => p.phases.tls)),
      preflightWaitMs: stats(probes.map((p) => p.phases.wait)),
    },
    githubPages: {
      pop: pages[0]?.headers['x-served-by'] ?? null,
      http: pages[0]?.httpVersion,
      tcpConnectMs: stats(pages.map((p) => p.phases.tcp)),
      tlsMs: stats(pages.map((p) => p.phases.tls)),
    },
  };
}
