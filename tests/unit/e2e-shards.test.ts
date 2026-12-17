import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planShards, TIMINGS_FILE, testKey, weightsFor } from '../../scripts/e2e/shards.ts';

describe('planShards', () => {
  it('puts every test in exactly one shard, and every shard gets tests', () => {
    const weights = Array.from({ length: 430 }, (_, i) => ((i * 7919) % 97) / 10);
    for (const total of [1, 2, 3, 5, 8]) {
      const plan = planShards(weights, total);
      expect(plan).toHaveLength(weights.length);
      for (const shard of plan) expect(shard >= 0 && shard < total && Number.isInteger(shard)).toBe(true);
      expect(new Set(plan).size).toBe(total);
    }
  });

  it('gives the same split for the same weights, as every shard must compute the same one', () => {
    const weights = Array.from({ length: 200 }, (_, i) => (i % 13) * 0.3);
    expect(planShards(weights, 5)).toEqual(planShards([...weights], 5));
  });

  it('balances the recorded time, where equal test counts would not', () => {
    // Ten long tests first, then ninety short ones: shards of equal count would put all the long ones in one.
    const weights = [...Array.from({ length: 10 }, () => 9), ...Array.from({ length: 90 }, () => 1)];
    const plan = planShards(weights, 5);
    const loads = [0, 1, 2, 3, 4].map((s) => weights.reduce((sum, w, i) => sum + (plan[i] === s ? w : 0), 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(1);
  });

  it('refuses a shard total that is not a whole number from 1', () => {
    expect(() => planShards([1], 0)).toThrow('a shard total must be a whole number from 1, not 0');
  });
});

describe('weightsFor', () => {
  it("weighs a test with no record as the mean of its project's recorded tests", () => {
    const tests = [
      { key: 'a › x', project: 'a' },
      { key: 'a › y', project: 'a' },
      { key: 'a › new', project: 'a' },
      { key: 'b › new', project: 'b' },
    ];
    expect(weightsFor(tests, { 'a › x': 1, 'a › y': 3 })).toEqual([1, 3, 2, 2]);
  });

  it('weighs every test alike when nothing is recorded', () => {
    expect(weightsFor([{ key: 'a', project: 'p' }], {})).toEqual([1]);
  });
});

describe('the recorded timings', () => {
  it('are keyed as the reporter keys tests, by project, file and titles', () => {
    expect(testKey(['', 'webkit-mobile', 'e2e/a.spec.ts', 'group', 'title'])).toBe(
      'webkit-mobile › e2e/a.spec.ts › group › title',
    );
    const timings = JSON.parse(readFileSync(TIMINGS_FILE, 'utf8')) as Record<string, number>;
    for (const [key, seconds] of Object.entries(timings)) {
      expect(key).toMatch(/^(chromium-desktop|webkit-mobile) › (e2e|regressions)\/[^ ]+\.spec\.ts › ./);
      expect(seconds).toBeGreaterThanOrEqual(0);
    }
  });
});
