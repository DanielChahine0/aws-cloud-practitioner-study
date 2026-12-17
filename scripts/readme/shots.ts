/**
 * Takes the README's screenshots, and draws its hero image and the repository's social preview card, into
 * docs/images/. Run `pnpm build` first, or use `pnpm readme:shots`, which does.
 * It serves dist/ with `vite preview`, answers the accounts API in memory with its real handler, as the end-to-end
 * tests do, and logs in as a local demo account holding the log of demo-log.ts; nothing leaves the machine.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  chromium,
  devices,
  type Page,
  webkit,
} from '@playwright/test';
import { parse } from 'yaml';
import { API_ORIGIN } from '../../api/origin.ts';
import { handle } from '../../api/src/index.ts';
import type { SessionReply } from '../../api/src/protocol.ts';
import { freshSyncState, SYNC_KEY } from '../../src/app/sync-plan.ts';
import { ENGINE_VERSION } from '../../src/engine/replay.ts';
import { KV_KEYS } from '../../src/store/kv.ts';
import { memoryEnv } from '../../tests/fixtures/d1.ts';
import { DEMO_NOW, demoLog } from './demo-log.ts';

const ROOT = join(import.meta.dirname, '../..');
const OUT = join(ROOT, 'docs/images');
const PORT = 4391;
const BASE = `http://localhost:${PORT}`;
/** The origin the build calls, as vite.config.ts picks it. */
const API_URL = process.env.CCP_API_ORIGIN ?? API_ORIGIN;
const SESSION_KEY = 'ccp-session';
const DEMO_USER = 'alex';
const HOME_TITLE = 'AWS Cloud Practitioner Essentials';

type Env = ReturnType<typeof memoryEnv>;

interface Demo {
  env: Env;
  session: SessionReply;
}

async function call(env: Env, path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { Origin: BASE, 'Content-Type': 'application/json' };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return handle(
    new Request(`${API_URL}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    env,
    new Date(),
  );
}

/**
 * A fresh API holding the demo account, with its log and the records a device would have synced with it: the rules
 * version the log was replayed under, so no "Rules updated" line shows, and a recent export, so no backup reminder
 * does. Each browser gets its own, so a session one starts never shows in another as one to resume.
 */
async function demo(): Promise<Demo> {
  const env = memoryEnv(BASE);
  const res = await call(env, '/signup', { username: DEMO_USER, pin: '2468' });
  if (res.status !== 201) throw new Error(`the demo signup answered ${res.status}`);
  const session = (await res.json()) as SessionReply;
  const at = '2026-10-31T20:00:00.000Z';
  const kv = {
    [KV_KEYS.lastExportAt]: { value: at, updatedAt: at },
    [KV_KEYS.engineVersion]: { value: ENGINE_VERSION, updatedAt: at },
  };
  const sync = await call(
    env,
    '/sync',
    { epoch: session.epoch, after: 0, events: demoLog(), kv },
    session.token,
  );
  if (sync.status !== 200)
    throw new Error(`storing the demo log answered ${sync.status}: ${await sync.text()}`);
  return { env, session };
}

/** Answers the API in this process and starts every page of `context` logged in, at the demo's moment. */
async function connect(context: BrowserContext, { env, session }: Demo): Promise<void> {
  await context.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const headers: Record<string, string> = {};
    for (const name of ['authorization', 'content-type', 'origin']) {
      const value = await request.headerValue(name);
      if (value !== null) headers[name] = value;
    }
    const method = request.method();
    const init: RequestInit = { method, headers };
    const body = request.postDataBuffer();
    if (body !== null && method !== 'GET' && method !== 'HEAD') init.body = new Uint8Array(body);
    const res = await handle(new Request(request.url(), init), env, new Date());
    await route
      .fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: Buffer.from(await res.arrayBuffer()),
      })
      .catch(() => undefined);
  });
  const { user, token, admin, epoch } = session;
  await context.addInitScript(
    ({ keys, stored }) => {
      if (location.origin === 'null') return;
      if (localStorage.getItem(keys.session) === null) localStorage.setItem(keys.session, stored.session);
      if (localStorage.getItem(keys.sync) === null) localStorage.setItem(keys.sync, stored.sync);
    },
    {
      keys: { session: SESSION_KEY, sync: SYNC_KEY },
      stored: {
        session: JSON.stringify({ user, token, admin }),
        sync: JSON.stringify(freshSyncState(user, epoch)),
      },
    },
  );
  await context.clock.install({ time: new Date(DEMO_NOW) });
  // Session seeds and option orders come from crypto.getRandomValues; a seeded source makes every run draw the same.
  await context.addInitScript(() => {
    let a = 2026;
    const next = (): number => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };
    crypto.getRandomValues = <T extends ArrayBufferView | null>(array: T): T => {
      if (array === null) return array;
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 0xff;
      return array;
    };
  });
}

/** Opens `hash` and waits for `ready`, then for the page to settle. */
async function open(page: Page, hash: string, ready: (page: Page) => Promise<void>): Promise<void> {
  await page.goto(`${BASE}/${hash}`);
  await ready(page);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

const heading =
  (name: string, level = 1) =>
  async (page: Page) =>
    page.getByRole('heading', { level, name, exact: true }).waitFor();

async function shoot(
  page: Page,
  file: string,
  clip?: { x: number; y: number; width: number; height: number },
) {
  // The pointer rests off the page, so no card shows its hover outline.
  await page.mouse.move(0, 0);
  const png = await page.screenshot({
    animations: 'disabled',
    caret: 'hide',
    ...(clip === undefined ? {} : { clip }),
  });
  writeFileSync(join(OUT, file), png);
  console.log(`wrote docs/images/${file}`);
  return png;
}

/** Runs `use` on a page of a new browser context logged in to a fresh demo, then closes the context. */
async function onDemo<T>(
  browser: Browser,
  options: BrowserContextOptions,
  use: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({ timezoneId: 'UTC', colorScheme: 'light', ...options });
  await connect(context, await demo());
  try {
    return await use(await context.newPage());
  } finally {
    await context.close();
  }
}

/** Places a lab card by tapping it, then its bucket. */
async function place(page: Page, card: string, bucket: string): Promise<void> {
  await page.getByRole('button', { name: card, exact: true }).click();
  await page.locator('.bucket-target', { hasText: bucket }).click();
}

const DESKTOP = { viewport: { width: 1280, height: 800 } };
/** The feature shots are taller, so a checked answer shows both explanations whatever order its options take. */
const FEATURE = { viewport: { width: 1280, height: 1024 }, deviceScaleFactor: 2 };
/**
 * The site's 686-pixel column and a margin either side, so the README's half-width cells show its text at a readable
 * size; 1000 pixels down holds a checked answer's two explanations and its Next button.
 */
const COLUMN = { x: 265, y: 0, width: 750, height: 1000 };
/** An iPhone 13's whole screen, as the site runs when added to the Home Screen; Playwright's preset leaves room for Safari's bars. */
const PHONE = { ...devices['iPhone 13'], viewport: { width: 390, height: 844 } };

/** Home on a desktop at twice the pixels, for the hero image, and the four feature shots. */
async function desktopShots(browser: Browser): Promise<Buffer> {
  const home = await onDemo(browser, { ...DESKTOP, deviceScaleFactor: 2 }, async (page) => {
    await open(page, '#/', heading(HOME_TITLE));
    await page.mouse.move(0, 0);
    return page.screenshot({ animations: 'disabled', caret: 'hide' });
  });
  await onDemo(browser, FEATURE, async (page) => {
    await open(page, '#/m/05/l/subnets-security-groups-and-network-access-control-lists', async (p) => {
      await p.locator('.prose button.term').first().waitFor();
    });
    await page.locator('.prose button.term').first().click();
    await page.getByRole('dialog').waitFor();
    await shoot(page, 'lesson.png', COLUMN);

    await open(page, '#/m/01/lab/lab-m01-who-patches-what', heading('Who patches what?'));
    await place(
      page,
      "Guards, badge readers and cameras at the building that houses the cafe's server",
      'AWS',
    );
    await place(page, 'Fire controls and cooling in the server halls', 'AWS');
    await place(
      page,
      "Keeping the cafe's virtual server walled off from other customers on the same machine",
      'AWS',
    );
    await place(
      page,
      "Applying this month's vendor fix to the operating system on the cafe's order server",
      'The cafe',
    );
    await place(
      page,
      'Adding the new night manager as a user who can sign in to that operating system',
      'The cafe',
    );
    await place(
      page,
      'Choosing whether the recipe files are open to everyone, to the head chef only, or to nobody',
      'The cafe',
    );
    await page
      .locator('.bucket')
      .last()
      .evaluate((bucket) => {
        scrollTo(0, scrollY + bucket.getBoundingClientRect().bottom - innerHeight + 32);
      });
    await shoot(page, 'lab.png', COLUMN);

    await open(page, '#/profile', heading('Settings', 2));
    await shoot(page, 'profile.png', COLUMN);

    // Last, as it starts a check this browser would then offer to resume.
    await answerWrong(page);
    await shoot(page, 'practice.png', COLUMN);
  });
  return home;
}

/** The wrong options of the AWS Lambda lesson's live questions, from its question file. */
function wrongOptions(): string[] {
  const file = join(ROOT, 'content/questions/03-exploring-compute-services/02-aws-lambda.yaml');
  const doc = parse(readFileSync(file, 'utf8')) as {
    questions: { status: string; options?: { text: string; correct?: boolean }[] }[];
  };
  return doc.questions
    .filter((q) => q.status === 'live')
    .flatMap((q) => (q.options ?? []).filter((o) => o.correct !== true).map((o) => o.text));
}

/** The AWS Lambda lesson check, its first question answered wrong, so it shows both answers and why. */
async function answerWrong(page: Page): Promise<void> {
  await open(page, '#/s/check/m03/aws-lambda', async (p) => {
    await p.getByRole('radio').first().waitFor();
  });
  const shown = await page
    .getByRole('radio')
    .evaluateAll((radios) => radios.map((r) => (r as HTMLInputElement).labels?.[0]?.textContent ?? ''));
  const wrong = wrongOptions().find((text) => shown.some((label) => label.includes(text)));
  if (wrong === undefined) throw new Error(`no wrong option among ${shown.join(' | ')}`);
  await page.getByRole('radio', { name: wrong }).check();
  await page.keyboard.press('Enter');
  await page.getByText('Your answer', { exact: true }).waitFor();
  await page.waitForTimeout(300);
}

/** Home and a checked answer on a phone, in WebKit as on an iPhone. */
async function phoneShots(): Promise<{ home: Buffer; practice: Buffer }> {
  const browser = await webkit.launch();
  try {
    return await onDemo(browser, PHONE, async (page) => {
      await open(page, '#/', heading(HOME_TITLE));
      const home = await page.screenshot({ animations: 'disabled', caret: 'hide' });
      await answerWrong(page);
      const practice = await page.screenshot({ animations: 'disabled', caret: 'hide' });
      return { home, practice };
    });
  } finally {
    await browser.close();
  }
}

const dataUrl = (png: Buffer): string => `data:image/png;base64,${png.toString('base64')}`;

/** The site's own surface and ink, so the images read as the site does. */
const STYLE = `
  * { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, -apple-system, sans-serif; color: #2b2b2b; }
  .desktop { position: absolute; border-radius: 12px; border: 1px solid #d6d6d2; overflow: hidden;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.12); background: #fff; }
  .desktop img, .phone img { display: block; width: 100%; }
  .phone { position: absolute; border-radius: 34px; border: 7px solid #2b2b2b; overflow: hidden;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.18); background: #2b2b2b; }
`;

/** The README's first image: Home on a desktop, and on a phone in front of it. */
function heroHtml(desktop: Buffer, phone: Buffer): string {
  return `<!DOCTYPE html><html><head><style>${STYLE}
    body { width: 1200px; height: 660px; background: #e9e9e6; position: relative; overflow: hidden; }
    .desktop { left: 48px; top: 48px; width: 900px; }
    .phone { left: 912px; top: 84px; width: 244px; }
  </style></head><body>
    <div class="desktop"><img src="${dataUrl(desktop)}"></div>
    <div class="phone"><img src="${dataUrl(phone)}"></div>
  </body></html>`;
}

/** The 1280x640 card GitHub shows where the repository's link is shared: the name, and two phone screens. */
function cardHtml(home: Buffer, practice: Buffer): string {
  return `<!DOCTYPE html><html><head><style>${STYLE}
    body { width: 1280px; height: 640px; background: #f2f2f0; display: flex; align-items: center;
      gap: 56px; padding: 0 64px 0 80px; overflow: hidden; }
    .text { flex: 1; }
    h1 { font-size: 80px; font-weight: 700; letter-spacing: -1.5px; }
    .lead { margin-top: 18px; font-size: 30px; line-height: 1.3; color: #4a4a48; }
    .tags { margin-top: 30px; font-size: 22px; color: #6b6b68; }
    .phones { display: flex; gap: 28px; }
    .phone { position: static; width: 236px; }
  </style></head><body>
    <div class="text">
      <h1>CCP Study</h1>
      <p class="lead">A study site for the AWS Certified Cloud Practitioner exam (CLF-C02)</p>
      <p class="tags">Lessons · spaced review · labs · mock exams</p>
    </div>
    <div class="phones">
      <div class="phone"><img src="${dataUrl(home)}"></div>
      <div class="phone"><img src="${dataUrl(practice)}"></div>
    </div>
  </body></html>`;
}

async function draw(browser: Browser, html: string, size: { width: number; height: number }, file: string) {
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 2 });
  await page.setContent(html, { waitUntil: 'load' });
  await shoot(page, file);
  await page.close();
}

async function serve(): Promise<ChildProcess> {
  const server = spawn('pnpm', ['exec', 'vite', 'preview', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    const up = await fetch(BASE).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return server;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  server.kill();
  throw new Error(`vite preview did not answer on ${BASE}`);
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const browser = await chromium.launch();
  try {
    const home = await desktopShots(browser);
    const phone = await phoneShots();
    await draw(browser, heroHtml(home, phone.home), { width: 1200, height: 660 }, 'hero.png');
    // GitHub takes a social preview card of at most 1 MB, so it is drawn at its own size.
    const card = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
    await card.setContent(cardHtml(phone.home, phone.practice), { waitUntil: 'load' });
    await shoot(card, 'social-card.png');
  } finally {
    await browser.close();
    server.kill();
  }
}

await main();
