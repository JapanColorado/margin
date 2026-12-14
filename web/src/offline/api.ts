// An Api built from the batch kept on the device. The Practice page runs against it exactly as it
// runs against the server (index.ts routes `api.x()` here while offline practice is on screen),
// so there is one Practice page, not two.
//
// What it does in the server's place:
//   - serves the batch's questions in order (concept problems and cards), skipping those
//     answered on this device or, as far as the page saw, online since the batch was made
//   - grades numeric, choice and graph problems, and choice, true / false and calculation cards,
//     by the server's rules (lib/grading.ts); a card's rating follows from the verdict and the
//     confidence tap as online (wrong: Missed; right at 40 / 70 / 95%: Shaky / Got it / Easy)
//   - cannot grade written answers: a concept problem's is scored by the learner for now (the
//     grader marks it on sync), a short-answer card is rated by the learner (the rating stands)
//   - records every answer, rating and own score as an OfflineEvent in IndexedDB, with the
//     batch's "answered" mark, before the call answers: a closed tab loses nothing
//
// The batch's `sealed` blobs hold the answers (encoded, not encrypted). A blob is decoded only
// after the attempt it belongs to has been written to the device; nothing here reads one earlier.
import {
  Api,
  ApiError,
  AnswerResult,
  CardAnswerResult,
  CardPreviews,
  CardRating,
  CardShownAnswer,
  CardVerdict,
  Citation,
  GraphReveal,
  ItemView,
  OfflineBatchEntry,
  PracticeCounts,
  PracticeNext,
  RubricMark,
  Settings,
} from "../api/types";
import { graphCorrect, graphMarked, isCorrect, NumberParseError, parseAnswer, parseNumber } from "../lib/grading";
import { entryKey, leftIn, newEventId, record, StoredBatch } from "./store";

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
interface CardKey extends CardShownAnswer {
  type: string;
  /** calculation: how far off still counts (null: 1% of the answer). */
  tolerance?: number | null;
  /** short_answer: the rubric's key points. */
  points?: string[];
}
type ItemEntry = Extract<OfflineBatchEntry, { kind: "item" }>;
type CardEntry = Extract<OfflineBatchEntry, { kind: "card" }>;

/** base64(JSON), UTF-8. Call it only once the attempt it answers is on the device. */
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
const ratingOf = (verdict: CardVerdict, confidence: number | null): CardRating => (verdict === "incorrect" ? 1 : verdict === "partial" ? 2 : confidence === 1 ? 2 : confidence === 3 ? 4 : 3);
/** The server's rule for a calculation card (cards/grading.py: grade_local). */
const RELATIVE_TOLERANCE = 0.01;

function noteOf(v: ItemView, key: ItemKey, correct: boolean, value: number | null, choice: number | undefined): string | null {
  if (correct) return null;
  for (const m of key.mistakes ?? []) {
    if (v.kind === "choice" && choice !== undefined && m.option === choice) return m.why_md;
    if (v.kind === "numeric" && value !== null && m.value !== null && isCorrect(value, m.value, !!key.integer)) return m.why_md;
  }
  return null;
}

/** What Practice's counts say about the questions left in the batch. */
function countsOf(left: OfflineBatchEntry[], answered: number): PracticeCounts {
  const nodes = (pred: (e: ItemEntry) => boolean) => new Set(left.flatMap((e) => (e.kind === "item" && pred(e) ? [e.node_id] : []))).size;
  const cards = (pred: (e: CardEntry) => boolean) => left.filter((e) => e.kind === "card" && pred(e)).length;
  return {
    due: nodes((e) => e.context === "review"),
    practice: nodes((e) => e.context === "practice" && e.reason !== "extra"),
    prove: nodes((e) => e.context === "prove"),
    extra: left.filter((e) => e.kind === "item" && e.reason === "extra").length,
    cards_due: cards((e) => e.reason !== "new"),
    cards_new: cards((e) => e.reason === "new"),
    cards_total: cards(() => true),
    answered_today: answered,
    new_later: 0,
  };
}

export function createOfflineApi(stored: StoredBatch): Partial<Api> {
  const batch = stored.batch.batch;
  const stamp = () => new Date().toISOString();
  // Attempt and review ids handed to the page: negative numbers standing for the events' ids.
  const ids = new Map<number, { event: string; card?: number; confidence?: number | null }>();
  let nextId = -1;
  const handle = (event: string, card?: number, confidence?: number | null) => {
    const id = nextId--;
    ids.set(id, { event, card, confidence });
    return id;
  };
  // Answered here: they leave the queue (the stored record gets the same mark with each answer).
  let answered = 0;
  const done = (key: string) => {
    if (!stored.answered.includes(key)) stored.answered.push(key);
    answered++;
  };
  const isDone = (key: string) => stored.answered.includes(key) || stored.online.includes(key);
  const itemEntry = (itemId: number): ItemEntry => (batch.find((e) => e.kind === "item" && e.item.item_id === itemId) as ItemEntry | undefined) ?? fail(404, "This question is not among those kept on this device.");
  const cardEntry = (cardId: number): CardEntry => (batch.find((e) => e.kind === "card" && e.card.id === cardId) as CardEntry | undefined) ?? fail(404, "This card is not among those kept on this device.");
  // The previews a card had when the batch was made: its schedule cannot move before the sync.
  const previewsOf = (cardId: number): CardPreviews | undefined => (batch.find((e) => e.kind === "card" && e.card.id === cardId) as CardEntry | undefined)?.card.previews;
  const schedule = (cardId: number | undefined, rating: CardRating) => ({ state: "learning" as const, due: "", in: (cardId !== undefined ? previewsOf(cardId)?.[String(rating) as "1"] : null) ?? null, reps: 0, lapses: 0 });

  const number = (text: string | undefined, kind: "probability" | "number" | null | undefined): number => {
    try {
      return parseAnswer(text ?? "", kind);
    } catch (e) {
      return fail(422, e instanceof NumberParseError ? e.message : String(e));
    }
  };

  const api: Partial<Api> = {
    practiceNext: async (): Promise<PracticeNext> => {
      const left = leftIn(stored);
      const first = left[0];
      let next: PracticeNext["next"] = null;
      if (first) {
        const { sealed: _sealed, ...entry } = first;
        next = entry.kind === "item" ? { ...entry, item: { ...entry.item, can_mark_unknown: false } } : entry;
      }
      const books = new Set(batch.flatMap((e) => (e.kind === "item" ? [e.book_id] : [])));
      return { next, counts: countsOf(left, answered), book_id: books.size === 1 && !batch.some((e) => e.kind === "card") ? [...books][0] : null };
    },
    item: async (itemId) => itemEntry(itemId).item,

    answer: async (itemId, body): Promise<AnswerResult> => {
      const entry = itemEntry(itemId);
      const v = entry.item;
      const key = entryKey(entry);
      if (isDone(key)) fail(409, "This question has been answered already.");
      // What can be refused is refused before anything is recorded: an unreadable number is not an attempt.
      // "I have no idea" is an answer too: counted wrong, nothing to grade, no note.
      const unknown = !!body.unknown;
      const value = v.kind === "numeric" && !unknown ? number(body.text, v.answer?.kind) : null;
      if (!unknown && v.kind === "choice" && body.choice_index === undefined) fail(422, "Choose an option.");
      if (!unknown && v.kind === "free" && !(body.text ?? "").trim()) fail(422, "Write an answer first.");
      if (!unknown && v.kind === "graph" && !(v.graph && graphMarked(v.graph, body.graph))) fail(422, "Mark your answer on the graph.");
      const id = newEventId();
      await record(
        {
          id,
          ts: stamp(),
          kind: "item",
          item_id: itemId,
          ...(body.text !== undefined ? { text: body.text } : {}),
          ...(body.choice_index !== undefined ? { choice_index: body.choice_index } : {}),
          ...(body.graph !== undefined ? { graph: body.graph } : {}),
          ...(body.confidence !== undefined ? { confidence: body.confidence } : {}),
          latency_ms: body.latency_ms,
          context: body.context ?? entry.context,
          ...(unknown ? { unknown: true } : {}),
        },
        { answered: key, ...(v.kind === "free" && !unknown ? { label: excerpt(v.question_md) } : {}) },
      );
      done(key);
      const k = unseal<ItemKey>(entry.sealed); // the attempt is on the device: the answer may be read
      const base = { attempt_id: handle(id), solution_md: k.solution_md, citations: k.citations ?? [], learner: null };
      if (v.kind === "free") {
        if (unknown) return { ...base, correct: false, value: null, exact: null, correct_index: null, score: 0, points: (k.points ?? []).map((point_md) => ({ point_md, met: false, note: "" })), wrong_claims: [], feedback_md: "", pending: false };
        return { ...base, correct: null, value: null, exact: null, correct_index: null, score: null, points: open(k.points ?? []), wrong_claims: [], feedback_md: "", pending: true };
      }
      const correct = unknown
        ? false
        : v.kind === "choice"
          ? body.choice_index === k.correct_index
          : v.kind === "graph"
            ? !!k.graph && !!v.graph && !!v.figure && graphCorrect(v.graph, v.figure, k.graph.correct, body.graph)
            : isCorrect(value as number, k.exact as number, !!k.integer);
      return {
        ...base,
        correct,
        value,
        exact: v.kind === "numeric" ? (k.exact ?? null) : null,
        correct_index: v.kind === "choice" ? (k.correct_index ?? null) : null,
        ...(v.kind === "graph" ? { graph: k.graph ?? null } : {}),
        note_md: unknown ? null : noteOf(v, k, correct, value, body.choice_index),
      };
    },

    /** A written answer's own score: recorded, and it stands if the grader cannot mark it on sync either. */
    spotCheck: async (attemptId, body) => {
      const of = ids.get(attemptId)?.event ?? fail(400, "Only written answers can be scored.");
      if (body.score === undefined || body.score === null) fail(422, "Give your own score.");
      const score = Math.min(1, Math.max(0, body.score as number));
      await record({ id: newEventId(), ts: stamp(), kind: "score", of, score });
      return { ok: true as const, score, learner: null };
    },

    answerCard: async (cardId, body): Promise<CardAnswerResult> => {
      const entry = cardEntry(cardId);
      const key = entryKey(entry);
      if (isDone(key)) fail(409, "This card has been answered already.");
      if (entry.card.self_rated) fail(409, "You rate this card yourself: reveal it, then rate it.");
      if (![1, 2, 3].includes(body.confidence)) fail(422, "Tap how sure you are first.");
      const type = entry.card.type;
      const r = body.response as { choice?: number; value?: boolean; text?: string };
      // Refused before anything is recorded, as the server refuses it.
      let given: number | null = null;
      if (type === "choice" && typeof r.choice !== "number") fail(422, "Pick one of the choices.");
      if (type === "truefalse" && typeof r.value !== "boolean") fail(422, "Answer true or false.");
      if (type === "calculation") {
        try {
          given = parseNumber(String(r.text ?? ""));
        } catch (e) {
          fail(422, e instanceof NumberParseError ? e.message : String(e));
        }
      }
      if (type === "short_answer" && !String(r.text ?? "").trim()) fail(422, "Write an answer, or show the answer instead.");
      // The verdict is worked out from the key and written down with the answer, in one record;
      // nothing of the key reaches the page before that record is on the device.
      const k = unseal<CardKey>(entry.sealed);
      let verdict: CardVerdict | null = null;
      if (type === "choice") verdict = r.choice === k.answer ? "correct" : "incorrect";
      else if (type === "truefalse") verdict = r.value === k.answer ? "correct" : "incorrect";
      else if (type === "calculation") {
        const expected = typeof k.value === "number" ? k.value : Number(k.answer);
        const tol = typeof k.tolerance === "number" ? k.tolerance : RELATIVE_TOLERANCE * Math.abs(expected);
        verdict = Math.abs((given as number) - expected) <= tol + 1e-12 ? "correct" : "incorrect";
      }
      // A short answer cannot be graded here: Missed for now, until the learner rates it.
      const rating: CardRating = verdict ? ratingOf(verdict, body.confidence) : 1;
      const id = newEventId();
      await record(
        { id, ts: stamp(), kind: "card", card_id: cardId, version: body.version ?? entry.card.version, response: body.response, confidence: body.confidence, ...(verdict ? { verdict, rating } : {}), duration_ms: body.duration_ms ?? 0 },
        { answered: key },
      );
      done(key);
      const { type: _t, tolerance: _tol, points: _p, ...answer } = k;
      return { review_id: handle(id, cardId, body.confidence), verdict, rating, pending: verdict === null, answer, grade: null, previews: entry.card.previews, schedule: schedule(cardId, rating), rewards: [] };
    },

    revealCard: async (cardId, body = {}): Promise<CardAnswerResult> => {
      const entry = cardEntry(cardId);
      const key = entryKey(entry);
      if (isDone(key)) fail(409, "This card has been answered already.");
      const id = newEventId();
      await record({ id, ts: stamp(), kind: "card", card_id: cardId, version: body.version ?? entry.card.version, response: null, rating: 1, duration_ms: body.duration_ms ?? 0 }, { answered: key });
      done(key);
      const { type: _t, tolerance: _tol, points: _p, ...answer } = unseal<CardKey>(entry.sealed);
      return { review_id: handle(id, cardId, null), verdict: null, rating: 1, pending: entry.card.self_rated, answer, grade: null, previews: entry.card.previews, schedule: schedule(cardId, 1), rewards: [] };
    },

    rateCardReview: async (reviewId, body) => {
      const h = ids.get(reviewId) ?? fail(404, "That answer is not on this device.");
      if (body.rating === undefined && body.verdict === undefined) fail(422, "Give a rating or a verdict.");
      await record({ id: newEventId(), ts: stamp(), kind: "rate", of: h.event, ...(body.rating !== undefined ? { rating: body.rating } : {}), ...(body.verdict !== undefined ? { verdict: body.verdict } : {}) });
      const rating = body.rating ?? ratingOf(body.verdict as CardVerdict, h.confidence ?? null);
      return { review_id: reviewId, rating, verdict: body.verdict ?? null, schedule: schedule(h.card, rating) };
    },

    reportItem: async () => fail(0, "Reporting a question needs the server. Note it down and report it once you are back online."),
    settings: async (): Promise<Settings> => ({ timezone: "", push: false, interests: "", reminder_at: "", calibration_levels: stored.batch.calibration_levels, target_retention: 0.9, prepare_auto: false }),
  };
  return api;
}
