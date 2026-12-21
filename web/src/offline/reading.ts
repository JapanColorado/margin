// The sections kept for offline reading (IndexedDB store "reading", one record per book; see
// api/offline_read.py for what the server hands over).
//
// Each kept section is the Reader's view of it when it was kept (held blocks `hidden`), with a
// `sealed` blob per stop not answered then: its key, and for a prediction the blocks it holds back
// and the figures the section offers once they are shown. What the learner does here is kept
// beside it: the answers given (by item id), whether it was opened and read. The page's view is
// derived from these (`viewOf`), so a reload shows exactly what was shown before it.
//
// A seal is decoded only for a stop whose answer is already on the device: an answer is written
// (with its event, in one transaction) before anything of its result is worked out. Seals are
// encoded, not encrypted: "nothing before an attempt" is this page's rule here, not the server's.
import type { BookNotes, Note, OfflineEvent, OfflineReading, OfflineReadingUnit, OfflineStopSeal, ReaderAnswerBody, ReaderQuestionStop, ReaderUnit, UnitMarks } from "../api/types";
import { gradeReaderAnswer } from "../reader/engine";
import { idbAll, idbDelete, idbGet, idbTx } from "./idb";
import { dropMedia, keepMedia } from "./media";
import { changed, getBatch, nextSeq, QueuedEvent } from "./store";

export interface KeptAnswer {
  body: ReaderAnswerBody;
  /** The negative id the page was given for it. */
  attempt_id: number;
}

export interface KeptUnit extends OfflineReadingUnit {
  /** Answers given on this device, by item id. */
  answers: Record<string, KeptAnswer>;
  /** Opened here (its `open` event is written). */
  opened: boolean;
  /** Finished here (Next). */
  read_at: string | null;
}

export interface KeptReading extends Omit<OfflineReading, "units"> {
  stored_at: string;
  units: KeptUnit[];
  /** Notes written on this device: their (negative) id → the id of the note_new event that wrote them. */
  offline_notes: Record<string, string>;
}

const isKept = (r: KeptReading | undefined): r is KeptReading => !!r && typeof r.book_id === "number" && Array.isArray(r.units);

export async function getKept(bookId: number): Promise<KeptReading | undefined> {
  const r = await idbGet<KeptReading>("reading", bookId);
  return isKept(r) ? r : undefined;
}

export async function allKept(): Promise<KeptReading[]> {
  return (await idbAll<KeptReading>("reading")).filter(isKept);
}

/** Keep these sections (replacing what was kept of the book). */
export async function saveKept(got: OfflineReading): Promise<KeptReading> {
  const kept: KeptReading = {
    ...got,
    stored_at: new Date().toISOString(),
    units: got.units.map((u) => ({ ...u, answers: {}, opened: false, read_at: null })),
    offline_notes: {},
  };
  await idbTx(["reading"], "readwrite", (s) => s.reading.put(kept));
  changed();
  return kept;
}

export async function removeKept(bookId: number): Promise<void> {
  await idbDelete("reading", bookId);
  changed();
}

/** The pictures every kept book needs (and the practice batch's): what removing one keep must not drop. */
export async function keptMedia(exceptBook?: number): Promise<string[]> {
  const [all, batch] = await Promise.all([allKept().catch(() => []), getBatch().catch(() => undefined)]);
  return [...all.filter((r) => r.book_id !== exceptBook).flatMap((r) => r.media), ...(batch?.batch.media ?? [])];
}

/** The kept section, and its book's record. */
export async function findUnit(unitId: number): Promise<{ reading: KeptReading; unit: KeptUnit } | undefined> {
  for (const reading of await allKept()) {
    const unit = reading.units.find((u) => u.view.id === unitId);
    if (unit) return { reading, unit };
  }
  return undefined;
}

/**
 * Change a book's kept record, and record an event (if any), in one transaction: both are on the
 * device when it resolves, or neither. `fn` changes the record in place (synchronously). Resolves
 * with the record as written; rejects when the book is no longer kept.
 */
export async function recordReading(bookId: number, event: OfflineEvent | null, fn: (r: KeptReading) => void, label?: string): Promise<KeptReading> {
  let out: KeptReading | undefined;
  await idbTx(["events", "reading"], "readwrite", (s) => {
    const req = s.reading.get(bookId);
    req.onsuccess = () => {
      const r = req.result as KeptReading | undefined;
      if (!isKept(r)) return; // nothing written: the caller hears it below
      fn(r);
      s.reading.put(r);
      out = r;
      if (event) s.events.put({ id: event.id, seq: nextSeq(), event, ...(label ? { label } : {}) } satisfies QueuedEvent);
    };
  });
  if (!out) throw new Error("This book is no longer kept on this device.");
  changed();
  return out;
}

export function unseal<T>(blob: string): T {
  const bin = atob(blob);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/**
 * The section as the page shows it now: as kept, with each stop answered here graded (its seal
 * decoded: its answer is on the device) and what it held back shown. Stops are answered in order
 * (the page stops at the first one not dealt with), so the last prediction answered says which
 * figures the section offers.
 */
export function viewOf(u: KeptUnit): ReaderUnit {
  const v: ReaderUnit = structuredClone(u.view);
  let figures: Pick<OfflineStopSeal, "figure_refs" | "figures_ahead"> | null = null;
  for (const s of v.stops) {
    if (s.kind === "ladder" || s.result !== null) continue;
    const a = u.answers[String(s.item.item_id)];
    const blob = u.sealed[String(s.item.item_id)];
    if (!a || !blob) continue;
    const seal = unseal<OfflineStopSeal>(blob);
    (s as ReaderQuestionStop).result = gradeReaderAnswer(s.item, seal.key, a.body, a.attempt_id);
    for (const b of seal.blocks) {
      const at = v.blocks.findIndex((x) => x.i === b.i);
      if (at >= 0) v.blocks[at] = b;
    }
    if (seal.figure_refs || seal.figures_ahead) figures = seal;
  }
  if (figures) {
    v.figure_refs = figures.figure_refs ?? v.figure_refs;
    v.figures_ahead = figures.figures_ahead ?? v.figures_ahead;
  }
  if (u.read_at) v.read_at = v.read_at ?? u.read_at;
  // Only kept sections can be opened from here.
  return v;
}

/** The section after this one, once it is read (the Reader's `readerDone`): within the chapter, or the next chapter's, as far as it is kept. */
export function afterDone(u: KeptUnit, v: ReaderUnit): ReaderUnit {
  const a = u.after;
  if (!a) return { ...v, next_unit_id: null, next_chapter: null };
  if (a.chapter_id === v.chapter_id) return { ...v, next_unit_id: a.unit_id, next_chapter: null };
  return { ...v, next_unit_id: null, next_chapter: { chapter_id: a.chapter_id, title: a.chapter_title, unit_id: a.unit_id } };
}

/** Where to go on reading a kept book: its first section not read yet. */
export function nextKept(r: KeptReading): KeptUnit | undefined {
  return r.units.find((u) => u.read_at === null && u.view.read_at === null);
}

/** Sections left to read in a kept book. */
export const leftToRead = (r: KeptReading): number => r.units.filter((u) => u.read_at === null && u.view.read_at === null).length;

/**
 * A kept section seen online since it was kept (opened, answered or finished there): the server's
 * view replaces the one kept, so it is not asked again here. Answers given here and not yet synced
 * stay, and still count on the page.
 */
export async function updateFromServer(view: ReaderUnit): Promise<void> {
  if (view.writing) return;
  await idbTx(["reading"], "readwrite", (s) => {
    const req = s.reading.get(view.book_id);
    req.onsuccess = () => {
      const r = req.result as KeptReading | undefined;
      if (!isKept(r)) return;
      const u = r.units.find((x) => x.view.id === view.id);
      if (!u) return;
      u.view = { ...view, writing: false, more_job_id: null, next_chapter: null };
      s.reading.put(r);
    };
  });
  changed();
}

/**
 * After a sync has applied what was read here: download the book's next sections again from where
 * the reading now is (as many as were asked for; only those already prepared: no job is started),
 * so what the server now knows (answers, notes' ids, stops written since) is what the device holds.
 * Left as it is when nothing could be kept.
 */
export async function refreshKept(bookId: number): Promise<void> {
  const old = await getKept(bookId);
  if (!old) return;
  const { serverApi } = await import("../api");
  const got = await serverApi.readerOfflineBatch(bookId, old.asked);
  if (got.kept === 0) return;
  await saveKept(got);
  await keepMedia(got.media.filter((m) => !old.media.includes(m)));
  await dropMedia(old.media, [...got.media, ...(await keptMedia(bookId))]);
}

// ---------- notes ----------

/** The highlights of a kept section. */
export const marksOf = (u: KeptUnit): UnitMarks => u.marks;

/** The book's notes as kept, with what was written, changed and deleted here. */
export const notesOf = (r: KeptReading): BookNotes => r.notes;

/** Put a note in (or take it out of) the record: the book's list and its section's highlights. */
export function placeNote(r: KeptReading, note: Note | null, id: number): void {
  const swap = (list: Note[]) => {
    const at = list.findIndex((n) => n.id === id);
    if (at >= 0) {
      if (note) list[at] = note;
      else list.splice(at, 1);
      return true;
    }
    return false;
  };
  if (!swap(r.notes.notes) && !swap(r.notes.unplaced) && note) r.notes.notes.push(note);
  for (const u of r.units) {
    const here = note !== null && note.unit_id === u.view.id;
    if (!swap(u.marks.notes) && here) u.marks.notes.push(note as Note);
    else if (!here) u.marks.notes = u.marks.notes.filter((n) => n.id !== id);
  }
}

/** Which kept book holds this note. */
export async function bookOfNote(id: number): Promise<KeptReading | undefined> {
  return (await allKept()).find((r) => [...r.notes.notes, ...r.notes.unplaced].some((n) => n.id === id));
}
