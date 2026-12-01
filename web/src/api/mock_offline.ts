// Mock of the offline bundle and its sync. The bundle carries the next sessions with their
// answers in `sealed` blobs (base64 of JSON, as on the server); the sync replays a session done
// on the device through the same endpoints a live session uses, so free-text answers get their
// real grade then.
import { Api, Block, ItemView, OfflineBundle, OfflineSyncEvent, OfflineSyncSession } from "./types";
import { CALIBRATION_LEVELS, MockScenario, graphs, iso, items, pace, scenarios } from "./mock";
import { adoptOffline, offlineSessions } from "./mock_learn";
import { offlineUnit } from "./mock_reader";
import { missions } from "./mock_stage3";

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

function scenarioAnswer(sc: MockScenario) {
  const defaults = Object.fromEntries(sc.scenario.params.map((p) => [p.name, p.default]));
  return {
    exact: (sc.exact as (p: Record<string, number>) => number)(defaults),
    answer: { kind: sc.scenario.answer?.kind ?? "number", unit: sc.scenario.answer?.unit ?? null, integer: false },
    naive: sc.misconception ? { value: sc.misconception.value(defaults), why_md: sc.misconception.md } : null,
    // The server still sends these two; the device shows neither (nothing model-written follows a prediction).
    explanation_md: "",
    worked_example_md: null,
    citations: sc.citations,
  };
}

const syncedAlready = new Set<string>();

export function mockOffline(api: Api) {
  return {
    offlineBundle: async (bookId: number, sessions = 2): Promise<OfflineBundle> => {
      const composed = offlineSessions(bookId, Math.max(1, Math.min(3, sessions)));
      const out: OfflineBundle["sessions"] = [];
      for (const s of composed) {
        const its: Record<string, { view: ItemView; sealed: string }> = {};
        const scs: OfflineBundle["sessions"][number]["scenarios"] = {};
        const mis: OfflineBundle["sessions"][number]["missions"] = {};
        const nodes: OfflineBundle["sessions"][number]["nodes"] = {};
        const units: OfflineBundle["sessions"][number]["units"] = {};
        const addScenario = (nodeId: number) => {
          const sc = scenarios[nodeId];
          if (sc) scs[String(nodeId)] = { view: sc.scenario, sealed: seal(scenarioAnswer(sc)) };
        };
        const addItem = (id: number) => (its[String(id)] = { view: items[id].view, sealed: seal(itemAnswer(id)) });
        for (const b of s.blocks as Block[]) {
          for (const it of b.items ?? []) addItem(it.item_id);
          if (b.type === "oral" && b.item_id !== undefined) addItem(b.item_id);
          if ((b.type === "concept" || b.type === "self_explain") && b.node_id !== undefined) {
            const g = Object.values(graphs).find((x) => x.nodes.some((n) => n.id === b.node_id));
            const n = g?.nodes.find((x) => x.id === b.node_id);
            if (n) nodes[String(n.id)] = { name: n.name, description: n.description, citations: g?.citations[n.id] ?? [] };
            addScenario(b.node_id);
          }
          if (b.type === "read" && b.unit_id !== undefined) {
            // The sitting, its key, and the simulations offered in it.
            const u = offlineUnit(b.unit_id);
            units[String(b.unit_id)] = { view: u.view, sealed: seal(u.key) };
            for (const nodeId of u.tries) addScenario(nodeId);
          }
          if (b.type === "mission" && b.mission_id !== undefined) {
            const m = missions[b.mission_id];
            const cases = Object.fromEntries(m.cases.map((c) => [String(c.item_id), { exact: c.exact, correct_tool_index: m.order.indexOf(c.correct_tool), solution_md: c.solution_md }]));
            mis[String(m.id)] = { view: await api.mission(m.id), sealed: seal({ cases, pair_type: m.pair_type, boundary_model_answer_md: m.boundary.model_answer_md, boundary_points: m.boundary.rubric.points.map((p) => p.point_md) }) };
          }
        }
        out.push({ minutes: s.minutes, provisional: s.provisional, blocks: s.blocks, items: its, scenarios: scs, missions: mis, nodes, units });
      }
      return structuredClone({ book_id: bookId, generated_at: iso(), calibration_levels: CALIBRATION_LEVELS, sessions: out });
    },

    offlineSync: async (bookId: number, logs: Parameters<Api["offlineSync"]>[1]) => {
      const results: OfflineSyncSession[] = [];
      pace.scale = 0; // a replay makes dozens of calls: none of them should wait on the fake latency
      try {
        for (const s of logs) {
          if (syncedAlready.has(s.started_at)) {
            results.push({ started_at: s.started_at, duplicate: true, events: [] });
            continue;
          }
          syncedAlready.add(s.started_at);
          const d = adoptOffline(bookId, s);
          const sid = d.session_id;
          const events: OfflineSyncEvent[] = [];
          for (const ev of s.events) {
            let res: OfflineSyncEvent = { type: ev.type, item_id: ev.item_id ?? null, ok: true };
            try {
              if (ev.type === "forecast") {
                if (typeof ev.score === "number") await api.dailyForecast(d.id, { score: ev.score });
              } else if (ev.type === "predict") {
                const r = await api.predict(ev.item_id as number, { session_id: sid, text: ev.text ?? "", confidence: ev.confidence ?? 2, params: ev.params ?? {}, latency_ms: ev.latency_ms ?? 0 });
                res.attempt_id = r.attempt_id;
              } else if (ev.type === "explain") {
                // stored with the prediction on the server; the fixtures keep no explanations
              } else if (ev.type === "answer") {
                const r = await api.answer(ev.item_id as number, { session_id: sid, text: ev.text, choice_index: ev.choice_index, graph: ev.graph, confidence: ev.confidence ?? 2, latency_ms: ev.latency_ms ?? 0, context: (ev.context as "review") ?? "practice", spoken: !!ev.spoken, ...(ev.unknown ? { unknown: true } : {}) });
                res = { ...res, attempt_id: r.attempt_id, correct: r.correct, score: r.score ?? null, points: r.points, feedback_md: r.feedback_md, pending: !!r.pending };
              } else if (ev.type === "read_answer") {
                const r = await api.readerAnswer(ev.item_id as number, { session_id: sid, text: ev.text, choice_index: ev.choice_index, graph: ev.graph, confidence: ev.confidence, latency_ms: ev.latency_ms ?? 0, ...(ev.unknown ? { unknown: true } : {}) });
                res = { ...res, attempt_id: r.result.attempt_id, correct: r.result.correct };
              } else if (ev.type === "self_explain") {
                const r = await api.selfExplain(ev.node_id as number, { session_id: sid, text: ev.text ?? "", seconds: ev.seconds ?? 0 });
                res = { ...res, attempt_id: r.attempt_id, score: r.score, points: r.points, feedback_md: r.feedback_md, pending: r.pending };
              } else if (ev.type === "mission_case") {
                const r = await api.missionCase(ev.mission_id as number, ev.item_id as number, { session_id: sid, tool_index: ev.tool_index ?? 0, text: ev.text ?? "", confidence: ev.confidence ?? 2, latency_ms: ev.latency_ms ?? 0 });
                res = { ...res, tool_correct: r.tool_correct, correct: r.correct };
              } else if (ev.type === "mission_boundary") {
                const r = await api.missionBoundary(ev.mission_id as number, { session_id: sid, text: ev.text ?? "" });
                res = { ...res, attempt_id: r.attempt_id, score: r.score, points: r.points, feedback_md: r.feedback_md, pending: r.pending };
              } else if (ev.type === "block_done" && ev.block !== undefined) {
                await api.blockDone(d.id, ev.block, { seconds: ev.seconds ?? 0, ...(ev.item_id !== undefined ? { item_id: ev.item_id } : {}) });
              } else {
                res = { type: ev.type, ok: false, error: "unknown event" };
              }
            } catch (e) {
              res = { type: ev.type, item_id: ev.item_id ?? null, ok: false, error: e instanceof Error ? e.message : String(e) };
            }
            events.push(res);
          }
          const ended = await api.endDaily(d.id, { active_seconds: s.active_seconds, ...(s.want_to_return ? { want_to_return: s.want_to_return as 1 | 2 | 3 | 4 | 5 } : {}) });
          results.push({ started_at: s.started_at, duplicate: false, daily_session_id: d.id, summary: ended.summary ?? undefined, events });
        }
      } finally {
        pace.scale = 1;
      }
      return structuredClone({ sessions: results });
    },
  } satisfies Partial<Api>;
}
