import { availableParallelism } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUSY_CORES_ENV,
  busyCores,
  busyCoresNow,
  workersFor,
  workersNow,
} from '../../scripts/lib/workers.ts';

const core = (busy: number, idle: number) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });

describe('busyCores', () => {
  it('counts a core that was busy the whole time as one', () => {
    expect(busyCores([core(0, 0), core(0, 0)], [core(100, 0), core(0, 100)])).toBe(1);
  });

  it('adds up the busy share of every core', () => {
    const before = [core(0, 0), core(0, 0), core(0, 0), core(0, 0)];
    const after = [core(50, 50), core(50, 50), core(100, 0), core(0, 100)];
    expect(busyCores(before, after)).toBe(2);
  });

  it('counts only the time between the readings, not before the first', () => {
    expect(busyCores([core(900, 100)], [core(900, 200)])).toBe(0);
  });

  it('counts user, nice, sys and irq time as busy', () => {
    const before = [{ times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }];
    const after = [{ times: { user: 10, nice: 10, sys: 10, idle: 60, irq: 10 } }];
    expect(busyCores(before, after)).toBeCloseTo(0.4);
  });

  it('is zero when no time passed', () => {
    expect(busyCores([core(5, 5)], [core(5, 5)])).toBe(0);
  });
});

describe('workersNow', () => {
  const given = process.env[BUSY_CORES_ENV];
  afterEach(() => {
    if (given === undefined) delete process.env[BUSY_CORES_ENV];
    else process.env[BUSY_CORES_ENV] = given;
  });

  it('starts at least one worker and never passes its cap', () => {
    delete process.env[BUSY_CORES_ENV];
    const workers = workersNow(3);
    expect(workers).toBeGreaterThanOrEqual(1);
    expect(workers).toBeLessThanOrEqual(3);
  });

  it('takes the busy cores scripts/parallel.ts measured before it started its scripts', () => {
    process.env[BUSY_CORES_ENV] = '0.40';
    expect(busyCoresNow()).toBe(0.4);
    expect(workersNow()).toBe(workersFor({ cores: availableParallelism(), load: 0.4 }));
    process.env[BUSY_CORES_ENV] = '1000';
    expect(workersNow()).toBe(1);
  });

  it('watches the cores itself when the reading passed down is not a number of cores', () => {
    for (const bad of ['', 'busy', '-1']) {
      process.env[BUSY_CORES_ENV] = bad;
      const busy = busyCoresNow();
      expect(busy).toBeGreaterThanOrEqual(0);
      expect(busy).toBeLessThanOrEqual(availableParallelism());
    }
  });
});
