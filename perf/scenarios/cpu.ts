/**
 * Client script time without the network: the work the site does on a pulled or stored log, per log size, in Node on
 * this machine (V8, as in Chromium). The phone profile slows the CPU 4x, so its share is about 4 times these.
 *
 * - parse: `JSON.parse` of the body the API sends (admin/events; a sync pull is the same events in pages).
 * - validate: `StudyEvent.safeParse` of every event, as the admin page and a sync pull both do.
 * - derive / memory: the replays every screen reads (src/engine/replay.ts, src/engine/memory.ts).
 * - home: what Home computes from the log at boot (replay, memory, mastery, review queue, readiness).
 * - summarize: the admin page's per-user figures (src/app/admin.ts), which replay the log again.
 */
import type { AdminUser } from '../../api/src/protocol.ts';
import { StudyEvent } from '../../schemas/events.ts';
import { summarize } from '../../src/app/admin.ts';
import { memoryContentOf } from '../../src/app/home.ts';
import { pad2 } from '../../src/app/router.ts';
import { moduleMastery } from '../../src/engine/mastery.ts';
import { deriveMemory } from '../../src/engine/memory.ts';
import { firstAttempts } from '../../src/engine/mock.ts';
import { reviewQueue } from '../../src/engine/queue.ts';
import { readiness } from '../../src/engine/readiness.ts';
import { type ContentRefs, derive } from '../../src/engine/replay.ts';
import { BENCH_ADMIN } from '../lib/bench.ts';
import type { BuiltContent } from '../lib/content.ts';
import { LOG_TZ } from '../lib/logs.ts';
import {
  ADMIN_VIEWS,
  HEAVY_USER,
  LIGHT_USER,
  NEW_USER,
  POPULATION,
  TYPICAL_USER,
} from '../lib/population.ts';
import { populationLogs } from '../lib/seed.ts';
import { type Stats, stats } from '../lib/stats.ts';

const STEPS = ['parse', 'validate', 'derive', 'memory', 'home', 'summarize'] as const;
type Step = (typeof STEPS)[number];

export interface CpuSize {
  user: string;
  events: number;
  jsonBytes: number;
  steps: Record<Step, Stats>;
}

export function refsOf(content: BuiltContent): ContentRefs {
  const { idx } = content;
  return {
    questions: new Map([
      ...Object.entries(idx.questionVersions),
      ...Object.entries(idx.exam.items).map(([qid, item]) => [qid, item.version] as const),
    ]),
    notes: new Set(idx.modules.flatMap((m) => m.lessons.map((l) => `m${pad2(m.n)}/${l.slug}`))),
    labs: new Set(idx.labs.map((l) => l.id)),
    incidents: new Set(idx.incidents.map((i) => i.id)),
  };
}

const time = (fn: () => unknown): number => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};

export async function runCpu(args: {
  content: BuiltContent;
  samples: number;
  log: (line: string) => void;
}): Promise<{ sizes: CpuSize[]; adminViews: { users: number; events: number; ms: Stats }[] }> {
  const refs = refsOf(args.content);
  const memoryContent = memoryContentOf(args.content.idx);
  const logs = populationLogs(args.content);
  const now = new Date('2026-12-16T15:00:00.000Z');
  const ctx = { refs, content: memoryContent, now, tz: LOG_TZ };
  const user = (name: string): AdminUser => ({
    name,
    createdAt: '2026-08-01T12:00:00.000Z',
    lastSeen: null,
    events: 0,
  });

  const measure = (name: string): CpuSize => {
    const events = logs.get(name)?.events ?? [];
    const body = JSON.stringify(events);
    const runs: Record<Step, number[]> = {
      parse: [],
      validate: [],
      derive: [],
      memory: [],
      home: [],
      summarize: [],
    };
    for (let i = 0; i < args.samples + 3; i++) {
      const sample: Record<Step, number> = {
        parse: time(() => JSON.parse(body)),
        validate: time(() => {
          for (const e of events) StudyEvent.safeParse(e);
        }),
        derive: time(() => derive(events, refs)),
        memory: time(() => deriveMemory(events, memoryContent)),
        home: time(() => {
          const p = derive(events, refs);
          const m = deriveMemory(events, memoryContent);
          moduleMastery(m, memoryContent, now);
          reviewQueue(m, memoryContent, now, LOG_TZ);
          readiness({ memory: m, content: memoryContent, attempts: firstAttempts(p), now, tz: LOG_TZ });
        }),
        summarize: time(() => summarize(user(name), events, ctx)),
      };
      // The first runs warm up the JIT.
      if (i >= 3) for (const step of STEPS) runs[step].push(sample[step]);
    }
    const out: CpuSize = {
      user: name,
      events: events.length,
      jsonBytes: body.length,
      steps: Object.fromEntries(STEPS.map((s) => [s, stats(runs[s])])) as Record<Step, Stats>,
    };
    args.log(
      `cpu ${name} (${events.length} events): home p50 ${out.steps.home.p50} ms, summarize p50 ${out.steps.summarize.p50} ms`,
    );
    return out;
  };

  const sizes = [NEW_USER, LIGHT_USER, BENCH_ADMIN, TYPICAL_USER, HEAVY_USER].map(measure);

  // The admin page's script work for N users: parse, validate and summarize each user's log in turn.
  const adminViews = ADMIN_VIEWS.map((n) => {
    const users = POPULATION.slice(0, n).map((l) => ({
      name: l.name,
      events: logs.get(l.name)?.events ?? [],
    }));
    const bodies = users.map((u) => JSON.stringify(u.events));
    const totals: number[] = [];
    for (let i = 0; i < Math.min(args.samples, 10) + 1; i++) {
      const ms = time(() => {
        users.forEach((u, k) => {
          const parsed = JSON.parse(bodies[k] ?? '[]') as unknown[];
          const valid = parsed.flatMap((raw) => {
            const r = StudyEvent.safeParse(raw);
            return r.success ? [r.data] : [];
          });
          summarize(user(u.name), valid, ctx);
        });
      });
      if (i > 0) totals.push(ms);
    }
    const events = users.reduce((s, u) => s + u.events.length, 0);
    args.log(`cpu admin page with ${n} users (${events} events): p50 ${stats(totals).p50} ms`);
    return { users: n, events, ms: stats(totals) };
  });

  return { sizes, adminViews };
}
