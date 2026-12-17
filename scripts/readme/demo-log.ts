/**
 * The study log of the README's demo account: two weeks of real lessons and live practice questions, from Tuesday,
 * October 20 to Monday, November 2, with the exam set for Saturday, November 14. Each day reads the next lessons in
 * order and takes their checks, and from the third day an evening review brings back what was checked before.
 * A seeded random source picks the answers, so every run writes the same log and the same screenshots.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { Mode, NewEvent, StudyEvent } from '../../schemas/events.ts';
import { addDays } from '../../src/engine/day.ts';
import { timelineOf } from '../../tests/fixtures/events.ts';

const ROOT = join(import.meta.dirname, '../..');

/** The first study day, the last, the exam date, and the moment the screenshots are taken. */
export const DEMO_START = '2026-10-20';
export const DEMO_DAYS = 14;
export const DEMO_EXAM = '2026-11-14';
export const DEMO_NOW = '2026-11-03T08:40:00.000Z';

interface Question {
  id: string;
  version: number;
  concept: string;
  note: string;
  right: string[];
  wrong: string[];
}

interface RawQuestion {
  id: string;
  version: number;
  status: string;
  type: string;
  pool: string;
  concept: string;
  note: string;
  options?: { id: string; correct?: boolean }[];
}

/** The live practice questions with one or more right options, by lesson note; match questions pick pairs instead. */
function questionsByNote(): Map<string, Question[]> {
  const byNote = new Map<string, Question[]>();
  const dir = join(ROOT, 'content/questions');
  for (const module of readdirSync(dir).sort()) {
    for (const file of readdirSync(join(dir, module)).sort()) {
      if (!file.endsWith('.yaml')) continue;
      const doc = parse(readFileSync(join(dir, module, file), 'utf8')) as { questions?: RawQuestion[] };
      for (const q of doc.questions ?? []) {
        if (q.status !== 'live' || q.pool !== 'practice' || q.type === 'match' || q.options === undefined)
          continue;
        const right = q.options.filter((o) => o.correct === true).map((o) => o.id);
        const wrong = q.options.filter((o) => o.correct !== true).map((o) => o.id);
        const list = byNote.get(q.note) ?? [];
        list.push({ id: q.id, version: q.version, concept: q.concept, note: q.note, right, wrong });
        byNote.set(q.note, list);
      }
    }
  }
  return byNote;
}

/** Every lesson note in reading order, as `mNN/<slug>`: the files of `resources/`, without their number. */
function lessonNotes(): string[] {
  const dir = join(ROOT, 'resources');
  return readdirSync(dir)
    .filter((m) => /^\d\d-/.test(m))
    .sort()
    .flatMap((m) =>
      readdirSync(join(dir, m))
        .filter((f) => /^\d\d-.*\.md$/.test(f))
        .sort()
        .map((f) => `m${m.slice(0, 2)}/${f.slice(3, -3)}`),
    );
}

/** A small seeded random source (mulberry32), so the log is the same on every run. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The demo log, ready for the API: two weeks of reading, checks and reviews. */
export function demoLog(): StudyEvent[] {
  const byNote = questionsByNote();
  const notes = lessonNotes().filter((n) => (byNote.get(n)?.length ?? 0) > 0);
  const random = seeded(14);
  const items: [string, NewEvent][] = [];
  const at = (day: number, hour: number, minute: number): string =>
    new Date(
      Date.parse(`${addDays(DEMO_START, day)}T00:00:00.000Z`) + (hour * 60 + minute) * 60_000,
    ).toISOString();
  let sessions = 0;
  // The concepts each day's checks covered, for the reviews of later days.
  const checked: Question[][] = [];
  // How often each question has been asked, so a review asks another variant of its concept when there is one.
  const asked = new Map<string, number>();

  const session = (
    start: string,
    mode: Mode,
    scope: string,
    questions: readonly Question[],
    rightRate: number,
  ) => {
    sessions += 1;
    const sid = `01JD${String(sessions).padStart(22, '0')}`;
    let t = Date.parse(start);
    const stamp = (): string => new Date(t).toISOString();
    items.push([
      stamp(),
      { t: 'session', sid, mode, phase: 'start', seed: sessions, scope, qids: questions.map((q) => q.id) },
    ]);
    for (const q of questions) {
      t += 15_000 + Math.floor(random() * 30_000);
      const correct = random() < rightRate;
      const picked = correct ? q.right : [q.wrong[Math.floor(random() * q.wrong.length)] ?? 'a'];
      asked.set(q.id, (asked.get(q.id) ?? 0) + 1);
      items.push([
        stamp(),
        {
          t: 'answer',
          sid,
          mode,
          qid: q.id,
          qv: q.version,
          concept: q.concept,
          picked,
          correct,
          sure: correct ? random() < 0.75 : random() < 0.15,
          ms: 15_000 + Math.floor(random() * 30_000),
        },
      ]);
    }
    t += 5_000;
    items.push([stamp(), { t: 'session', sid, mode, phase: 'submit', seed: sessions }]);
  };

  /** One question per concept of `note`, at most four, preferring the least asked variant. */
  const pickFor = (questions: readonly Question[], limit: number): Question[] => {
    const byConcept = new Map<string, Question>();
    for (const q of questions) {
      const best = byConcept.get(q.concept);
      if (best === undefined || (asked.get(q.id) ?? 0) < (asked.get(best.id) ?? 0))
        byConcept.set(q.concept, q);
    }
    return [...byConcept.values()].slice(0, limit);
  };

  items.push([at(0, 7, 50), { t: 'settings', patch: { examDate: DEMO_EXAM } }]);
  let next = 0;
  for (let day = 0; day < DEMO_DAYS; day++) {
    const today: Question[] = [];
    const lessons = day % 3 === 2 ? 3 : 2;
    for (let n = 0; n < lessons && next < notes.length; n++, next++) {
      const note = notes[next] as string;
      const minute = 8 * 60 + n * 35;
      items.push([at(day, 0, minute), { t: 'lesson.done', note }]);
      const questions = pickFor(byNote.get(note) ?? [], 4);
      session(at(day, 0, minute + 12), 'check', note, questions, 0.82);
      today.push(...questions);
    }
    checked.push(today);
    if (day >= 2) {
      const due = [...(checked[day - 2] ?? []), ...(day >= 6 ? (checked[day - 6] ?? []) : [])];
      const pool = [...byNote.values()].flat();
      const variants = due.map((q) => {
        const others = pool.filter((o) => o.concept === q.concept && o.id !== q.id);
        return others.length === 0 ? q : (pickFor(others, 1)[0] ?? q);
      });
      session(at(day, 19, 30), 'review', 'review', variants, 0.9);
    }
  }
  items.push([at(1, 20, 15), { t: 'lab.done', lab: 'lab-m01-name-the-cloud-benefit', rev: 1, hints: 0 }]);
  items.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return timelineOf(items);
}
