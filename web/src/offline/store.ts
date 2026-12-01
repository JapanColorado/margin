// What the device keeps for offline sessions (IndexedDB, see idb.ts):
//
//   bundles   the bundle downloaded for a book: the next sessions with their questions,
//             simulations and (encoded) answers
//   sessions  every session run from a bundle: its event log in the contract's OfflineEvent
//             form, written as each thing happens, plus what the page needs to resume it
//
// A finished session waits here until it is synced; then it is deleted.
import type { Block, BoundaryResult, MissionCaseResult, OfflineBundle, OfflineEvent, OfflineSessionLog, ReaderResult, Verdict } from "../api/types";
import { idbAll, idbDelete, idbGet, idbPut } from "./idb";

export interface StoredBundle {
  book_id: number;
  stored_at: string;
  bundle: OfflineBundle;
  /** How many of its sessions have been started on this device. */
  used: number;
}

/** A free-text answer the device could not grade: what it was, and the learner's own score. */
export interface FreeNote {
  kind: "answer" | "self_explain" | "mission_boundary";
  label: string;
  /** The learner's provisional score (0..1), once given. */
  self_score: number | null;
}

export interface OfflineSessionState {
  id: string; // `${book_id}:${started_at}`
  book_id: number;
  /** Which session of the bundle this is, and which bundle. */
  index: number;
  bundle_generated_at: string;
  provisional: boolean;
  status: "active" | "done";
  started_at: string;
  ended_at?: string;
  minutes: number;
  /**
   * The session's own material, copied out of the bundle when it started, so that refreshing
   * or removing the bundle does not pull a session in progress out from under the learner.
   */
  data: OfflineBundle["sessions"][number];
  calibration_levels: [number, number, number];
  /** The blocks with their progress (what the page walks). */
  blocks: Block[];
  /** The blocks exactly as the bundle had them (what the sync sends). */
  sent_blocks: Block[];
  events: OfflineEvent[];
  forecast: number | null;
  active_seconds: number;
  want_to_return?: number;
  // ---- kept for the page only; the server never sees these ----
  /** Predictions committed in this session, by scenario item id. */
  predicted: Record<string, { value: number; exact: number; verdict: Verdict; event: number }>;
  /** Mission progress, by mission id. */
  missions: Record<string, { cases: Record<string, MissionCaseResult>; boundary: BoundaryResult | null }>;
  /** Free-text answers by the index of their event. */
  free: Record<string, FreeNote>;
  /** Answers the device graded itself. */
  tally: { graded: number; correct: number };
  /** Answers to the questions of the sittings read, by item id (absent in sessions stored before the Reader). */
  reader?: Record<string, ReaderResult>;
}

export const getBundle = (bookId: number) => idbGet<StoredBundle>("bundles", bookId);
export const saveBundle = (b: StoredBundle) => idbPut("bundles", b);
export const removeBundle = (bookId: number) => idbDelete("bundles", bookId);

export const saveSession = (s: OfflineSessionState) => idbPut("sessions", s);
export const deleteSession = (id: string) => idbDelete("sessions", id);
export async function sessionsOf(bookId: number): Promise<OfflineSessionState[]> {
  const all = await idbAll<OfflineSessionState>("sessions");
  return all.filter((s) => s.book_id === bookId).sort((a, b) => a.started_at.localeCompare(b.started_at));
}

/** Start the next unused session of the bundle. Null when every stored session has been used. */
export async function startSession(stored: StoredBundle): Promise<OfflineSessionState | null> {
  const data = stored.bundle.sessions[stored.used];
  if (!data) return null;
  const started_at = new Date().toISOString();
  const state: OfflineSessionState = {
    id: `${stored.book_id}:${started_at}`,
    book_id: stored.book_id,
    index: stored.used,
    bundle_generated_at: stored.bundle.generated_at,
    provisional: data.provisional,
    status: "active",
    started_at,
    minutes: data.minutes,
    data: structuredClone(data),
    calibration_levels: stored.bundle.calibration_levels,
    blocks: structuredClone(data.blocks),
    sent_blocks: structuredClone(data.blocks),
    events: [],
    forecast: null,
    active_seconds: 0,
    predicted: {},
    missions: {},
    free: {},
    tally: { graded: 0, correct: 0 },
    reader: {},
  };
  await saveSession(state);
  await saveBundle({ ...stored, used: stored.used + 1 });
  return state;
}

/** The session in the form POST /offline-sync takes. */
export const toLog = (s: OfflineSessionState): OfflineSessionLog => ({
  started_at: s.started_at,
  ...(s.ended_at ? { ended_at: s.ended_at } : {}),
  minutes: s.minutes,
  blocks: s.sent_blocks,
  events: s.events,
  active_seconds: Math.round(s.active_seconds),
  ...(s.want_to_return ? { want_to_return: s.want_to_return } : {}),
});
