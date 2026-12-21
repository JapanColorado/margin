// Mock of offline practice (api/offline.py): the batch for a scope, both sides in Practice's order
// with their answers in `sealed` blobs (base64 of JSON, as on the server), and the sync, which
// applies each event once by its id: concept answers through the item-answer endpoint (written
// ones get their real grade then), cards at their own time with the rating the phone gave,
// ratings and own scores against the answer they change.
import { Api, OfflineBatch, OfflineEvent, OfflineEventResult, OfflineRateEvent, OfflineReading, OfflineScoreEvent, PracticeScope } from "./types";
import { CALIBRATION_LEVELS, books, fail, items, iso, jobs, pace, startJob } from "./mock";
import { keptForOffline } from "./mock_reader";
import { cardSide } from "./mock_cards";
import { practiceBatch } from "./mock_learn";

const seal = (obj: unknown): string => {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

function itemKey(id: number) {
  const it = items[id];
  const out: Record<string, unknown> = { kind: it.view.kind, solution_md: it.solution_md, citations: it.citations };
  // Wrong answers the author foresaw, for the note on one (option: a display index).
  const mistakes = (it.mistakes ?? []).map((m) => ({ option: m.option ?? null, value: m.value ?? null, why_md: m.why_md }));
  if (it.view.kind === "numeric") Object.assign(out, { exact: it.exact ? it.exact({}) : null, integer: !!it.integer, mistakes });
  else if (it.view.kind === "choice") Object.assign(out, { correct_index: it.correctIndex ?? null, mistakes });
  else if (it.view.kind === "graph") out.graph = it.graphKey ?? null;
  else out.points = (it.rubric?.points ?? []).map((p) => p.point_md);
  return out;
}

/** Sections the mock has asked a prepare job to write (Keep for offline): it writes nothing new (6.3 stays plain text), so fewer come back. */
const live = (j: { status: string }) => j.status === "queued" || j.status === "running" || j.status === "paused";

/** What each event id came to: a second sync of it changes nothing and gets the same answer. */
const applied = new Map<string, OfflineEventResult>();

const scopeOf = (s: PracticeScope): OfflineBatch["scope"] => ({ decks: s.decks ?? [], books: s.books ?? [], chapters: s.chapters ?? [], tags: s.tags ?? [], nodes: s.nodes ?? [] });

export function mockOffline(api: Api) {
  return {
    offlineBatch: async (scope: PracticeScope): Promise<OfflineBatch> => {
      const batch = practiceBatch(scope).map((e) => ({ ...e, sealed: seal(e.kind === "item" ? itemKey(e.item.item_id) : cardSide.key(e.card.id)) }));
      return structuredClone({ generated_at: iso(), scope: scopeOf(scope), calibration_levels: CALIBRATION_LEVELS, batch, media: [] });
    },

    prepareOffline: async (bookId: number, n: number) => {
      if (!books.some((b) => b.id === bookId)) fail(404, "book not found");
      if (n < 1 || n > 40) fail(422, "Keep between 1 and 40 sections.");
      const running = jobs.find((j) => j.kind === "prepare" && j.book_id === bookId && live(j));
      if (running) return { job_id: running.id };
      return { job_id: startJob("prepare", bookId, { durationMs: 1500, stages: ["the next sections' reading"] }).id };
    },

    readerOfflineBatch: async (bookId: number, n: number): Promise<OfflineReading> => {
      const b = books.find((x) => x.id === bookId) ?? fail(404, "book not found");
      const kept = keptForOffline(bookId, n);
      const notes = await api.bookNotes(bookId);
      const units = [];
      for (let i = 0; i < kept.length; i++) {
        const next = kept[i + 1]?.view;
        units.push({
          view: kept[i].view,
          sealed: Object.fromEntries(Object.entries(kept[i].seals).map(([k, v]) => [k, seal(v)])),
          after: next ? { unit_id: next.id, chapter_id: next.chapter_id, chapter_title: next.chapter_title } : null,
          marks: await api.unitMarks(kept[i].view.id),
        });
      }
      return structuredClone({ book_id: bookId, book_title: b.title, generated_at: iso(), asked: n, kept: units.length, units, notes, media: [], calibration_levels: CALIBRATION_LEVELS });
    },

    offlineSync: async (events: OfflineEvent[]) => {
      const out: OfflineEventResult[] = [];
      const before = (await api.rewards()).last_event_id;
      const ratedLater = new Set(events.flatMap((e) => (e.kind === "rate" ? [e.of] : [])));
      pace.scale = 0; // a replay makes many calls: none of them should wait on the fake latency
      try {
        for (const ev of events) {
          const done = applied.get(ev.id);
          if (done) {
            out.push({ ...done, duplicate: true });
            continue;
          }
          let res: OfflineEventResult = { id: ev.id, kind: ev.kind, ok: true, duplicate: false };
          try {
            if (ev.kind === "item") {
              if (!items[ev.item_id]) throw new Error("This question no longer exists.");
              const r = await api.answer(ev.item_id, { text: ev.text, choice_index: ev.choice_index, graph: ev.graph, confidence: ev.confidence ?? 2, latency_ms: ev.latency_ms ?? 0, context: ev.context ?? "practice", ...(ev.unknown ? { unknown: true } : {}) });
              res = { ...res, item_id: ev.item_id, attempt_id: r.attempt_id, correct: r.correct, score: r.score ?? null, points: r.points, feedback_md: r.feedback_md, pending: !!r.pending };
            } else if (ev.kind === "card") {
              res = { ...res, ...cardSide.offline(ev.card_id, { ...ev, at: Date.parse(ev.ts), response: ev.response as Record<string, unknown> | null }, ratedLater.has(ev.id)) };
            } else if (ev.kind === "read") {
              const { id: _i, ts: _t, kind: _k, item_id, ...body } = ev;
              const r = await api.readerAnswer(item_id, body);
              res = { ...res, item_id, attempt_id: r.result.attempt_id, correct: r.result.correct, book_id: r.unit.book_id };
            } else if (ev.kind === "open") {
              const u = await api.readerUnit(ev.unit_id);
              res = { ...res, unit_id: ev.unit_id, book_id: u.book_id };
            } else if (ev.kind === "done") {
              const u = await api.readerDone(ev.unit_id, ev.seconds);
              res = { ...res, unit_id: ev.unit_id, book_id: u.book_id };
            } else if (ev.kind === "note_new") {
              const n = await api.createNote({ unit_id: ev.unit_id, quote: ev.quote, context_before: ev.context_before, context_after: ev.context_after, page: ev.page, body: ev.body });
              res = { ...res, note_id: n.id };
            } else if (ev.kind === "note_edit" || ev.kind === "note_delete") {
              const noteId = ev.note_id ?? (ev.of ? applied.get(ev.of)?.note_id : undefined);
              if (noteId === undefined) throw new Error("The note it changes was not synced.");
              if (ev.kind === "note_edit") await api.patchNote(noteId, { body: ev.body ?? "" });
              else await api.deleteNote(noteId).catch(() => undefined); // already gone: done
              res = { ...res, note_id: noteId };
            } else {
              const change = ev as OfflineRateEvent | OfflineScoreEvent;
              const target = applied.get(change.of);
              if (!target || !target.ok) throw new Error("The answer it changes was not synced.");
              if (change.kind === "rate") {
                if (target.review_id === undefined) throw new Error("Only a card's rating can be changed.");
                const r = await api.rateCardReview(target.review_id, { rating: change.rating, verdict: change.verdict });
                res = { ...res, card_id: target.card_id, review_id: r.review_id, rating: r.rating, verdict: r.verdict };
              } else {
                if (target.attempt_id === undefined) throw new Error("Only a written answer can be scored.");
                const own = Math.min(1, Math.max(0, (change as OfflineScoreEvent).score));
                if (target.pending) {
                  await api.spotCheck(target.attempt_id, { agree: false, score: own });
                  res = { ...res, attempt_id: target.attempt_id, self_score: own, score: own, self_graded: true };
                } else res = { ...res, attempt_id: target.attempt_id, self_score: own, score: target.score ?? null, self_graded: false };
              }
            }
          } catch (e) {
            res = { id: ev.id, kind: ev.kind, ok: false, duplicate: false, error: e instanceof Error ? e.message : String(e) };
          }
          applied.set(ev.id, res);
          out.push(res);
        }
      } finally {
        pace.scale = 1;
      }
      const rewards = (await api.rewards(before)).events;
      return structuredClone({ events: out, rewards });
    },
  } satisfies Partial<Api>;
}
