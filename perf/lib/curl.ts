/**
 * One HTTP request timed by curl, on a new connection, with the phases curl reports: DNS, TCP connect, TLS, the wait
 * for the first byte (request sent to first byte: one round trip plus the server's time) and the transfer.
 * It asks for compression as Chrome does and decodes the body itself, so the sizes are the bytes on the wire.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';

const run = promisify(execFile);

export const BROWSER_ACCEPT_ENCODING = 'gzip, deflate, br, zstd';

export interface CurlRequest {
  method: 'GET' | 'POST' | 'OPTIONS';
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Milliseconds of each phase, as differences of curl's cumulative times. */
export interface Phases {
  dns: number;
  tcp: number;
  tls: number;
  /** Request sent to first response byte: one round trip plus server time. */
  wait: number;
  transfer: number;
  total: number;
  /** First byte, counted from the start (DNS + TCP + TLS + wait). */
  ttfb: number;
}

export interface CurlSample {
  status: number;
  /** True when the request went over a connection an earlier request of the series opened. */
  reused: boolean;
  phases: Phases;
  httpVersion: string;
  remoteIp: string;
  /** Body bytes on the wire, and once decoded. */
  wireBytes: number;
  bodyBytes: number;
  uploadBytes: number;
  encoding: string | null;
  headers: Record<string, string>;
  body: string;
}

const ms = (seconds: unknown): number => Math.round(Number(seconds) * 1e6) / 1e3;

function decode(raw: Buffer, encoding: string | null): Buffer {
  switch (encoding) {
    case null:
    case 'identity':
      return raw;
    case 'gzip':
      return gunzipSync(raw);
    case 'br':
      return brotliDecompressSync(raw);
    case 'deflate':
      return inflateSync(raw);
    case 'zstd':
      return zstdDecompressSync(raw);
    default:
      throw new Error(`no decoder for Content-Encoding ${encoding}`);
  }
}

/** The response headers of the last response in a curl `-D` dump, lowercased. */
function parseHeaders(dump: string): Record<string, string> {
  const blocks = dump.split(/\r?\n\r?\n/).filter((b) => b.trim() !== '');
  const last = blocks.at(-1) ?? '';
  const out: Record<string, string> = {};
  for (const line of last.split(/\r?\n/).slice(1)) {
    const at = line.indexOf(':');
    if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return out;
}

/** Turns curl's `%{json}` write-out, its header dump and its body file into a sample. */
function sampleOf(w: Record<string, unknown>, headerDump: string, raw: Buffer): CurlSample {
  const headers = parseHeaders(headerDump);
  const encoding = headers['content-encoding'] ?? null;
  const body = decode(raw, encoding);
  const t = {
    dns: ms(w.time_namelookup),
    connect: ms(w.time_connect),
    tls: ms(w.time_appconnect),
    pre: ms(w.time_pretransfer),
    start: ms(w.time_starttransfer),
    total: ms(w.time_total),
  };
  // A reused connection reports 0 for DNS, connect and TLS; keep every difference non-negative.
  const connect = Math.max(t.connect, t.dns);
  const tls = Math.max(t.tls, connect);
  const r = (x: number): number => Math.round(x * 1000) / 1000;
  return {
    status: Number(w.response_code),
    reused: Number(w.num_connects) === 0,
    phases: {
      dns: t.dns,
      tcp: r(connect - t.dns),
      tls: r(tls - connect),
      wait: r(t.start - Math.max(t.pre, tls)),
      transfer: r(t.total - t.start),
      total: t.total,
      ttfb: t.start,
    },
    httpVersion: String(w.http_version),
    remoteIp: String(w.remote_ip),
    wireBytes: Number(w.size_download),
    bodyBytes: body.length,
    uploadBytes: Number(w.size_upload),
    encoding,
    headers,
    body: body.toString('utf8'),
  };
}

/**
 * Sends `requests` in order from one curl process, so every request after the first reuses the first one's
 * connection, as a browser does within a page; the first one opens it (DNS, TCP and TLS).
 */
export async function curlSeries(requests: readonly CurlRequest[]): Promise<CurlSample[]> {
  const dir = mkdtempSync(join(tmpdir(), 'perf-curl-'));
  try {
    const args: string[] = [];
    requests.forEach((req, i) => {
      if (i > 0) args.push('--next');
      args.push(
        '-s',
        '--http2',
        '-X',
        req.method,
        '-o',
        join(dir, `body${i}`),
        '-D',
        join(dir, `headers${i}`),
      );
      args.push('-w', '%{json}\\n', '-H', `Accept-Encoding: ${BROWSER_ACCEPT_ENCODING}`);
      for (const [k, v] of Object.entries(req.headers ?? {})) args.push('-H', `${k}: ${v}`);
      if (req.body !== undefined) {
        const sent = join(dir, `sent${i}`);
        writeFileSync(sent, req.body);
        args.push('--data-binary', `@${sent}`);
      }
      args.push(req.url);
    });
    const { stdout } = await run('curl', args, { maxBuffer: 64 * 1024 * 1024 });
    const lines = stdout.split('\n').filter((l) => l.trim() !== '');
    if (lines.length !== requests.length) {
      throw new Error(`curl answered ${lines.length} of ${requests.length} requests`);
    }
    return lines.map((line, i) =>
      sampleOf(
        JSON.parse(line) as Record<string, unknown>,
        readFileSync(join(dir, `headers${i}`), 'utf8'),
        readFileSync(join(dir, `body${i}`), { flag: 'a+' }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One request on a new connection. */
export async function curl(req: CurlRequest): Promise<CurlSample> {
  const [sample] = await curlSeries([req]);
  if (sample === undefined) throw new Error(`curl gave no answer for ${req.url}`);
  return sample;
}

/** The entries of a `Server-Timing` header by name, in milliseconds. */
export function serverTiming(header: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (header ?? '').split(/,(?=\s*[\w-]+;)/)) {
    const name = part.trim().split(';')[0] ?? '';
    const dur = /dur=([\d.]+)/.exec(part)?.[1];
    if (name !== '' && dur !== undefined) out[name] = Number(dur);
  }
  return out;
}

/** The Cloudflare colo that served a response, from the `cf-ray` suffix. */
export const coloOf = (headers: Record<string, string>): string | null =>
  headers['cf-ray']?.split('-').at(-1) ?? null;
