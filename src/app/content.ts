import { computed, signal } from '@preact/signals';
import type {
  ContentIndex,
  ExamChunk,
  GlossaryItem,
  ModuleChunk,
  SearchChunk,
  SearchEntry,
} from '../../schemas/chunks.ts';
import { pageLeaving } from './leaving.ts';

/** The content index named by the build in `<meta name="ccp-content">`. */
export const index = signal<ContentIndex | null>(null);
/** Set when any content file fails to load; the app shows it instead of a screen. */
export const loadError = signal<string | null>(null);
/** Module chunks loaded so far, by module number. */
export const modules = signal<ReadonlyMap<number, ModuleChunk>>(new Map());
/** Mock form chunks loaded so far, by form id (`A` to `D`). */
export const examForms = signal<ReadonlyMap<string, ExamChunk>>(new Map());
/** The search entries, once the palette has asked for them. */
export const searchEntries = signal<readonly SearchEntry[] | null>(null);
/** Glossary items by id, for the term popovers. */
export const glossary = computed<ReadonlyMap<string, GlossaryItem>>(
  () => new Map((index.value?.glossary ?? []).map((item) => [item.id, item])),
);

async function fetchJson<T>(name: string, keepalive: boolean): Promise<T> {
  const response = await fetch(name, { keepalive });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

/**
 * Fetches a content file as JSON. On a leaving page (`pageLeaving`) it fetches with `keepalive`, the one load WebKit
 * still starts there; it logs a refusal of any other as an error ("Fetch API cannot load ... due to access control
 * checks.") that no `catch` can silence, and the content index's effect runs a frame after the page renders, so a
 * reload right after the load event can land on it. So asking for content then logs nothing, and the content still
 * arrives if the navigation never replaces the page. A fetch the leaving page cut off is not a load error but goes
 * again the same way. Any other failure throws as it always did, so a file that cannot load still says why.
 */
export async function fetchContent<T>(name: string): Promise<T> {
  const keepalive = pageLeaving();
  try {
    return await fetchJson<T>(name, keepalive);
  } catch (error) {
    if (keepalive || !pageLeaving()) throw error;
    return fetchJson<T>(name, true);
  }
}

const requested = new Set<string>();
let searchWanted = false;
/** True once the site has asked for the content index; a load started ahead of that fails without a word. */
let indexWanted = false;

/**
 * Fetches one content file at most once; a failure sets `loadError`, unless `silent` says nothing waits for the file
 * yet, and allows a later retry.
 */
function load<T>(name: string, apply: (data: T) => void, silent = (): boolean => false): void {
  if (requested.has(name)) return;
  requested.add(name);
  fetchContent<T>(name)
    .then(apply)
    .catch((error: unknown) => {
      requested.delete(name);
      if (silent()) return;
      loadError.value = `Could not load ${name}: ${error instanceof Error ? error.message : String(error)}`;
    });
}

/** Loads the content index, which the site needs before it shows any screen. */
export function loadIndex(): void {
  indexWanted = true;
  startIndex();
}

/**
 * Starts loading the content index before the site asks for it, as the login screen does while someone types, so
 * Home need not wait for it after the login. A failure before the site asks shows nothing: `loadIndex` then fetches
 * the index again, as on a page load.
 */
export function loadIndexAhead(): void {
  startIndex();
}

function startIndex(): void {
  const name = document.querySelector<HTMLMetaElement>('meta[name="ccp-content"]')?.content;
  if (name === undefined || name === '') {
    if (indexWanted) loadError.value = 'This page has no content index; rebuild the site.';
    return;
  }
  load<ContentIndex>(
    name,
    (data) => {
      index.value = data;
      if (searchWanted) ensureSearch();
    },
    () => !indexWanted,
  );
}

export function ensureModule(n: number): void {
  const meta = index.value?.modules.find((m) => m.n === n);
  if (meta === undefined || modules.value.has(n)) return;
  load<ModuleChunk>(meta.chunk, (chunk) => {
    modules.value = new Map(modules.value).set(n, chunk);
  });
}

/** Loads the search entries; asked for before the index has arrived, it loads them once the index does. */
export function ensureSearch(): void {
  searchWanted = true;
  const name = index.value?.search;
  if (name === undefined || searchEntries.value !== null) return;
  load<SearchChunk>(name, (chunk) => {
    searchEntries.value = chunk.entries;
  });
}

const examLoads = new Map<string, Promise<ExamChunk | null>>();

/**
 * Loads one mock form's chunk at most once (spec 4.3); only its mock, and once the form is taken the learn screens
 * and results, ask for it. It resolves to the chunk, or to null for an unknown form or a failed fetch, which a later
 * call retries; it never sets `loadError`, so a mock start that cannot load its form records nothing and says so.
 */
export function ensureExamForm(id: string): Promise<ExamChunk | null> {
  const loaded = examForms.value.get(id);
  if (loaded !== undefined) return Promise.resolve(loaded);
  const meta = index.value?.exam.forms.find((f) => f.id === id);
  if (meta === undefined) return Promise.resolve(null);
  const pending = examLoads.get(id);
  if (pending !== undefined) return pending;
  const load = fetchContent<ExamChunk>(meta.chunk)
    .then((chunk) => {
      examForms.value = new Map(examForms.value).set(id, chunk);
      return chunk;
    })
    .catch(() => null)
    .finally(() => examLoads.delete(id));
  examLoads.set(id, load);
  return load;
}
