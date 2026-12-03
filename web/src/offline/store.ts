// What the device keeps for offline practice (IndexedDB, see idb.ts):
//
//   bundles   the batch downloaded for a book: practice questions in the order Practice would
//             serve them, each with its (encoded) answer
//   sessions  every run of offline practice: its answers in the contract's OfflineEvent form,
//             written as each is given, plus what the page needs to show and resume it
//
// A finished run waits here until it is synced; then it is deleted. Records left by earlier
// versions (a bundle of whole sessions, a session with blocks) are ignored.
import type { OfflineBundle, OfflineEvent, OfflineRunLog } from "../api/types";
import { idbAll, idbDelete, idbGet, idbPut } from "./idb";

export interface StoredBundle {
  book_id: number;
  stored_at: string;
  bundle: OfflineBundle;
}

/** A free-text answer the device could not grade: what it was, and the learner's own score. */
export interface FreeNote {
  label: string;
  /** The learner's provisional score (0..1), once given. */
  self_score: number | null;
}

export interface OfflineRun {
  id: string; // `${book_id}:${started_at}`
  book_id: number;
  status: "active" | "done";
  started_at: string;
  ended_at?: string;
  calibration_levels: [number, number, number];
  events: OfflineEvent[];
  // ---- kept for the page only; the server never sees these ----
  /** Items answered in this run (they are not served again). */
  answered: number[];
  /** Free-text answers by the index of their event. */
  free: Record<string, FreeNote>;
  /** Answers the device graded itself. */
  tally: { graded: number; correct: number };
}

const isBatch = (b: StoredBundle | undefined): b is StoredBundle => !!b && Array.isArray(b.bundle?.batch);
const isRun = (r: unknown): r is OfflineRun => !!r && Array.isArray((r as OfflineRun).answered);

export const getBundle = async (bookId: number): Promise<StoredBundle | undefined> => {
  const b = await idbGet<StoredBundle>("bundles", bookId);
  return isBatch(b) ? b : undefined;
};
export const saveBundle = (b: StoredBundle) => idbPut("bundles", b);
export const removeBundle = (bookId: number) => idbDelete("bundles", bookId);
export const allBundles = async (): Promise<StoredBundle[]> => (await idbAll<StoredBundle>("bundles")).filter(isBatch);

export const saveRun = (r: OfflineRun) => idbPut("sessions", r);
export const deleteRun = (id: string) => idbDelete("sessions", id);
export async function runsOf(bookId: number): Promise<OfflineRun[]> {
  const all = (await idbAll<unknown>("sessions")).filter(isRun);
  return all.filter((r) => r.book_id === bookId).sort((a, b) => a.started_at.localeCompare(b.started_at));
}

/** Questions of the batch not answered in any run kept on the device. */
export function leftIn(stored: StoredBundle, runs: OfflineRun[]): number {
  const done = new Set(runs.flatMap((r) => r.answered));
  return stored.bundle.batch.filter((e) => !done.has(e.item.item_id)).length;
}

/** Resume the run in progress, or start a new one. */
export async function openRun(stored: StoredBundle): Promise<OfflineRun> {
  const runs = await runsOf(stored.book_id);
  const active = runs.find((r) => r.status === "active");
  if (active) return active;
  const started_at = new Date().toISOString();
  // Questions answered in earlier runs (not yet synced) are not asked again.
  const answered = runs.flatMap((r) => r.answered);
  const run: OfflineRun = { id: `${stored.book_id}:${started_at}`, book_id: stored.book_id, status: "active", started_at, calibration_levels: stored.bundle.calibration_levels, events: [], answered, free: {}, tally: { graded: 0, correct: 0 } };
  await saveRun(run);
  return run;
}

/** The run in the form POST /offline-sync takes. */
export const toLog = (r: OfflineRun): OfflineRunLog => ({
  started_at: r.started_at,
  ...(r.ended_at ? { ended_at: r.ended_at } : {}),
  events: r.events,
});
