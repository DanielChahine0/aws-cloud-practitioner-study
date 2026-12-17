/**
 * Realistic event logs for the benchmark accounts, made over the real built content so a replay does the work it
 * does for a real learner: lesson checks, reviews, module quizzes, labs with their debriefs, bosses, mocks, the daily
 * incident, lightning rounds and the rank events the app itself would have recorded.
 * Everything is seeded, so one seed and one size always give the same log.
 */
import type { KvItem } from '../../api/src/protocol.ts';
import type { QuestionView } from '../../schemas/chunks.ts';
import type { Mode, NewEvent, StudyEvent } from '../../schemas/events.ts';
import { memoryContentOf } from '../../src/app/home.ts';
import { pad2 } from '../../src/app/router.ts';
import { addDays, dayStartAt, studyDayAt } from '../../src/engine/day.ts';
import { moduleMastery } from '../../src/engine/mastery.ts';
import { deriveMemory } from '../../src/engine/memory.ts';
import { firstAttempts } from '../../src/engine/mock.ts';
import type { RankDef } from '../../src/engine/ranks.ts';
import { rankFacts, rankToRecord } from '../../src/engine/ranks.ts';
import { readiness } from '../../src/engine/readiness.ts';
import { derive, ENGINE_VERSION } from '../../src/engine/replay.ts';
import { monotonicUlid } from '../../src/store/ulid.ts';
import type { BuiltContent } from './content.ts';

/** The offset the benchmark learners study in: Toronto in winter, minutes east of UTC. */
export const LOG_TZ = -300;

/** mulberry32: a small seeded generator, enough to vary a log without making it random between runs. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GeneratedLog {
  events: StudyEvent[];
  kv: Record<string, KvItem>;
}

interface Draft {
  /** Minutes from the start of the learner's first study day. */
  minute: number;
  event: NewEvent;
}

/** A correct or a wrong pick for a question, as the runner records it. */
function pickFor(q: QuestionView, correct: boolean, random: () => number): string[] | [string, string][] {
  if (q.type === 'match') {
    const n = q.pairs.length;
    return q.pairs.map((_, i): [string, string] => [
      `l${i + 1}`,
      `r${correct || n < 2 ? i + 1 : ((i + 1) % n) + 1}`,
    ]);
  }
  const right = q.options.filter((o) => o.correct).map((o) => o.id);
  if (correct) return right;
  const wrong = q.options.filter((o) => !o.correct).map((o) => o.id);
  const one = wrong[Math.floor(random() * wrong.length)] ?? 'a';
  return q.type === 'single' ? [one] : [...right.slice(1), one];
}

/**
 * A log of about `target` events (it stops at the end of the activity that reaches it), whose last study day is
 * `endDay`. `skill` is the share of right answers.
 */
export function studyLog(
  content: BuiltContent,
  args: { target: number; seed: number; endDay: string; skill?: number },
): GeneratedLog {
  const random = rng(args.seed);
  const skill = args.skill ?? 0.78;
  const { idx, chunks } = content;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const shuffled = <T>(list: readonly T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  };

  const drafts: Draft[] = [];
  let minute = 0;
  let day = 0;
  const sidGen = monotonicUlid();
  const fill = (bytes: Uint8Array): Uint8Array => bytes.map(() => Math.floor(random() * 256));
  /** Session ids are ULIDs of their start; the base time is fixed later, so these sort by start only. */
  const sidAt = (m: number): string => sidGen(Date.UTC(2026, 0, 1) + m * 60_000, fill);
  const push = (event: NewEvent, step = 1): void => {
    drafts.push({ minute, event });
    minute += step;
  };
  const seen: QuestionView[] = [];
  const studied = new Set<number>();
  let lastLesson: string | null = null;

  /** One practice session: its start, an answer per question, the submit, and a few causes for wrong answers. */
  const practice = (
    mode: Mode,
    scope: string | null,
    qs: readonly QuestionView[],
    extra: Partial<NewEvent> = {},
  ): void => {
    if (qs.length === 0) return;
    const sid = sidAt(minute);
    const seed = Math.floor(random() * 2 ** 32);
    const exam = mode === 'boss' || mode === 'mock';
    push({
      t: 'session',
      sid,
      mode,
      phase: 'start',
      ...(scope === null ? {} : { scope }),
      seed,
      qids: qs.map((q) => q.id),
      ...extra,
    } as NewEvent);
    const wrong: QuestionView[] = [];
    for (const q of qs) {
      const correct = random() < skill;
      if (!correct) wrong.push(q);
      push(
        {
          t: 'answer',
          sid,
          mode,
          qid: q.id,
          qv: q.version,
          concept: q.concept,
          picked: pickFor(q, correct, random),
          correct,
          sure: exam ? false : random() < 0.7,
          ms: Math.round(8000 + random() * 50_000),
          ...(exam && random() < 0.08 ? { flagged: true } : {}),
        },
        exam ? 0 : 1,
      );
      if (!seen.includes(q)) seen.push(q);
    }
    push({ t: 'session', sid, mode, phase: 'submit', seed });
    for (const q of wrong) {
      if (!exam && random() < 0.3)
        push({ t: 'cause', sid, qid: q.id, cause: pick(['unknown', 'confused', 'misread']) });
    }
  };

  const lessons = idx.modules.flatMap((m) =>
    m.lessons.map((l) => ({ module: m.n, note: `m${pad2(m.n)}/${l.slug}`, checks: l.checkConcepts })),
  );
  const chunkOf = (n: number) => chunks.find((c) => c.module === n);
  const examItems = Object.entries(idx.exam.items);
  let lessonAt = 0;
  let mocks = 0;
  let modulesDone = 0;

  while (drafts.length < args.target) {
    // A study day starts at 18:00 local; about one day in four is skipped.
    day += random() < 0.25 ? 2 : 1;
    minute = day * 24 * 60 + 14 * 60;
    const incident = pick(idx.incidents);
    push({ t: 'incident.offered', incident: incident.id });
    if (day === 2 && args.target > 200)
      push({ t: 'settings', patch: { examDate: addDays(args.endDay, 30) } });

    if (seen.length > 10)
      practice('review', 'review', shuffled(seen).slice(0, 8 + Math.floor(random() * 12)));

    const todays = 1 + Math.floor(random() * 2);
    for (let i = 0; i < todays && lessonAt < lessons.length; i++) {
      const lesson = lessons[lessonAt] as (typeof lessons)[number];
      lessonAt += 1;
      lastLesson = lesson.note;
      studied.add(lesson.module);
      const pool = chunkOf(lesson.module)?.questions.filter((q) => q.note === lesson.note) ?? [];
      practice('check', lesson.note, shuffled(pool).slice(0, Math.max(1, Math.min(lesson.checks, 6))));
      push({ t: 'lesson.done', note: lesson.note });
      const next = lessons[lessonAt];
      if (next === undefined || next.module !== lesson.module) {
        // The module's lessons are read: its quiz, a core lab and its debrief, then the boss.
        const chunk = chunkOf(lesson.module);
        const scope = `m${pad2(lesson.module)}`;
        practice('quiz', scope, shuffled(chunk?.questions ?? []).slice(0, 10));
        const lab = chunk?.labs.find((l) => l.tier === 'core');
        if (lab !== undefined) {
          push({ t: 'lab.done', lab: lab.id, rev: lab.rev, hints: Math.floor(random() * 3) }, 0);
          practice('debrief', lab.id, lab.debrief.questions);
        }
        const start = minute;
        practice('boss', scope, shuffled(chunk?.questions ?? []).slice(0, 15), {
          deadline: `@${start + 21}`,
        } as Partial<NewEvent>);
        modulesDone += 1;
      }
    }

    if (modulesDone >= 4 && random() < 0.2) {
      const form = (['A', 'B', 'C', 'D'] as const)[mocks % 4] ?? 'A';
      mocks += 1;
      const items = examItems.filter(([, item]) => item.form === form);
      const qs = items.map(([id, item]) => {
        const view = chunks.flatMap((c) => c.questions).find((q) => q.concept === item.concept);
        return { ...(view ?? (seen[0] as QuestionView)), id, version: item.version, concept: item.concept };
      });
      const start = minute;
      practice('mock', null, shuffled(qs), { form, deadline: `@${start + 90}` } as Partial<NewEvent>);
    }

    if (studied.size > 0 && random() < 0.35) {
      const home = chunkOf(incident.modules[0] ?? 1)?.incidents.find((x) => x.id === incident.id);
      if (home !== undefined && home.steps.length > 0) {
        practice('incident', incident.id, home.steps);
        push({ t: 'incident.done', incident: incident.id, firstTry: random() < 0.6 });
      }
    }

    if (seen.length > 20 && random() < 0.15) {
      const qs = shuffled(seen).slice(0, 10);
      const before = drafts.length;
      practice('lightning', 'lightning', qs, { deadline: `@${minute + 3}` } as Partial<NewEvent>);
      const missed = drafts
        .slice(before)
        .flatMap((d) => (d.event.t === 'answer' && !d.event.correct ? [d.event.concept] : []));
      for (const concept of new Set(missed)) push({ t: 'review.now', concept });
    }
  }

  // Place the log so its last study day is `endDay`: day `day` is `endDay`.
  const firstDay = addDays(args.endDay, -day);
  const base = dayStartAt(firstDay, LOG_TZ).getTime() - 4 * 60 * 60_000;
  const idGen = monotonicUlid();
  const sidMap = new Map<string, string>();
  const sidFor = (old: string, at: number): string => {
    let sid = sidMap.get(old);
    if (sid === undefined) {
      sid = idGen(at, fill);
      sidMap.set(old, sid);
    }
    return sid;
  };
  const events: StudyEvent[] = [];
  for (const { minute: m, event } of drafts) {
    const atMs = base + m * 60_000;
    const at = new Date(atMs);
    const stamped = { ...event } as Record<string, unknown>;
    if (typeof stamped.sid === 'string') stamped.sid = sidFor(stamped.sid, atMs);
    if (typeof stamped.deadline === 'string' && stamped.deadline.startsWith('@')) {
      stamped.deadline = new Date(base + Number(stamped.deadline.slice(1)) * 60_000).toISOString();
    }
    events.push({
      ...stamped,
      id: idGen(atMs, fill),
      at: at.toISOString(),
      tz: LOG_TZ,
      day: studyDayAt(at, LOG_TZ),
    } as StudyEvent);
  }

  // The rank events the app records once a promotion holds (src/app/memory.ts watchRanks), at the last event's time.
  const memoryContent = memoryContentOf(idx);
  const refs = {
    questions: new Map([
      ...Object.entries(idx.questionVersions),
      ...Object.entries(idx.exam.items).map(([qid, item]) => [qid, item.version] as const),
    ]),
    notes: new Set(idx.modules.flatMap((m) => m.lessons.map((l) => `m${pad2(m.n)}/${l.slug}`))),
    labs: new Set(idx.labs.map((l) => l.id)),
    incidents: new Set(idx.incidents.map((i) => i.id)),
  };
  const ranks = idx.ranks.map((r) => ({ ...r, requires: r.requires as RankDef['requires'] }));
  const last = events.at(-1);
  const lastAt = last === undefined ? new Date(dayStartAt(args.endDay, LOG_TZ)) : new Date(last.at);
  let rankSeen: string | null = null;
  for (let guard = 0; guard < ranks.length; guard++) {
    const p = derive(events, refs);
    const m = deriveMemory(events, memoryContent);
    const mastery = moduleMastery(m, memoryContent, lastAt);
    const ready =
      readiness({ memory: m, content: memoryContent, attempts: firstAttempts(p), now: lastAt, tz: LOG_TZ })
        .label === 'Ready';
    const due = rankToRecord(
      ranks,
      rankFacts({ progress: p, mastery, ready, today: studyDayAt(lastAt, LOG_TZ) }),
      p.ranks,
    );
    if (due === null) break;
    const at = new Date(lastAt.getTime() + (guard + 1) * 1000);
    events.push({
      t: 'rank',
      rank: due.id,
      id: idGen(at.getTime(), fill),
      at: at.toISOString(),
      tz: LOG_TZ,
      day: studyDayAt(at, LOG_TZ),
    });
    rankSeen = due.id;
  }

  const updatedAt = (events.at(-1)?.at ?? lastAt.toISOString()) as string;
  const kv: Record<string, KvItem> = {};
  if (events.length > 0) {
    kv.engineVersion = { value: ENGINE_VERSION, updatedAt };
    if (lastLesson !== null) kv.currentLesson = { value: lastLesson, updatedAt };
    if (rankSeen !== null) kv.rankSeen = { value: rankSeen, updatedAt };
  }
  return { events, kv };
}
