// An Api for the Reader built from the sections kept on this device (offline/reading.ts). The
// Reader page runs against it exactly as against the server (pages/OfflineReader.tsx installs it
// with setApiOverride), so there is one Reader, not two.
//
// What it does in the server's place:
//   - serves a kept section as it reads now: as kept, with the answers given here graded and what
//     they unlocked shown; the first opening records an `open` event (the reading position)
//   - takes an answer to a stop: refuses what the server would refuse (no option, a number that
//     cannot be read, nothing marked) before recording anything; records the `read` event and the
//     answer in one transaction; only then decodes the stop's seal and grades it (reader/engine.ts)
//   - takes Next: records a `done` event with the active seconds, and goes on to the next kept
//     section, in this chapter or the next one
//   - serves the highlights and notes kept with the book, and records notes written, changed or
//     deleted here (the last write wins at the sync)
// Everything else (chats, read-aloud, More practice) answers that it needs the server.
import { Api, ApiError, Note, NoteCreate, ReaderAnswerBody, ReaderAnswerResponse, ReaderUnit, Settings } from "../api/types";
import { checkReaderAnswer, ReaderAnswerError } from "../reader/engine";
import { afterDone, allKept, bookOfNote, findUnit, KeptReading, KeptUnit, placeNote, recordReading, viewOf } from "./reading";
import { newEventId } from "./store";

const fail = (status: number, detail: string): never => {
  throw new ApiError(status, detail);
};
const stamp = () => new Date().toISOString();

async function unitOrFail(unitId: number): Promise<{ reading: KeptReading; unit: KeptUnit }> {
  return (await findUnit(unitId)) ?? fail(0, "This section is not kept on this device.");
}

async function stopOf(itemId: number): Promise<{ reading: KeptReading; unit: KeptUnit }> {
  for (const reading of await allKept()) {
    const unit = reading.units.find((u) => u.view.stops.some((s) => s.kind !== "ladder" && s.item.item_id === itemId));
    if (unit) return { reading, unit };
  }
  return fail(404, "This question is not in a section kept on this device.");
}

export function createOfflineReaderApi(): Partial<Api> {
  // Attempt ids handed to the page: negative, unique on the device for this page's life.
  let nextId = -Math.floor(Date.now() / 1000);

  const api: Partial<Api> = {
    readerUnit: async (unitId) => {
      const { reading, unit } = await unitOrFail(unitId);
      if (!unit.opened) {
        const r = await recordReading(reading.book_id, { id: newEventId(), ts: stamp(), kind: "open", unit_id: unitId }, (rec) => {
          const u = rec.units.find((x) => x.view.id === unitId);
          if (u) u.opened = true;
        });
        return viewOf(r.units.find((x) => x.view.id === unitId) as KeptUnit);
      }
      return viewOf(unit);
    },

    readerAnswer: async (itemId, body: ReaderAnswerBody): Promise<ReaderAnswerResponse> => {
      const { reading, unit } = await stopOf(itemId);
      const stop = unit.view.stops.find((s) => s.kind !== "ladder" && s.item.item_id === itemId);
      if (!stop || stop.kind === "ladder") return fail(404, "Not a reader question");
      const shown = viewOf(unit).stops.find((s) => s.kind !== "ladder" && s.item.item_id === itemId);
      if (shown && shown.kind !== "ladder" && shown.result !== null) {
        // Answered already (here, or online before it was kept): as it reads.
        return { result: shown.result, learner: null, unit: viewOf(unit) };
      }
      try {
        checkReaderAnswer(stop.item, body);
      } catch (e) {
        return fail(422, e instanceof ReaderAnswerError ? e.message : String(e));
      }
      const attemptId = nextId--;
      const clean: ReaderAnswerBody = body.unknown
        ? { unknown: true, latency_ms: body.latency_ms ?? 0 }
        : { ...body, confidence: body.confidence ?? 2, latency_ms: body.latency_ms ?? 0 };
      const event = { id: newEventId(), ts: stamp(), kind: "read" as const, item_id: itemId, ...clean };
      // The answer is on the device before anything of its result is worked out.
      const r = await recordReading(reading.book_id, event, (rec) => {
        const u = rec.units.find((x) => x.view.id === unit.view.id);
        if (u) u.answers[String(itemId)] = { body: clean, attempt_id: attemptId };
      });
      const v = viewOf(r.units.find((x) => x.view.id === unit.view.id) as KeptUnit);
      const after = v.stops.find((s) => s.kind !== "ladder" && s.item.item_id === itemId);
      if (!after || after.kind === "ladder" || after.result === null) return fail(500, "This question could not be graded on the device.");
      return { result: after.result, learner: null, unit: v };
    },

    readerDone: async (unitId, seconds) => {
      const { reading } = await unitOrFail(unitId);
      const when = stamp();
      const r = await recordReading(reading.book_id, { id: newEventId(), ts: when, kind: "done", unit_id: unitId, seconds: Math.max(0, Math.round(seconds)) }, (rec) => {
        const u = rec.units.find((x) => x.view.id === unitId);
        if (u) u.read_at ??= when;
      });
      const u = r.units.find((x) => x.view.id === unitId) as KeptUnit;
      return afterDone(u, viewOf(u));
    },

    unitMarks: async (unitId) => (await unitOrFail(unitId)).unit.marks,

    bookNotes: async (bookId) => {
      const r = (await allKept()).find((x) => x.book_id === bookId);
      return r ? r.notes : fail(0, "This book's notes are not kept on this device.");
    },

    createNote: async (body: NoteCreate & { start_block?: number | null; end_block?: number | null }): Promise<Note> => {
      const { reading, unit } = await unitOrFail(body.unit_id);
      const quote = body.quote.trim();
      if (quote.replace(/\s+/g, "").length < 3) fail(422, "Select a longer passage.");
      const id = nextId--;
      const when = stamp();
      const note: Note = {
        id, book_id: reading.book_id, body: body.body ?? "", quote, page: body.page ?? null, unit_id: unit.view.id,
        start_block: body.start_block ?? null, start_offset: null, end_block: body.end_block ?? body.start_block ?? null, end_offset: null,
        unit_title: unit.view.title, chapter_id: unit.view.chapter_id, chapter_title: unit.view.chapter_title, created_at: when, updated_at: when,
      }; // prettier-ignore
      const eventId = newEventId();
      await recordReading(
        reading.book_id,
        { id: eventId, ts: when, kind: "note_new", unit_id: unit.view.id, book_id: reading.book_id, quote, context_before: body.context_before ?? "", context_after: body.context_after ?? "", page: body.page ?? null, body: note.body },
        (rec) => {
          rec.offline_notes[String(id)] = eventId;
          placeNote(rec, note, id);
        },
      );
      return note;
    },

    patchNote: async (id, body) => {
      const reading = (await bookOfNote(id)) ?? fail(404, "This note is not kept on this device.");
      const of = reading.offline_notes[String(id)];
      const when = stamp();
      let out: Note | undefined;
      await recordReading(reading.book_id, { id: newEventId(), ts: when, kind: "note_edit", ...(of ? { of } : { note_id: id }), body: body.body }, (rec) => {
        const was = [...rec.notes.notes, ...rec.notes.unplaced].find((n) => n.id === id);
        if (!was) return;
        out = { ...was, body: body.body, updated_at: when };
        placeNote(rec, out, id);
      });
      return out ?? fail(404, "This note is not kept on this device.");
    },

    deleteNote: async (id) => {
      const reading = (await bookOfNote(id)) ?? fail(404, "This note is not kept on this device.");
      const of = reading.offline_notes[String(id)];
      await recordReading(reading.book_id, { id: newEventId(), ts: stamp(), kind: "note_delete", ...(of ? { of } : { note_id: id }) }, (rec) => placeNote(rec, null, id));
      return { deleted: true };
    },

    settings: async (): Promise<Settings> => {
      const levels = (await allKept())[0]?.calibration_levels ?? [0.4, 0.7, 0.95];
      return { timezone: "", push: false, reminder_at: "", calibration_levels: levels, target_retention: 0.9, prepare_auto: false };
    },
  };
  return api;
}

/** Is this section kept on the device? */
export async function isKeptUnit(unitId: number): Promise<boolean> {
  return !!(await findUnit(unitId).catch(() => undefined));
}

export type { ReaderUnit };
