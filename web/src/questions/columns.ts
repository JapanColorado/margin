// The browser's columns (Study Reader's browser.py COLUMNS): which exist, which show by default,
// how each sorts, and the owner's choice and sort, remembered in this browser.
import { CardRow, CardSort } from "../api";
import { fmtDue, fmtPct } from "../lib/format";
import { TYPE_LABELS } from "./cardData";

export type ColumnKey = "question" | "answer" | "deck" | "due" | "interval" | "stability" | "difficulty" | "retrievability" | "reps" | "lapses" | "type" | "tags" | "added" | "modified" | "attempted";

export interface Column {
  key: ColumnKey;
  label: string;
  /** The server's sort for it; null: not sortable. */
  sort: CardSort | null;
  text: (r: CardRow) => string;
  /** Numbers line up on the right. */
  num?: boolean;
  wide?: boolean;
}

/** A day, as the browser lists it: "13 Nov 2026". */
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "");
const days = (d: number | null) => (d === null ? "" : d < 1 ? `${Math.max(1, Math.round(d * 24))}h` : d < 60 ? `${Math.round(d)}d` : d < 730 ? `${Math.round(d / 30)}mo` : `${(d / 365).toFixed(1)}y`);

export const COLUMNS: Column[] = [
  { key: "question", label: "Question", sort: "question", text: (r) => r.question, wide: true },
  { key: "answer", label: "Answer", sort: null, text: (r) => r.answer, wide: true },
  { key: "deck", label: "Deck", sort: "deck", text: (r) => r.deck.name },
  { key: "due", label: "Due", sort: "due", text: (r) => (r.state === "new" ? "New" : fmtDue(r.due)) },
  { key: "interval", label: "Interval", sort: "interval", text: (r) => days(r.interval_days), num: true },
  { key: "stability", label: "Stability", sort: "stability", text: (r) => days(r.stability), num: true },
  { key: "difficulty", label: "Difficulty", sort: "difficulty", text: (r) => (r.difficulty === null ? "" : r.difficulty.toFixed(1)), num: true },
  { key: "retrievability", label: "Recall chance", sort: "retrievability", text: (r) => (r.retrievability === null ? "" : fmtPct(r.retrievability)), num: true },
  { key: "reps", label: "Attempts", sort: "reps", text: (r) => String(r.reps), num: true },
  { key: "lapses", label: "Forgotten", sort: "lapses", text: (r) => String(r.lapses), num: true },
  { key: "type", label: "Type", sort: "type", text: (r) => TYPE_LABELS[r.type] ?? r.type },
  { key: "tags", label: "Tags", sort: "tags", text: (r) => r.tags.join(" ") },
  { key: "added", label: "Created", sort: "added", text: (r) => day(r.created_at) },
  { key: "modified", label: "Modified", sort: "modified", text: (r) => day(r.updated_at) },
  { key: "attempted", label: "Last attempt", sort: "reviewed", text: (r) => day(r.last_review) },
];
export const DEFAULT_COLUMNS: ColumnKey[] = ["question", "answer", "deck", "due", "interval", "retrievability", "added"];
export const DEFAULT_SORT: { sort: CardSort; desc: boolean } = { sort: "added", desc: true };

const KEY = "margin.questions";

interface Saved {
  columns: ColumnKey[];
  sort: CardSort;
  desc: boolean;
}

export function loadView(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Saved>;
    const columns = (s.columns ?? DEFAULT_COLUMNS).filter((k) => COLUMNS.some((c) => c.key === k));
    return { columns: columns.length ? columns : DEFAULT_COLUMNS, sort: s.sort ?? DEFAULT_SORT.sort, desc: s.desc ?? DEFAULT_SORT.desc };
  } catch {
    return { columns: DEFAULT_COLUMNS, ...DEFAULT_SORT };
  }
}

export function saveView(v: Saved): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* private mode: not remembered */
  }
}
