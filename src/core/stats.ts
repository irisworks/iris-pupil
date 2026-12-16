import type { ConfidenceInterval } from "./types.js";

/** z for a two-sided 95% interval. */
const Z_95 = 1.959964;

/**
 * Wilson score interval for a pass rate of `passed` out of `runs`. Unlike the
 * naive normal interval it stays inside [0, 1] and stays honest at the small n
 * a repeated scenario has (4/5 is not "80% ± 0").
 */
export function wilsonInterval(passed: number, runs: number): ConfidenceInterval {
  if (runs <= 0) return { low: 0, high: 1, level: 0.95 };
  const p = passed / runs;
  const z2 = Z_95 * Z_95;
  const denominator = 1 + z2 / runs;
  const centre = (p + z2 / (2 * runs)) / denominator;
  const margin = (Z_95 * Math.sqrt((p * (1 - p)) / runs + z2 / (4 * runs * runs))) / denominator;
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  return { low: round(centre - margin), high: round(centre + margin), level: 0.95 };
}

/** "95% CI 38%-96%" */
export function formatInterval(interval: ConfidenceInterval): string {
  const pct = (value: number) => `${Math.round(value * 1000) / 10}%`;
  return `${Math.round(interval.level * 100)}% CI ${pct(interval.low)}-${pct(interval.high)}`;
}
