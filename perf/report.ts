/**
 * Turns one or two result files of `pnpm perf run` into Markdown: every timing table, and with two files a
 * before/after comparison (p50 and p95 of each, and the ratio of the p50s). `pnpm perf report a.json [b.json]`.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Stats } from './lib/stats.ts';
import type { ApiCase } from './scenarios/api.ts';
import type { CpuSize } from './scenarios/cpu.ts';
import type { FlowResult, WaterfallRow } from './scenarios/flows.ts';
import type { StaticFile } from './scenarios/static.ts';

interface Result {
  label: string;
  startedAt: string;
  env?: Record<string, unknown>;
  static?: { base: string; files: StaticFile[] };
  cpu?: { sizes: CpuSize[]; adminViews: { users: number; events: number; ms: Stats }[] };
  api?: { cases: ApiCase[] };
  flows?: FlowResult[];
  budget?: unknown;
  patches?: { command: string; startedAt: string; replaced: string[] }[];
}

const fmt = (x: number | null | undefined, digits = 0): string =>
  x === null || x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(digits);
const kb = (bytes: number | null | undefined): string =>
  bytes === null || bytes === undefined
    ? '-'
    : bytes < 1024
      ? `${bytes} B`
      : `${(bytes / 1024).toFixed(1)} KB`;
const s5 = (s: Stats | undefined, digits = 0): string[] =>
  s === undefined
    ? ['-', '-', '-', '-', '-']
    : [String(s.n), fmt(s.min, digits), fmt(s.p50, digits), fmt(s.p95, digits), fmt(s.max, digits)];
const ratio = (a: Stats | undefined, b: Stats | undefined): string =>
  a === undefined || b === undefined || !(b.p50 > 0) ? '-' : `${(a.p50 / b.p50).toFixed(1)}x`;

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}

/** An ASCII waterfall: one row per request, `.` queued, `d` DNS, `c` TCP, `s` TLS, `-` waiting, `#` downloading. */
export function asciiWaterfall(
  rows: readonly WaterfallRow[],
  marks: Record<string, number>,
  width = 64,
): string {
  const end = Math.max(1, marks.ready ?? 0, ...rows.map((r) => r.end ?? r.start));
  const scale = (ms: number): number => Math.max(0, Math.min(width, Math.round((ms / end) * width)));
  const lines = rows.map((r) => {
    const cells = Array.from({ length: width }, () => ' ');
    let at = r.start;
    const paint = (ms: number, ch: string): void => {
      const from = scale(at);
      at += ms;
      const to = Math.max(from + (ms > 0 ? 1 : 0), scale(at));
      for (let i = from; i < Math.min(width, to); i++) cells[i] = ch;
    };
    paint(r.queued, '.');
    paint(r.dns, 'd');
    paint(r.connect, 'c');
    paint(r.ssl, 's');
    paint(r.wait, '-');
    paint(Math.max(0, (r.end ?? at) - at), '#');
    const label = `${r.label}${r.source === 'network' ? '' : ` (${r.source})`}`.slice(0, 44).padEnd(44);
    return `${label} |${cells.join('')}| ${String(r.start).padStart(5)}-${String(r.end ?? '?').padStart(5)} ms ${kb(r.bytes)}`;
  });
  const ruler = Array.from({ length: width }, () => ' ');
  for (const [name, ms] of Object.entries(marks)) {
    const i = Math.min(width - 1, scale(ms));
    ruler[i] = name === 'ready' ? 'R' : ruler[i] === ' ' ? '^' : (ruler[i] ?? '^');
  }
  const legend = Object.entries(marks)
    .sort((a, b) => a[1] - b[1])
    .map(([k, v]) => `${k} ${v} ms`)
    .join(', ');
  return [...lines, `${''.padEnd(44)} |${ruler.join('')}|`, `marks: ${legend}`].join('\n');
}

function envSection(r: Result): string {
  return ['```json', JSON.stringify(r.env ?? {}, null, 2), '```'].join('\n');
}

function staticSection(rs: readonly Result[]): string {
  const [a, b] = rs;
  if (a?.static === undefined) return '';
  const rows = a.static.files.map((f) => {
    const other = b?.static?.files.find((x) => x.file === f.file);
    const base = [
      f.file,
      `${kb(f.wireBytes)} (${f.encoding ?? 'identity'}), ${kb(f.bodyBytes)} raw`,
      f.headers['cache-control'] ?? '-',
      `${fmt(f.cold.total?.p50)} (${f.coldCache || '-'})`,
      `${fmt(f.miss.total?.p50)} (n=${f.miss.total?.n ?? 0})`,
      fmt(f.warm.tcp?.p50),
      fmt(f.warm.tls?.p50),
      fmt(f.warm.wait?.p50),
      fmt(f.warm.transfer?.p50),
      fmt(f.warm.total?.p50),
      fmt(f.warm.total?.p95),
    ];
    return other === undefined
      ? base
      : [...base, fmt(other.warm.total?.p50), ratio(f.warm.total, other.warm.total)];
  });
  const head = [
    'file',
    'size',
    'cache-control',
    'first request (edge)',
    'edge MISS p50',
    'warm TCP',
    'warm TLS',
    'warm wait',
    'warm transfer',
    'warm total p50',
    'warm total p95',
  ];
  return [
    `### Static hosting (${a.static.base}), ms, new connection per request`,
    '',
    'The first request of a run is the cold one; an edge MISS is fetched from GitHub, a HIT served by the edge.',
    '',
    table(b?.static === undefined ? head : [...head, `${b.label} warm p50`, 'ratio'], rows),
  ].join('\n');
}

function cpuSection(rs: readonly Result[]): string {
  const [a, b] = rs;
  if (a?.cpu === undefined) return '';
  const steps = ['parse', 'validate', 'derive', 'memory', 'home', 'summarize'] as const;
  const rows = a.cpu.sizes.map((s) => {
    const other = b?.cpu?.sizes.find((x) => x.user === s.user);
    return [
      s.user,
      String(s.events),
      kb(s.jsonBytes),
      ...steps.map((k) => `${fmt(s.steps[k].p50, 1)} / ${fmt(s.steps[k].p95, 1)}`),
      ...(other === undefined
        ? []
        : [`${fmt(other.steps.home.p50, 1)}`, ratio(s.steps.home, other.steps.home)]),
    ];
  });
  const head = ['user', 'events', 'JSON', ...steps.map((k) => `${k} p50 / p95`)];
  const views = a.cpu.adminViews.map((v) => {
    const other = b?.cpu?.adminViews.find((x) => x.users === v.users);
    return [
      String(v.users),
      String(v.events),
      ...s5(v.ms, 1),
      ...(other === undefined ? [] : [fmt(other.ms.p50, 1), ratio(v.ms, other.ms)]),
    ];
  });
  return [
    '### Client CPU in Node on this machine, ms',
    '',
    table(b?.cpu === undefined ? head : [...head, `${b.label} home p50`, 'ratio'], rows),
    '',
    "The admin page's script work for N users (parse, validate and summarize each log in turn), ms:",
    '',
    table(
      [
        'users',
        'events',
        'n',
        'min',
        'p50',
        'p95',
        'max',
        ...(b?.cpu === undefined ? [] : [`${b.label} p50`, 'ratio']),
      ],
      views,
    ),
  ].join('\n');
}

function apiSection(rs: readonly Result[]): string {
  const [a, b] = rs;
  if (a?.api === undefined) return '';
  const main = a.api.cases.map((c) => {
    const other = b?.api?.cases.find((x) => x.name === c.name);
    const r = c.reused;
    return [
      c.name,
      fmt(c.cold?.phases.total),
      fmt(c.cold?.serverMs),
      fmt(c.fresh.total?.p50),
      ...s5(r.total),
      fmt(r.server?.p50),
      fmt(r.d1?.p50),
      fmt(r.sql?.p50, 1),
      String(c.d1Calls),
      `${kb(c.wireBytes)} ${c.encoding ?? ''}`.trim(),
      ...(other === undefined ? [] : [fmt(other.reused.total?.p50), ratio(r.total, other.reused.total)]),
    ];
  });
  const head = [
    'case',
    'cold total',
    'cold server',
    'fresh conn p50',
    'n',
    'min',
    'p50',
    'p95',
    'max',
    'server p50',
    'D1 wait p50',
    'SQL p50',
    'D1 trips',
    'response',
  ];
  const phases = a.api.cases
    .filter((c) => c.fresh.total !== undefined && c.fresh.total.n > 0)
    .map((c) => [
      c.name,
      ...['dns', 'tcp', 'tls', 'wait', 'transfer', 'total'].map(
        (p) => `${fmt(c.fresh[p]?.p50, 1)} / ${fmt(c.fresh[p]?.p95, 1)}`,
      ),
      fmt(c.fresh.edge?.p50, 1),
      String(c.fresh.total?.n ?? 0),
    ]);
  const what = a.api.cases.map(
    (c) => `- \`${c.name}\`: ${c.what}; ${c.rowsRead} rows read, ${c.rowsWritten} written.`,
  );
  return [
    '### API, ms (warm figures are on one reused connection, as a browser sends them)',
    '',
    table(b?.api === undefined ? head : [...head, `${b.label} p50`, 'ratio'], main),
    '',
    'Phases on a new connection per request (p50 / p95, ms); `edge` is the wait minus the server time:',
    '',
    table(['case', 'DNS', 'TCP', 'TLS', 'wait', 'transfer', 'total', 'edge p50', 'n'], phases),
    '',
    ...what,
  ].join('\n');
}

const FLOW_KEYS = [
  'ready',
  'fcp',
  'lcp',
  'login',
  'loginAnswered',
  'reloadStart',
  'homeShell',
  'homeReady',
  'firstApiStart',
  'firstApiEnd',
  'synced',
  'answered',
  'syncStart',
  'usersAnswered',
] as const;

function flowsSection(rs: readonly Result[]): string {
  const [a, b] = rs;
  if (a?.flows === undefined) return '';
  const rows = a.flows.map((f) => {
    const other = b?.flows?.find((x) => x.flow === f.flow && x.profile === f.profile);
    const m = f.metrics;
    return [
      f.flow,
      f.profile,
      ...s5(m.ready),
      FLOW_KEYS.filter((k) => k !== 'ready' && m[k] !== undefined)
        .map((k) => `${k} ${fmt(m[k]?.p50)}`)
        .join(', '),
      fmt(m.networkBusy?.p50),
      fmt(m.script?.p50),
      fmt(m.render?.p50),
      fmt(m.otherMain?.p50),
      `${fmt(m.requests?.p50)} (${fmt(m.apiRequests?.p50)} API, ${fmt(m.preflights?.p50)} preflight)`,
      kb(m.bytes?.p50),
      f.failures.length === 0 ? '' : `${f.failures.length} failed`,
      ...(other === undefined ? [] : [fmt(other.metrics.ready?.p50), ratio(m.ready, other.metrics.ready)]),
    ];
  });
  const head = [
    'flow',
    'profile',
    'n',
    'min',
    'p50',
    'p95',
    'max',
    'other marks (p50)',
    'network busy',
    'script',
    'style, layout, paint',
    'other main thread',
    'requests',
    'bytes',
    'failures',
  ];
  return [
    "### User flows in Chromium, ms from the flow's start to ready (p50 of each mark)",
    '',
    table(b?.flows === undefined ? head : [...head, `${b.label} p50`, 'ratio'], rows),
    '',
    ...a.flows
      .map((f) => `- \`${f.flow}\`: ${f.what}; ready is \`${f.ready}\`.`)
      .filter((l, i, all) => all.indexOf(l) === i),
  ].join('\n');
}

function waterfallSection(r: Result): string {
  if (r.flows === undefined) return '';
  const out = ['### Waterfalls (the median run of each flow)'];
  for (const f of r.flows) {
    if (f.waterfall === null) continue;
    out.push(
      '',
      `#### ${f.flow}, ${f.profile}`,
      '',
      '```text',
      asciiWaterfall(f.waterfall.rows, f.waterfall.marks),
      '```',
    );
  }
  return out.join('\n');
}

export function reportMarkdown(files: readonly string[]): string {
  const results = files.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Result);
  const [first] = results;
  if (first === undefined) return '';
  const title =
    results.length === 1
      ? `# Performance: ${first.label}`
      : `# Performance: ${results.map((r) => r.label).join(' vs ')}`;
  const parts = [
    title,
    '',
    `Files: ${files.map((f) => basename(f)).join(', ')}; ${first.label} started ${first.startedAt}.`,
    '',
    ...results.flatMap((r) =>
      (r.patches ?? []).map(
        (p) => `In ${r.label}, \`${p.command}\` (${p.startedAt}) measured again: ${p.replaced.join(', ')}.`,
      ),
    ),
    '',
    staticSection(results),
    '',
    cpuSection(results),
    '',
    apiSection(results),
    '',
    flowsSection(results),
    '',
    results.length === 1 ? waterfallSection(first) : '',
    '',
    '### Environment',
    '',
    envSection(first),
    '',
    '### Budget',
    '',
    '```json',
    JSON.stringify(first.budget ?? {}, null, 2),
    '```',
    '',
  ];
  return parts.filter((p, i) => !(p === '' && parts[i - 1] === '')).join('\n');
}
