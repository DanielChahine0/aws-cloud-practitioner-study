/**
 * A login starts the study site on the page it happened in, not on a reloaded one: `startSession` decides when that
 * is safe, and the login screen loads the content index ahead of the site with `loadIndexAhead`, whose failure is the
 * site's to report, as on a page load.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ContentIndex } from '../../schemas/chunks.ts';
import type { Session } from '../../src/app/session.ts';
import { emptyIndexFields } from '../fixtures/index.ts';

/** A Storage over a map, for the Node test environment, which has none. */
function memoryStorage(seed: Record<string, string> = {}): Storage {
  const items = new Map(Object.entries(seed));
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, String(value));
    },
  };
}

const SAM: Session = { user: 'sam', token: 't-sam', admin: false };
const KIM: Session = { user: 'kim', token: 't-kim', admin: false };

/** A fresh copy of session.ts, as a page loads it with this localStorage. */
async function loadSession(stored: Session | null) {
  vi.resetModules();
  const local = memoryStorage(stored === null ? {} : { 'ccp-session': JSON.stringify(stored) });
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', memoryStorage());
  return { local, ...(await import('../../src/app/session.ts')) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('startSession', () => {
  it('starts the site in place on a page that has only shown the login screen', async () => {
    const { local, session, startSession } = await loadSession(null);
    expect(session.value).toBeNull();
    expect(startSession(SAM)).toBe(true);
    expect(session.value).toEqual(SAM);
    expect(JSON.parse(local.getItem('ccp-session') ?? 'null')).toEqual(SAM);
  });

  it('starts nothing on a page whose site ran for a session that ended there, which then reloads', async () => {
    const { local, session, startSession, endSession } = await loadSession(KIM);
    endSession('Your session ended.');
    expect(session.value).toBeNull();
    expect(startSession(SAM)).toBe(false);
    expect(session.value).toBeNull();
    // The page that loads next starts with the new session.
    expect(JSON.parse(local.getItem('ccp-session') ?? 'null')).toEqual(SAM);
  });

  it('starts nothing on a page whose site an earlier login started in place', async () => {
    const { session, startSession, endSession } = await loadSession(null);
    expect(startSession(KIM)).toBe(true);
    endSession(null);
    expect(startSession(SAM)).toBe(false);
    expect(session.value).toBeNull();
  });
});

const INDEX_NAME = 'content/index.0000000a.json';
const IDX: ContentIndex = {
  contentVersion: 'test',
  modules: [],
  concepts: [],
  glossary: [],
  missions: [],
  questionVersions: {},
  search: 'content/search.json',
  ...emptyIndexFields(),
};
const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) }) as Response;

/** A fresh copy of content.ts on a page whose `<meta name="ccp-content">` names INDEX_NAME. */
async function loadContent() {
  vi.resetModules();
  vi.stubGlobal('document', {
    querySelector: (selector: string) =>
      selector === 'meta[name="ccp-content"]' ? { content: INDEX_NAME } : null,
  });
  return import('../../src/app/content.ts');
}

/** Lets every pending promise callback run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('loadIndexAhead', () => {
  let fetch: Mock<(url: string) => Promise<Response>>;
  beforeEach(() => {
    fetch = vi.fn<(url: string) => Promise<Response>>();
    vi.stubGlobal('fetch', fetch);
  });

  it('has the index ready before the site asks, and the site fetches it no second time', async () => {
    fetch.mockResolvedValue(ok(IDX));
    const content = await loadContent();
    content.loadIndexAhead();
    await vi.waitFor(() => expect(content.index.value).toEqual(IDX));
    content.loadIndex();
    await settle();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([INDEX_NAME]);
    expect(content.loadError.value).toBeNull();
  });

  it('fails without a word before the site asks, and the site then fetches the index again', async () => {
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(ok(IDX));
    const content = await loadContent();
    content.loadIndexAhead();
    await settle();
    expect(content.loadError.value).toBeNull();
    expect(content.index.value).toBeNull();
    content.loadIndex();
    await vi.waitFor(() => expect(content.index.value).toEqual(IDX));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(content.loadError.value).toBeNull();
  });

  it('reports a failure that comes after the site asked, as the site load it stood in for would', async () => {
    let fail: (error: Error) => void = () => undefined;
    fetch.mockReturnValue(
      new Promise<Response>((_resolve, reject) => {
        fail = reject;
      }),
    );
    const content = await loadContent();
    content.loadIndexAhead();
    content.loadIndex();
    expect(fetch).toHaveBeenCalledTimes(1);
    fail(new TypeError('Failed to fetch'));
    await vi.waitFor(() =>
      expect(content.loadError.value).toBe(`Could not load ${INDEX_NAME}: Failed to fetch`),
    );
  });

  it('leaves the site load as it was: a failure there shows at once', async () => {
    fetch.mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.reject(new Error('none')),
    } as Response);
    const content = await loadContent();
    content.loadIndex();
    await vi.waitFor(() => expect(content.loadError.value).toBe(`Could not load ${INDEX_NAME}: HTTP 404`));
  });
});
