/** The built site's content, read from disk the way the app fetches it: the index named in index.html, then chunks. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentIndex, ModuleChunk } from '../../schemas/chunks.ts';

export interface BuiltContent {
  /** The build's folder, such as perf/.build/site. */
  dir: string;
  /** The index's path from the site root, as `<meta name="ccp-content">` names it. */
  indexName: string;
  idx: ContentIndex;
  chunks: ModuleChunk[];
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

export function loadBuiltContent(dir: string): BuiltContent {
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  const indexName = /<meta name="ccp-content" content="([^"]+)"/.exec(html)?.[1];
  if (indexName === undefined) throw new Error(`${dir}/index.html names no content index`);
  const idx = readJson<ContentIndex>(join(dir, indexName));
  const chunks = idx.modules.map((m) => readJson<ModuleChunk>(join(dir, m.chunk)));
  return { dir, indexName, idx, chunks };
}
