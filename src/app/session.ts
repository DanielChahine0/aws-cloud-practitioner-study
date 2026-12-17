/**
 * Who is logged in to this browser. The site asks for a username and a 4-digit PIN before anything else, and the
 * accounts API (api/) answers with a token kept here in localStorage; everything else about accounts (the login
 * screen, sync, the admin page) loads lazily, so the initial bundle holds only this file.
 */
import { signal } from '@preact/signals';

export interface Session {
  user: string;
  token: string;
  admin: boolean;
}

export const SESSION_KEY = 'ccp-session';
/** A line for the login screen, such as why the last session ended; read once. */
export const NOTICE_KEY = 'ccp-login-notice';

function isSession(x: unknown): x is Session {
  if (typeof x !== 'object' || x === null) return false;
  const s = x as Record<string, unknown>;
  return typeof s.user === 'string' && typeof s.token === 'string' && typeof s.admin === 'boolean';
}

/** The stored session, or null when there is none or it cannot be read. */
export function readSession(): Session | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
    return isSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The letter on a user's avatar: the first character of their username, as a capital. */
export function avatarLetter(user: string): string {
  return user.slice(0, 1).toUpperCase();
}

/** The logged-in user; the app shows the login screen while it is null. */
export const session = signal<Session | null>(readSession());

/** Whether this page has shown the study site, which keeps that session's log, sync and timers until a reload. */
let siteShown = session.value !== null;

/**
 * Stores the session a login returned and starts the study site for it. On a page that has only shown the login
 * screen, the site starts in place: App mounts it as a page load with this session stored does, so a login costs no
 * second load of the page, its scripts and the content index. A page whose site ran for an earlier session, until that
 * session ended here, still holds that session's log, sync and timers, which only a reload clears; there this starts
 * nothing and returns false, and the caller reloads.
 */
export function startSession(s: Session): boolean {
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  if (siteShown) return false;
  siteShown = true;
  session.value = s;
  return true;
}

/** Forgets the session in this browser and leaves `notice` for the login screen, which shows it once. */
export function endSession(notice: string | null): void {
  localStorage.removeItem(SESSION_KEY);
  if (notice === null) sessionStorage.removeItem(NOTICE_KEY);
  else sessionStorage.setItem(NOTICE_KEY, notice);
  session.value = null;
}
