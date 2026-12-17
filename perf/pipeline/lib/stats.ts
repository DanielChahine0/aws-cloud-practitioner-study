/** Summary statistics of timing samples: n, min, p50, p95, max and the mean, in the samples' unit. */
export interface Stats {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

/** The nearest-rank percentile of sorted values. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}

export const round = (x: number, places = 2): number => {
  const k = 10 ** places;
  return Math.round(x * k) / k;
};

export function stats(values: readonly number[]): Stats {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const sum = sorted.reduce((s, v) => s + v, 0);
  return {
    n: sorted.length,
    min: round(sorted[0] ?? Number.NaN),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    max: round(sorted.at(-1) ?? Number.NaN),
    mean: round(sorted.length === 0 ? Number.NaN : sum / sorted.length),
  };
}

/** The stats of one field over a list of records, skipping records without it. */
export function statsOf<T>(rows: readonly T[], field: (row: T) => number | null | undefined): Stats {
  return stats(rows.map(field).filter((v): v is number => typeof v === 'number'));
}

export const sum = (values: readonly number[]): number => values.reduce((s, v) => s + v, 0);
