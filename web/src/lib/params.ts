import type { Param } from "../api";

/** Integers plainly; non-integers trimmed to at most 4 decimals. */
export function fmtParam(v: number): string {
  if (!isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  return String(Number(v.toFixed(4)));
}

/**
 * Scenario text may contain `{{name}}` placeholders, one per simulation parameter. Substitute
 * the current value so the wording always matches what the simulation is running.
 * Unknown names are left as written.
 */
export function fillParams(md: string, values: Record<string, number>): string {
  if (!md || md.indexOf("{{") === -1) return md;
  return md.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? fmtParam(values[name]) : whole,
  );
}

export function defaultsOf(params: Param[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of params) out[p.name] = p.default;
  return out;
}

export function sameParams(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Math.abs(a[k] - b[k]) < 1e-12);
}
