import type { ComponentChildren } from 'preact';
import { queue } from '../memory.ts';
import { storeReady } from '../progress.ts';
import { toHash } from '../router.ts';
import { avatarLetter, session } from '../session.ts';
import { exam, overlay, route } from '../state.ts';
import { badgeText, isTabRoot, reviewTabLabel, type Tab, tabOf } from '../tabs.ts';

/**
 * The tab bar of a phone (spec 7.2), like a social app's: Home, Review with its due count, Search, Missions and the
 * Profile avatar, icons only, each named in visually hidden text for screen readers. CSS shows it at 480 px and narrower, where the top bar
 * drops the same items; a boss or mock hides it, since its focus bar keeps due counts out of sight.
 */
export function TabBar() {
  if (exam.value !== null) return null;
  const current = route.value;
  const tab = tabOf(current);
  const due = storeReady.value ? (queue.value?.items.length ?? 0) : 0;
  const user = session.value?.user ?? '';
  const currentOf = (t: Tab): 'page' | 'true' | undefined =>
    tab !== t ? undefined : isTabRoot(t, current) ? 'page' : 'true';
  return (
    <nav class="tabbar" aria-label="Tabs">
      <a class="tab" href="#/" aria-current={currentOf('home')}>
        <Icon>
          <path
            class="fill"
            d="M3.5 10.2 12 3.2l8.5 7V20a.8.8 0 0 1-.8.8H15v-6.3H9v6.3H4.3a.8.8 0 0 1-.8-.8z"
          />
        </Icon>
        <span class="visually-hidden">Home</span>
      </a>
      <a class="tab" href={toHash({ kind: 'review' })} aria-current={currentOf('review')}>
        <Icon>
          <rect class="fill" x="3.5" y="7.5" width="13" height="13" rx="2" />
          <path d="M7.5 3.5h11a2 2 0 0 1 2 2v11" />
        </Icon>
        <span class="visually-hidden">{reviewTabLabel(due)}</span>
        {due > 0 && (
          <span class="tab-badge" aria-hidden="true">
            {badgeText(due)}
          </span>
        )}
      </a>
      <button
        class="tab"
        type="button"
        onClick={() => {
          overlay.value = 'palette';
        }}
      >
        <Icon>
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="m20.5 20.5-5.4-5.4" />
        </Icon>
        <span class="visually-hidden">Search</span>
      </button>
      <a class="tab" href={toHash({ kind: 'missions' })} aria-current={currentOf('missions')}>
        <Icon>
          <path d="M5.5 21V3.5" />
          <path class="fill" d="M5.5 4.5h12l-2.6 4.5 2.6 4.5h-12" />
        </Icon>
        <span class="visually-hidden">Missions</span>
      </a>
      <a class="tab" href={toHash({ kind: 'profile' })} aria-current={currentOf('profile')}>
        <span class="avatar" aria-hidden="true">
          {avatarLetter(user)}
        </span>
        <span class="visually-hidden">Profile</span>
      </a>
    </nav>
  );
}

/** A 24 px outline icon in the text colour; a tab that is current fills the shapes marked `fill`. */
function Icon({ children }: { children: ComponentChildren }) {
  return (
    <svg class="tab-icon" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}
