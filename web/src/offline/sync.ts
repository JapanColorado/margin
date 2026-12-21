// Sending what was done offline to the server (POST /api/practice/offline-sync), and the report of
// what came of it.
//
// Events go in the order they happened, in chunks; the server applies each id once, so sending a
// chunk again (a lost response, two tabs) changes nothing. An event the server answered for is
// deleted from the device, whether it was applied or refused for good (its question was deleted,
// say); one it never answered for stays for the next try. A sync runs when the page loads, when
// the connection comes back, when offline practice is left, and on "Sync now"; never while
// offline practice is on screen. One at a time per device (Web Locks, where the browser has them).
import { ApiError, OfflineEventResult, RewardEvent, serverApi } from "../api";
import { refreshKept } from "./reading";
import { changed, dropEvents, queued, QueuedEvent } from "./store";

const CHUNK = 400;

export interface SyncRow {
  /** The question, shortened. */
  label: string;
  /** The learner's own score, if one was given. */
  self: number | null;
  /** The grader's score, or null when it could not be reached (then `selfGraded` says whether the learner's stands). */
  score: number | null;
  met: number | null;
  points: number | null;
  selfGraded: boolean;
}
export interface SyncReport {
  at: string;
  /** Answers sent (not counting ratings and own scores), and those an earlier sync had applied. */
  answers: number;
  duplicates: number;
  /** Concept problems and cards graded, and how many of them right. */
  graded: number;
  right: number;
  xp: number;
  rows: SyncRow[];
  /** What could not be applied, ever: "question 12: This question no longer exists." */
  failed: string[];
}

let last: SyncReport | null = null;
/** The last sync's report, this page load. */
export const lastReport = () => last;

let running: Promise<SyncReport | null> | null = null;
let paused = 0;
/** Offline practice is on screen: no sync until it is left (its answers are still being given). */
export function pauseSync(): () => void {
  paused++;
  return () => {
    paused = Math.max(0, paused - 1);
  };
}

/** Send every event waiting on the device. Null when there was nothing to send. Rejects when the server could not be reached. */
export function syncNow(): Promise<SyncReport | null> {
  if (running) return running;
  const go = async () => {
    const locks = (navigator as Navigator & { locks?: { request: (name: string, fn: () => Promise<unknown>) => Promise<unknown> } }).locks;
    return (locks ? locks.request("margin-offline-sync", send) : send()) as Promise<SyncReport | null>;
  };
  running = go().finally(() => {
    running = null;
  });
  return running;
}

async function send(): Promise<SyncReport | null> {
  const waiting = await queued();
  if (!waiting.length) return null;
  const report: SyncReport = { at: new Date().toISOString(), answers: 0, duplicates: 0, graded: 0, right: 0, xp: 0, rows: [], failed: [] };
  const byId = new Map<string, QueuedEvent>(waiting.map((q) => [q.id, q]));
  const rows = new Map<string, SyncRow>(); // written answers to concept problems, by their event id
  const read = new Set<number>(); // books read or noted on here
  for (let i = 0; i < waiting.length; i += CHUNK) {
    const chunk = waiting.slice(i, i + CHUNK);
    const res = await serverApi.offlineSync(chunk.map((q) => q.event));
    const answered: string[] = [];
    for (const r of res.events) {
      answered.push(r.id);
      tally(report, r, byId.get(r.id), rows);
    }
    report.xp += res.rewards.reduce((n: number, e: RewardEvent) => n + (e.kind === "xp" ? e.xp : 0), 0);
    await dropEvents(answered);
    for (const r of res.events) {
      const ev = byId.get(r.id)?.event;
      if (r.ok && !r.duplicate && ev && READING.has(ev.kind)) read.add(r.book_id ?? (ev.kind === "note_new" ? ev.book_id : -1));
    }
  }
  report.rows = [...rows.values()];
  last = report;
  changed();
  // The books read here: their kept sections again, from where the reading now is.
  if (!(await queued()).length) for (const b of read) if (b > 0) await refreshKept(b).catch(() => undefined);
  return report;
}

const READING = new Set(["read", "open", "done", "note_new", "note_edit", "note_delete"]);

function tally(report: SyncReport, r: OfflineEventResult, q: QueuedEvent | undefined, rows: Map<string, SyncRow>) {
  const ev = q?.event;
  if (r.kind === "item" || r.kind === "card" || r.kind === "read") {
    report.answers++;
    if (r.duplicate) report.duplicates++;
  }
  if (!r.ok) {
    const what =
      ev?.kind === "item" || ev?.kind === "read"
        ? `question ${ev.item_id}`
        : ev?.kind === "card"
          ? `card ${ev.card_id}`
          : ev?.kind === "open" || ev?.kind === "done"
            ? `section ${ev.unit_id}`
            : ev?.kind.startsWith("note_")
              ? "a note"
              : "a change to an answer";
    report.failed.push(`${what}: ${r.error ?? "refused"}`);
    return;
  }
  if (r.duplicate) return;
  if (r.kind === "read") {
    if (typeof r.correct === "boolean") {
      report.graded++;
      if (r.correct) report.right++;
    }
  } else if (r.kind === "item") {
    if (typeof r.correct === "boolean") {
      report.graded++;
      if (r.correct) report.right++;
    }
    if (q?.label) rows.set(r.id, { label: q.label, self: null, score: r.pending ? null : (r.score ?? null), met: r.points && !r.pending ? r.points.filter((p) => p.met).length : null, points: r.points?.length ?? null, selfGraded: false });
  } else if (r.kind === "card" && r.verdict) {
    report.graded++;
    if (r.verdict !== "incorrect") report.right++;
  } else if (r.kind === "score" && ev?.kind === "score") {
    const row = rows.get(ev.of);
    if (row) {
      row.self = r.self_score ?? null;
      row.selfGraded = !!r.self_graded;
    }
  }
}

/** Sync when the page loads and whenever the connection comes back. Call once. */
export function startAutoSync(): void {
  const attempt = () => {
    if (paused || navigator.onLine === false) return;
    syncNow().catch((e) => {
      // Unreachable: the events wait for the next chance. Anything else is shown where the queue is.
      if (!(e instanceof ApiError && e.status === 0)) console.warn("offline sync:", e);
    });
  };
  window.addEventListener("online", attempt);
  attempt();
}
