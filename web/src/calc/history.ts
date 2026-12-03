// The calculator's history, one per book (Study Reader keeps it in its database; here it stays in
// the browser, in localStorage): each row as typed and as worked out, enough to rebuild `ans`, the
// variables and the functions when the book's history is shown again. Items without a book share
// one history. The angle unit is kept the same way.
export interface Saved {
  expr: string; // the plain expression the engine read
  latex: string; // what was typed (MathLive's LaTeX)
  result: string; // as shown: a number, a signature, a formula's LaTeX, the solutions
  value: string; // engine.storeValue for a number, else FUNCTION_VALUE, FORMULA_VALUE or solve's JSON
}

const MAX_ROWS = 200;
const key = (book: number | null) => `margin.calc.history.${book ?? "shared"}`;
const ANGLE_KEY = "margin.calc.angle";

const valid = (r: unknown): r is Saved =>
  !!r && typeof r === "object" && ["expr", "latex", "result", "value"].every((k) => typeof (r as Record<string, unknown>)[k] === "string");

export function loadHistory(book: number | null): Saved[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key(book)) || "[]");
    return Array.isArray(rows) ? rows.filter(valid) : [];
  } catch {
    return [];
  }
}

export function saveHistory(book: number | null, rows: Saved[]): void {
  try {
    if (rows.length) localStorage.setItem(key(book), JSON.stringify(rows.slice(-MAX_ROWS)));
    else localStorage.removeItem(key(book));
  } catch {
    /* private mode or a full store: the history lasts for this visit only */
  }
}

export function loadDegrees(): boolean {
  try {
    return localStorage.getItem(ANGLE_KEY) === "deg";
  } catch {
    return false;
  }
}

export function saveDegrees(on: boolean): void {
  try {
    localStorage.setItem(ANGLE_KEY, on ? "deg" : "rad");
  } catch {
    /* as above */
  }
}
