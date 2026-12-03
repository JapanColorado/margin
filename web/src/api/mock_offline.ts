// Mock of the offline batch and its sync. The batch carries the next questions of Practice's
// queue with their answers in `sealed` blobs (base64 of JSON, as on the server); the sync replays
// each answer through the item-answer endpoint, so free-text answers get their real grade then.
import { Api, OfflineBundle, OfflineSyncEvent, OfflineSyncSession } from "./types";
import { CALIBRATION_LEVELS, items, iso, newId, pace, sessions } from "./mock";
import { practiceBatch } from "./mock_learn";

const seal = (obj: unknown): string => {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

function itemAnswer(id: number) {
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

const syncedAlready = new Set<string>();

export function mockOffline(api: Api) {
  return {
    offlineBundle: async (bookId: number, n = 20): Promise<OfflineBundle> => {
      const batch = practiceBatch(bookId, Math.max(1, Math.min(40, n))).map((e) => ({ ...e, sealed: seal(itemAnswer(e.item.item_id)) }));
      return structuredClone({ book_id: bookId, generated_at: iso(), calibration_levels: CALIBRATION_LEVELS, batch });
    },

    offlineSync: async (_bookId: number, runs: Parameters<Api["offlineSync"]>[1]) => {
      const results: OfflineSyncSession[] = [];
      pace.scale = 0; // a replay makes many calls: none of them should wait on the fake latency
      try {
        for (const run of runs) {
          if (syncedAlready.has(run.started_at)) {
            results.push({ started_at: run.started_at, duplicate: true, session_id: null, events: [] });
            continue;
          }
          syncedAlready.add(run.started_at);
          const sid = newId();
          sessions.add(sid);
          const events: OfflineSyncEvent[] = [];
          for (const ev of run.events) {
            let res: OfflineSyncEvent = { type: ev.type, item_id: ev.item_id, ok: true };
            try {
              if (ev.type !== "answer" || !items[ev.item_id]) throw new Error("unknown event");
              const r = await api.answer(ev.item_id, { session_id: sid, text: ev.text, choice_index: ev.choice_index, graph: ev.graph, confidence: ev.confidence ?? 2, latency_ms: ev.latency_ms ?? 0, context: ev.context ?? "practice", ...(ev.unknown ? { unknown: true } : {}) });
              res = { ...res, attempt_id: r.attempt_id, correct: r.correct, score: r.score ?? null, points: r.points, feedback_md: r.feedback_md, pending: !!r.pending };
            } catch (e) {
              res = { type: ev.type, item_id: ev.item_id, ok: false, error: e instanceof Error ? e.message : String(e) };
            }
            events.push(res);
          }
          results.push({ started_at: run.started_at, duplicate: false, session_id: sid, events });
        }
      } finally {
        pace.scale = 1;
      }
      return structuredClone({ sessions: results });
    },
  } satisfies Partial<Api>;
}
