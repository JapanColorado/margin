// Mock of the cards API (docs/api.md, "Cards"): a few decks holding cards of all nine types (one a
// note type's, "Timeline": the note types themselves are kept here, their API is mock_notetypes.ts) with
// plausible schedules (some new, some learning, learned ones due today and later, one suspended),
// card practice with derived ratings, reveals and re-rating, a new version after a calculation,
// rewards and statistics. Scheduling here is a rough stand-in for FSRS: what matters is that the
// shapes match the server's and the numbers look like a real collection.

import {
  Achievement,
  Api,
  CardAnswerResult,
  CardDeck,
  CardDetail,
  CardFields,
  CardPreviews,
  CardPrompt,
  CardListQuery,
  CardRating,
  CardReport,
  CardReview,
  CardRow,
  CardScope,
  CardShape,
  CardShownAnswer,
  CardState,
  CardStats,
  CardType,
  CardVerdict,
  PracticeCard,
  NoteTemplate,
  QuestionFields,
  RewardEvent,
  Rewards,
} from "./types";
import { DAY, delay, fail, parseAnswer } from "./mock";
import { cardData as noteCardData, cardOrds as noteCardOrds, NoteTypeLike, NoteValues, stripMarks } from "../lib/noteTemplate";

const MIN = 60_000;
const HOUR = 3_600_000;
const TYPES: CardType[] = ["self_check", "both_ways", "fill_in", "image_labels", "choice", "truefalse", "calculation", "short_answer", "custom"];
const ALIASES: Record<string, CardType> = { flashcard: "self_check", reversed: "both_ways", cloze: "fill_in", occlusion: "image_labels", numeric: "calculation", written: "short_answer", free: "short_answer" };
const SELF_RATED: CardType[] = ["self_check", "both_ways", "fill_in", "image_labels", "custom"];
const NEW_PER_DAY = 20;

const HEART_SVG =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="#f4efe6"/><path d="M200 260 C60 170 80 60 160 70 C185 73 195 90 200 100 C205 90 215 73 240 70 C320 60 340 170 200 260Z" fill="#c9605a"/><rect x="185" y="20" width="30" height="60" fill="#a64b45"/><rect x="250" y="40" width="22" height="45" fill="#6d84b4"/></svg>',
  );

interface MockDeck {
  id: number;
  name: string;
}
interface MockCard {
  id: number;
  group_id: number;
  ord: number;
  type: CardType;
  /** type "custom": its note type (the template's index is `ord`). */
  note_type_id: number | null;
  deck_id: number;
  book_id: number | null;
  node_id: number | null;
  page: number | null;
  /** type "custom": one string per field of its note type. */
  fields: CardFields;
  tags: string[];
  stage: 0 | 1 | 2 | 3;
  due: number;
  last_review: number | null;
  stability: number | null;
  difficulty: number | null;
  reps: number;
  lapses: number;
  suspended: boolean;
  flag: number;
  created: number;
  updated: number;
  variant: QuestionFields | null;
  reviews: CardReview[];
  /** Open error reports (mock_questions.ts). */
  reports?: CardReport[];
  /** Improve with Claude rewrote it: what it was (mock_drafts.ts). */
  rewrite?: { type: CardType; fields: CardFields; tags: string[]; at: number; added: number[] } | null;
}

/** A note type (cards/notetypes.py's NoteType, with its row's extras). */
interface MockNoteType {
  id: number;
  name: string;
  fields: string[];
  templates: NoteTemplate[];
  css: string;
  source_ref: string | null;
  updated: number;
}

const decks: MockDeck[] = [];
const cards: MockCard[] = [];
const noteTypes: MockNoteType[] = [];
let nextNoteType = 1;
let nextDeck = 1;
let nextCard = 1;
let nextGroup = 1;
let nextReview = 1;
const now = () => Date.now();
const iso = (t: number) => new Date(t).toISOString();

function deckId(name: string): number {
  const parts = name
    .split("::")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) parts.push("Default");
  let id = 0;
  for (let i = 1; i <= parts.length; i++) {
    const path = parts.slice(0, i).join("::");
    const found = decks.find((d) => d.name === path);
    if (found) id = found.id;
    else {
      id = nextDeck++;
      decks.push({ id, name: path });
    }
  }
  return id;
}
const subtree = (id: number): number[] => {
  const d = decks.find((x) => x.id === id);
  return d ? decks.filter((x) => x.id === id || x.name.startsWith(d.name + "::")).map((x) => x.id) : [];
};

// ---------------------------------------------------------------- what a card shows

const FILL_IN = /\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/g;

const noteTypeOf = (id: number | null | undefined): MockNoteType | undefined => (id === null || id === undefined ? undefined : noteTypes.find((n) => n.id === id));
const NO_NOTE_TYPE: NoteTypeLike = { fields: [], templates: [] };
const valuesOf = (f: CardFields) => f as unknown as NoteValues;

/** The cards fields make (a note type's: nt, the templates whose front shows something). */
function ords(type: CardType, f: CardFields, nt?: NoteTypeLike | null): number[] {
  if (type === "custom") return noteCardOrds(nt ?? NO_NOTE_TYPE, valuesOf(f));
  if (type === "both_ways") return "back" in f && f.back ? [0, 1] : [0];
  if (type === "fill_in") return [...new Set([...("text" in f ? f.text : "").matchAll(FILL_IN)].map((m) => Number(m[1]) - 1))].sort((a, b) => a - b);
  if (type === "image_labels") return [...new Set(("shapes" in f ? f.shapes : []).map((s) => s.ord - 1))].sort((a, b) => a - b);
  return [0];
}

function fillInSide(text: string, n: number, revealed: boolean): string {
  return text.replace(FILL_IN, (_m, num: string, answer: string, hint?: string) =>
    Number(num) !== n ? answer : `<span class="cloze">${revealed ? answer : `[${hint || "…"}]`}</span>`,
  );
}

/** What practice shows of a card as written (cards.model.card_data). */
function dataOf(c: MockCard): Record<string, unknown> {
  if (c.type === "custom") return noteCardData(noteTypeOf(c.note_type_id) ?? NO_NOTE_TYPE, valuesOf(c.fields), c.ord);
  const f = c.fields as unknown as Record<string, unknown>;
  if (c.type === "self_check" || c.type === "both_ways") {
    const [q, a] = c.ord === 1 ? [f.back, f.front] : [f.front, f.back];
    return { type: "self_check", question: q, answer: a, explanation: f.extra ?? "", html: true };
  }
  if (c.type === "fill_in") {
    const text = String(f.text ?? "");
    return { type: "fill_in", question: fillInSide(text, c.ord + 1, false), answer: fillInSide(text, c.ord + 1, true), explanation: f.extra ?? "", html: true };
  }
  if (c.type === "image_labels") return { type: "image_labels", question: f.header ?? "", image: f.image, shapes: f.shapes, active: c.ord + 1, explanation: f.extra ?? "", html: true };
  return { ...f, type: c.type };
}
const shown = (c: MockCard): Record<string, unknown> => (c.variant && (c.fields as QuestionFields).varies !== false ? { ...c.variant, type: c.type } : dataOf(c));
const versionOf = (data: Record<string, unknown>) => {
  let h = 0;
  for (const ch of JSON.stringify(data)) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 12);
};

function promptOf(data: Record<string, unknown>): CardPrompt {
  const type = data.type as CardType;
  const out: CardPrompt = { type, question: String(data.question ?? ""), html: Boolean(data.html) };
  if (type === "choice") out.choices = [...(data.choices as string[])];
  if (type === "calculation") out.unit = String(data.unit ?? "");
  if (type === "image_labels") {
    out.image = String(data.image);
    out.active = Number(data.active);
    out.shapes = (data.shapes as CardShape[]).map(({ text: _t, ...s }) => s);
  }
  return out;
}

function answerOf(data: Record<string, unknown>): CardShownAnswer {
  const out: CardShownAnswer = { answer: data.answer, explanation: String(data.explanation ?? "") };
  if (data.type === "short_answer") out.rubric = String(data.rubric ?? "");
  if (data.type === "calculation") {
    out.unit = String(data.unit ?? "");
    try {
      out.value = typeof data.answer === "number" ? data.answer : parseAnswer(String(data.answer));
    } catch {
      out.value = null;
    }
  }
  if (data.type === "image_labels") {
    out.shapes = data.shapes as CardShape[];
    out.active = Number(data.active);
  }
  return out;
}

// cards/model.py's MATH: $$…$$, \[…\], \(…\), and $…$ by pandoc's rules.
const MATH = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<![\s\\])\$(?!\d)/g;

/** cards/model.py's plain: one line of text. With math (a browser row), each formula is kept as
 * written and comes back as \(…\), as the server's rows give it. */
const plain = (s: unknown, math = false) => {
  const kept: string[] = [];
  let text = stripMarks(String(s ?? "")).replace(FILL_IN, "$2");
  if (math)
    text = text.replace(MATH, (_m, a?: string, b?: string, c?: string, d?: string) => {
      kept.push(String(a ?? b ?? c ?? d).replace(/\s+/g, " ").trim());
      return `\ue000${kept.length - 1}\ue001`;
    });
  text = text
    .replace(/<br\s*\/?>|<\/(div|p|li|tr|h\d)>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/(?<![\\\w])(\*\*|__|\*|~~)(?=\S)(.+?)(?<=\S)\1(?!\w)/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
  return text.replace(/\ue000(\d+)\ue001/g, (_m, i: string) => `\\(${kept[Number(i)]}\\)`);
};

function answerText(data: Record<string, unknown>): string {
  if (data.type === "choice") return plain((data.choices as string[])[data.answer as number], true);
  if (data.type === "truefalse") return data.answer ? "True" : "False";
  if (data.type === "image_labels") return `shape ${data.active}`;
  if (data.type === "fill_in") return [...String(data.answer).matchAll(/<span class="cloze">(.*?)<\/span>/g)].map((m) => plain(m[1], true)).join(" … ");
  if (data.type === "custom") {
    // What the back adds: after its answer line, or after the front it repeats.
    let back = String(data.answer ?? "");
    const front = String(data.question ?? "");
    const rule = /<hr\b[^>]*\bid\s*=\s*["']?answer\b[^>]*>/i.exec(back);
    back = rule ? back.slice(rule.index + rule[0].length) : front && back.startsWith(front) ? back.slice(front.length) : back;
    return plain(back, true);
  }
  return plain(data.answer, true);
}

// ---------------------------------------------------------------- scheduling (a stand-in for FSRS)

const STATES: CardState[] = ["new", "learning", "learned", "relearning"];

function dayStart(t: number): number {
  const d = new Date(t);
  if (d.getHours() < 4) d.setDate(d.getDate() - 1);
  d.setHours(4, 0, 0, 0);
  return d.getTime();
}
const nextDayStart = (t: number) => dayStart(t) + DAY;

function after(c: MockCard, rating: CardRating, t: number): Pick<MockCard, "stage" | "due" | "stability" | "difficulty" | "last_review"> {
  const s = c.stability ?? 0;
  const d = Math.min(Math.max((c.difficulty ?? 5) + (3 - rating) * 0.6, 1), 10);
  if (rating === 1) return { stage: c.stage === 2 ? 3 : 1, due: t + (c.stage === 0 ? MIN : 10 * MIN), stability: Math.max(s * 0.3, 0.2), difficulty: d, last_review: t };
  if (c.stage === 0 || c.stage === 1 || c.stage === 3) {
    if (rating === 2) return { stage: c.stage === 0 ? 1 : c.stage, due: t + 6 * MIN, stability: Math.max(s, 0.5), difficulty: d, last_review: t };
    const days = rating === 4 ? 4 : 1;
    return { stage: 2, due: t + days * DAY, stability: Math.max(s, days), difficulty: d, last_review: t };
  }
  const grow = rating === 2 ? 1.2 : rating === 3 ? 2.5 : 3.8;
  const days = Math.max(1, Math.round(Math.max(s, 1) * grow));
  return { stage: 2, due: t + days * DAY, stability: days, difficulty: d, last_review: t };
}

function interval(ms: number): string {
  const m = Math.max(ms, 0);
  if (m >= 365 * DAY) return `${(m / (365 * DAY)).toFixed(1).replace(/\.0$/, "")}y`;
  if (m >= 30 * DAY) return `${Math.round(m / (30 * DAY))}mo`;
  if (m >= DAY) return `${Math.round(m / DAY)}d`;
  if (m >= HOUR) return `${Math.round(m / HOUR)}h`;
  return `${Math.max(Math.round(m / MIN), 1)}m`;
}

function previewsOf(c: MockCard, t: number): CardPreviews {
  const out = {} as CardPreviews;
  for (const r of [1, 2, 3, 4] as CardRating[]) out[String(r) as "1"] = interval(after(c, r, t).due - t);
  return out;
}

function retrievability(c: MockCard, t: number): number | null {
  if (!c.stability || c.last_review === null) return null;
  return Math.pow(1 + ((t - c.last_review) / DAY / c.stability) * (Math.pow(0.9, -1 / 0.5) - 1), -0.5);
}

const isDue = (c: MockCard, t: number) => !c.suspended && ((c.stage === 2 && c.due < nextDayStart(t)) || ((c.stage === 1 || c.stage === 3) && c.due <= t));
const isNew = (c: MockCard) => !c.suspended && c.stage === 0;
const introducedToday = (t: number) => cards.reduce((n, c) => n + c.reviews.filter((r) => r.was_new && r.source !== "import" && Date.parse(r.reviewed_at) >= dayStart(t)).length, 0);
const newLeft = (t: number) => Math.max(NEW_PER_DAY - introducedToday(t), 0);

function inScope(c: MockCard, s: CardScope = {}): boolean {
  const any = (s.deck?.length ?? 0) + (s.book?.length ?? 0) + (s.tag?.length ?? 0) + (s.node?.length ?? 0) + (s.card?.length ?? 0);
  if (!any) return true;
  return Boolean(
    s.deck?.some((d) => subtree(d).includes(c.deck_id)) ||
      (c.book_id !== null && s.book?.includes(c.book_id)) ||
      s.tag?.some((t) => c.tags.some((x) => x.toLowerCase() === t.toLowerCase() || x.toLowerCase().startsWith(t.toLowerCase() + "::"))) ||
      (c.node_id !== null && s.node?.includes(c.node_id)) ||
      s.card?.includes(c.id),
  );
}

function tierOf(c: MockCard, t: number): "due" | "new" | "ahead" {
  return c.stage === 0 ? "new" : isDue(c, t) ? "due" : "ahead";
}

// ---------------------------------------------------------------- views

const deckName = (id: number) => decks.find((d) => d.id === id)?.name ?? "";

function row(c: MockCard): CardRow {
  const data = dataOf(c);
  return {
    id: c.id,
    group_id: c.group_id,
    ord: c.ord,
    type: c.type,
    note_type_id: c.type === "custom" ? c.note_type_id : null,
    deck: { id: c.deck_id, name: deckName(c.deck_id) },
    book_id: c.book_id,
    node_id: c.node_id,
    page: c.page,
    question: c.type === "custom" ? plain(data.question, true).slice(0, 300) : plain(data.question || ("front" in c.fields ? c.fields.front : "") || "(image)", true),
    answer: answerText(data),
    tags: [...c.tags],
    state: STATES[c.stage],
    due: c.stage ? iso(c.due) : null,
    interval_days: c.stage && c.last_review !== null ? Math.round(((c.due - c.last_review) / DAY) * 100) / 100 : null,
    stability: c.stability,
    difficulty: c.difficulty,
    retrievability: retrievability(c, now()),
    reps: c.reps,
    lapses: c.lapses,
    suspended: c.suspended,
    flag: c.flag,
    varied: c.variant !== null,
    varies: (c.fields as QuestionFields).varies ?? null,
    created_at: iso(c.created),
    updated_at: iso(c.updated),
    source_ref: null,
    reported: (c.reports?.length ?? 0) > 0,
    last_review: c.last_review === null ? null : iso(c.last_review),
  };
}

function detail(c: MockCard): CardDetail {
  return {
    ...row(c),
    fields: structuredClone(c.fields),
    data: dataOf(c),
    variant: c.variant ? { ...c.variant, type: c.type } : null,
    siblings: cards.filter((x) => x.group_id === c.group_id && x.id !== c.id).map((x) => x.id),
    media: c.type === "image_labels" ? [(c.fields as { image: string }).image] : [],
    reviews: c.reviews.map((r) => ({ ...r })),
    reports: (c.reports ?? []).map((r) => ({ ...r })),
    rewritten_at: c.rewrite ? iso(c.rewrite.at) : null,
  };
}

function deckRows(t = now()): CardDeck[] {
  return [...decks]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => {
      const here = cards.filter((c) => subtree(d.id).includes(c.deck_id));
      const parent = d.name.includes("::") ? decks.find((x) => x.name === d.name.slice(0, d.name.lastIndexOf("::"))) : undefined;
      return {
        id: d.id,
        name: d.name,
        short: d.name.split("::").pop() ?? d.name,
        parent_id: parent?.id ?? null,
        depth: d.name.split("::").length - 1,
        due: here.filter((c) => isDue(c, t)).length,
        new: here.filter(isNew).length,
        total: here.length,
      };
    });
}

// ---------------------------------------------------------------- Practice's one queue (mock_learn.ts merges it)

/** Where a card sits, for deciding whether a Practice scope holds it. */
export interface CardPlace {
  id: number;
  deck_id: number;
  book_id: number | null;
  node_id: number | null;
  page: number | null;
  tags: string[];
}
type Holds = (c: CardPlace) => boolean;

/** A deck and every deck under it. */
export const deckSubtree = (id: number): number[] => subtree(id);
export const hasTag = (c: CardPlace, tag: string) => c.tags.some((x) => x.toLowerCase() === tag.toLowerCase() || x.toLowerCase().startsWith(tag.toLowerCase() + "::"));

export const cardSide = {
  /** Due cards (least likely recalled first), new ones within today's allowance (oldest first), learning ones due within 20 minutes. */
  /** The cards waiting in a scope: due, new (the next two; for an offline batch, `allNew`: as many as today allows), ahead. */
  waiting(holds: Holds, t = now(), allNew = false): { tier: "due" | "new" | "ahead"; key: number; card: PracticeCard }[] {
    const pool = cards.filter((c) => holds(c) && !c.suspended);
    const due = pool.filter((c) => isDue(c, t)).map((c) => ({ tier: "due" as const, key: retrievability(c, t) ?? 0, card: practiceCard(c, t) }));
    const fresh = newLeft(t)
      ? pool
          .filter(isNew)
          .sort((a, b) => a.created - b.created || a.id - b.id)
          .slice(0, allNew ? newLeft(t) : 2)
          .map((c, i) => ({ tier: "new" as const, key: i, card: practiceCard(c, t) }))
      : [];
    const ahead = pool
      .filter((c) => (c.stage === 1 || c.stage === 3) && c.due > t && c.due <= t + 20 * MIN)
      .sort((a, b) => a.due - b.due)
      .slice(0, 2)
      .map((c, i) => ({ tier: "ahead" as const, key: i, card: practiceCard(c, t) }));
    return [...due, ...fresh, ...ahead];
  },
  counts(holds: Holds, t = now()) {
    const here = cards.filter(holds);
    return { cards_due: here.filter((c) => isDue(c, t)).length, cards_new: Math.min(here.filter(isNew).length, newLeft(t)), cards_total: here.length };
  },
  answeredToday(holds: Holds, t = now()): number {
    return cards.filter(holds).reduce((n, c) => n + c.reviews.filter((r) => r.source !== "import" && Date.parse(r.reviewed_at) >= dayStart(t)).length, 0);
  },
  /** The card answered last today, and when (ms). */
  lastAnswered(t = now()): { id: number; at: number } | null {
    let best: { id: number; at: number } | null = null;
    for (const c of cards)
      for (const r of c.reviews) {
        const at = Date.parse(r.reviewed_at);
        if (r.source === "practice" && at >= dayStart(t) && (!best || at > best.at)) best = { id: c.id, at };
      }
    return best;
  },
  /** Cards falling due on each of the next `days` practice days (today holds the overdue). */
  forecast(holds: Holds, days: number, t = now()): number[] {
    const start = dayStart(t);
    const out = new Array(days).fill(0);
    for (const c of cards) {
      if (!holds(c) || c.suspended || c.stage === 0) continue;
      const d = c.due < start + DAY ? 0 : Math.floor((c.due - start) / DAY);
      if (d < days) out[d]++;
    }
    return out;
  },
  /** Every card's place and state, for the picker's counts. */
  places(t = now()): (CardPlace & { due: boolean; isNew: boolean })[] {
    return cards.map((c) => ({ id: c.id, deck_id: c.deck_id, book_id: c.book_id, node_id: c.node_id, page: c.page, tags: c.tags, due: isDue(c, t), isNew: isNew(c) }));
  },
  decks: (t = now()) => deckRows(t),
  newLeft: (t = now()) => newLeft(t),
  newPerDay: NEW_PER_DAY,
  /** An offline batch's key for a card (api/offline.py: card_key): what its answer shows, and what grading needs. */
  key(id: number): Record<string, unknown> {
    const c = cardOr404(id);
    const data = shown(c);
    const out: Record<string, unknown> = { type: c.type, ...answerOf(data) };
    if (c.type === "calculation") out.tolerance = data.tolerance ?? null;
    if (c.type === "short_answer") out.points = rubricLines(data);
    return out;
  },
  /** A card answered (or revealed) on a phone, synced: recorded at its own time with the rating the
   * phone gave; a short answer the learner did not rate there is graded now. */
  offline(id: number, ev: { at: number; response: Record<string, unknown> | null; confidence?: number; verdict?: CardVerdict; rating?: CardRating; duration_ms?: number; version?: string }, ratedLater: boolean) {
    const c = cardOr404(id);
    const data = shown(c);
    const isNewCard = c.stage === 0;
    let rating: CardRating = 1;
    let verdict: CardVerdict | null = null;
    let grade: CardAnswerResult["grade"] = null;
    let pending = false;
    if (ev.response === null) rating = 1;
    else if (c.type === "short_answer") {
      pending = true;
      if (!ratedLater && String(ev.response.text ?? "").trim()) {
        ({ verdict, grade } = gradeShort(data, String(ev.response.text)));
        rating = ratingFor(verdict, ev.confidence ?? null);
        pending = false;
      }
    } else {
      verdict = ev.verdict ?? null;
      rating = ev.rating ?? (verdict ? ratingFor(verdict, ev.confidence ?? null) : 1);
    }
    const review = record(c, rating, { confidence: (ev.confidence ?? null) as CardReview["confidence"], verdict, source: "offline", duration_ms: ev.duration_ms ?? 0 }, Math.min(ev.at, now()));
    earn(isNewCard);
    return { card_id: id, review_id: review.id, rating, verdict, pending, grade };
  },
};

function rubricLines(data: Record<string, unknown>): string[] {
  return String(data.rubric || data.answer || "")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*+]\s+/, "").trim())
    .filter(Boolean);
}

/** XP for a concept answer : the same as a card's. */
export const earnAttempt = (first: boolean): RewardEvent[] => earn(first);

const cardOr404 = (id: number) => cards.find((c) => c.id === id) ?? fail(404, "card not found");

// ---------------------------------------------------------------- fixtures

function add(
  type: CardType,
  fields: CardFields,
  deck: string,
  opts: Partial<Pick<MockCard, "book_id" | "node_id" | "page" | "tags" | "flag" | "suspended" | "note_type_id">> & { sched?: (ord: number) => Partial<MockCard>; ageDays?: number } = {},
): MockCard[] {
  const group = nextGroup++;
  const created = now() - (opts.ageDays ?? 20) * DAY;
  const noteType = type === "custom" ? (opts.note_type_id ?? null) : null;
  return ords(type, fields, noteTypeOf(noteType)).map((ord) => {
    const c: MockCard = {
      id: nextCard++,
      group_id: group,
      ord,
      type,
      note_type_id: noteType,
      deck_id: deckId(deck),
      book_id: opts.book_id ?? null,
      node_id: opts.node_id ?? null,
      page: opts.page ?? null,
      fields: structuredClone(fields),
      tags: opts.tags ?? [],
      stage: 0,
      due: created,
      last_review: null,
      stability: null,
      difficulty: null,
      reps: 0,
      lapses: 0,
      suspended: opts.suspended ?? false,
      flag: opts.flag ?? 0,
      created,
      updated: created,
      variant: null,
      reviews: [],
      ...(opts.sched ? opts.sched(ord) : {}),
    };
    cards.push(c);
    return c;
  });
}

/** A note's fields as stored (notetypes.py: clean_fields): one string per field of its note type, in order. */
function cleanNoteFields(nt: NoteTypeLike, fields: CardFields): CardFields {
  const f = fields as unknown as Record<string, unknown>;
  const lower = new Map(Object.entries(f).map(([k, v]) => [k.toLowerCase(), v]));
  return Object.fromEntries(nt.fields.map((n) => [n, String((Object.hasOwn(f, n) ? f[n] : lower.get(n.toLowerCase())) ?? "")])) as unknown as CardFields;
}

/** A group's cards remade from its new fields (store.py: _remake): a card whose ord the fields
 * still make is kept and shows them, a new ord gets a card (not one made before and deleted), and
 * a card whose ord goes is deleted unless it has reviews. ordMap (a note type's edit): a card's old
 * template index -> its new one; a card whose template is not in it is deleted, reviewed or not.
 * oldNt: the note type as it was, when it has changed already. */
function remake(groupId: number, type: CardType, fields: CardFields, noteTypeId: number | null, opts: { ordMap?: Map<number, number>; oldNt?: NoteTypeLike } = {}): void {
  let group = cards.filter((c) => c.group_id === groupId).sort((a, b) => a.ord - b.ord);
  if (!group.length) return;
  const first = group[0];
  const oldNt = first.type === "custom" ? (opts.oldNt ?? noteTypeOf(first.note_type_id)) : undefined;
  let before = new Set(ords(first.type, first.fields, oldNt));
  const drop = (c: MockCard) => cards.splice(cards.indexOf(c), 1);
  if (opts.ordMap) {
    const map = opts.ordMap;
    group.filter((c) => !map.has(c.ord)).forEach(drop);
    group = group.filter((c) => map.has(c.ord));
    for (const c of group) c.ord = map.get(c.ord)!;
    before = new Set([...before].filter((o) => map.has(o)).map((o) => map.get(o)!));
  }
  const ntId = type === "custom" ? noteTypeId : null;
  const want = ords(type, fields, noteTypeOf(ntId));
  const t = now();
  for (const c of group) Object.assign(c, { type, fields: structuredClone(fields), note_type_id: ntId, variant: null, updated: t });
  for (const ord of want) {
    if (group.some((c) => c.ord === ord) || before.has(ord)) continue;
    cards.push({
      ...structuredClone({ ...first, reviews: [], reports: [], rewrite: null }),
      id: nextCard++,
      ord,
      type,
      note_type_id: ntId,
      fields: structuredClone(fields),
      stage: 0,
      due: t,
      last_review: null,
      stability: null,
      difficulty: null,
      reps: 0,
      lapses: 0,
      suspended: false,
      flag: 0,
      created: t,
      updated: t,
      variant: null,
    });
  }
  group.filter((c) => !want.includes(c.ord) && !c.reviews.length).forEach(drop);
}

/** A history of reviews ending in a schedule: learned `stability` days ago... */
function learned(days: number, dueIn: number, lapses = 0): (ord: number) => Partial<MockCard> {
  return () => {
    const last = now() - days * DAY;
    const reviews: CardReview[] = [];
    let t = last - 3 * days * DAY;
    for (let i = 0; i < 3 + lapses; i++) {
      reviews.push({ id: nextReview++, rating: i === 1 && lapses ? 1 : 3, confidence: 2, verdict: null, source: "practice", reviewed_at: iso(t), duration_ms: 6000 + i * 900, was_new: i === 0 });
      t += days * DAY;
    }
    return { stage: 2, last_review: last, due: now() + dueIn * DAY, stability: days + dueIn, difficulty: 4.2 + lapses, reps: reviews.length, lapses, reviews };
  };
}

const ZORB = "Odds_and_Ends::Chapter_2_Conditional_Probability";
add("choice", { question: "A fair die shows an even number. What is the chance it is greater than three?", choices: ["1/3", "1/2", "2/3", "5/6"], answer: 2, explanation: "Of 2, 4 and 6, two are greater than three." }, "Odds and Ends::Chapter 2", { book_id: 1, node_id: 102, page: 31, tags: [ZORB], sched: learned(6, 0) });
add("truefalse", { question: "Conditioning on an event can make another event less likely.", answer: true, explanation: "Learning that a die shows an odd number makes a six impossible." }, "Odds and Ends::Chapter 2", { book_id: 1, node_id: 102, page: 32, tags: [ZORB] });
add("calculation", { question: "Two fair coins are tossed and at least one lands heads. What is the probability that both do?", answer: "1/3", unit: "", explanation: "Three equally likely cases remain: HH, HT, TH." }, "Odds and Ends::Chapter 2", { book_id: 1, node_id: 102, page: 33, tags: [ZORB], sched: learned(3, -1, 1) });
add("short_answer", { question: "Why does the way evidence is produced matter for what it tells you?", answer: "Because the same observation can be more or less likely under each hypothesis depending on how it came about.", rubric: "- The process that produced the evidence changes its likelihood under each hypothesis\n- So the same observation can support different conclusions", explanation: "Chapter 2's opening example." }, "Odds and Ends::Chapter 2", { book_id: 1, node_id: 101, page: 29, tags: [ZORB] });
add("fill_in", { text: "The probability of A given B is {{c1::P(A and B) / P(B)}}, defined when {{c2::P(B) > 0::a condition on B}}.", extra: "The definition of conditional probability." }, "Odds and Ends::Chapter 2", { book_id: 1, page: 30, tags: [ZORB], sched: (ord) => (ord === 0 ? learned(12, 9)(ord) : {}) });
add("self_check", { front: "What does a *likelihood ratio* compare?", back: "How probable the evidence is under one hypothesis against another.", extra: "" }, "Physics::Electrostatics", { sched: learned(25, 4) });
// Written for MathJax, as Anki's cards are: an align inside a line, a bare \vec as a subscript (lib/tex.ts).
add("both_ways", { front: "Coulomb's law", back: "$\\begin{align}F_\\vec{12} &= k \\dfrac{q_1 q_2}{r^2}\\end{align}$" }, "Physics::Electrostatics", { tags: ["physics::em", "exam"], sched: (ord) => (ord === 0 ? { stage: 1, due: now() - 2 * MIN, last_review: now() - 12 * MIN, stability: 0.4, difficulty: 6.1, reps: 1 } : {}) });
add("image_labels", { image: HEART_SVG, header: "Name the vessel marked.", extra: "", shapes: [{ ord: 1, shape: "rect", left: 0.45, top: 0.05, width: 0.1, height: 0.22, text: "Aorta" }, { ord: 2, shape: "rect", left: 0.61, top: 0.12, width: 0.08, height: 0.17, text: "Pulmonary artery" }] }, "Biology::Anatomy", { tags: ["anatomy"] });
add("self_check", { front: "水 (みず)", back: "water" }, "Languages::Japanese", { sched: learned(40, 12), flag: 3 });
add("self_check", { front: "火 (ひ)", back: "fire" }, "Languages::Japanese", { suspended: true, sched: learned(8, 2) });
// Due today, with a table on its back (cards keep the HTML Anki gave them).
add("self_check", { front: "Which way does the electric field point around a positive charge?", back: "<b>Away from it</b>, along lines leading outward.<br><table><tr><td>positive</td><td>outward</td></tr><tr><td>negative</td><td>inward</td></tr></table>", extra: "Field lines start on positive charges and end on negative ones." }, "Physics::Electrostatics", { sched: learned(10, -1) });
// Book 3 is Read only: no concepts, but the cards made while reading it count on Today. Added last, so the other decks keep their ids.
add("self_check", { front: "What is a river's long profile?", back: "The height of its bed drawn from source to mouth: steep near the source, flattening towards the sea." }, "Rivers and the Land", { book_id: 3, page: 13, tags: ["Rivers_and_the_Land::The_Long_Profile"], sched: learned(5, -1) });
add("self_check", { front: "What is a knickpoint?", back: "A step in a river's long profile, where hard rock crosses it or the sea level has fallen; waterfalls mark them." }, "Rivers and the Land", { book_id: 3, page: 15, tags: ["Rivers_and_the_Land::The_Long_Profile"] });

// A note type of the learner's own (mock_notetypes.ts has its API), two notes of it, and a
// self-check written the way such notes start out (one front holding every part), for "Change note
// type". A deck of their own, added last, so the other decks keep their ids.
const TIMELINE_CSS = `.card {
  text-align: center;
  line-height: 1.4;
}
.era {
  display: inline-block;
  margin-bottom: 14px;
  padding: 3px 11px;
  border: 1px solid currentColor;
  border-radius: 999px;
  font: 600 0.68rem/1.5 system-ui, sans-serif;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #8c6a3c;
}
.event {
  font-size: 1.45rem;
  font-weight: 600;
}
.date {
  font-size: 1.35rem;
  font-weight: 600;
  color: #9a5418;
}
.ask {
  margin-top: 8px;
  font-size: 0.95rem;
  font-style: italic;
  color: #8b8378;
}
hr {
  width: 40%;
  margin: 18px auto;
  border: 0;
  border-top: 1px solid #e0d3bf;
}
.why {
  max-width: 30em;
  margin: 10px auto 0;
  font-size: 1rem;
  line-height: 1.5;
  color: #5c5246;
}
.night_mode .era {
  color: #d9b27a;
}
.night_mode .date {
  color: #f0bd7e;
}
.night_mode .ask,
.night_mode .why {
  color: #b5aa9a;
}
.night_mode hr {
  border-top-color: #4a3f33;
}`;
const timeline: MockNoteType = {
  id: nextNoteType++,
  name: "Timeline",
  fields: ["Era", "Event", "Date", "Significance"],
  templates: [
    {
      name: "Event → Date",
      front: '{{#Event}}{{#Era}}<div class="era">{{Era}}</div>{{/Era}}\n<div class="event">{{Event}}</div>\n<div class="ask">When?</div>{{/Event}}',
      back: '{{FrontSide}}\n<hr id=answer>\n<div class="date">{{Date}}</div>\n{{#Significance}}<div class="why">{{Significance}}</div>{{/Significance}}',
    },
    {
      name: "Date → Event",
      front: '{{#Date}}{{#Era}}<div class="era">{{Era}}</div>{{/Era}}\n<div class="date">{{Date}}</div>\n<div class="ask">What happened?</div>{{/Date}}',
      back: '{{FrontSide}}\n<hr id=answer>\n<div class="event">{{Event}}</div>\n{{#Significance}}<div class="why">{{Significance}}</div>{{/Significance}}',
    },
  ],
  css: TIMELINE_CSS,
  source_ref: null,
  updated: now() - 30 * DAY,
};
noteTypes.push(timeline);
const note = (f: Record<string, string>) => f as unknown as CardFields;
add("custom", note({ Era: "Cosmos and Life", Event: "The Sun forms", Date: "About 4.6 billion years ago", Significance: "A second-generation star: the cloud it formed from held *heavy elements* made by earlier stars." }), "Big History", { note_type_id: timeline.id, sched: (ord) => (ord === 0 ? learned(9, -1) : learned(9, 6))(ord) });
add("custom", note({ Era: "Cosmos and Life", Event: "The first cells appear", Date: "About 3.8 billion years ago", Significance: "" }), "Big History", { note_type_id: timeline.id, sched: learned(30, 20) });
add("self_check", { front: "Cosmos and Life<br>First stars ignite<br>When? Why does it matter?", back: "About 13.6 billion years ago<br>Their cores forged the first elements heavier than helium" }, "Big History", { sched: learned(14, 9) });

// ---------------------------------------------------------------- rewards

const ACHIEVEMENTS: [string, string, string, string][] = [
  ["first", "sprout", "First steps", "Answer your first question"],
  ["attempts_100", "hundred", "Centurion", "Answer 100 questions"],
  ["attempts_1000", "books", "Bookworm", "Answer 1,000 questions"],
  ["attempts_10000", "library", "Library of Alexandria", "Answer 10,000 questions"],
  ["streak_3", "flame", "Warming up", "Reach a 3-day streak"],
  ["streak_7", "calendar", "A week of it", "Reach a 7-day streak"],
  ["streak_30", "moon", "Month of memory", "Reach a 30-day streak"],
  ["streak_100", "gem", "Centennial", "Reach a 100-day streak"],
  ["streak_365", "crown", "Year of learning", "Reach a 365-day streak"],
  ["goal_1", "target", "On target", "Meet your daily goal"],
  ["goal_30", "bow", "Sharpshooter", "Meet your daily goal on 30 days"],
  ["combo_25", "bolt", "In the flow", "Answer 25 questions in a row without a long pause"],
  ["combo_100", "wave", "Deep focus", "Answer 100 questions in a row without a long pause"],
  ["marathon", "runner", "Marathon", "Answer 100 questions in one sitting"],
  ["caught_up", "broom", "Inbox zero", "Practice everything that's due"],
  ["quick", "cookie", "Snack-sized", "Finish a quick session"],
  ["mature_1", "tree", "Taking root", "Get a card to a 3-week interval"],
  ["mature_100", "forest", "Forest", "Have 100 cards at 3-week intervals or longer"],
  ["level_10", "star", "Rising star", "Reach level 10"],
  ["level_25", "stars", "Shining", "Reach level 25"],
  ["night_owl", "owl", "Night owl", "Practice after midnight"],
  ["early_bird", "bird", "Early bird", "Practice before 7 am"],
  ["comeback", "handshake", "Welcome back", "Come back after 3 or more days away"],
];
const TITLES: [number, string][] = [
  [1, "Novice"],
  [5, "Apprentice"],
  [10, "Student"],
  [20, "Scholar"],
  [35, "Sage"],
  [50, "Polymath"],
  [75, "Luminary"],
  [100, "Grandmaster"],
];
const levelXp = (n: number) => 100 * (n - 1) + 25 * (n - 1) * (n - 2);
function levelOf(xp: number) {
  let n = 1;
  while (levelXp(n + 1) <= xp) n++;
  return { level: n, title: TITLES.filter(([at]) => at <= n).pop()![1], xp, into: xp - levelXp(n), need: levelXp(n + 1) - levelXp(n) };
}
const multiplier = (combo: number) => Math.min(1 + Math.floor(combo / 5) / 10, 2);

const game = {
  xp: 1840,
  streakDays: 5,
  freezes: 1,
  goal: 20,
  goalDay: "",
  today: 0,
  combo: 0,
  lastAt: 0,
  sitting: { attempts: 0, xp: 0, best_combo: 0, last: 0 },
  unlocked: { first: now() - 30 * DAY, streak_3: now() - 9 * DAY, goal_1: now() - 4 * DAY, early_bird: now() - 12 * DAY } as Record<string, number>,
  events: [] as RewardEvent[],
  nextEvent: 1,
  /** Reset XP and achievements was used: the streak counts only days after it (the calendar keeps every day). */
  reset: false,
};

function heatDays() {
  const out: { date: string; count: number }[] = [];
  const today = new Date(dayStart(now()));
  for (let i = 125; i >= 0; i--) {
    const d = new Date(today.getTime() - i * DAY);
    const count = i === 0 ? game.today : i < game.streakDays ? 12 + ((i * 7) % 15) : (i * 13) % 5 === 0 ? 0 : (i * 11) % 23;
    if (count) out.push({ date: d.toISOString().slice(0, 10), count });
  }
  return out;
}

function rewardsStatus(since?: number): Rewards {
  const today = new Date(dayStart(now()));
  const start = new Date(today.getTime() - (18 * 7 - 1) * DAY);
  const streak = game.reset ? (game.today ? 1 : 0) : game.streakDays - 1 + (game.today ? 1 : 0);
  const live = game.sitting.last && now() - game.sitting.last < 30 * MIN;
  const achievements: Achievement[] = ACHIEVEMENTS.map(([id, icon, name, desc]) => ({ id, icon, name, desc, unlocked_at: game.unlocked[id] ? game.unlocked[id] / 1000 : null }));
  return {
    enabled: true,
    ...levelOf(game.xp),
    streak,
    longest_streak: game.reset ? streak : Math.max(streak, 11),
    freezes: game.freezes,
    max_freezes: 2,
    freeze_every: 7,
    at_risk: streak > 0 && !game.today,
    lapsed: false,
    today: game.today,
    goal: game.goal,
    goal_met: game.today >= game.goal,
    combo: now() - game.lastAt < 2 * MIN ? game.combo : 0,
    multiplier: multiplier(now() - game.lastAt < 2 * MIN ? game.combo : 0),
    sitting: live ? { attempts: game.sitting.attempts, xp: game.sitting.xp, best_combo: game.sitting.best_combo } : null,
    heat: { start: start.toISOString().slice(0, 10), end: today.toISOString().slice(0, 10), days: heatDays(), frozen: game.reset ? [] : [new Date(today.getTime() - 8 * DAY).toISOString().slice(0, 10)] },
    achievements,
    last_event_id: game.nextEvent - 1,
    events: since === undefined ? [] : game.events.filter((e) => e.id > since),
  };
}

function earn(isNewCard: boolean): RewardEvent[] {
  const t = now();
  const out: RewardEvent[] = [];
  const push = (e: RewardEvent extends infer E ? (E extends unknown ? Omit<E, "id" | "at"> : never) : never) => {
    const full = { ...e, id: game.nextEvent++, at: t / 1000 } as RewardEvent;
    game.events.push(full);
    out.push(full);
  };
  game.combo = t - game.lastAt < 2 * MIN ? game.combo + 1 : 1;
  game.lastAt = t;
  if (!game.sitting.last || t - game.sitting.last >= 30 * MIN) game.sitting = { attempts: 0, xp: 0, best_combo: 0, last: t };
  game.sitting.attempts++;
  game.sitting.last = t;
  game.sitting.best_combo = Math.max(game.sitting.best_combo, game.combo);
  const before = levelOf(game.xp).level;
  const xp = Math.round((10 + (isNewCard ? 5 : 0)) * multiplier(game.combo));
  game.xp += xp;
  game.sitting.xp += xp;
  game.today++;
  push({ kind: "xp", xp, combo: game.combo, multiplier: multiplier(game.combo) });
  const lv = levelOf(game.xp);
  if (lv.level > before) push({ kind: "level", ...lv });
  if (game.combo % 5 === 0 && multiplier(game.combo) > multiplier(game.combo - 1)) push({ kind: "combo", combo: game.combo, multiplier: multiplier(game.combo) });
  const todayKey = new Date(dayStart(t)).toISOString().slice(0, 10);
  if (game.today >= game.goal && game.goalDay !== todayKey) {
    game.goalDay = todayKey;
    push({ kind: "goal", goal: game.goal });
  }
  return out;
}

// ---------------------------------------------------------------- practice

function record(c: MockCard, rating: CardRating, extra: Partial<CardReview>, t = now()): CardReview {
  const wasNew = c.stage === 0;
  const r: CardReview = { id: nextReview++, rating, confidence: null, verdict: null, source: "practice", reviewed_at: iso(t), duration_ms: 0, was_new: wasNew, ...extra };
  if (c.last_review !== null && t < c.last_review) {
    // Older than the card's last review (an answer synced from a phone): in its place, and the card replayed.
    c.reviews.push({ ...r, was_new: false });
    c.reviews.sort((a, b) => Date.parse(a.reviewed_at) - Date.parse(b.reviewed_at) || a.id - b.id);
    replay(c);
    return r;
  }
  c.reviews.push(r);
  Object.assign(c, after(c, rating, t));
  c.reps++;
  return r;
}

/** Replay a card's reviews from its introduction (schedule.rebuild_card). */
function replay(c: MockCard): void {
  const start = c.reviews.map((r) => r.was_new).lastIndexOf(true);
  Object.assign(c, { stage: 0, due: c.created, last_review: null, stability: null, difficulty: null, reps: 0, lapses: 0 });
  for (const r of c.reviews.slice(Math.max(start, 0))) {
    if (r.rating === 1 && c.stage === 2) c.lapses++;
    Object.assign(c, after(c, r.rating, Date.parse(r.reviewed_at)));
    c.reps++;
  }
}

const scheduleOf = (c: MockCard) => ({ state: STATES[c.stage], due: iso(c.due), in: c.stage ? interval(c.due - now()) : null, reps: c.reps, lapses: c.lapses });

function practiceCard(c: MockCard, t: number): PracticeCard {
  const data = shown(c);
  return {
    id: c.id,
    type: c.type,
    version: versionOf(data),
    varied: c.variant !== null && data.question !== dataOf(c).question,
    prompt: promptOf(data),
    deck: { id: c.deck_id, name: deckName(c.deck_id) },
    book_id: c.book_id,
    node_id: c.node_id,
    page: c.page,
    new: c.stage === 0,
    tier: tierOf(c, t),
    self_rated: SELF_RATED.includes(c.type),
    previews: previewsOf(c, t),
    retrievability: retrievability(c, t),
    flag: c.flag,
    tags: [...c.tags],
    note_type: noteTypeStyle(c),
  };
}

/** A note type's card: its note type's name and style sheet (api/cards.py: _note_type_style). */
function noteTypeStyle(c: MockCard): PracticeCard["note_type"] {
  const nt = c.type === "custom" ? noteTypeOf(c.note_type_id) : undefined;
  return nt ? { id: nt.id, name: nt.name, css: nt.css, template: c.ord + 1 } : null;
}

function versionShown(c: MockCard, version?: string): Record<string, unknown> {
  const now_ = shown(c);
  if (!version || version === versionOf(now_)) return now_;
  const original = dataOf(c);
  if (versionOf(original) === version) return original;
  return fail(409, "This card changed since it was shown. Load it again.");
}

function gradeShort(data: Record<string, unknown>, text: string) {
  const points = rubricLines(data);
  const words = new Set(text.toLowerCase().match(/[a-z]{5,}/g) ?? []);
  const marks = points.map((p) => ({ point_md: p, met: text.split(/\s+/).length >= 3 && (p.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((w) => words.has(w)).length >= 2, note: "" }));
  const score = marks.length ? marks.filter((m) => m.met).length / marks.length : 0;
  const verdict: CardVerdict = score >= 0.6 ? "correct" : score > 0 ? "partial" : "incorrect";
  return { verdict, grade: { score, points: marks, wrong_claims: [], feedback_md: verdict === "correct" ? "" : "You left out part of the idea." } };
}

const ratingFor = (verdict: CardVerdict, confidence: number | null): CardRating => (verdict === "incorrect" ? 1 : verdict === "partial" ? 2 : confidence === 1 ? 2 : confidence === 3 ? 4 : 3);

/** A new version for a calculation card after an answer, as the varier would write it. */
function vary(c: MockCard): void {
  if (c.type !== "calculation" || (c.fields as QuestionFields).varies === false) return;
  const f = c.fields as QuestionFields;
  c.variant = { ...f, question: "Three fair coins are tossed and at least one lands heads. What is the probability that all three do?", answer: "1/7", explanation: "Seven equally likely cases remain once TTT is ruled out." };
}

// ---------------------------------------------------------------- FSRS weights

const DEFAULT_WEIGHTS = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
/** min: lowered by the e2e (window.__marginMockFsrs) to try a fit. */
export const fsrs = { custom: false, min: 400 };
(globalThis as unknown as { __marginMockFsrs?: typeof fsrs }).__marginMockFsrs = fsrs;
function fsrsStatus() {
  return {
    custom: fsrs.custom,
    parameters: fsrs.custom ? DEFAULT_WEIGHTS.map((w, i) => +(w * (1 + ((i % 5) - 2) / 40)).toFixed(4)) : DEFAULT_WEIGHTS,
    optimizable_reviews: cards.reduce((n, c) => n + Math.max(c.reviews.length - 1, 0), 0),
    min_optimize_reviews: fsrs.min,
    can_optimize: true,
  };
}

// ---------------------------------------------------------------- statistics

function statsOf(scope: CardScope = {}): CardStats {
  const t = now();
  const here = cards.filter((c) => inScope(c, scope));
  const today = new Date(dayStart(t));
  const dayKey = (ms: number) => new Date(dayStart(ms)).toISOString().slice(0, 10);
  const reviews = here.flatMap((c) => c.reviews);
  const byDay = new Map<string, number>();
  for (const r of reviews) byDay.set(dayKey(Date.parse(r.reviewed_at)), (byDay.get(dayKey(Date.parse(r.reviewed_at))) ?? 0) + 1);
  const todays = reviews.filter((r) => Date.parse(r.reviewed_at) >= dayStart(t));
  const intervalDays = here.filter((c) => c.stage >= 2 && c.last_review !== null).map((c) => (c.due - c.last_review!) / DAY);
  const buckets = (vals: number[], edges: [string, number][]) => edges.map(([label, hi], i) => ({ label, count: vals.filter((v) => v < hi && (i === 0 || v >= edges[i - 1][1])).length }));
  const DAYS: [string, number][] = [
    ["< 1d", 1],
    ["1–2d", 3],
    ["3–6d", 7],
    ["1–2w", 14],
    ["2–4w", 28],
    ["1–3mo", 91],
    ["3–6mo", 182],
    ["6–12mo", 365],
    ["1–2y", 730],
    ["2y+", Infinity],
  ];
  const R: [string, number][] = [
    ["< 50%", 0.5],
    ["50–70%", 0.7],
    ["70–80%", 0.8],
    ["80–85%", 0.85],
    ["85–90%", 0.9],
    ["90–95%", 0.95],
    ["95–100%", 1.01],
  ];
  const rs = here.map((c) => retrievability(c, t)).filter((r): r is number => r !== null);
  const rate = (passed: number, total: number) => ({ passed, total, rate: total ? passed / total : null });
  const passed = reviews.filter((r) => r.rating > 1).length;
  const ret = { young: rate(passed, reviews.length), mature: rate(0, 0), all: rate(passed, reviews.length) };
  const days = [...byDay.entries()].sort().map(([date, count]) => ({ date, count }));
  return {
    today: { reviews: todays.length, minutes: Math.round(todays.reduce((s, r) => s + r.duration_ms, 0) / 6000) / 10, missed: todays.filter((r) => r.rating === 1).length, passed: todays.filter((r) => r.rating > 1).length, new: todays.filter((r) => r.was_new).length, pass_rate: todays.length ? todays.filter((r) => r.rating > 1).length / todays.length : null },
    counts: {
      new: here.filter((c) => c.stage === 0 && !c.suspended).length,
      learning: here.filter((c) => c.stage === 1 && !c.suspended).length,
      relearning: here.filter((c) => c.stage === 3 && !c.suspended).length,
      young: here.filter((c) => c.stage === 2 && !c.suspended && c.due - (c.last_review ?? 0) < 21 * DAY).length,
      mature: here.filter((c) => c.stage === 2 && !c.suspended && c.due - (c.last_review ?? 0) >= 21 * DAY).length,
      suspended: here.filter((c) => c.suspended).length,
      total: here.length,
    },
    calendar: { start: new Date(today.getTime() - 364 * DAY).toISOString().slice(0, 10), end: today.toISOString().slice(0, 10), days, streak: game.streakDays - 1, longest: 11, studied: days.length, span: days.length ? 120 : 0, studied_pct: days.length ? days.length / 120 : null },
    reviews: Array.from({ length: 30 }, (_v, i) => {
      const date = new Date(today.getTime() - (29 - i) * DAY).toISOString().slice(0, 10);
      const n = byDay.get(date) ?? 0;
      return { date, first: Math.min(n, 1), missed: Math.floor(n / 4), passed: Math.max(n - 1 - Math.floor(n / 4), 0), minutes: Math.round(n * 0.4 * 10) / 10 };
    }),
    forecast: Array.from({ length: 30 }, (_v, i) => ({ day: i, date: new Date(today.getTime() + i * DAY).toISOString().slice(0, 10), count: here.filter((c) => c.stage > 0 && !c.suspended && Math.max(Math.floor((dayStart(c.due) - today.getTime()) / DAY), 0) === i).length })),
    retention: { today: ret, week: ret, month: ret, year: ret },
    distributions: {
      interval: buckets(intervalDays, DAYS),
      stability: buckets(here.map((c) => c.stability).filter((s): s is number => !!s), DAYS),
      difficulty: Array.from({ length: 9 }, (_v, i) => ({ label: `${i + 1}–${i + 2}`, count: here.filter((c) => c.difficulty !== null && Math.min(Math.max(Math.floor(c.difficulty), 1), 9) === i + 1).length })),
      retrievability: buckets(rs, R),
    },
    estimated: { average_retrievability: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null, remembered: Math.round(rs.reduce((a, b) => a + b, 0)), scheduled: rs.length },
    added: Array.from({ length: 30 }, (_v, i) => {
      const date = new Date(today.getTime() - (29 - i) * DAY).toISOString().slice(0, 10);
      return { date, count: here.filter((c) => dayKey(c.created) === date).length };
    }),
    settings: { desired_retention: 0.9, custom_parameters: false, total_reviews: reviews.length, optimizable_reviews: Math.max(reviews.length - here.length, 0), min_optimize_reviews: 400 },
  };
}

// ---------------------------------------------------------------- the API

/** A custom card's note type by id: 422 without one, 404 for one that isn't there. */
function noteTypeFor(id: number | null | undefined): MockNoteType {
  if (id === null || id === undefined) return fail(422, "A card of a note type needs note_type_id.");
  return noteTypeOf(id) ?? fail(404, "note type not found");
}

function cleanType(type: string): CardType {
  const t = (ALIASES[type] ?? type) as CardType;
  return TYPES.includes(t) ? t : fail(422, `There is no card type '${type}'.`);
}

function checkFields(type: CardType, f: CardFields, nt?: NoteTypeLike): void {
  if (type === "custom" && !ords(type, f, nt).length) fail(422, "These fields make no card: every card's front is empty.");
  if ((type === "self_check" || type === "both_ways") && !plain((f as { front?: string }).front)) fail(422, "The front is empty.");
  if (type === "fill_in" && !ords(type, f).length) fail(422, "A fill-in-the-blank needs a blank: {{c1::text}}.");
  if (type === "image_labels" && !ords(type, f).length) fail(422, "Image labels need an image and at least one shape.");
  if (type === "choice" && ((f as QuestionFields).choices?.length ?? 0) < 2) fail(422, "A multiple-choice question needs choices and the index of the right one.");
}

// ---------------------------------------------------------------- search (a subset of cards/search.py)

const TYPE_NAMES: Record<string, true> = Object.fromEntries(["self_check", "both_ways", "fill_in", "image_labels", "choice", "truefalse", "calculation", "short_answer", "custom"].map((t) => [t, true]));
const SEARCH_HELP = "deck:, tag:, type:, note:, flag:, is:new / due / learn / review / suspended / reported, prop:ivl / due / reps / lapses, added:, rated:";

/** The words of a search: quoted phrases kept whole, a leading - negating. */
function terms(q: string): { neg: boolean; text: string }[] {
  const out: { neg: boolean; text: string }[] = [];
  for (const m of q.matchAll(/(-?)"([^"]*)"|(-?)(\S+)/g)) {
    const neg = (m[1] || m[3]) === "-";
    const text = (m[2] ?? m[4] ?? "").toLowerCase();
    if (text && text !== "and") out.push({ neg, text });
  }
  return out;
}

function compare(value: number, op: string, n: number): boolean {
  return op === ">" ? value > n : op === ">=" ? value >= n : op === "<" ? value < n : op === "<=" ? value <= n : op === "!=" ? value !== n : Math.abs(value - n) < 1e-9;
}

function matches(c: MockCard, text: string, t: number): boolean {
  const r = row(c);
  const glob = (pattern: string, value: string) => new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/_/g, ".") + "$", "i").test(value);
  const [key, ...rest] = text.split(":");
  const arg = rest.join(":");
  if (rest.length && key === "deck") return glob(arg, r.deck.name) || glob(arg + "::*", r.deck.name);
  if (rest.length && key === "tag") return r.tags.some((x) => glob(arg, x) || glob(arg + "::*", x));
  if (rest.length && key === "type") return r.type === (ALIASES[arg] ?? arg);
  if (rest.length && key === "note") {
    // Anki's note: a note type by name; a built-in type's name is that type, as type: is.
    const t = ALIASES[arg] ?? arg.replace(/[- ]/g, "_");
    if (t in TYPE_NAMES) return r.type === t;
    if (!arg) return fail(422, "note: needs a note type's name.");
    const nt = c.type === "custom" ? noteTypeOf(c.note_type_id) : undefined;
    return !!nt && glob(arg.replace(/\\(.)/g, "$1"), nt.name);
  }
  if (rest.length && key === "flag") return c.flag === Number(arg);
  if (rest.length && key === "is") {
    if (arg === "new") return c.stage === 0;
    if (arg === "due") return isDue(c, t);
    if (arg === "learn") return c.stage === 1 || c.stage === 3;
    if (arg === "review") return c.stage === 2 || c.stage === 3;
    if (arg === "suspended") return c.suspended;
    if (arg === "reported") return (c.reports?.length ?? 0) > 0;
    return fail(422, `Unknown is:${arg}. Try ${SEARCH_HELP}.`);
  }
  if (rest.length && key === "prop") {
    const m = /^(ivl|due|reps|lapses)(<=|>=|!=|=|<|>)(-?\d+(?:\.\d+)?)$/.exec(arg) ?? fail(422, `Can't read prop:${arg}. Try prop:ivl>30.`);
    const n = Number(m[3]);
    if (m[1] === "ivl") return r.interval_days !== null && compare(r.interval_days, m[2], n);
    if (m[1] === "due") return c.stage !== 0 && compare(Math.floor((dayStart(c.due) - dayStart(t)) / DAY), m[2], n);
    return compare(m[1] === "reps" ? c.reps : c.lapses, m[2], n);
  }
  if (rest.length && (key === "qid" || key === "cid")) return arg.split(",").map(Number).includes(c.id);
  if (rest.length && key === "added") return c.created >= dayStart(t) - (Number(arg) - 1) * DAY;
  if (rest.length && key === "rated") {
    const [days, rating] = arg.split(":").map(Number);
    return c.reviews.some((v) => Date.parse(v.reviewed_at) >= dayStart(t) - ((days || 1) - 1) * DAY && (!rating || v.rating === rating));
  }
  if (rest.length && !["front", "back", "text"].includes(key)) return fail(422, `Unknown search ${key}:. Try ${SEARCH_HELP}.`);
  return `${r.question} ${r.answer} ${r.tags.join(" ")}`.toLowerCase().includes(rest.length ? arg : text);
}

const SORT_KEYS: Record<string, (c: MockCard) => number | string> = {
  question: (c) => row(c).question.toLowerCase(),
  deck: (c) => deckName(c.deck_id).toLowerCase(),
  type: (c) => c.type,
  due: (c) => (c.stage ? c.due : 1e15 + c.created),
  interval: (c) => row(c).interval_days ?? -1,
  stability: (c) => c.stability ?? -1,
  difficulty: (c) => c.difficulty ?? -1,
  retrievability: (c) => retrievability(c, now()) ?? 2,
  reps: (c) => c.reps,
  lapses: (c) => c.lapses,
  added: (c) => c.created,
  modified: (c) => c.updated,
  reviewed: (c) => c.last_review ?? 0,
  tags: (c) => c.tags.join(" ").toLowerCase(),
  book: (c) => c.book_id ?? 0,
};

/** The cards a listing query finds, sorted (GET /api/cards before paging, and /api/cards/ids). */
function search(query: CardListQuery = {}): MockCard[] {
  const t = now();
  // Alternatives joined by "or" (parentheses are only grouping here).
  const groups = (query.q ?? "").replace(/[()]/g, " ").split(/\s+or\s+/i).map(terms);
  const found = cards.filter((c) => inScope(c, query)).filter((c) => groups.some((words) => words.every((w) => matches(c, w.text, t) !== w.neg)));
  const f = SORT_KEYS[query.sort ?? "added"] ?? fail(422, `sort is one of ${Object.keys(SORT_KEYS).join(", ")}`);
  return [...found].sort((a, b) => (f(a) < f(b) ? -1 : f(a) > f(b) ? 1 : a.id - b.id) * (query.desc ? -1 : 1));
}

/** For the other card mocks (mock_questions.ts, mock_drafts.ts, mock_anki.ts). */
export const cardStore = { cards, add, row, detail, deckId, deckName, cardOr404, search, ords, dataOf, now, plain, noteTypes, noteTypeOf, cleanNoteFields, remake, newNoteTypeId: () => nextNoteType++ };
export type { MockNoteType };
export type { MockCard };

// A collection the size of the owner's (?mockmany=1): to see paging stay quick.
try {
  if (new URLSearchParams(location.search).get("mockmany") === "1") {
    for (let i = 0; i < 2400; i++) add("self_check", { front: `Word ${i + 1}`, back: `Meaning ${i + 1}` }, `Bulk::Vocabulary ${1 + (i % 6)}`, { ageDays: 60 - (i % 60), tags: i % 3 ? ["vocab"] : ["vocab", "hard"] });
  }
} catch {
  /* no location: no extra cards */
}

export const mockCards: Pick<
  Api,
  | "decks"
  | "createDeck"
  | "renameDeck"
  | "deleteDeck"
  | "cards"
  | "cardTags"
  | "card"
  | "createCard"
  | "editCard"
  | "deleteCard"
  | "bulkCards"
  | "answerCard"
  | "revealCard"
  | "rateCardReview"
  | "cardStats"
  | "rewards"
  | "rewardsFinished"
  | "resetRewards"
  | "uploadMedia"
  | "cardFsrs"
  | "optimizeFsrs"
  | "resetFsrs"
> = {
  decks: () => delay(deckRows()),
  createDeck: (name) => {
    if (!name.split("::").some((p) => p.trim())) fail(422, "A deck needs a name.");
    const id = deckId(name);
    return delay(deckRows().find((d) => d.id === id)!);
  },
  renameDeck: (id, name) => {
    const d = decks.find((x) => x.id === id) ?? fail(404, "deck not found");
    const clean = name
      .split("::")
      .map((p) => p.trim())
      .filter(Boolean)
      .join("::");
    if (!clean) fail(422, "A deck needs a name.");
    if (clean.startsWith(d.name + "::")) fail(422, "A deck can't be moved into itself.");
    const old = d.name;
    for (const x of decks.filter((x) => x.name === old || x.name.startsWith(old + "::"))) x.name = clean + x.name.slice(old.length);
    if (clean.includes("::")) deckId(clean.slice(0, clean.lastIndexOf("::")));
    return delay(deckRows().find((r) => r.id === id)!);
  },
  deleteDeck: (id) => {
    const ids = subtree(id);
    if (!ids.length) fail(404, "deck not found");
    const held = cards.filter((c) => ids.includes(c.deck_id)).length;
    if (held) fail(409, `This deck holds ${held} card${held === 1 ? "" : "s"}. Move or delete them first.`);
    for (let i = decks.length - 1; i >= 0; i--) if (ids.includes(decks[i].id)) decks.splice(i, 1);
    return delay({ deleted_cards: 0 });
  },
  cards: (query = {}) => {
    const found = search(query);
    const offset = query.offset ?? 0;
    return delay({ total: found.length, cards: found.slice(offset, offset + (query.limit ?? 100)).map(row) });
  },
  cardTags: () => delay([...new Set(cards.flatMap((c) => c.tags))].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))),
  card: (id) => delay(detail(cardOr404(id))),
  createCard: (body) => {
    const type = cleanType(body.type);
    const nt = type === "custom" ? noteTypeFor(body.note_type_id) : undefined;
    const fields = nt ? cleanNoteFields(nt, body.fields) : body.fields;
    checkFields(type, fields, nt);
    const made = add(type, fields, body.deck_id ? deckName(body.deck_id) || fail(404, "deck not found") : (body.deck ?? "Default"), { book_id: body.book_id ?? null, node_id: body.node_id ?? null, page: body.page ?? null, tags: body.tags ?? [], ageDays: 0, note_type_id: nt?.id ?? null });
    return delay({ group_id: made[0].group_id, cards: made.map(row) });
  },
  editCard: (id, body) => {
    const c = cardOr404(id);
    const group = cards.filter((x) => x.group_id === c.group_id);
    if ((body.fields || body.type || body.note_type_id !== undefined) && (body.type ? cleanType(body.type) : c.type) === "custom") {
      // A note type's card: its group remade (another note type moves it there).
      const nt = noteTypeFor(body.note_type_id ?? c.note_type_id);
      if (body.varies !== undefined) fail(422, "Only calculation and multiple-choice cards get new versions.");
      const fields = cleanNoteFields(nt, body.fields ?? c.fields);
      checkFields("custom", fields, nt);
      remake(c.group_id, "custom", fields, nt.id);
    } else if (body.fields || body.type || body.varies !== undefined) {
      const type = body.type ? cleanType(body.type) : c.type;
      const fields = structuredClone(body.fields ?? c.fields);
      if (body.varies !== undefined) {
        if (type !== "calculation" && type !== "choice") fail(422, "Only calculation and multiple-choice cards get new versions.");
        (fields as QuestionFields).varies = body.varies;
      }
      checkFields(type, fields);
      for (const x of group) Object.assign(x, { type, fields: structuredClone(fields), note_type_id: null, variant: null, updated: now() });
    }
    if (body.tags) for (const x of group) x.tags = [...body.tags];
    if (body.deck_id !== undefined || body.deck !== undefined) c.deck_id = body.deck_id ?? deckId(body.deck!);
    if (body.suspended !== undefined) c.suspended = body.suspended;
    if (body.flag !== undefined) c.flag = body.flag >= 0 && body.flag <= 7 ? body.flag : fail(422, "A flag is 0 (none) to 7.");
    if (body.book_id !== undefined) c.book_id = body.book_id;
    if (body.node_id !== undefined) c.node_id = body.node_id;
    if (body.page !== undefined) c.page = body.page;
    c.updated = now();
    return delay(detail(c));
  },
  deleteCard: (id) => {
    cardOr404(id);
    cards.splice(
      cards.findIndex((c) => c.id === id),
      1,
    );
    return delay({ deleted: 1 });
  },
  bulkCards: (body) => {
    const chosen = cards.filter((c) => body.ids.includes(c.id));
    for (const c of chosen) {
      if (body.action === "suspend" || body.action === "unsuspend") c.suspended = body.action === "suspend";
      else if (body.action === "flag") c.flag = body.flag ?? 0;
      else if (body.action === "move") c.deck_id = body.deck_id ?? deckId(body.deck ?? "Default");
      else if (body.action === "forget") Object.assign(c, { stage: 0, due: now(), last_review: null, stability: null, difficulty: null, reps: 0, lapses: 0 });
      else if (body.action === "set_due" && c.stage !== 0) {
        const lo = body.days_from ?? fail(422, "Give a number of days (0 is today), or a range like 3 to 7.");
        const hi = body.days_to ?? lo;
        if (lo < 0 || hi < lo) fail(422, "Give a number of days (0 is today), or a range like 3 to 7.");
        const days = lo + Math.floor(Math.random() * (hi - lo + 1));
        Object.assign(c, { stage: 2, due: days === 0 ? now() : dayStart(now()) + days * DAY });
      }
      else if (body.action === "add_tags") c.tags = [...new Set([...c.tags, ...(body.tags ?? [])])];
      else if (body.action === "remove_tags") c.tags = c.tags.filter((t) => !(body.tags ?? []).includes(t));
    }
    if (body.action === "delete") for (const c of chosen) cards.splice(cards.indexOf(c), 1);
    return delay({ changed: body.action === "set_due" ? chosen.filter((c) => c.stage !== 0).length : chosen.length });
  },
  answerCard: (id, body) => {
    const c = cardOr404(id);
    const data = versionShown(c, body.version);
    if (SELF_RATED.includes(c.type)) fail(409, "You rate this card yourself: reveal it, then rate it.");
    if (![1, 2, 3].includes(body.confidence)) fail(422, "Tap how sure you are first.");
    const t = now();
    const previews = previewsOf(c, t);
    const isNewCard = c.stage === 0;
    let verdict: CardVerdict;
    let grade: CardAnswerResult["grade"] = null;
    const r = body.response as { choice?: number; value?: boolean; text?: string };
    if (c.type === "choice") {
      if (typeof r.choice !== "number") fail(422, "Pick one of the choices.");
      verdict = r.choice === data.answer ? "correct" : "incorrect";
    } else if (c.type === "truefalse") {
      if (typeof r.value !== "boolean") fail(422, "Answer true or false.");
      verdict = r.value === data.answer ? "correct" : "incorrect";
    } else if (c.type === "calculation") {
      const given = parseAnswer(String(r.text ?? ""));
      const expected = typeof data.answer === "number" ? data.answer : parseAnswer(String(data.answer));
      const tol = typeof data.tolerance === "number" ? data.tolerance : 0.01 * Math.abs(expected);
      verdict = Math.abs(given - expected) <= tol + 1e-12 ? "correct" : "incorrect";
    } else {
      if (!String(r.text ?? "").trim()) fail(422, "Write an answer, or show the answer instead.");
      ({ verdict, grade } = gradeShort(data, String(r.text)));
    }
    const rating = ratingFor(verdict, body.confidence);
    const review = record(c, rating, { confidence: body.confidence, verdict, duration_ms: body.duration_ms ?? 0 });
    const events = earn(isNewCard);
    vary(c);
    return delay({ review_id: review.id, verdict, rating, pending: false, answer: answerOf(data), grade, previews, schedule: scheduleOf(c), rewards: events }, 260);
  },
  revealCard: (id, body = {}) => {
    const c = cardOr404(id);
    const data = versionShown(c, body.version);
    const t = now();
    const previews = previewsOf(c, t);
    const isNewCard = c.stage === 0;
    const review = record(c, 1, { duration_ms: body.duration_ms ?? 0 });
    const events = earn(isNewCard);
    return delay({ review_id: review.id, verdict: null, rating: 1 as CardRating, pending: SELF_RATED.includes(c.type), answer: answerOf(data), grade: null, previews, schedule: scheduleOf(c), rewards: events });
  },
  rateCardReview: (reviewId, body) => {
    const c = cards.find((x) => x.reviews.some((r) => r.id === reviewId)) ?? fail(404, "review not found");
    const r = c.reviews.find((x) => x.id === reviewId)!;
    if (body.rating === undefined && body.verdict === undefined) fail(422, "Give a rating or a verdict.");
    r.rating = body.rating ?? ratingFor(body.verdict!, r.confidence);
    if (body.verdict) r.verdict = body.verdict;
    replay(c);
    return delay({ review_id: reviewId, rating: r.rating, verdict: r.verdict, schedule: scheduleOf(c) });
  },
  cardStats: (scope = {}) => delay(statsOf(scope), 180),
  rewards: (since) => delay(rewardsStatus(since)),
  rewardsFinished: (body) => {
    const before = game.nextEvent - 1;
    const t = now();
    const add = (id: string) => {
      if (game.unlocked[id]) return;
      game.unlocked[id] = t;
      const [, icon, name, desc] = ACHIEVEMENTS.find((a) => a[0] === id)!;
      game.events.push({ id: game.nextEvent++, at: t / 1000, kind: "achievement", achievement: id, icon, name, desc });
    };
    if (body.caught_up) add("caught_up");
    if (body.quick) add("quick");
    return delay(rewardsStatus(before));
  },
  // rewards.py::reset: everything earned starts over; the reviews themselves stay.
  resetRewards: () => {
    Object.assign(game, { xp: 0, freezes: 1, goalDay: "", today: 0, combo: 0, lastAt: 0, unlocked: {}, reset: true });
    game.sitting = { attempts: 0, xp: 0, best_combo: 0, last: 0 };
    return delay(rewardsStatus());
  },
  cardFsrs: () => delay(fsrsStatus()),
  optimizeFsrs: () => {
    const reviews = cards.reduce((n, c) => n + Math.max(c.reviews.length - 1, 0), 0);
    if (reviews < fsrs.min) fail(409, `There are ${reviews} reviews to learn from; fitting needs at least ${fsrs.min} (reviews of cards after their first). Until then FSRS's defaults are a better bet.`);
    fsrs.custom = true;
    return delay({ ...fsrsStatus(), changed: true }, 900);
  },
  resetFsrs: () => {
    fsrs.custom = false;
    return delay({ ...fsrsStatus(), changed: true });
  },
  uploadMedia: (file, filename) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: filename ?? (file instanceof File ? file.name : "image"), url: String(reader.result) });
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    }),
};
