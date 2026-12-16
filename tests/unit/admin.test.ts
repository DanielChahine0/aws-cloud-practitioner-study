import { describe, expect, it } from 'vitest';
import type { AdminUser } from '../../api/src/protocol.ts';
import type { NewEvent, StudyEvent } from '../../schemas/events.ts';
import {
  percentCell,
  readinessCell,
  summarize,
  type UserSummary,
  userCells,
  usersLine,
} from '../../src/app/admin.ts';
import { level } from '../../src/engine/level.ts';
import { deriveMemory } from '../../src/engine/memory.ts';
import { mockDeadline } from '../../src/engine/mock.ts';
import type { Readiness } from '../../src/engine/readiness.ts';
import type { ContentRefs } from '../../src/engine/replay.ts';
import { streakOf } from '../../src/engine/streak.ts';
import { timelineOf } from '../fixtures/events.ts';
import { answerOf, at, contentOf, examStartOf, labDoneOf, submitOf } from '../fixtures/memory.ts';

type Item = readonly [string, NewEvent];

const DAY1 = '2026-12-10';
const DAY2 = '2026-12-11';
const NOW = new Date(at(DAY2, 20));
const CONCEPTS = ['oven', 'flour', 'yeast'];
const CONTENT = contentOf(
  CONCEPTS.map((id) => ({ id, module: 1, tasks: ['1.1'] })),
  new Map(CONCEPTS.map((id) => [`q-${id}-1`, 1])),
);
const REFS: ContentRefs = {
  questions: new Map(CONCEPTS.map((id) => [`q-${id}-1`, 1])),
  notes: new Set(['m01/bakery-ovens', 'm01/bakery-flour', 'm01/bakery-yeast']),
  labs: new Set(['lab-m01-dough']),
  incidents: new Set(),
};
const CTX = { refs: REFS, content: CONTENT, now: NOW, tz: 0 };

const SAM: AdminUser = {
  name: 'sam',
  // 03:00 UTC is before the 04:00 study-day boundary, so Sam joined on Dec 9.
  createdAt: '2026-12-10T03:00:00.000Z',
  lastSeen: '2026-12-11T12:00:00.000Z',
  events: 0,
};

const logOf = (items: readonly Item[]): StudyEvent[] =>
  timelineOf([...items].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

const sid = (tag: string): string => `01KC00000000000000000000${tag}`;

/** A boss of module `m` with 5 items, `right` of them right; the pass mark of 5 items is 4. */
function boss(tag: string, m: number, right: number, hour: number): Item[] {
  const s = sid(tag);
  const start = at(DAY2, hour);
  const qids = Array.from({ length: 5 }, (_, i) => `q-boss-${m}-${i}`);
  return [
    [start, examStartOf(s, 'boss', qids, { scope: `m0${m}`, deadline: mockDeadline(new Date(start)) })],
    ...qids.map(
      (qid, i): Item => [
        at(DAY2, hour, i + 1),
        answerOf({ concept: 'boss-ghost', qid, mode: 'boss', sid: s, correct: i < right, sure: true }),
      ],
    ),
    [at(DAY2, hour, 30), submitOf(s, 'boss')],
  ];
}

/** A mock of `form` with 10 items, `right` of them right. */
function mock(tag: string, form: string, right: number, hour: number): Item[] {
  const s = sid(tag);
  const start = at(DAY2, hour);
  const qids = Array.from({ length: 10 }, (_, i) => `q-${form}-${tag}-${i}`);
  return [
    [start, examStartOf(s, 'mock', qids, { form, deadline: mockDeadline(new Date(start)) })],
    ...qids.map(
      (qid, i): Item => [
        at(DAY2, hour, i + 1),
        answerOf({ concept: 'mock-ghost', qid, mode: 'mock', sid: s, correct: i < right, sure: true }),
      ],
    ),
    [at(DAY2, hour, 50), submitOf(s, 'mock')],
  ];
}

/** Two study days: lessons, practice answers on every concept, a lab, a passed and a failed boss. */
const STUDY: Item[] = [
  [at(DAY1, 9), { t: 'lesson.done', note: 'm01/bakery-ovens' }],
  [at(DAY1, 9, 5), { t: 'lesson.done', note: 'm01/bakery-flour' }],
  // Marking a lesson read twice counts it once.
  [at(DAY1, 9, 6), { t: 'lesson.done', note: 'm01/bakery-ovens' }],
  [at(DAY1, 10), answerOf({ concept: 'oven', mode: 'check', correct: true, sure: true })],
  [at(DAY1, 10, 1), answerOf({ concept: 'flour', mode: 'check', correct: true, sure: false })],
  [at(DAY1, 11), labDoneOf('lab-m01-dough')],
  [at(DAY2, 9), { t: 'lesson.done', note: 'm01/bakery-yeast' }],
  [at(DAY2, 9, 5), answerOf({ concept: 'yeast', mode: 'check', correct: true, sure: true })],
  [at(DAY2, 9, 6), answerOf({ concept: 'oven', mode: 'quiz', correct: false, sure: false })],
  ...boss('B1', 1, 4, 12),
  // A second pass of the same module counts once.
  ...boss('B2', 1, 5, 13),
  ...boss('B3', 2, 3, 14),
];

describe('summarize', () => {
  const events = logOf(STUDY);
  const row = summarize(SAM, events, CTX);

  it('names the user and the study day they joined', () => {
    expect(row.name).toBe('sam');
    expect(row.joined).toBe('2026-12-09');
  });

  it('counts each lesson read once and every answer, exam answers included', () => {
    expect(row.lessonsRead).toBe(3);
    expect(row.answers).toBe(events.filter((e) => e.t === 'answer').length);
    expect(row.answers).toBe(4 + 15);
    expect(row.labsDone).toBe(1);
  });

  it('takes XP, the level and the streak from the same replay as their Profile page', () => {
    const memory = deriveMemory(events, CONTENT);
    expect(row.xp).toBe(memory.xp);
    expect(row.xp).toBeGreaterThan(0);
    expect(row.level).toBe(level(memory.xp));
    expect(row.streak).toBe(streakOf(memory.qualifyingDays, DAY2).current);
    expect(row.streak).toBeGreaterThan(0);
  });

  it('counts a module whose boss reached the pass mark once, as the ranks count it', () => {
    expect(row.bossesPassed).toBe(1);
  });

  it('reads the last active study day from the log', () => {
    expect(row.lastStudied).toBe(DAY2);
    // The latest day wins even when the log is not in day order.
    expect(summarize(SAM, [...events].reverse(), CTX).lastStudied).toBe(DAY2);
  });

  it('has no best mock and no readiness value before there is evidence', () => {
    expect(row.bestMock).toBeNull();
    expect(row.readiness.value).toBeNull();
    expect(readinessCell(row.readiness)).toBe('-');
  });

  it('takes the best first attempt of a form, not a retake or a remix', () => {
    const withMocks = logOf([
      ...STUDY,
      ...mock('M1', 'A', 9, 15),
      ...mock('M2', 'B', 7, 16),
      // A retake of form A and a remix never count as a first attempt.
      ...mock('M3', 'A', 10, 17),
      ...mock('M4', 'remix', 10, 18),
    ]);
    expect(summarize(SAM, withMocks, CTX).bestMock).toBeCloseTo(0.9);
  });

  it('summarizes an empty log as a user who has not started', () => {
    expect(summarize({ ...SAM, lastSeen: null }, [], CTX)).toMatchObject({
      lastStudied: null,
      lessonsRead: 0,
      answers: 0,
      xp: 0,
      level: 1,
      streak: 0,
      bossesPassed: 0,
      labsDone: 0,
      bestMock: null,
    });
  });
});

describe('usersLine', () => {
  const base = summarize(SAM, [], CTX);
  const rowOf = (name: string, lastStudied: string | null): UserSummary => ({ ...base, name, lastStudied });

  it('counts the users active on any of the last 7 study days, today included', () => {
    const rows = [
      rowOf('a', '2026-12-15'),
      rowOf('b', '2026-12-09'),
      rowOf('c', '2026-12-08'),
      rowOf('d', null),
    ];
    expect(usersLine(rows, '2026-12-15')).toBe('4 users · 2 studied in the last 7 days');
  });

  it('crosses a month boundary', () => {
    const rows = [rowOf('a', '2026-02-25'), rowOf('b', '2026-02-24')];
    expect(usersLine(rows, '2026-03-03')).toBe('2 users · 1 studied in the last 7 days');
  });

  it('says user for one and users for none', () => {
    expect(usersLine([rowOf('a', null)], '2026-12-15')).toBe('1 user · 0 studied in the last 7 days');
    expect(usersLine([], '2026-12-15')).toBe('0 users · 0 studied in the last 7 days');
  });
});

describe('readinessCell', () => {
  const readinessOf = (value: number | null, label: Readiness['label']): Readiness =>
    ({
      value,
      label,
      capped: false,
      memory: 0,
      mock: null,
      weakest: null,
      at: NOW.toISOString(),
    }) as Readiness;

  it('shows the floored score and its label, or a dash before there is evidence', () => {
    expect(readinessCell(readinessOf(null, 'Building'))).toBe('-');
    expect(readinessCell(readinessOf(0.629, 'Close'))).toBe('62 Close');
    expect(readinessCell(readinessOf(0.8, 'Ready'))).toBe('80 Ready');
    expect(readinessCell(readinessOf(0, 'Building'))).toBe('0 Building');
  });
});

describe('percentCell', () => {
  it('rounds a share to a whole percentage, or shows a dash', () => {
    expect(percentCell(null)).toBe('-');
    expect(percentCell(0)).toBe('0%');
    expect(percentCell(0.9)).toBe('90%');
    expect(percentCell(0.666)).toBe('67%');
    expect(percentCell(1)).toBe('100%');
  });
});

describe('userCells', () => {
  const TOTALS = { lessons: 1234, modules: 13 };
  const base = summarize(SAM, [], CTX);

  it('writes a user who has not started with dashes and Never, out of the content totals', () => {
    expect(userCells({ ...base, joined: '2026-12-10' }, TOTALS)).toEqual({
      joined: 'Dec 10',
      lastStudied: 'Never',
      lessonsRead: '0/1,234',
      answers: '0',
      level: '1',
      xp: '0 XP',
      streak: '-',
      bosses: '0/13',
      labs: '0',
      readiness: '-',
      bestMock: '-',
    });
  });

  it('groups thousands and writes the streak in days, the best mock as a percentage', () => {
    const row: UserSummary = {
      ...base,
      lastStudied: '2026-11-03',
      lessonsRead: 1001,
      answers: 12345,
      xp: 4200,
      level: 7,
      streak: 5,
      bossesPassed: 2,
      labsDone: 3,
      bestMock: 0.784,
    };
    expect(userCells(row, TOTALS)).toMatchObject({
      lastStudied: 'Nov 3',
      lessonsRead: '1,001/1,234',
      answers: '12,345',
      level: '7',
      xp: '4,200 XP',
      streak: '5d',
      bosses: '2/13',
      labs: '3',
      bestMock: '78%',
    });
  });
});
