export function fmtNum(x: number | null | undefined, digits = 4): string {
  if (x === null || x === undefined || !isFinite(x)) return "–";
  if (Number.isInteger(x) && Math.abs(x) < 1e9) return String(x);
  const abs = Math.abs(x);
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e7)) return x.toExponential(Math.max(1, digits - 1));
  return String(Number(x.toPrecision(digits)));
}

export function fmtPct(x: number | null | undefined, digits = 0): string {
  if (x === null || x === undefined || !isFinite(x)) return "–";
  return `${(x * 100).toFixed(digits)}%`;
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !isFinite(seconds)) return "–";
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(r).padStart(2, "0")}s`;
  return `${r}s`;
}

export function fmtClock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function fmtUsd(x: number | null | undefined): string {
  if (x === null || x === undefined || !isFinite(x)) return "–";
  return x < 1 ? `$${x.toFixed(3)}` : `$${x.toFixed(2)}`;
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** "in 3d 4h", "in 12m" for a future instant; "" if it is not in the future. */
export function fmtUntil(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - now;
  if (!isFinite(ms) || ms <= 0) return "";
  const m = Math.ceil(ms / 60000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `in ${h}h ${m % 60}m`;
  return `in ${Math.floor(h / 24)}d ${h % 24}h`;
}

export function fmtTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** "Mon 23 Nov" for an ISO date ("2026-11-23") or timestamp. A bare date is read as a local day. */
export function fmtDay(iso: string | null | undefined, weekday = true): string {
  if (!iso) return "–";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00`) : new Date(iso);
  if (isNaN(d.getTime())) return iso;
  // The year is only worth its space when it is not this one.
  const year = d.getFullYear() === new Date().getFullYear() ? {} : ({ year: "numeric" } as const);
  return d.toLocaleDateString(undefined, weekday ? { weekday: "short", month: "short", day: "numeric", ...year } : { month: "short", day: "numeric", ...year });
}

/** "today", "tomorrow", "in 5 days", "in 3 weeks" for a due time; "now" if it has passed. */
export function fmtDue(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "–";
  const ms = new Date(iso).getTime() - now;
  if (!isFinite(ms)) return "–";
  if (ms <= 0) return "now";
  const days = ms / 86_400_000;
  if (days < 0.75) return "today";
  if (days < 1.75) return "tomorrow";
  if (days < 21) return `in ${Math.round(days)} days`;
  if (days < 70) return `in ${Math.round(days / 7)} weeks`;
  return `in ${Math.round(days / 30)} months`;
}

/** "today", "yesterday", "3 days ago", "2 weeks ago", "4 months ago" for a past time, by local days. */
export function fmtAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "–";
  const t = new Date(iso);
  if (isNaN(t.getTime())) return "–";
  const day = (d: Date) => Math.round(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000);
  const days = day(new Date(now)) - day(t);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  if (days < 365) return `${Math.round(days / 30.4)} months ago`;
  const years = Math.round(days / 365);
  return years === 1 ? "a year ago" : `${years} years ago`;
}

/** "12 min", "1 h 05 min". */
export function fmtMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !isFinite(minutes)) return "–";
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

/** A signed difference in percentage points: "+8 pts", "−3 pts". */
export function fmtPoints(x: number | null | undefined): string {
  if (x === null || x === undefined || !isFinite(x)) return "–";
  const v = Math.round(x * 100);
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v)} pts`;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
