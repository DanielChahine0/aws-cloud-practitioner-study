/**
 * The admin page's numbers: each user's progress, replayed from their event log with the same engine that drives
 * their own Home and Profile, so the two always agree.
 */
import type { AdminLogs, AdminUser } from '../../api/src/protocol.ts';
import { StudyEvent } from '../../schemas/events.ts';
import { studyDayAt } from '../engine/day.ts';
import { level } from '../engine/level.ts';
import { bossPassMark, deriveMemory, type MemoryContent } from '../engine/memory.ts';
import { firstAttempts } from '../engine/mock.ts';
import { type Readiness, readiness } from '../engine/readiness.ts';
import { type ContentRefs, derive, examsOf } from '../engine/replay.ts';
import { streakOf } from '../engine/streak.ts';
import type { ApiResult } from './api.ts';
import { shortDate } from './dates.ts';

export interface UserSummary {
  name: string;
  /** The study day the account was made. */
  joined: string;
  /** The study day of their latest event, or null before any. */
  lastStudied: string | null;
  lessonsRead: number;
  answers: number;
  xp: number;
  level: number;
  streak: number;
  /** Modules whose boss has been passed. */
  bossesPassed: number;
  labsDone: number;
  readiness: Readiness;
  /** The best first attempt of a mock, in [0, 1], or null before any. */
  bestMock: number | null;
}

export interface SummaryContext {
  refs: ContentRefs;
  content: MemoryContent;
  now: Date;
  tz: number;
}

export function summarize(user: AdminUser, events: readonly StudyEvent[], ctx: SummaryContext): UserSummary {
  const p = derive(events, ctx.refs);
  const m = deriveMemory(events, ctx.content);
  const attempts = firstAttempts(p);
  const today = studyDayAt(ctx.now, ctx.tz);
  let answers = 0;
  for (const list of p.answers.values()) answers += list.length;
  // Counted as the ranks count them (src/engine/ranks.ts).
  const bosses = new Set(
    examsOf(p, 'boss')
      .filter((r) => r.total > 0 && r.correct >= bossPassMark(r.total))
      .map((r) => r.scope),
  );
  let lastStudied: string | null = null;
  for (const e of events) if (lastStudied === null || e.day > lastStudied) lastStudied = e.day;
  return {
    name: user.name,
    joined: studyDayAt(new Date(user.createdAt), ctx.tz),
    lastStudied,
    lessonsRead: p.lessonsDone.size,
    answers,
    xp: m.xp,
    level: level(m.xp),
    streak: streakOf(m.qualifyingDays, today).current,
    bossesPassed: bosses.size,
    labsDone: p.labsDone.size,
    readiness: readiness({ memory: m, content: ctx.content, attempts, now: ctx.now, tz: ctx.tz }),
    bestMock: attempts.length === 0 ? null : Math.max(...attempts.map((a) => a.percent)),
  };
}

/** The rows of one page of `GET /admin/logs`, in its order; events that do not match the schema are left out. */
export function summarizePage(page: AdminLogs, ctx: SummaryContext): UserSummary[] {
  return page.users.map((user, i) => {
    const events: StudyEvent[] = [];
    for (const raw of page.logs[i] ?? []) {
      const parsed = StudyEvent.safeParse(raw);
      if (parsed.success) events.push(parsed.data);
    }
    return summarize(user, events, ctx);
  });
}

type ApiFailure = Extract<ApiResult<unknown>, { ok: false }>;

/**
 * Every user's row, from `GET /admin/logs` through `get`: one request, and another per page only when the logs
 * outgrow one (`ADMIN_PAGE_EVENTS`). The first answer that is not OK stops it and is returned.
 */
export async function loadSummaries(
  get: (path: string) => Promise<ApiResult<AdminLogs>>,
  ctx: SummaryContext,
): Promise<{ ok: true; rows: UserSummary[] } | ApiFailure> {
  const rows: UserSummary[] = [];
  let after: string | null = null;
  do {
    const page = await get(after === null ? '/admin/logs' : `/admin/logs?after=${encodeURIComponent(after)}`);
    if (!page.ok) return page;
    rows.push(...summarizePage(page.data, ctx));
    after = page.data.next;
  } while (after !== null);
  return { ok: true, rows };
}

/** `4 users · 3 studied in the last 7 days`. */
export function usersLine(rows: readonly UserSummary[], today: string): string {
  const weekAgo = new Date(`${today}T00:00:00Z`);
  weekAgo.setUTCDate(weekAgo.getUTCDate() - 6);
  const since = weekAgo.toISOString().slice(0, 10);
  const active = rows.filter((r) => r.lastStudied !== null && r.lastStudied >= since).length;
  return `${rows.length} ${rows.length === 1 ? 'user' : 'users'} · ${active} studied in the last 7 days`;
}

/** The readiness cell: `62 Close`, or `-` before there is enough evidence. */
export function readinessCell(r: Readiness): string {
  return r.value === null ? '-' : `${Math.floor(100 * r.value)} ${r.label}`;
}

/** A share as a whole percentage, or `-`. */
export function percentCell(x: number | null): string {
  return x === null ? '-' : `${Math.round(100 * x)}%`;
}

/** How much content there is, for the `2/80` cells. */
export interface Totals {
  lessons: number;
  modules: number;
}

/** One user's figures as text, the same in the table on a wide screen and in the cards on a narrow one. */
export interface UserCells {
  joined: string;
  lastStudied: string;
  lessonsRead: string;
  answers: string;
  level: string;
  xp: string;
  streak: string;
  bosses: string;
  labs: string;
  readiness: string;
  bestMock: string;
}

const count = (n: number): string => n.toLocaleString('en-US');

export function userCells(r: UserSummary, totals: Totals): UserCells {
  return {
    joined: shortDate(r.joined),
    lastStudied: r.lastStudied === null ? 'Never' : shortDate(r.lastStudied),
    lessonsRead: `${count(r.lessonsRead)}/${count(totals.lessons)}`,
    answers: count(r.answers),
    level: String(r.level),
    xp: `${count(r.xp)} XP`,
    streak: r.streak === 0 ? '-' : `${r.streak}d`,
    bosses: `${r.bossesPassed}/${totals.modules}`,
    labs: String(r.labsDone),
    readiness: readinessCell(r.readiness),
    bestMock: percentCell(r.bestMock),
  };
}
