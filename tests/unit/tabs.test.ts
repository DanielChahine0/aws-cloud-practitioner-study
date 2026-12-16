import { describe, expect, it } from 'vitest';
import { parseHash } from '../../src/app/router.ts';
import { badgeText, isTabRoot, reviewTabLabel, tabOf } from '../../src/app/tabs.ts';

const tabAt = (hash: string) => tabOf(parseHash(hash));

describe('tabOf', () => {
  it('puts every study screen under Home', () => {
    for (const hash of [
      '#/',
      '#/m/03',
      '#/m/03/l/aws-lambda',
      '#/s/lightning',
      '#/s/mock',
      '#/project',
      '#/nowhere',
    ]) {
      expect(tabAt(hash), hash).toBe('home');
    }
  });

  it('puts the review under Review, missions under Missions, and the admin page under Profile', () => {
    expect(tabAt('#/s/review')).toBe('review');
    expect(tabAt('#/missions')).toBe('missions');
    expect(tabOf({ kind: 'mission', id: 'm1' })).toBe('missions');
    expect(tabAt('#/profile')).toBe('profile');
    expect(tabAt('#/admin')).toBe('profile');
  });
});

describe('isTabRoot', () => {
  it('is true only on the page a tab opens, not deeper in its stack', () => {
    expect(isTabRoot('home', parseHash('#/'))).toBe(true);
    expect(isTabRoot('home', parseHash('#/m/03'))).toBe(false);
    expect(isTabRoot('profile', parseHash('#/profile'))).toBe(true);
    expect(isTabRoot('profile', parseHash('#/admin'))).toBe(false);
    expect(isTabRoot('missions', parseHash('#/missions'))).toBe(true);
    expect(isTabRoot('review', parseHash('#/s/review'))).toBe(true);
  });
});

describe('the Review tab', () => {
  it('shows the due count, capped at 99+ so the badge keeps its width', () => {
    expect(badgeText(3)).toBe('3');
    expect(badgeText(99)).toBe('99');
    expect(badgeText(100)).toBe('99+');
  });

  it('names the due count for screen readers, since the badge is hidden from them', () => {
    expect(reviewTabLabel(0)).toBe('Review');
    expect(reviewTabLabel(1)).toBe('Review, 1 due');
    expect(reviewTabLabel(18)).toBe('Review, 18 due');
  });
});
