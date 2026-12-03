// An Api built from an offline batch. The Practice page runs against it exactly as it runs
// against the server (index.ts routes `api.x()` here while offline practice is on screen), so
// there is one Practice page, not two.
//
// What it does in the server's place:
//   - serves the batch's questions in order, skipping those answered on this device
//   - grades numeric, choice and graph answers by the server's rules (lib/grading.ts)
//   - cannot grade free text: it answers `pending`, with the model answer and the rubric
//     points, and the learner's own score is kept as provisional until the sync
//   - records every answer in the contract's OfflineEvent form, written to IndexedDB before
//     the call answers, so a closed tab loses nothing
//
// The batch's `sealed` blobs hold the answers (encoded, not encrypted). A blob is decoded only
// after the attempt it belongs to has been committed to the log; nothing here reads one earlier.
import { Api, ApiError, AnswerResult, Citation, GraphReveal, ItemView, OfflineEvent, PracticeEntry, PracticeNext, RubricMark, Settings } from "../api/types";
import { graphCorrect, graphMarked, isCorrect, NumberParseError, parseAnswer } from "../lib/grading";
import { FreeNote, OfflineRun, StoredBundle } from "./store";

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

function noteOf(v: ItemView, key: ItemKey, correct: boolean, value: number | null, choice: number | undefined): string | null {
  if (correct) return null;
  for (const m of key.mistakes ?? []) {
    if (v.kind === "choice" && choice !== undefined && m.option === choice) return m.why_md;
    if (v.kind === "numeric" && value !== null && m.value !== null && isCorrect(value, m.value, !!key.integer)) return m.why_md;
  }
  return null;
}

export function createOfflineApi(stored: StoredBundle, run: OfflineRun, persist: () => Promise<void>): Partial<Api> {
  const batch = stored.bundle.batch;
  const stamp = () => new Date().toISOString();

  /** Write an answer to the log, and the log to the device, before anything is revealed. */
  async function commit(ev: Omit<OfflineEvent, "ts">, free?: FreeNote): Promise<number> {
    run.events.push({ ts: stamp(), ...ev });
    run.answered.push(ev.item_id);
    const index = run.events.length - 1;
    if (free) run.free[String(index)] = free;
    await persist();
    return index;
  }
  const attemptOf = (eventIndex: number) => -(eventIndex + 1);
  const eventOf = (attemptId: number) => -attemptId - 1;
  const entryOf = (itemId: number) => batch.find((e) => e.item.item_id === itemId) ?? fail(404, "This question is not in the offline batch.");

  const number = (text: string | undefined, kind: "probability" | "number" | null | undefined): number => {
    try {
      return parseAnswer(text ?? "", kind);
    } catch (e) {
      return fail(422, e instanceof NumberParseError ? e.message : String(e));
    }
  };

  const api: Partial<Api> = {
    practiceNext: async (): Promise<PracticeNext> => {
      const done = new Set(run.answered);
      const left = batch.filter((e) => !done.has(e.item.item_id));
      const nodes = (ctx: string) => new Set(left.filter((e) => e.context === ctx).map((e) => e.node_id)).size;
      const first = left[0];
      let next: PracticeEntry | null = null;
      if (first) {
        const { sealed: _sealed, ...entry } = first;
        next = { ...entry, item: { ...entry.item, can_mark_unknown: false } };
      }
      return { next, counts: { due: nodes("review"), practice: nodes("practice"), prove: nodes("prove"), extra: 0, cards_due: 0, cards_new: 0, cards_total: 0, answered_today: run.events.length }, book_id: stored.book_id };
    },
    item: async (itemId) => entryOf(itemId).item,
    answer: async (itemId, body): Promise<AnswerResult> => {
      const entry = entryOf(itemId);
      const v = entry.item;
      if (run.answered.includes(itemId)) fail(409, "This question has been answered on this device already.");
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
          context: body.context ?? entry.context,
          ...(unknown ? { unknown: true } : {}),
        },
        v.kind === "free" && !unknown ? { label: excerpt(v.question_md), self_score: null } : undefined,
      );
      const key = unseal<ItemKey>(entry.sealed); // the attempt is committed: the answer may be read
      const base = { attempt_id: attemptOf(index), solution_md: key.solution_md, citations: key.citations ?? [], learner: null };
      if (v.kind === "free") {
        if (unknown) {
          run.tally.graded++;
          await persist();
          return { ...base, correct: false, value: null, exact: null, correct_index: null, score: 0, points: (key.points ?? []).map((point_md) => ({ point_md, met: false, note: "" })), wrong_claims: [], feedback_md: "", pending: false };
        }
        return { ...base, correct: null, value: null, exact: null, correct_index: null, score: null, points: open(key.points ?? []), wrong_claims: [], feedback_md: "", pending: true };
      }
      const correct = unknown
        ? false
        : v.kind === "choice"
          ? body.choice_index === key.correct_index
          : v.kind === "graph"
            ? !!key.graph && !!v.graph && !!v.figure && graphCorrect(v.graph, v.figure, key.graph.correct, body.graph)
            : isCorrect(value as number, key.exact as number, !!key.integer);
      run.tally.graded++;
      if (correct) run.tally.correct++;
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
    spotCheck: async (attemptId, body) => {
      const note = run.free[String(eventOf(attemptId))] ?? fail(400, "Only free-text answers can be scored.");
      if (body.score === undefined) fail(422, "Give your own score.");
      note.self_score = Math.min(1, Math.max(0, body.score as number));
      await persist();
      return { ok: true as const, score: note.self_score, learner: null };
    },
    reportItem: async () => fail(0, "Reporting a question needs the server. Note it down and report it once you are back online."),
    settings: async (): Promise<Settings> => ({ timezone: "", push: false, interests: "", calibration_levels: run.calibration_levels, target_retention: 0.9, prepare_auto: false }),
  };
  return api;
}
