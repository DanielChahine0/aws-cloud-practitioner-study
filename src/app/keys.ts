import type { ModuleMeta } from '../../schemas/chunks.ts';
import { neighbors, up } from './nav.ts';
import { type Route, toHash } from './router.ts';

/** The parts of a keydown event the shortcuts look at. */
export interface KeyInput {
  key: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  /** True when the event comes from a text field. */
  typing: boolean;
  /** True when focus is on a link, a button, a form field or a summary, which answer Enter themselves. */
  control: boolean;
  /** The event's timestamp in milliseconds. */
  at: number;
}

export interface KeyContext {
  route: Route;
  modules: readonly ModuleMeta[];
  overlayOpen: boolean;
  termOpen: boolean;
  /** When `g` was pressed, if it was the previous key. */
  gAt: number | null;
  /** True while a boss or mock is open: search, the `g` sequences, `j` and `k` are off, and Escape never leaves. */
  exam: boolean;
  /** True while a lab card is held: Escape is the lab's, which puts the card down. */
  labHolding: boolean;
  /** The module of the lesson last opened, else 1; `g m` opens it. */
  currentModule: number;
}

export type KeyCommand =
  | { kind: 'palette' }
  | { kind: 'help' }
  | { kind: 'close-term' }
  /** Close the open sheet; only an exam asks for this, because Escape there never goes up a level. */
  | { kind: 'close-sheet' }
  | { kind: 'g'; at: number }
  | { kind: 'navigate'; hash: string }
  /** Follow the Next button (`Enter` on Home). */
  | { kind: 'next' }
  /** Focus the next or previous `[data-nav-item]` (`j` and `k` on Home and module pages). */
  | { kind: 'move'; delta: 1 | -1 };

/** How long `g` waits for its second key. */
export const G_WINDOW_MS = 1000;
/** Keys that only modify the next one and send a keydown of their own first, like the Shift of Shift+H. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock']);

/** One keydown as keyboard.ts handles it: the command, and when `g` is pending, which a modifier's own keydown keeps. */
export function keyStep(
  input: KeyInput,
  ctx: KeyContext,
): { command: KeyCommand | null; gAt: number | null } {
  if (MODIFIER_KEYS.has(input.key)) return { command: null, gAt: ctx.gAt };
  const command = keyCommand(input, ctx);
  return { command, gAt: command?.kind === 'g' ? command.at : null };
}

const NOTE_MODULE = /^m(0[1-9]|1[0-3])\//;

/** The module of a lesson note id (`m07/amazon-vpc` is 7), or Module 1 without one. */
export function moduleOfNote(note: string | null): number {
  const match = note === null ? null : NOTE_MODULE.exec(note);
  return match === null ? 1 : Number(match[1]);
}

/** True when `g` was the previous key and came less than a second ago. */
const gPending = (input: KeyInput, ctx: KeyContext): boolean =>
  ctx.gAt !== null && input.at - ctx.gAt <= G_WINDOW_MS;

/**
 * The global keys during an exam: only `?` opens Help, and Escape only closes an open sheet, because the note
 * search would let a mock peek at the notes and Escape must never leave a timed exam (spec 7.4, deliberate deviation).
 */
function examCommand(input: KeyInput, ctx: KeyContext, key: string): KeyCommand | null {
  if (input.meta || input.ctrl || input.alt) return null;
  if (key === 'Escape') return ctx.overlayOpen ? { kind: 'close-sheet' } : null;
  if (ctx.overlayOpen || input.typing) return null;
  return key === '?' ? { kind: 'help' } : null;
}

/** The global shortcuts of spec 7.4 built so far; null means the key is not ours. */
export function keyCommand(input: KeyInput, ctx: KeyContext): KeyCommand | null {
  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  if (ctx.exam) return examCommand(input, ctx, key);
  if ((input.meta || input.ctrl) && !input.alt && key === 'k') return { kind: 'palette' };
  if (input.meta || input.ctrl || input.alt || ctx.overlayOpen) return null;
  if (key === 'Escape' && ctx.termOpen) return { kind: 'close-term' };
  if (input.typing) return null;
  switch (key) {
    case '/':
      return { kind: 'palette' };
    case '?':
      return { kind: 'help' };
    case 'g':
      return { kind: 'g', at: input.at };
    case 'h':
      return gPending(input, ctx) ? { kind: 'navigate', hash: '#/' } : null;
    case 'p':
      return gPending(input, ctx) ? { kind: 'navigate', hash: toHash({ kind: 'profile' }) } : null;
    case 'r':
      return gPending(input, ctx) ? { kind: 'navigate', hash: toHash({ kind: 'review' }) } : null;
    case 'Enter':
      return ctx.route.kind === 'home' && !input.control ? { kind: 'next' } : null;
    case 'j':
    case 'k':
      return ctx.route.kind === 'home' || ctx.route.kind === 'module'
        ? { kind: 'move', delta: key === 'j' ? 1 : -1 }
        : null;
    case 'c':
      // A pending `g` wins, so `g c` opens the capstone even on a lesson, where `c` alone opens the check.
      if (gPending(input, ctx)) return { kind: 'navigate', hash: toHash({ kind: 'project' }) };
      return ctx.route.kind === 'lesson'
        ? {
            kind: 'navigate',
            hash: toHash({ kind: 'check', module: ctx.route.module, slug: ctx.route.slug }),
          }
        : null;
    case 'm':
      return gPending(input, ctx)
        ? { kind: 'navigate', hash: toHash({ kind: 'module', module: ctx.currentModule }) }
        : null;
    case 'Escape': {
      if (ctx.labHolding) return null;
      const parent = up(ctx.route);
      return parent === null ? null : { kind: 'navigate', hash: toHash(parent) };
    }
    case '[':
    case ']': {
      if (ctx.route.kind !== 'lesson') return null;
      const { prev, next } = neighbors(ctx.modules, ctx.route.module, ctx.route.slug);
      const target = key === '[' ? prev : next;
      return target === null
        ? null
        : {
            kind: 'navigate',
            hash: toHash({ kind: 'lesson', module: target.module, slug: target.slug, anchor: null }),
          };
    }
    default:
      return null;
  }
}
