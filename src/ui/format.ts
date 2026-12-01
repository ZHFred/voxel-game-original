// Number formatting helpers. Callers cache the results; none of these run in the per-frame steady state.

export const DASH = '—';

export function fixed(value: number | null | undefined, digits: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : DASH;
}

/** Rounded integer with thousands separators, e.g. 9812 -> "9,812". */
export function integer(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : DASH;
}

/** 0..1 -> "61%". */
export function percent(value01: number | null | undefined): string {
  return typeof value01 === 'number' && Number.isFinite(value01) ? `${Math.round(value01 * 100)}%` : DASH;
}

/** Number of decimals implied by a slider step, e.g. 0.05 -> 2, 1 -> 0. */
export function stepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 2;
  const text = String(step);
  const exp = text.indexOf('e-');
  if (exp >= 0) return Math.min(6, Number(text.slice(exp + 2)));
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : Math.min(6, text.length - dot - 1);
}
