/** Pure rules of the phone tab bar (spec 7.2), so the tests run without a browser. */
import type { Route } from './router.ts';

/** The tabs that are places; Search, the fifth, opens the palette over the page it is on. */
export type Tab = 'home' | 'review' | 'missions' | 'profile';

/**
 * The tab a route belongs to, the way a phone app keeps a stack under each tab: a mission is under Missions, the admin
 * page under Profile, and every study screen (modules, lessons, checks, labs, exams) under Home.
 */
export function tabOf(route: Route): Tab {
  switch (route.kind) {
    case 'review':
      return 'review';
    case 'missions':
    case 'mission':
      return 'missions';
    case 'profile':
    case 'admin':
      return 'profile';
    default:
      return 'home';
  }
}

/** The route at the root of each tab: `aria-current` is `page` there and `true` deeper in its stack. */
export function isTabRoot(tab: Tab, route: Route): boolean {
  return route.kind === tab;
}

/** The badge on the Review tab; past 99 it reads `99+` so it keeps its width. */
export function badgeText(due: number): string {
  return due > 99 ? '99+' : String(due);
}

/** The Review tab's name, which says how many concepts are due, since the badge is hidden from screen readers. */
export function reviewTabLabel(due: number): string {
  return due === 0 ? 'Review' : `Review, ${due} due`;
}
