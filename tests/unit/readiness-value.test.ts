import { describe, expect, it } from 'vitest';
import { readinessLine, readinessValue } from '../../src/app/home.ts';
import type { Readiness } from '../../src/engine/readiness.ts';

const readinessOf = (over: Partial<Readiness>): Readiness => ({
  value: 0.62,
  label: 'Close',
  capped: false,
  memory: 0.6,
  mock: 0.64,
  domains: { '1': 0.6, '2': 0.6, '3': 0.6, '4': 0.6 },
  weakest: null,
  at: '2026-11-14T04:00:00.000Z',
  ...over,
});

describe("readinessValue, the readiness line under Profile's Readiness heading", () => {
  it('shows the floored number and the label without the name', () => {
    expect(readinessValue(readinessOf({}))).toBe('62  Close');
    expect(readinessValue(readinessOf({ value: 0.799 }))).toBe('79  Close');
  });

  it('says why a capped number is capped', () => {
    expect(readinessValue(readinessOf({ value: 0.7, capped: true, mock: null }))).toBe(
      '70  capped until your first unseen mock',
    );
  });

  it('is a dash before there is a readiness', () => {
    expect(readinessValue(readinessOf({ value: null, label: 'Building' }))).toBe('-');
  });

  it("is Home's readiness line without its name", () => {
    for (const r of [
      readinessOf({}),
      readinessOf({ value: 0.7, capped: true }),
      readinessOf({ value: null }),
    ])
      expect(readinessLine(r)).toBe(`Readiness ${readinessValue(r)}`);
  });
});
