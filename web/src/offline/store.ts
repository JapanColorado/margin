// What the device keeps for offline practice (IndexedDB, see idb.ts):
//
//   batch    the questions kept for offline practice (one record, key "current"): Practice's
//            queue for the scope chosen when it was downloaded, each question with its encoded
//            answer, and which of them have been answered since (here, or online)
//   events   everything done without a connection, in the order it happened, each with an id
//            made here and its time: answers, ratings, own scores. Kept until a sync has applied
//            them (sync.ts), then deleted.
//
// An answer and its "answered" mark are written in one transaction, before anything of the
// answer is shown (api.ts), so a closed tab or a dead battery loses nothing and shows nothing early.
import type { OfflineBatch, OfflineBatchEntry, OfflineEvent } from "../api/types";
import { idbAll, idbDelete, idbGet, idbPut, idbTx } from "./idb";

export interface StoredBatch {
  key: "current";
  stored_at: string;
  batch: OfflineBatch;
  /** Entries answered on this device (entryKey). */
  answered: string[];
  /** Entries answered online since the batch was made (the page saw it happen): skipped offline. */
  online: string[];
}

/** An event waiting to be synced, with what the page keeps beside it (never sent). */
export interface QueuedEvent {
  id: string;
  /** The order they happened in, on this device. */
  seq: number;
  event: OfflineEvent;
  /** A written answer: a short excerpt of its question, for the sync's report. */
  label?: string;
}

export const entryKey = (e: OfflineBatchEntry): string => (e.kind === "item" ? `item:${e.item.item_id}` : `card:${e.card.id}`);

const CHANGED = "margin-offline-changed";
/** Tell the screens that show what the device holds to read it again. */
export const changed = () => window.dispatchEvent(new Event(CHANGED));
export function onChanged(fn: () => void): () => void {
  window.addEventListener(CHANGED, fn);
  return () => window.removeEventListener(CHANGED, fn);
}

let counter = 0;
/** An id for an event, unique on this device (and, with the random part, across devices). */
export function newEventId(): string {
  const rnd = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${(counter++).toString(36)}-${rnd}`;
}
/** The order events happened in on this device (offline/reading.ts records with it too). */
export const nextSeq = () => Date.now() * 1000 + (counter++ % 1000);

const isBatch = (b: StoredBatch | undefined): b is StoredBatch => !!b && Array.isArray(b.batch?.batch) && Array.isArray(b.answered);

export const getBatch = async (): Promise<StoredBatch | undefined> => {
  const b = await idbGet<StoredBatch>("batch", "current");
  return isBatch(b) ? { ...b, online: b.online ?? [] } : undefined;
};
export async function saveBatch(batch: OfflineBatch): Promise<StoredBatch> {
  const stored: StoredBatch = { key: "current", stored_at: new Date().toISOString(), batch, answered: [], online: [] };
  await idbPut("batch", stored);
  changed();
  return stored;
}
export async function removeBatch(): Promise<void> {
  await idbDelete("batch", "current");
  changed();
}

/** The questions of the batch not answered yet, here or online. */
export function leftIn(b: StoredBatch): OfflineBatchEntry[] {
  const done = new Set([...b.answered, ...b.online]);
  return b.batch.batch.filter((e) => !done.has(entryKey(e)));
}

export async function queued(): Promise<QueuedEvent[]> {
  const all = await idbAll<QueuedEvent>("events");
  return all.filter((q) => q && q.event && typeof q.seq === "number").sort((a, b) => a.seq - b.seq);
}

/**
 * Record an event: with `answered`, also mark that entry of the batch answered, in the same
 * transaction. Resolves once both are on the device.
 */
export async function record(event: OfflineEvent, opts: { answered?: string; label?: string } = {}): Promise<void> {
  const q: QueuedEvent = { id: event.id, seq: nextSeq(), event, ...(opts.label ? { label: opts.label } : {}) };
  await idbTx(["events", "batch"], "readwrite", (s) => {
    s.events.put(q);
    if (opts.answered) {
      const key = opts.answered;
      const req = s.batch.get("current");
      req.onsuccess = () => {
        const b = req.result as StoredBatch | undefined;
        if (isBatch(b) && !b.answered.includes(key)) s.batch.put({ ...b, answered: [...b.answered, key] });
      };
    }
  });
  changed();
}

/** Drop events a sync has applied (or refused for good). */
export async function dropEvents(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await idbTx(["events"], "readwrite", (s) => {
    for (const id of ids) s.events.delete(id);
  });
  changed();
}

/** A question of the batch was answered online: offline practice skips it. */
export async function markAnsweredOnline(key: string): Promise<void> {
  const b = await getBatch();
  if (!b || b.online.includes(key) || b.answered.includes(key) || !b.batch.batch.some((e) => entryKey(e) === key)) return;
  await idbPut("batch", { ...b, online: [...b.online, key] });
  changed();
}
