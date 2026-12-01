// An Api built from an offline bundle. The session page and its blocks run against it exactly
// as they run against the server (index.ts routes `api.x()` here while an offline session is
// on screen), so there is one set of session components, not two.
//
// What it does in the server's place:
//   - serves items, scenarios, missions and node descriptions from the bundle
//   - grades numeric and choice answers, and predictions, by the server's rules (lib/grading.ts)
//   - cannot grade free text: it answers `pending`, with the model answer and the rubric
//     points, and the learner's own score is kept as provisional until the sync
//   - reads a "read" block's sitting from the bundle, and grades and reveals its questions by
//     the server's rules (reader/engine.ts)
//   - records every event in the contract's OfflineEvent form, written to IndexedDB before
//     the call answers, so a closed tab loses nothing
//
// The bundle's `sealed` blobs hold the answers (encoded, not encrypted). A blob is decoded only
// after the attempt it belongs to has been committed to the log; nothing here reads one earlier.
import {
  Api,
  ApiError,
  AnswerResult,
  Block,
  GraphReveal,
  BoundaryResult,
  Citation,
  DailySession,
  Instruction,
  ItemView,
  Mission,
  MissionCaseResult,
  NodeDetail,
  OfflineBundle,
  OfflineEvent,
  PredictResult,
  ReaderAnswerResponse,
  ReaderUnit,
  ReaderUnitKey,
  RubricMark,
  SelfExplainContext,
  Settings,
} from "../api/types";
import { graphCorrect, graphMarked, isCorrect, NumberParseError, parseAnswer, predictionVerdict } from "../lib/grading";
import { askable, fullFromBundle, gradeReaderAnswer, resultsOfView, viewOf } from "../reader/engine";
import { defaultsOf, fillParams, sameParams } from "../lib/params";
import { FreeNote, OfflineSessionState } from "./store";

/** The id the offline session goes by on the session page (no server id exists for it). */
export const OFFLINE_DAILY_ID = -1;

type SessionData = OfflineBundle["sessions"][number];

// ---- the sealed blobs ----
interface ItemKey {
  kind: string;
  solution_md: string;
  citations: Citation[];
  exact?: number | null;
  integer?: boolean;
  correct_index?: number | null;
  points?: string[];
  /** Graph items: the right marks, and the figure to show afterwards. */
  graph?: GraphReveal;
  /** Numeric and choice items: wrong answers the author foresaw (option: a display index). */
  mistakes?: { option: number | null; value: number | null; why_md: string }[];
}
interface ScenarioKey {
  exact: number;
  answer: { kind?: "probability" | "number"; unit?: string | null; integer?: boolean };
  naive: { value: number; why_md: string | null } | null;
  // explanation_md and worked_example_md travel too; nothing model-written is shown after a prediction.
  citations: Citation[];
}
interface MissionKey {
  cases: Record<string, { exact: number; correct_tool_index: number; solution_md: string }>;
  pair_type: Mission["pair_type"];
  boundary_model_answer_md: string;
  boundary_points: string[];
}

/** base64(JSON), UTF-8. Call it only once the attempt it answers is in the log. */
function unseal<T>(blob: string): T {
  const bin = atob(blob);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

const fail = (status: number, detail: string): never => {
  throw new ApiError(status, detail);
};
const open = (points: string[]): RubricMark[] => points.map((point_md) => ({ point_md, met: null, note: "" }));
const excerpt = (md: string) => {
  const flat = md.replace(/\s+/g, " ").trim();
  return flat.length > 90 ? `${flat.slice(0, 89)}…` : flat;
};

export function createOfflineApi(state: OfflineSessionState, persist: () => Promise<void>): Partial<Api> {
  const data: SessionData = state.data;
  const stamp = () => new Date().toISOString();

  /** Write an event to the log, and the log to the device, before anything is revealed. */
  async function commit(ev: Omit<OfflineEvent, "ts">, free?: FreeNote): Promise<number> {
    state.events.push({ ts: stamp(), ...ev });
    const index = state.events.length - 1;
    if (free) state.free[String(index)] = free;
    await persist();
    return index;
  }
  const attemptOf = (eventIndex: number) => -(eventIndex + 1);
  const eventOf = (attemptId: number) => -attemptId - 1;

  const view = (): DailySession => ({
    id: OFFLINE_DAILY_ID,
    book_id: state.book_id,
    session_id: OFFLINE_DAILY_ID,
    day: state.started_at.slice(0, 10),
    status: state.status,
    minutes: state.minutes,
    light: false,
    blocks: structuredClone(state.blocks),
    forecast: state.forecast,
    actual: null,
    n_graded: null,
    summary: null,
    started_at: state.started_at,
    ended_at: state.ended_at ?? null,
  });

  const number = (text: string | undefined, kind: "probability" | "number" | null | undefined): number => {
    try {
      return parseAnswer(text ?? "", kind);
    } catch (e) {
      return fail(422, e instanceof NumberParseError ? e.message : String(e));
    }
  };

  const scenarioByItem = (itemId: number) => Object.values(data.scenarios).find((s) => s.view.item_id === itemId) ?? fail(404, "This scenario is not in the offline bundle.");
  const scenarioByNode = (nodeId: number) => data.scenarios[String(nodeId)] ?? fail(404, "No scenario for this concept in the offline bundle.");

  /**
   * May the scenario's answer be shown for a self-explanation? Yes if it was predicted in this
   * session; and yes if this session has no concept block for the node before the
   * self-explanation, because then the server put the block there on the strength of a
   * prediction made earlier, online.
   */
  function explainable(nodeId: number): boolean {
    const sc = scenarioByNode(nodeId);
    if (state.predicted[String(sc.view.item_id)]) return true;
    const at = state.blocks.findIndex((b) => b.type === "self_explain" && b.node_id === nodeId);
    return !state.blocks.some((b, i) => ((b.type === "concept" && b.node_id === nodeId && !b.reading) || (b.type === "read" && b.node_ids?.includes(nodeId))) && (at === -1 || i < at));
  }

  const missionData = (id: number) => data.missions[String(id)] ?? fail(404, "This mission is not in the offline bundle.");
  function missionView(id: number): Mission {
    const m = missionData(id);
    const mine = state.missions[String(id)] ?? { cases: {}, boundary: null };
    const cases = m.view.cases.map((c) => ({ ...c, result: mine.cases[String(c.item_id)] ?? null }));
    const both = cases.every((c) => c.result !== null);
    // What kind of pair it was is told once both situations are answered, as on the server.
    const key = both ? unseal<MissionKey>(m.sealed) : null;
    const block = state.blocks.find((b) => b.type === "mission" && b.mission_id === id);
    return { ...m.view, cases, boundary: { question_md: m.view.boundary.question_md, result: mine.boundary }, pair_type: key ? key.pair_type : null, node_id: both ? (block?.node_id ?? null) : null, done: both && mine.boundary !== null };
  }

  /** The note on a wrong answer, only for a mistake the author foresaw (the server's rule). */
  function noteOf(v: ItemView, key: ItemKey, correct: boolean, value: number | null, choice: number | undefined): string | null {
    if (correct) return null;
    for (const m of key.mistakes ?? []) {
      if (v.kind === "choice" && choice !== undefined && m.option === choice) return m.why_md;
      if (v.kind === "numeric" && value !== null && m.value !== null && isCorrect(value, m.value, !!key.integer)) return m.why_md;
    }
    return null;
  }

  const unitData = (id: number) => data.units?.[String(id)] ?? fail(404, "This section of the book is not in the offline bundle.");
  /**
   * The sitting as it reads now. Until one of its questions has been answered on this device,
   * the bundle's view stands as it is; after that, the key is read to show what the answers
   * opened (a held-back passage, a step's working, the next step's question), and nothing more.
   */
  function unitNow(unitId: number): ReaderUnit {
    const u = unitData(unitId);
    const mine = state.reader ?? {};
    const tryDone = (itemId: number) => !!state.predicted[String(itemId)];
    // The first answer in a sitting is always to a question its bundled view already shows.
    const answeredHere = Object.keys(mine).some((id) => askable(u.view, Number(id)));
    if (!answeredHere) return { ...structuredClone(u.view), stops: u.view.stops.map((s) => (s.kind === "try" ? { ...s, done: s.done || tryDone(s.item_id) } : s)) };
    const key = unseal<ReaderUnitKey>(u.sealed);
    const results = resultsOfView(u.view);
    for (const [id, r] of Object.entries(mine)) if (id in key.answers) results.set(Number(id), r);
    return viewOf(fullFromBundle(u.view, key), results, (itemId) => tryDone(itemId) || u.view.stops.some((s) => s.kind === "try" && s.item_id === itemId && s.done));
  }
  /** A question of the sitting that may be answered now (a stop's, or the step being asked). */
  function questionIn(view: ReaderUnit, itemId: number): ItemView | null {
    for (const s of view.stops) {
      if ((s.kind === "recall" || s.kind === "predict") && s.item.item_id === itemId) return s.result ? null : s.item;
      if (s.kind === "ladder") for (const r of s.rungs) for (const st of r.steps) if (st.state === "ask" && st.item?.item_id === itemId) return st.item;
    }
    return null;
  }

  const api: Partial<Api> = {
    // ---------- the session itself ----------
    dailySession: async () => view(),
    dailyForecast: async (_id, body) => {
      const score = Math.min(1, Math.max(0, body.score));
      state.forecast = score;
      for (const b of state.blocks) if (b.type === "forecast") b.done = true;
      await commit({ type: "forecast", score });
      return view();
    },
    blockDone: async (_id, index, body) => {
      const b: Block = state.blocks[index] ?? fail(404, "No such block");
      if (body.item_id !== undefined && b.items) {
        const it = b.items.find((x) => x.item_id === body.item_id) ?? fail(404, "That item is not in this block.");
        it.done = true;
        b.done = b.items.every((x) => x.done);
      } else {
        b.done = true;
        for (const it of b.items ?? []) it.done = true;
      }
      await commit({ type: "block_done", block: index, seconds: Math.max(0, body.seconds), ...(body.item_id !== undefined ? { item_id: body.item_id } : {}) });
      return view();
    },
    endDaily: async (_id, body) => {
      state.status = "done";
      state.ended_at = stamp();
      state.active_seconds = Math.max(0, body.active_seconds);
      if (body.want_to_return) state.want_to_return = body.want_to_return;
      await persist();
      return view();
    },

    // ---------- items ----------
    item: async (itemId) => (data.items[String(itemId)] ?? fail(404, "This question is not in the offline bundle.")).view,
    answer: async (itemId, body): Promise<AnswerResult> => {
      const entry = data.items[String(itemId)] ?? fail(404, "This question is not in the offline bundle.");
      const v = entry.view;
      // What can be refused is refused before anything is logged: an unreadable number is not an attempt.
      // "I have no idea" is an answer too: counted wrong, nothing to grade, no note.
      const unknown = !!body.unknown;
      const value = v.kind === "numeric" && !unknown ? number(body.text, v.answer?.kind) : null;
      if (!unknown && v.kind === "choice" && body.choice_index === undefined) fail(422, "Choose an option.");
      if (!unknown && v.kind === "free" && !(body.text ?? "").trim()) fail(422, "Write an answer first.");
      if (!unknown && v.kind === "graph" && !(v.graph && graphMarked(v.graph, body.graph))) fail(422, "Mark your answer on the graph.");
      const index = await commit(
        {
          type: "answer",
          item_id: itemId,
          ...(body.text !== undefined ? { text: body.text } : {}),
          ...(body.choice_index !== undefined ? { choice_index: body.choice_index } : {}),
          ...(body.graph !== undefined ? { graph: body.graph } : {}),
          ...(body.confidence !== undefined ? { confidence: body.confidence } : {}),
          latency_ms: body.latency_ms,
          context: body.context ?? "practice",
          ...(v.kind === "free" ? { spoken: !!body.spoken } : {}),
          ...(unknown ? { unknown: true } : {}),
        },
        v.kind === "free" && !unknown ? { kind: "answer", label: excerpt(v.question_md), self_score: null } : undefined,
      );
      const key = unseal<ItemKey>(entry.sealed); // the attempt is committed: the answer may be read
      const base = { attempt_id: attemptOf(index), solution_md: key.solution_md, citations: key.citations ?? [], learner: null };
      if (v.kind === "free") {
        if (unknown) {
          state.tally.graded++;
          await persist();
          return { ...base, correct: false, value: null, exact: null, correct_index: null, score: 0, points: (key.points ?? []).map((point_md) => ({ point_md, met: false, note: "" })), wrong_claims: [], feedback_md: "", pending: false };
        }
        return { ...base, correct: null, value: null, exact: null, correct_index: null, score: null, points: open(key.points ?? []), wrong_claims: [], feedback_md: "", pending: true };
      }
      const correct =
        unknown
          ? false
          : v.kind === "choice"
          ? body.choice_index === key.correct_index
          : v.kind === "graph"
            ? !!key.graph && !!v.graph && !!v.figure && graphCorrect(v.graph, v.figure, key.graph.correct, body.graph)
            : isCorrect(value as number, key.exact as number, !!key.integer);
      state.tally.graded++;
      if (correct) state.tally.correct++;
      await persist();
      return {
        ...base,
        correct,
        value,
        exact: v.kind === "numeric" ? (key.exact ?? null) : null,
        correct_index: v.kind === "choice" ? (key.correct_index ?? null) : null,
        ...(v.kind === "graph" ? { graph: key.graph ?? null } : {}),
        note_md: unknown ? null : noteOf(v, key, correct, value, body.choice_index),
      };
    },

    // ---------- reading the book ----------
    readerUnit: async (unitId) => unitNow(unitId),
    readerAnswer: async (itemId, body): Promise<ReaderAnswerResponse> => {
      const found = Object.keys(data.units ?? {})
        .map(Number)
        .map((id) => ({ id, view: unitNow(id) }))
        .find((u) => askable(u.view, itemId)) ?? fail(404, "This question is not in the offline bundle.");
      const item = questionIn(found.view, itemId) ?? fail(409, "Answer the step before this one first.");
      // What can be refused is refused before anything is logged.
      if (!body.unknown) {
        if (item.kind === "numeric") number(body.text, item.answer?.kind);
        if (item.kind === "choice" && body.choice_index === undefined) fail(422, "Choose an option.");
        if (item.kind === "graph" && !(item.graph && graphMarked(item.graph, body.graph))) fail(422, "Mark your answer on the graph.");
      }
      const index = await commit({
        type: "read_answer",
        item_id: itemId,
        ...(body.unknown ? { unknown: true } : {}),
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.choice_index !== undefined ? { choice_index: body.choice_index } : {}),
        ...(body.graph !== undefined ? { graph: body.graph } : {}),
        ...(body.confidence !== undefined ? { confidence: body.confidence } : {}),
        latency_ms: body.latency_ms ?? 0,
      });
      const key = unseal<ReaderUnitKey>(unitData(found.id).sealed); // the answer is committed
      const ansKey = key.answers[String(itemId)] ?? fail(404, "This question has no key in the offline bundle.");
      const result = gradeReaderAnswer(item, ansKey, body, attemptOf(index));
      (state.reader ??= {})[String(itemId)] = result;
      state.tally.graded++;
      if (result.correct) state.tally.correct++;
      await persist();
      return { result, learner: null, unit: unitNow(found.id) };
    },
    /** The learner's own score for a free-text answer: provisional, kept on the device. */
    spotCheck: async (attemptId, body) => {
      const note = state.free[String(eventOf(attemptId))] ?? fail(400, "Only free-text answers can be scored.");
      if (body.score === undefined) fail(422, "Give your own score.");
      note.self_score = Math.min(1, Math.max(0, body.score as number));
      await persist();
      return { ok: true as const, score: note.self_score, learner: null };
    },
    reportItem: async () => fail(0, "Reporting an item needs the server. Note it down and report it once you are back online."),

    // ---------- a new concept ----------
    scenario: async (nodeId) => scenarioByNode(nodeId).view,
    node: async (id): Promise<NodeDetail> => {
      const n = data.nodes[String(id)] ?? fail(404, "This concept is not in the offline bundle.");
      const block = state.blocks.find((b) => b.node_id === id);
      return { node: { id, chapter_id: block?.chapter_id ?? 0, chapter_number: null, name: n.name, kind: "concept", description: n.description, p_mastery: null, state: "unknown", n_items: 0, studied_at: null, learner: null }, citations: n.citations ?? [], edges_in: [], edges_out: [] };
    },
    predict: async (itemId, body): Promise<PredictResult> => {
      const sc = scenarioByItem(itemId);
      const value = number(body.text, sc.view.answer?.kind);
      // The bundle knows the exact value at the starting slider values only.
      if (!sameParams(body.params, defaultsOf(sc.view.params))) fail(422, "Offline, a prediction can only be checked at the starting values of the sliders.");
      const index = await commit({ type: "predict", item_id: itemId, ...(sc.view.node_id !== null ? { node_id: sc.view.node_id } : {}), text: body.text, confidence: body.confidence, latency_ms: body.latency_ms, params: body.params });
      const key = unseal<ScenarioKey>(sc.sealed); // the prediction is committed
      const verdict = predictionVerdict(value, key.exact, sc.view.tolerance, sc.view.answer?.kind);
      state.predicted[String(itemId)] = { value, exact: key.exact, verdict, event: index };
      await persist();
      return { attempt_id: attemptOf(index), value, exact: key.exact, verdict, abs_error: Math.abs(value - key.exact), confident_miss: verdict === "miss" && body.confidence === 3, learner: null };
    },
    exact: async (itemId, body) => {
      const sc = scenarioByItem(itemId);
      const p = state.predicted[String(itemId)] ?? fail(403, "Make a prediction before exploring.");
      if (sameParams(body.params, defaultsOf(sc.view.params))) return { exact: p.exact };
      return fail(0, "The exact value at other slider settings needs the server.");
    },
    explain: async (attemptId, body) => {
      const ev = state.events[eventOf(attemptId)];
      if (!ev || ev.type !== "predict") fail(404, "Attempt not found");
      await commit({ type: "explain", item_id: ev.item_id, text: body.text, seconds: body.seconds });
      return { ok: true as const };
    },
    instruction: async (itemId): Promise<Instruction> => {
      const sc = scenarioByItem(itemId);
      const p = state.predicted[String(itemId)] ?? fail(403, "Instruction unlocks after you commit a prediction.");
      const key = unseal<ScenarioKey>(sc.sealed);
      const tol = sc.view.tolerance;
      const tempted = !!key.naive && p.verdict !== "hit" && Math.abs(p.value - key.naive.value) <= Math.max(tol.abs, tol.rel * Math.abs(key.naive.value), 1e-9);
      // How much of the worked example to show depends on the recent solve rate, which only
      // the server knows: offline it is simply shown.
      // As online: no model-written explanation, only the note on the tempting answer and the book's passage.
      return { explanation_md: "", worked_example_md: null, misconception_md: tempted ? (key.naive?.why_md ?? null) : null, citations: key.citations ?? [], scaffold: "none" };
    },

    // ---------- self-explanation ----------
    selfExplainContext: async (nodeId): Promise<SelfExplainContext> => {
      const sc = scenarioByNode(nodeId);
      if (!explainable(nodeId)) fail(403, "Predict first: this explanation comes after the scenario.");
      const key = unseal<ScenarioKey>(sc.sealed);
      const defaults = defaultsOf(sc.view.params);
      return {
        item_id: sc.view.item_id,
        title: sc.view.title,
        setup_md: fillParams(sc.view.setup_md, defaults),
        question_md: fillParams(sc.view.question_md, defaults),
        exact: key.exact,
        unit: key.answer?.unit ?? sc.view.answer?.unit ?? null,
        your_prediction: state.predicted[String(sc.view.item_id)]?.value ?? null,
        tempting: key.naive ? { value: key.naive.value, why_md: key.naive.why_md ?? "" } : null,
      };
    },
    selfExplain: async (nodeId, body) => {
      const sc = scenarioByNode(nodeId);
      if (!explainable(nodeId)) fail(403, "Predict first: this explanation comes after the scenario.");
      const index = await commit({ type: "self_explain", node_id: nodeId, text: body.text, seconds: body.seconds }, { kind: "self_explain", label: `Explain it yourself: ${sc.view.title ?? excerpt(sc.view.question_md)}`, self_score: null });
      const key = unseal<ScenarioKey>(sc.sealed);
      const node = data.nodes[String(nodeId)];
      // The same two key points the server grades against.
      const points = [...(key.naive?.why_md ? [`Identifies the mistaken reasoning and what it overlooks: ${key.naive.why_md}`] : []), ...(node ? [`States the idea correctly: ${node.description}`] : [])];
      return { attempt_id: attemptOf(index), pending: true, score: null, points: open(points), wrong_claims: [], feedback_md: "", model_answer_md: "", citations: node?.citations ?? key.citations ?? [] };
    },

    // ---------- transfer mission ----------
    mission: async (id) => missionView(id),
    missionCase: async (id, itemId, body) => {
      const m = missionData(id);
      const c = m.view.cases.find((x) => x.item_id === itemId) ?? fail(404, "That situation is not part of this mission.");
      const mine = (state.missions[String(id)] ??= { cases: {}, boundary: null });
      if (mine.cases[String(itemId)]) fail(409, "This situation has already been answered.");
      if (!(body.tool_index >= 0 && body.tool_index < m.view.tools.length)) fail(422, "Choose which idea applies.");
      const value = number(body.text, c.answer?.kind);
      await commit({ type: "mission_case", mission_id: id, item_id: itemId, tool_index: body.tool_index, text: body.text, confidence: body.confidence, latency_ms: body.latency_ms });
      const key = unseal<MissionKey>(m.sealed).cases[String(itemId)]; // this situation is committed
      const result: MissionCaseResult = { tool_correct: body.tool_index === key.correct_tool_index, correct_tool_index: key.correct_tool_index, chosen_tool_index: body.tool_index, correct: isCorrect(value, key.exact), value, exact: key.exact, solution_md: key.solution_md };
      mine.cases[String(itemId)] = result;
      state.tally.graded++;
      if (result.tool_correct && result.correct) state.tally.correct++;
      await persist();
      return { ...result, learner: null, mission: missionView(id) };
    },
    missionBoundary: async (id, body): Promise<BoundaryResult> => {
      const m = missionData(id);
      const mine = (state.missions[String(id)] ??= { cases: {}, boundary: null });
      if (m.view.cases.some((c) => !mine.cases[String(c.item_id)])) fail(403, "Answer both situations first.");
      const index = await commit({ type: "mission_boundary", mission_id: id, text: body.text }, { kind: "mission_boundary", label: `Apply it: ${excerpt(m.view.boundary.question_md)}`, self_score: null });
      const key = unseal<MissionKey>(m.sealed);
      const result: BoundaryResult = { attempt_id: attemptOf(index), pending: true, score: null, points: open(key.boundary_points ?? []), wrong_claims: [], feedback_md: "", model_answer_md: key.boundary_model_answer_md };
      mine.boundary = result;
      await persist();
      return result;
    },

    // ---------- what the shared controls ask for ----------
    settings: async (): Promise<Settings> => ({ timezone: "", micro_times: [], bedtime: "", push: false, redact_names: [], calibration_levels: state.calibration_levels, target_retention: 0.9, prepare_auto: false }),
  };
  return api;
}
