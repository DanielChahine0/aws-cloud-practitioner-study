/**
 * Two fixed costs of the end-to-end run, timed alone (run from a checkout with its node_modules, after a build):
 *
 *   node perf/pipeline/probe.ts webserver <port>   `vite preview`, as Playwright's webServer starts it, until it answers
 *   node perf/pipeline/probe.ts browsers           a Chromium and a WebKit launch, each with one blank page, then close
 *
 * Prints one JSON line with the seconds each took.
 */
import { spawn } from 'node:child_process';

const [mode, portArg] = process.argv.slice(2);

async function webserver(port: number): Promise<void> {
  const t0 = performance.now();
  const server = spawn('pnpm', ['exec', 'vite', 'preview', '--port', String(port), '--strictPort'], {
    stdio: 'ignore',
    detached: true,
  });
  try {
    for (;;) {
      try {
        const res = await fetch(`http://localhost:${port}/`);
        if (res.ok) break;
      } catch {}
      if (performance.now() - t0 > 60_000) throw new Error('vite preview did not answer in 60 s');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    console.log(JSON.stringify({ readyS: (performance.now() - t0) / 1000 }));
  } finally {
    if (server.pid !== undefined) process.kill(-server.pid, 'SIGTERM');
  }
}

async function browsers(): Promise<void> {
  const { chromium, webkit } = await import('@playwright/test');
  const out: Record<string, number> = {};
  for (const [name, type] of [
    ['chromium', chromium],
    ['webkit', webkit],
  ] as const) {
    const t0 = performance.now();
    const browser = await type.launch();
    const page = await browser.newPage();
    await page.goto('about:blank');
    out[`${name}S`] = (performance.now() - t0) / 1000;
    await browser.close();
  }
  console.log(JSON.stringify(out));
}

if (mode === 'webserver') await webserver(Number(portArg ?? 4418));
else if (mode === 'browsers') await browsers();
else {
  console.error('usage: node perf/pipeline/probe.ts webserver <port> | browsers');
  process.exit(2);
}
