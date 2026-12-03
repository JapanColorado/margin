// Mock of offline practice (api/offline.py): the batch for a scope, both sides in Practice's order
// with their answers in `sealed` blobs (base64 of JSON, as on the server), and the sync, which
// applies each event once by its id: concept answers through the item-answer endpoint (written
// ones get their real grade then), cards at their own time with the rating the phone gave,
// ratings and own scores against the answer they change.
import { Api, OfflineBatch, OfflineEvent, OfflineEventResult, PracticeScope } from "./types";
import { CALIBRATION_LEVELS, items, iso, pace } from "./mock";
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

/** What each event id came to: a second sync of it changes nothing and gets the same answer. */
const applied = new Map<string, OfflineEventResult>();

const scopeOf = (s: PracticeScope): OfflineBatch["scope"] => ({ decks: s.decks ?? [], books: s.books ?? [], chapters: s.chapters ?? [], tags: s.tags ?? [], nodes: s.nodes ?? [] });

export function mockOffline(api: Api) {
  return {
    offlineBatch: async (scope: PracticeScope): Promise<OfflineBatch> => {
      const batch = practiceBatch(scope).map((e) => ({ ...e, sealed: seal(e.kind === "item" ? itemKey(e.item.item_id) : cardSide.key(e.card.id)) }));
      return structuredClone({ generated_at: iso(), scope: scopeOf(scope), calibration_levels: CALIBRATION_LEVELS, batch, media: [] });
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
            } else {
              const target = applied.get(ev.of);
              if (!target || !target.ok) throw new Error("The answer it changes was not synced.");
              if (ev.kind === "rate") {
                if (target.review_id === undefined) throw new Error("Only a card's rating can be changed.");
                const r = await api.rateCardReview(target.review_id, { rating: ev.rating, verdict: ev.verdict });
                res = { ...res, card_id: target.card_id, review_id: r.review_id, rating: r.rating, verdict: r.verdict };
              } else {
                if (target.attempt_id === undefined) throw new Error("Only a written answer can be scored.");
                const own = Math.min(1, Math.max(0, ev.score));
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
