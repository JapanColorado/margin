// Mock of the learner side: the plan, Today's two doors, Practice (one question at a time),
// the prepare job, settings, and the memory and calibration reports.
//
// Book 1 ("Odds & Ends") is a book in mid-course: a saved plan, reviews due, sections to read and
// reports with data. Book 2 is brand new: no reviews, nothing to read until its material has
// been written ("Prepare now").

import {
  Api,
  CalibrationLedger,
  CalibrationLevel,
  ConfigField,
  ConfigValue,
  ConfigView,
  GraphNode,
  ItemView,
  MemoryReport,
  Plan,
  PlanForecast,
  CardSection,
  PracticeBookScope,
  PracticeCard,
  PracticeChapterScope,
  PracticeCounts,
  PracticeForecastDay,
  PracticeItemEntry,
  PracticeNext,
  PracticeReason,
  PracticeScope,
  PracticeScopes,
  ReadingStats,
  RetentionBin,
  Settings,
  TodayBook,
  TodayView,
  Weather,
} from "./types";
import {
  CALIBRATION_LEVELS,
  DAY,
  addItem,
  books,
  chapterTitles,
  cite,
  delay,
  deriveBook,
  dueAtOf,
  fail,
  flagUnknown,
  forgetPlacement,
  restorePlacement,
  graphs,
  isLearned,
  isMastered,
  items,
  jobs,
  learners,
  morePractice,
  recallOf,
  retired,
  sealedTests,
  startJob,
  testStatus,
  tickJobs,
  weatherOf,
  wilson,
  preparing,
} from "./mock";
import { moreJobFor, moreJobs, resumeUnit, unitFor } from "./mock_reader";
import { CardPlace, cardSide, deckSubtree, earnAttempt, hasTag } from "./mock_cards";

// ---------- fixtures: material on the knowledge map's own nodes ----------

function cloneItem(fromItem: number, itemId: number, nodeId: number, role: ItemView["role"] = "variant") {
  const src = items[fromItem];
  addItem({ ...src, view: { ...src.view, item_id: itemId, node_id: nodeId, role } });
}

// An economics concept, added because the fixture map has none: its practice is every way of
// answering on a figure (e2e/graph.cjs), and it is the third section to read on Today.
export const SCENE_NODE = 49;
graphs[1].nodes.push({
  id: SCENE_NODE,
  chapter_id: 12,
  chapter_number: 12,
  name: "The tax wedge",
  kind: "representation",
  description: "A per-unit tax separates the price buyers pay from the price sellers keep, and shrinks the quantity traded.",
  p_mastery: null,
  state: "unknown",
  n_items: 1,
  studied_at: null,
  learner: null,
});
graphs[1].citations[SCENE_NODE] = [cite(490, 232, "12.5 A tax in the diagram", "…a specific tax shifts the supply curve up by the amount of the tax…")];

cloneItem(1201, 5101, 21); // two dice, sum at least 10
cloneItem(1202, 5102, 21); // positive test
cloneItem(1301, 5111, 43); // free throws

addItem({
  // It names a figure of the book, shown above the question (e2e/practice.cjs, offline.cjs).
  view: {
    item_id: 5201,
    node_id: 17,
    role: "variant",
    kind: "numeric",
    title: null,
    setup_md: "The bag of Figure 5.1 holds 4 red and 6 blue marbles. You draw one, put it back, and draw again.",
    question_md: "What is the probability that both draws are red?",
    answer: { kind: "probability", unit: null, hint: null },
    options_md: null,
    book_figures: [{ unit_id: 301, block: 2, label: "Figure 5.1" }],
  },
  exact: () => 0.16,
  mistakes: [{ value: 0.4, why_md: "$0.4$ is the chance of red on one draw; both draws have to be red." }],
  solution_md: "The first marble goes back, so the draws are independent and the probabilities multiply: $0.4 \\times 0.4 = 0.16$.",
  citations: [cite(170, 49, "5.1 The multiplication rule", "If A and B are independent, Pr(A & B) = Pr(A) × Pr(B).")],
  sealed: false,
});
addItem({
  view: {
    item_id: 5202,
    node_id: 15,
    role: "variant",
    kind: "choice",
    title: null,
    setup_md: "A fair roulette wheel has landed on red five times in a row.",
    question_md: "Which statement about the next spin is true?",
    answer: null,
    options_md: ["Black is now more likely, to even things out.", "Red is now more likely: the wheel is on a streak.", "Red is exactly as likely as on any other spin."],
  },
  correctIndex: 2,
  mistakes: [{ option: 0, why_md: "The wheel has no memory of the last five spins: nothing pushes it back towards black." }],
  solution_md: "The spins are independent: the wheel has no memory of the last five. Runs like this are what a fair wheel produces; they do not have to be paid back.",
  citations: [cite(150, 40, "4.2 The gambler's fallacy", "A fair process has no memory: past outcomes do not change the chances of future ones.")],
  sealed: false,
});

const free = (seconds: number | null) => ({ seconds });
addItem({
  view: { item_id: 5203, node_id: 3, role: "recall", kind: "free", title: null, setup_md: "", question_md: "From memory: in the three-door game, why does the host opening a goat door make switching better than staying?", answer: null, options_md: null, free: free(null) },
  solution_md: "The host knows where the car is and never opens that door, so his choice is not random. Your first pick is right one time in three and nothing he does changes that, so the other closed door carries the remaining $\\tfrac23$.",
  rubric: {
    points: [
      { point_md: "The host knows where the car is and never opens that door, so his choice is not random", keys: /know|never (open|reveal|show)|not random|avoid|constrain|(can't|cannot|won't) (open|reveal|show)|deliberate/i },
      { point_md: "The first pick stays at $\\tfrac13$, so the other closed door carries $\\tfrac23$", keys: /1\/3|one[ -]third|2\/3|two[ -]thirds|twice/i },
    ],
    wrong: [{ re: /\b(is|are|it's|becomes?) (now )?(50[\s/-]?50|equally likely|a coin flip)/i, claim: "The two closed doors are not equally likely." }],
  },
  citations: [cite(11, 12, "1.2 The Monty Hall problem", "The host's choice is constrained by where the prize is, so his opening a door carries information.")],
  sealed: false,
});
// More review fixtures (the second offline batch draws on them).
addItem({
  view: { item_id: 5501, node_id: 17, role: "variant", kind: "numeric", title: null, setup_md: "$\\Pr(A) = 0.3$, $\\Pr(B) = 0.5$, and the two events are independent.", question_md: "What is $\\Pr(A \\,\\&\\, B)$?", answer: { kind: "probability", unit: null, hint: null }, options_md: null },
  exact: () => 0.15,
  solution_md: "Independent events multiply: $0.3 \\times 0.5 = 0.15$.",
  citations: [],
  sealed: false,
});
cloneItem(1102, 5502, 3); // host opens a door at random
addItem({
  view: { item_id: 5503, node_id: 15, role: "recall", kind: "free", title: null, setup_md: "", question_md: "In two sentences: why is the gambler's fallacy a fallacy?", answer: null, options_md: null, free: free(null) },
  solution_md: "Independent trials have no memory, so a run of one outcome does not change the chances on the next trial. Long-run frequencies settle because later trials swamp the run, not because anything makes up for it.",
  rubric: {
    points: [
      { point_md: "Independent trials have no memory: the past does not change the next trial's chances", keys: /memory|independen|(does not|doesn't|do not|don't) (change|affect)/i },
      { point_md: "Frequencies even out by swamping, not by compensation", keys: /swamp|dilut|long run|not.*(compensat|made up|paid back)/i },
    ],
  },
  citations: [],
  sealed: false,
  graderDown: true, // the first answer finds the grader unreachable: the self-scoring path
});
addItem({
  view: { item_id: 5504, node_id: 18, role: "variant", kind: "numeric", title: null, setup_md: "One card is drawn from a standard 52-card deck.", question_md: "What is the probability that it is a king or a queen?", answer: { kind: "probability", unit: null, hint: "Fractions are fine." }, options_md: null },
  exact: () => 8 / 52,
  solution_md: "A card cannot be both, so the probabilities add: $\\tfrac{4}{52} + \\tfrac{4}{52} = \\tfrac{8}{52} \\approx 0.154$.",
  citations: [],
  sealed: false,
});
cloneItem(1101, 5505, 3);

// ---------- Practice: the queue (learner/queue.py on the server) ----------

/** A concept whose section can be read next (the server's learner/reading.py choice). */
interface FrontierOption {
  node_id: number;
  name: string;
  description: string;
  chapter_id: number;
  chapter_title: string;
  chapter_number: number | null;
  unit_id: number | null;
  unit_title: string | null;
  minutes: number;
}

const bookOfNode = (nodeId: number): number => Number(Object.entries(graphs).find(([, g]) => g.nodes.some((n) => n.id === nodeId))?.[0] ?? fail(404, "Concept not found"));
const bookOfChapter = (chapterId: number): number => (books.find((b) => b.chapters.some((c) => c.id === chapterId)) ?? fail(404, "Chapter not found")).id;

/** Due reviews in book 1, most overdue first. */
const REVIEW: { id: number; reason: PracticeReason }[] = [
  { id: 5201, reason: "due" },
  { id: 5202, reason: "overconfident" },
  { id: 5203, reason: "shaky" },
  { id: 5503, reason: "due" }, // its first answer finds the grader unreachable
];
/** Practice on a concept once its section has been read (Today's "Continue reading"). */
const PRACTICE: Record<number, number[]> = {
  21: [5101, 5102],
  43: [5111],
  // "The tax wedge": every way of answering on a figure, and a numeric item with a drawing (e2e/graph.cjs).
  [SCENE_NODE]: [5601, 5602, 5603, 5604, 5605, 5606],
};
/** Items answered in Practice since the page loaded: they leave the queue. */
export const answered = new Set<number>();

interface Slot {
  id: number;
  context: PracticeItemEntry["context"];
  reason: PracticeReason;
}

const servable = (id: number) => !!items[id] && !items[id].sealed && !retired.has(id) && !answered.has(id);

/** One book's concepts in a Practice scope: all of them, or some chapters and concepts. */
interface ConceptPart {
  bookId: number;
  chapters: number[];
  nodes: number[];
}

/** A concept answered in Practice (since the page loaded: the mock's whole history). */
const introduced = (nodeId: number) => [...answered].some((id) => items[id]?.view.node_id === nodeId);

/** What is left of today's allowance of new concepts, across every book. */
function newConceptsLeft(): number {
  const perDay = config.fields["review.new_concepts_per_day"].value as number;
  const today = Object.keys(PRACTICE).filter((n) => introduced(Number(n))).length;
  return Math.max(perDay - today, 0);
}

function slotsOf(bookId: number, part: { chapters?: number[]; nodes?: number[] } = {}): { slots: Slot[]; counts: PracticeCounts } {
  const chosen = part.nodes ?? [];
  const narrowed = (part.chapters?.length ?? 0) + chosen.length > 0;
  const holds = (nodeId: number | null) => {
    if (nodeId === null) return false;
    if (!narrowed) return true;
    return chosen.includes(nodeId) || (part.chapters ?? []).includes(findNode(nodeId)?.chapter_id ?? -1);
  };
  const taken = new Set<number>();
  const slots: Slot[] = [];
  const nodes = { review: new Set<number>(), practice: new Set<number>() };
  let later = 0;
  if (bookId === 1) {
    for (const r of REVIEW) {
      const nid = items[r.id]?.view.node_id ?? null;
      if (!servable(r.id) || !holds(nid)) continue;
      slots.push({ id: r.id, context: "review", reason: r.reason });
      taken.add(r.id);
      nodes.review.add(nid as number);
    }
    // Today's allowance of new concepts (learner/practice.py): a concept never answered in
    // Practice enters only while it lasts; the rest wait for later days (new_later).
    let newLeft = newConceptsLeft();
    for (const [nid, ids] of Object.entries(PRACTICE)) {
      const node = Number(nid);
      if (!nodeOf(node).studied_at || !holds(node)) continue;
      if (!introduced(node)) {
        if (newLeft <= 0) {
          later++;
          continue;
        }
        newLeft--;
      }
      for (const id of ids) {
        if (!servable(id) || taken.has(id)) continue;
        slots.push({ id, context: "practice", reason: learners.get(node)?.stability ? "shaky" : "new" });
        taken.add(id);
        nodes.practice.add(node);
      }
    }
  }
  let extra = 0;
  if (narrowed) {
    // The rest of the unanswered problems in what was chosen: a whole chapter offers only the
    // concepts already read or known; a concept chosen offers its own.
    for (const it of Object.values(items)) {
      const id = it.view.item_id;
      const nid = it.view.node_id;
      if (it.view.role !== "variant" || !servable(id) || taken.has(id) || !holds(nid) || nid === null || !nodesOf(bookId).some((n) => n.id === nid)) continue;
      if (!chosen.includes(nid) && !nodeOf(nid).studied_at && !isLearned(learners.get(nid) ?? ({ p: 0 } as never))) continue;
      slots.push({ id, context: "practice", reason: "extra" });
      taken.add(id);
      extra++;
    }
  }
  return { slots, counts: { due: nodes.review.size, practice: nodes.practice.size, prove: 0, extra, cards_due: 0, cards_new: 0, cards_total: 0, answered_today: answered.size, new_later: later } };
}

const empty = (s: PracticeScope) => !(s.decks?.length || s.books?.length || s.chapters?.length || s.tags?.length || s.nodes?.length);

/** The books whose concepts a scope holds (learner/practice.py: Mix.concept_scopes). */
/** A Read-only book's concepts are not practised (its cards are). */
const studied = (bookId: number) => books.find((b) => b.id === bookId)?.mode !== "read";

function conceptParts(s: PracticeScope): ConceptPart[] {
  return conceptPartsAll(s).filter((p) => studied(p.bookId));
}

function conceptPartsAll(s: PracticeScope): ConceptPart[] {
  if (empty(s)) return books.filter((b) => graphs[b.id]).map((b) => ({ bookId: b.id, chapters: [], nodes: [] }));
  const whole = (s.books ?? []).filter((b) => books.some((x) => x.id === b));
  const parts = new Map<number, ConceptPart>();
  for (const ch of s.chapters ?? []) {
    const b = bookOfChapter(ch);
    if (whole.includes(b)) continue;
    if (!parts.has(b)) parts.set(b, { bookId: b, chapters: [], nodes: [] });
    parts.get(b)!.chapters.push(ch);
  }
  for (const n of s.nodes ?? []) {
    const b = bookOfNode(n);
    if (whole.includes(b)) continue;
    if (!parts.has(b)) parts.set(b, { bookId: b, chapters: [], nodes: [] });
    parts.get(b)!.nodes.push(n);
  }
  return [...whole.map((b) => ({ bookId: b, chapters: [], nodes: [] })), ...parts.values()];
}

/** The chapter a card is in: its concept's, or (linked to none that the map knows) the one its page is in. */
function cardChapter(c: CardPlace): number | null {
  const byNode = c.node_id !== null ? findNode(c.node_id)?.chapter_id : undefined;
  if (byNode !== undefined) return byNode;
  if (c.book_id === null || c.page === null) return null;
  const page = c.page + 1;
  return books.find((b) => b.id === c.book_id)?.chapters.find((ch) => ch.page_start <= page && page <= ch.page_end)?.id ?? null;
}

/** Whether a scope holds a card (cards.store.Scope.sql). */
function holdsCard(s: PracticeScope): (c: CardPlace) => boolean {
  if (empty(s)) return () => true;
  return (c) =>
    Boolean(
      s.decks?.some((d) => deckSubtree(d).includes(c.deck_id)) ||
        (c.book_id !== null && s.books?.includes(c.book_id)) ||
        s.tags?.some((t) => hasTag(c, t)) ||
        (c.node_id !== null && s.nodes?.includes(c.node_id)) ||
        (s.chapters?.length && s.chapters.includes(cardChapter(c) ?? -1)),
    );
}

function checkScope(s: PracticeScope) {
  for (const b of s.books ?? []) bookOf(b);
  for (const ch of s.chapters ?? []) bookOfChapter(ch);
  for (const n of s.nodes ?? []) nodeOf(n);
  const deckIds = new Set(cardSide.decks().map((d) => d.id));
  for (const d of s.decks ?? []) if (!deckIds.has(d)) fail(404, "deck not found");
}

function practiceCounts(s: PracticeScope): PracticeCounts {
  const holds = holdsCard(s);
  const out: PracticeCounts = { due: 0, practice: 0, prove: 0, extra: 0, new_later: 0, ...cardSide.counts(holds), answered_today: answered.size + cardSide.answeredToday(holds) };
  for (const part of conceptParts(s)) {
    const c = slotsOf(part.bookId, part).counts;
    out.due += c.due;
    out.practice += c.practice;
    out.prove += c.prove;
    out.extra += c.extra;
    out.new_later += c.new_later;
  }
  return out;
}

/** The last concept item answered in Practice, with when (ms). */
let lastItem: { node: number; at: number } | null = null;

function practiceNext(scope: PracticeScope): PracticeNext {
  checkScope(scope);
  const parts = conceptParts(scope);
  const oneBook = empty(scope) || scope.decks?.length || scope.tags?.length ? null : new Set(parts.map((p) => p.bookId)).size === 1 ? parts[0].bookId : null;
  type Waiting = { tier: string; key: number; item?: { slot: Slot; bookId: number }; card?: PracticeCard };
  const rank = ["due", "fresh", "prove", "new", "extra", "ahead"];
  const waiting: Waiting[] = [];
  for (const part of parts) {
    slotsOf(part.bookId, part).slots.forEach((sl, i) => {
      // The fixture's reviews stand for recall chances a little below what the due cards have.
      const tier = sl.reason === "extra" ? "extra" : sl.context === "review" ? "due" : sl.context === "practice" ? "fresh" : "prove";
      waiting.push({ tier, key: tier === "due" ? 0.2 + i * 0.05 : i, item: { slot: sl, bookId: part.bookId } });
    });
  }
  for (const w of cardSide.waiting(holdsCard(scope))) waiting.push({ tier: w.tier, key: w.key, card: w.card });
  waiting.sort((a, b) => rank.indexOf(a.tier) - rank.indexOf(b.tier) || a.key - b.key);
  // The card answered last waits for any other question; the concept answered last for another in its tier.
  const lastCard = cardSide.lastAnswered();
  const last = lastCard && (!lastItem || lastCard.at >= lastItem.at) ? { card: lastCard.id } : lastItem ? { node: lastItem.node } : null;
  const isLast = (w: Waiting) => (last?.card !== undefined && w.card?.id === last.card) || (last?.node !== undefined && w.item !== undefined && items[w.item.slot.id].view.node_id === last.node);
  let pick = waiting[0];
  if (pick && isLast(pick)) {
    const first = pick;
    pick = waiting.find((w) => !isLast(w) && (first.card !== undefined || w.tier === first.tier)) ?? first;
  }
  const counts = practiceCounts(scope);
  if (!pick) return { next: null, counts, book_id: oneBook };
  if (pick.card) return { next: { kind: "card", reason: pick.tier as "due" | "new" | "ahead", card: pick.card }, counts, book_id: oneBook };
  const sl = pick.item!.slot;
  const view = flagUnknown(items[sl.id].view);
  const nid = view.node_id as number;
  const n = nodeOf(nid);
  return { next: { kind: "item", context: sl.context, reason: sl.reason, repeat: false, node_id: nid, node_name: n.name, chapter_id: n.chapter_id, book_id: pick.item!.bookId, item: view }, counts, book_id: oneBook };
}

/** The picker's tree (learner/practice.py: scopes). */
function practiceScopes(): PracticeScopes {
  const left = cardSide.newLeft();
  const places = cardSide.places();
  const slotsIn = new Map<number, number>();
  for (const b of books) {
    if (!graphs[b.id] || !studied(b.id)) continue;
    // One a concept, as the counts are (the mock's slots are questions, several to a concept).
    const seen = new Set<number>();
    for (const sl of slotsOf(b.id).slots) {
      const node = items[sl.id].view.node_id as number;
      const ch = findNode(node)?.chapter_id;
      if (ch === undefined || sl.reason === "extra" || seen.has(node)) continue;
      seen.add(node);
      slotsIn.set(ch, (slotsIn.get(ch) ?? 0) + 1);
    }
  }
  const tally = (pred: (c: CardPlace) => boolean) => {
    const here = places.filter(pred);
    return { due: here.filter((c) => c.due).length, new: here.filter((c) => c.isNew).length, total: here.length };
  };
  const out: PracticeBookScope[] = [];
  for (const b of books) {
    const chapters: PracticeChapterScope[] = [];
    for (const ch of b.chapters) {
      const t = tally((c) => cardChapter(c) === ch.id);
      const hasNodes = studied(b.id) && graphs[b.id]?.nodes.some((n) => n.chapter_id === ch.id);
      if (!hasNodes && !t.total) continue;
      chapters.push({ id: ch.id, number: ch.number, title: ch.title, due: (slotsIn.get(ch.id) ?? 0) + t.due, new: Math.min(t.new, left), sections: [] });
    }
    const loose: CardSection[] = [];
    const tags = new Map<string, CardSection>();
    for (const c of places) {
      if (c.book_id !== b.id) continue;
      for (const tag of c.tags) {
        const parts = tag.split("::");
        for (let i = 2; i <= parts.length; i++) {
          const t = parts.slice(0, i).join("::");
          const sec = tags.get(t) ?? { tag: t, name: parts[i - 1].replace(/_/g, " "), parent: i > 2 ? parts.slice(0, i - 1).join("::") : null, due: 0, new: 0, total: 0, page: c.page };
          sec.due += c.due ? 1 : 0;
          sec.new += c.isNew ? 1 : 0;
          sec.total++;
          if (c.page !== null && (sec.page === null || c.page < sec.page)) sec.page = c.page;
          tags.set(t, sec);
        }
      }
    }
    const sorted = [...tags.values()].sort((x, y) => (x.page ?? 1e9) - (y.page ?? 1e9) || x.tag.split("::").length - y.tag.split("::").length);
    const rootChapter = new Map<string, number | null>();
    for (const sec of sorted) {
      const root = sec.tag.split("::").slice(0, 2).join("::");
      if (!rootChapter.has(root)) rootChapter.set(root, cardChapter({ id: 0, deck_id: 0, book_id: b.id, node_id: null, page: sec.page, tags: [] }));
      const home = chapters.find((ch) => ch.id === rootChapter.get(root));
      (home ? home.sections : loose).push({ ...sec, new: Math.min(sec.new, left) });
    }
    const t = tally((c) => c.book_id === b.id);
    if (!chapters.length && !t.total) continue;
    const conceptDue = b.chapters.reduce((n, ch) => n + (slotsIn.get(ch.id) ?? 0), 0);
    out.push({ id: b.id, title: b.title, due: conceptDue + t.due, new: Math.min(t.new, left), chapters, sections: loose });
  }
  const all = tally(() => true);
  return {
    all: { due: [...slotsIn.values()].reduce((a, b) => a + b, 0) + all.due, new: Math.min(all.new, left) },
    decks: cardSide.decks().map((d) => ({ ...d, new: Math.min(d.new, left) })),
    books: out,
    new_left_today: left,
    new_per_day: cardSide.newPerDay,
  };
}

function practiceForecast(scope: PracticeScope, days: number): PracticeForecastDay[] {
  const cardDays = cardSide.forecast(holdsCard(scope), days);
  const concepts = new Array(days).fill(0);
  for (const part of conceptParts(scope)) {
    dueForecast(part.bookId, days).forEach((d, i) => (concepts[i] += d.n_due));
  }
  // The fixture's reviews waiting now are due today.
  concepts[0] = Math.max(concepts[0], practiceCounts(scope).due);
  return Array.from({ length: days }, (_v, i) => ({ date: dayOf(i), concepts: concepts[i], cards: cardDays[i] }));
}

/** What an offline batch carries (learner/practice.py: batch): the queue as it stands in a scope,
 * both sides, in Practice's order, without answers. */
export function practiceBatch(scope: PracticeScope): (Omit<PracticeItemEntry, "book_id"> & { book_id: number } | { kind: "card"; reason: "due" | "new" | "ahead"; card: PracticeCard })[] {
  checkScope(scope);
  const rank = ["due", "fresh", "prove", "new", "extra", "ahead"];
  type Waiting = { tier: string; key: number; item?: { slot: Slot; bookId: number }; card?: PracticeCard };
  const waiting: Waiting[] = [];
  const parts = conceptParts(scope);
  for (const part of parts) {
    slotsOf(part.bookId, part).slots.forEach((sl, i) => {
      const tier = sl.reason === "extra" ? "extra" : sl.context === "review" ? "due" : sl.context === "practice" ? "fresh" : "prove";
      waiting.push({ tier, key: tier === "due" ? 0.2 + i * 0.05 : i, item: { slot: sl, bookId: part.bookId } });
    });
  }
  for (const w of cardSide.waiting(holdsCard(scope), undefined, true)) waiting.push({ tier: w.tier, key: w.key, card: w.card });
  waiting.sort((a, b) => rank.indexOf(a.tier) - rank.indexOf(b.tier) || a.key - b.key);
  const out: ReturnType<typeof practiceBatch> = [];
  const itemEntry = (id: number, context: PracticeItemEntry["context"], reason: PracticeReason, bookId: number) => {
    const view = items[id].view;
    const node = nodeOf(view.node_id as number);
    return { kind: "item" as const, context, reason, repeat: false, node_id: node.id, node_name: node.name, chapter_id: node.chapter_id, book_id: bookId, item: { ...view, can_mark_unknown: false } };
  };
  for (const w of waiting) {
    if (w.card) out.push({ kind: "card", reason: w.tier as "due" | "new" | "ahead", card: w.card });
    else out.push(itemEntry(w.item!.slot.id, w.item!.slot.context, w.item!.slot.reason, w.item!.bookId));
  }
  // Book 1's review on a figure, answered by placing a point: carried after the rest.
  if (parts.some((p) => p.bookId === 1 && !p.chapters.length && !p.nodes.length) && servable(5607)) out.push(itemEntry(5607, "review", "due", 1));
  return out;
}

// ---------- Today ----------

/**
 * The Read door: the unit Book.resume names (learner/ahead.py::next_place), in either mode. A
 * Study book with nothing prepared yet offers none here (its line says to prepare it first).
 */
function nextReading(bookId: number): TodayBook["read"] {
  const plain = !studied(bookId);
  if (!plain && !prepared.has(bookId)) return null;
  const u = resumeUnit(bookId, true);
  if (!u) return null;
  const ch = bookOf(bookId).chapters.find((c) => c.id === u.chapter_id);
  const fresh = plain ? [] : u.concepts.filter((c) => { const n = findNode(c.node_id); return !n || (!n.studied_at && n.state === "unknown"); }).map((c) => c.name);
  return { unit_id: u.id, unit_title: u.title, chapter_id: u.chapter_id, chapter_title: u.chapter_title, chapter_number: ch?.number ?? null, est_minutes: u.est_minutes, n_units: 1, new_concepts: fresh, prepared: plain || u.status !== "text" };
}

function todayBook(bookId: number): TodayBook {
  const book = bookOf(bookId);
  const plain = !studied(bookId);
  const c = learnerCounts(bookId);
  const needs = plain ? { review: 0, study: 0 } : (stockNeeds[bookId] ?? { review: 0, study: 0 });
  const front = plain ? [] : frontier(bookId);
  // The next sections whose questions are still to be written (two ahead of the reading).
  const units = prepared.has(bookId) ? Math.min(2, front.filter((f) => unitFor(f.node_id)?.plain).length) : nodesOf(bookId).length ? 2 : 0;
  const chapters = deriveBook(book).chapters.filter((ch) => !ch.matter);
  return {
    book_id: bookId,
    title: book.title,
    mode: book.mode,
    read: nextReading(bookId),
    practice: practiceCounts({ books: [bookId] }),
    concepts: plain ? { total: 0, learned: 0, mastered: 0 } : { total: nodesOf(bookId).length, learned: c.learned, mastered: c.mastered },
    sections: { total: chapters.reduce((n, ch) => n + (ch.reading?.n_units ?? 0), 0), read: chapters.reduce((n, ch) => n + (ch.reading?.n_read ?? 0), 0) },
    chapters: { total: chapters.length, read: chapters.filter((ch) => ch.reading?.read).length },
    plan: planView(bookId),
    placement_check: plain ? [] : (deriveBook(book).diagnostic_bank.check_chapter_ids ?? []),
    unseen_test: plain ? null : unseenReady(bookId),
    stock: {
      review_needed: needs.review,
      units_needed: plain ? 0 : units,
      pools_needed: needs.study,
      text_needed: 0,
      job_id: plain ? null : (activePrepare(bookId)?.id ?? null),
      spent_today_usd: bookId === 1 ? 0.42 : 0,
      auto: settings.prepare_auto,
    },
  };
}

// ---------- helpers over the knowledge map ----------

const nodesOf = (bookId: number): GraphNode[] => graphs[bookId]?.nodes ?? [];
const findNode = (id: number): GraphNode | undefined => {
  for (const g of Object.values(graphs)) {
    const n = g.nodes.find((x) => x.id === id);
    if (n) return n;
  }
  return undefined;
};
const nodeOf = (id: number): GraphNode => findNode(id) ?? fail(404, "Concept not found");
const bookOf = (bookId: number) => books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
const dayOf = (offsetDays = 0) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

function learnerCounts(bookId: number) {
  let learned = 0;
  let mastered = 0;
  let due = 0;
  let dueTomorrow = 0;
  let verified = 0;
  const weather: Record<Weather, number> = { fog: 0, clear: 0, cloudy: 0, rain: 0, storm: 0 };
  const now = Date.now();
  for (const n of nodesOf(bookId)) {
    const st = learners.get(n.id);
    if (!st) {
      // Placed by a diagnostic, never retrieved: a belief without a memory.
      if (n.p_mastery !== null && n.p_mastery >= 0.8) learned++;
      weather.fog++;
      continue;
    }
    if (isLearned(st)) learned++;
    if (isMastered(st)) mastered++;
    if (st.transferVerified) verified++;
    const dueAt = dueAtOf(st);
    if (dueAt !== null && dueAt <= now) due++;
    if (dueAt !== null && dueAt <= now + DAY) dueTomorrow++;
    weather[weatherOf(recallOf(st, now))]++;
  }
  return { learned, mastered, due, dueTomorrow, verified, weather };
}

function dueForecast(bookId: number, days: number): { date: string; n_due: number }[] {
  const now = Date.now();
  const dues = nodesOf(bookId)
    .map((n) => learners.get(n.id))
    .map((st) => (st ? dueAtOf(st) : null))
    .filter((d): d is number => d !== null);
  return Array.from({ length: days }, (_v, d) => {
    const lo = now + d * DAY;
    const hi = now + (d + 1) * DAY;
    return { date: dayOf(d), n_due: dues.filter((x) => (d === 0 ? x < hi : x >= lo && x < hi)).length };
  });
}

// ---------- settings ----------

const settings: Settings = {
  timezone: "",
  push: false,
  reminder_at: "",
  calibration_levels: CALIBRATION_LEVELS,
  target_retention: 0.9,
  prepare_auto: true,
};

// ---------- configuration (config.toml as the Settings page edits it) ----------

const f = (value: ConfigValue, kind: ConfigField["kind"], min: number | null = null, max: number | null = null, choices: string[] | null = null): ConfigField => ({
  value, default: Array.isArray(value) ? [...value] : value, locked: null, kind, min, max, choices,
});
const MODELS = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const ROLE_DEFAULTS: [string, string, string][] = [
  ["structure", "claude-haiku-5-5", "low"], ["transcribe", "claude-haiku-5-5", "low"], ["cartographer", "claude-sonnet-5-5", "high"],
  ["smith", "claude-sonnet-5-5", "high"], ["solver", "claude-opus-5-5", "medium"], ["grader", "claude-haiku-5-5", "low"],
  ["varier", "claude-sonnet-5-5", "medium"],
  ["maker", "claude-sonnet-5-5", "medium"],
  ["chat", "claude-opus-5-5", "medium"], ["titler", "claude-haiku-5-5", "low"], ["narrator", "claude-haiku-5-5", "low"],
];
const config: ConfigView = {
  path: "~/.local/share/margin/config.toml",
  fields: {
    "auth.mode": f("subscription", "enum", null, null, ["subscription", "api_key"]),
    "limits.max_job_usd": f(40, "float", 0.5, 1000),
    "limits.concurrency": { ...f(3, "int", 1, 8), value: 4, locked: "MARGIN_CONCURRENCY" }, // one value set by the environment, to show the lock
    "limits.transcribe": f("auto", "enum", null, null, ["auto", "all", "none"]),
    "chat.monthly_usd": f(50, "float", 0, 1000),
    "prepare.auto": f(true, "bool"),
    "prepare.max_usd_per_day": f(3, "float", 0, 100),
    "prepare.lookahead_days": f(3, "int", 1, 14),
    "prepare.ahead_units": f(2, "int", 1, 4),
    "prepare.formula_cards": f(true, "bool"),
    "review.target_retention": f(0.9, "float", 0.7, 0.97),
    "review.stock": f(2, "int", 0, 6),
    "review.new_concepts_per_day": f(5, "int", 0, 100),
    "review.max_reviews_per_day": f(50, "int", 0, 9999),
    "calibration.levels": f([...CALIBRATION_LEVELS], "floats", 0.01, 0.99),
    "session.minutes": f(45, "int", 10, 240),
    "diagnostic.time_budget_min": f(30, "int", 5, 120),
    "diagnostic.max_items": f(40, "int", 5, 120),
    "stage0.words_per_concept": f(1200, "int", 300, 5000),
    "stage0.max_concepts": f(30, "int", 3, 60),
    "stage0.variants_per_concept": f(3, "int", 1, 6),
    "stage0.sealed_fraction": f(0.25, "float", 0, 0.5),
    "tests.chapters_per_test": f(5, "int", 1, 30),
    "tests.delay_days": f(7, "int", 0, 90),
    "cards.new_per_day": f(20, "int", 0, 500),
    "cards.desired_retention": f(0.9, "float", 0.7, 0.99),
    "cards.variants": f(true, "bool"),
    "rewards.enabled": f(true, "bool"),
    "rewards.daily_goal": f(20, "int", 1, 500),
    "read_aloud.voice": f("af_heart", "enum", null, null, ["af_heart", "af_bella", "af_nicole", "af_sarah", "am_michael", "am_fenrir", "am_puck", "bf_emma", "bf_isabella", "bm_george", "bm_fable"]),
    "read_aloud.speed": f(2.3, "float", 0.5, 3),
    "read_aloud.skip_silence": f(true, "bool"),
    "read_aloud.gpu": f("T4", "enum", null, null, ["T4", "L4", "G4", "A100"]),
  },
  roles: ROLE_DEFAULTS.map(([role, model, effort]) => ({ role, model, effort, default_model: model, default_effort: effort, model_locked: null, effort_locked: null })),
  models: MODELS,
  efforts: ["low", "medium", "high", "xhigh", "max"],
  api_key: { source: null, hint: null },
  token: { set: false, locked: null },
};
let storedKey: string | null = null;

/** For the chats mock: where the API key comes from (null: none), and this month's limit. */
export const mockApiKeySource = (): "env" | "stored" | null => config.api_key.source;
export const mockChatLimit = (): number => config.fields["chat.monthly_usd"].value as number;

function checkValue(key: string, v: ConfigValue): ConfigValue {
  const fd = config.fields[key];
  const inRange = (x: unknown, int: boolean): number => {
    if (typeof x !== "number" || !Number.isFinite(x)) fail(422, `${key} must be a number`);
    const n = x as number;
    if (int && !Number.isInteger(n)) fail(422, `${key} must be a whole number`);
    if ((fd.min !== null && n < fd.min) || (fd.max !== null && n > fd.max)) fail(422, `${key} must be between ${fd.min} and ${fd.max}`);
    return n;
  };
  if (fd.kind === "int" || fd.kind === "float") return inRange(v, fd.kind === "int");
  if (fd.kind === "bool") return typeof v === "boolean" ? v : fail(422, `${key} must be true or false`);
  if (fd.kind === "enum") return fd.choices?.includes(v as string) ? v : fail(422, `${key} must be one of ${fd.choices?.join(", ")}`);
  if (!Array.isArray(v)) fail(422, `${key} must be a list of numbers`);
  const xs = (v as number[]).map((x) => inRange(x, fd.kind === "ints"));
  if (key === "calibration.levels" && (xs.length !== 3 || xs.some((x, i) => i > 0 && x < xs[i - 1]))) fail(422, "calibration.levels must go up from low to high");
  return fd.kind === "ints" ? Array.from(new Set(xs)).sort((a, b) => a - b) : xs;
}

export const mockConfig: Pick<Api, "config" | "saveConfig"> = {
  config: () => delay(config),
  saveConfig: (body) => {
    const values = body.values ?? {};
    const next = structuredClone(config);
    for (const [key, raw] of Object.entries(values)) {
      const [table, name] = key.split(".");
      if (key === "server.token") {
        next.token.set = !!raw;
        continue;
      }
      if (table === "models" || table === "effort") {
        const r = next.roles.find((x) => x.role === name) ?? fail(422, `${key} cannot be changed from the Settings page`);
        if (table === "models") r.model = raw === null ? r.default_model : String(raw);
        else r.effort = raw === null ? r.default_effort : next.efforts.includes(String(raw)) ? String(raw) : fail(422, `${key} must be one of ${next.efforts.join(", ")}`);
        continue;
      }
      const fd = next.fields[key] ?? fail(422, `${key} cannot be changed from the Settings page`);
      if (fd.locked) fail(422, `${key} is set by the environment variable ${fd.locked}, which wins over config.toml. Unset it where Margin is started to change it here.`);
      fd.value = raw === null ? fd.default : checkValue(key, raw);
    }
    const role = (n: string) => next.roles.find((r) => r.role === n)?.model;
    if (role("smith") === role("solver")) fail(422, "The blind solver must be a different model from the author (smith), or the check stops being independent.");
    if (body.api_key !== undefined) {
      const k = body.api_key.trim();
      if (k && (k.length < 20 || /\s/.test(k))) fail(422, "That does not look like an API key.");
      if (!k && next.fields["auth.mode"].value === "api_key") fail(422, "There is no API key: paste one first, or set ANTHROPIC_API_KEY where Margin is started.");
      storedKey = k || null;
    }
    if (next.fields["auth.mode"].value === "api_key" && !storedKey) fail(422, "There is no API key: paste one first, or set ANTHROPIC_API_KEY where Margin is started.");
    next.api_key = storedKey ? { source: "stored", hint: `…${storedKey.slice(-4)}` } : { source: null, hint: null };
    Object.assign(config, next);
    // The learner settings read three of these.
    settings.target_retention = config.fields["review.target_retention"].value as number;
    settings.prepare_auto = config.fields["prepare.auto"].value as boolean;
    settings.calibration_levels = [...(config.fields["calibration.levels"].value as number[])] as [number, number, number];
    return delay(config);
  },
};

// ---------- plan ----------

interface StoredPlan {
  goal_chapter_ids: number[];
  goal_node_ids: number[];
  daily_minutes: number;
  days_per_week: number;
  exam_date: string | null;
  is_default: boolean;
}
const plans: Record<number, StoredPlan> = {
  1: { goal_chapter_ids: [6, 7, 8, 11], goal_node_ids: [], daily_minutes: 45, days_per_week: 5, exam_date: dayOf(75), is_default: false },
};
const planOf = (bookId: number): StoredPlan => plans[bookId] ?? { goal_chapter_ids: [], goal_node_ids: [], daily_minutes: 45, days_per_week: 5, exam_date: null, is_default: true };

/** The goal nodes and everything they rest on, prerequisites first; null for the whole book. */
function pathNodes(bookId: number, plan: StoredPlan): number[] | null {
  if (plan.goal_chapter_ids.length === 0 && plan.goal_node_ids.length === 0) return null;
  const g = graphs[bookId];
  if (!g) return [];
  const want = new Set<number>(plan.goal_node_ids);
  for (const n of g.nodes) if (plan.goal_chapter_ids.includes(n.chapter_id)) want.add(n.id);
  const stack = Array.from(want);
  while (stack.length) {
    const cur = stack.pop() as number;
    for (const e of g.edges) {
      if (e.type === "prerequisite" && e.dst === cur && !want.has(e.src)) {
        want.add(e.src);
        stack.push(e.src);
      }
    }
  }
  // In the fixture graphs a prerequisite always has the lower id, so id order is a valid study order.
  return g.nodes.filter((n) => want.has(n.id)).map((n) => n.id);
}

const MINUTES_PER_CONCEPT = 11.5;
const REVIEW_MINUTES = 9;

function planForecast(bookId: number, plan: StoredPlan): PlanForecast {
  const path = pathNodes(bookId, plan) ?? nodesOf(bookId).map((n) => n.id);
  let learned = 0;
  let mastered = 0;
  for (const id of path) {
    const st = learners.get(id);
    const p = st ? st.p : (nodeOf(id).p_mastery ?? 0);
    if (p >= 0.8) learned++;
    if (st && isMastered(st)) mastered++;
  }
  const remaining = path.length - learned;
  const minutesLeft = Math.round(remaining * MINUTES_PER_CONCEPT);
  const perSession = Math.max(5, plan.daily_minutes - REVIEW_MINUTES);
  const sessionsLeft = Math.ceil(minutesLeft / perSession);
  const date = remaining === 0 ? null : dayOf(Math.ceil((sessionsLeft / plan.days_per_week) * 7));
  return {
    n_path: path.length,
    n_learned: learned,
    n_mastered: mastered,
    n_remaining: remaining,
    minutes_per_concept: MINUTES_PER_CONCEPT,
    minutes_left: minutesLeft,
    review_minutes_per_session: REVIEW_MINUTES,
    sessions_left: sessionsLeft,
    date,
    on_track: plan.exam_date === null ? null : date === null || date <= plan.exam_date,
  };
}

function planView(bookId: number): Plan {
  const plan = planOf(bookId);
  return { book_id: bookId, ...plan, path_node_ids: pathNodes(bookId, plan), forecast: planForecast(bookId, plan) };
}

// ---------- material: what is ready to be learned ----------

/** Book 2 has nothing written yet; a prepare job changes that. */
export const prepared = new Set<number>([1]);
const stockNeeds: Record<number, { review: number; study: number }> = { 1: { review: 4, study: 2 }, 2: { review: 0, study: 3 } };
const activePrepare = (bookId: number) => jobs.find((j) => j.book_id === bookId && j.kind === "prepare" && (j.status === "queued" || j.status === "running" || j.status === "paused"));

/** Candidates for "what to read next", in order. */
function frontierIds(bookId: number): number[] {
  if (!prepared.has(bookId)) return [];
  if (bookId === 1) return [21, 43, SCENE_NODE].filter((id) => !nodeOf(id).studied_at);
  return nodesOf(bookId)
    .filter((n) => n.state === "unknown" && !n.studied_at)
    .slice(0, 2)
    .map((n) => n.id);
}

function frontier(bookId: number): FrontierOption[] {
  const book = bookOf(bookId);
  return frontierIds(bookId).map((id) => {
    const n = nodeOf(id);
    const ch = book.chapters.find((c) => c.id === n.chapter_id);
    // Choosing a concept means reading the section that introduces it; minutes are its reading time.
    const u = unitFor(id);
    return { node_id: id, name: n.name, description: n.description, chapter_id: n.chapter_id, chapter_title: ch?.title ?? "", chapter_number: n.chapter_number, unit_id: u?.unit_id ?? null, unit_title: u?.unit_title ?? null, minutes: u?.minutes ?? MINUTES_PER_CONCEPT };
  });
}

// ---------- measures ----------

function emptyLevels(): CalibrationLevel[] {
  return ([1, 2, 3] as const).map((level) => ({ level, stated: CALIBRATION_LEVELS[level - 1], n: 0, observed: null, ci_low: null, ci_high: null }));
}
function level(lv: 1 | 2 | 3, n: number, k: number): CalibrationLevel {
  const [lo, hi] = wilson(k, n);
  return { level: lv, stated: CALIBRATION_LEVELS[lv - 1], n, observed: n ? k / n : null, ci_low: lo, ci_high: hi };
}
function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t.getTime() - yearStart) / DAY + 1) / 7)).padStart(2, "0")}`;
}

/** The book's unseen test across the chapters read, once ready (learner/unseen.py): Today's line. */
function unseenReady(bookId: number): TodayBook["unseen_test"] {
  const t = sealedTests.find((x) => x.kind === "span" && x.book_id === bookId && testStatus(x).status === "available");
  return t ? { id: t.id, label: t.label } : null;
}

/** Sections read and time spent, by book and chapter (GET /api/stats/reading). */
function readingStats(bookId?: number): ReadingStats {
  const list = (bookId === undefined ? books : [bookOf(bookId)]).map((b0) => {
    const b = deriveBook(b0);
    const chapters = b.chapters.map((c) => ({
      chapter_id: c.id,
      number: c.number,
      title: c.title,
      sections: c.reading?.n_units ?? 0,
      sections_read: c.reading?.n_read ?? 0,
      seconds: Math.round(c.study.total_seconds),
      completed_at: c.study.completed_at,
    }));
    const sum = (k: "sections" | "sections_read" | "seconds") => chapters.reduce((n, c) => n + c[k], 0);
    return { book_id: b.id, title: b.title, mode: b.mode, sections: sum("sections"), sections_read: sum("sections_read"), seconds: sum("seconds"), last_read_at: b.last_read_at, chapters: chapters.filter((c) => c.sections_read > 0 || c.seconds >= 1) };
  });
  const shown = bookId === undefined ? list.filter((b) => b.chapters.length > 0) : list;
  return { books: shown.sort((a, b) => (b.last_read_at ?? "").localeCompare(a.last_read_at ?? "")) };
}

/** One book's memory report, or (no book) every Study book's together: book 1's curves, the counts summed. */
function memoryReport(bookId?: number): MemoryReport {
  if (bookId === undefined) {
    const study = books.filter((b) => b.mode === "study").map((b) => memoryReport(b.id));
    const one = memoryReport(1);
    const add = (k: "n_learned" | "n_mastered" | "n_transfer_verified" | "n_nodes") => study.reduce((n, r) => n + r[k], 0);
    const weather = Object.fromEntries(Object.keys(one.weather).map((w) => [w, study.reduce((n, r) => n + r.weather[w as Weather], 0)])) as Record<Weather, number>;
    return { ...one, weather, n_learned: add("n_learned"), n_mastered: add("n_mastered"), n_transfer_verified: add("n_transfer_verified"), n_nodes: add("n_nodes") };
  }
  const c = learnerCounts(bookId);
  const base = {
    weather: c.weather,
    n_learned: c.learned,
    n_mastered: c.mastered,
    n_transfer_verified: c.verified,
    n_nodes: nodesOf(bookId).length,
    target_retention: settings.target_retention,
  };
  if (bookId !== 1) {
    return { n_reviews: 0, retention_curve: [], model_calibration: { n: 0, bins: [], brier: null, brier_baseline: null, skill: null, log_loss: null, mean_predicted: null, mean_observed: null }, ...base };
  }
  const bin = (lo: number, hi: number | null, n: number, recalled: number, predicted: number, success: number): RetentionBin => {
    const k = Math.round(recalled * n);
    const [ciLo, ciHi] = wilson(k, n) as [number, number];
    return { days_lo: lo, days_hi: hi, n, recalled: k / n, ci_low: ciLo, ci_high: ciHi, predicted_recall: predicted, predicted_success: success };
  };
  const cal = (lo: number, hi: number, n: number, predicted: number, observed: number) => {
    const k = Math.round(observed * n);
    const [ciLo, ciHi] = wilson(k, n) as [number, number];
    return { p_lo: lo, p_hi: hi, n, predicted, observed: k / n, ci_low: ciLo, ci_high: ciHi };
  };
  return {
    n_reviews: 214,
    retention_curve: [bin(0, 1, 38, 0.95, 0.96, 0.93), bin(1, 3, 52, 0.9, 0.92, 0.89), bin(3, 7, 47, 0.87, 0.89, 0.86), bin(7, 14, 39, 0.82, 0.86, 0.83), bin(14, 30, 26, 0.77, 0.83, 0.8), bin(30, 90, 12, 0.67, 0.78, 0.75)],
    model_calibration: {
      n: 241,
      bins: [cal(0, 0.5, 14, 0.41, 0.43), cal(0.5, 0.6, 18, 0.56, 0.5), cal(0.6, 0.7, 29, 0.65, 0.69), cal(0.7, 0.8, 46, 0.75, 0.72), cal(0.8, 0.9, 71, 0.85, 0.86), cal(0.9, 1, 63, 0.94, 0.92)],
      brier: 0.142,
      brier_baseline: 0.171,
      skill: 1 - 0.142 / 0.171,
      log_loss: 0.452,
      mean_predicted: 0.79,
      mean_observed: 0.78,
    },
    ...base,
  };
}

function calibrationLedger(bookId?: number): CalibrationLedger {
  if (bookId !== undefined && bookId !== 1) {
    return { n: 0, brier: null, overconfidence: null, levels: emptyLevels(), by_topic: [], trend: [] };
  }
  const title = (id: number) => chapterTitles[id - 1] ?? `Chapter ${id}`;
  const trendRows: [number, number, number][] = [
    [38, 0.24, 0.15],
    [52, 0.21, 0.11],
    [57, 0.19, 0.08],
    [61, 0.17, 0.05],
    [54, 0.16, 0.03],
  ];
  return {
    n: 262,
    brier: 0.178,
    overconfidence: 0.058,
    levels: [level(1, 61, 27), level(2, 118, 80), level(3, 83, 70)],
    by_topic: [
      { chapter_id: 4, title: title(4), number: 4, n: 41, brier: 0.231, overconfidence: 0.142, accuracy: 0.68 },
      { chapter_id: 5, title: title(5), number: 5, n: 66, brier: 0.183, overconfidence: 0.071, accuracy: 0.76 },
      { chapter_id: 1, title: title(1), number: 1, n: 58, brier: 0.171, overconfidence: 0.04, accuracy: 0.78 },
      { chapter_id: 3, title: title(3), number: 3, n: 49, brier: 0.152, overconfidence: -0.021, accuracy: 0.84 },
      { chapter_id: 2, title: title(2), number: 2, n: 48, brier: 0.158, overconfidence: -0.052, accuracy: 0.81 },
    ],
    trend: trendRows.map(([n, brier, overconfidence], i) => ({ week: isoWeek(new Date(Date.now() - (trendRows.length - 1 - i) * 7 * DAY)), n, brier, overconfidence })),
  };
}

// ---------- the API ----------

const PREPARE_STAGES = ["the next sections' reading", "practice problems", "review problems"];
/** Answering a unit's last question, or Practice running out after some answers, tops up material. */
export function maybePrepare(bookId: number) {
  if (settings.prepare_auto && bookId === 1 && !activePrepare(1) && stockNeeds[1].review + stockNeeds[1].study > 0) {
    startJob("prepare", 1, { durationMs: 8000, stages: PREPARE_STAGES, onDone: () => (stockNeeds[1] = { review: 0, study: 0 }) });
  }
}

preparing.maybe = maybePrepare;

export const mockLearn = {
  today: () => {
    tickJobs();
    const view: TodayView = {
      day: dayOf(),
      books: books.filter((b) => (graphs[b.id] || b.mode === "read") && b.chapters.length > 0).map((b) => todayBook(b.id)),
      practice: practiceCounts({}),
    };
    return delay(view);
  },

  practiceNext: (scope: PracticeScope) => {
    const out = practiceNext(scope);
    const whole = scope.books?.length === 1 && !(scope.decks?.length || scope.chapters?.length || scope.tags?.length || scope.nodes?.length) ? scope.books[0] : null;
    if (out.next === null && out.counts.answered_today > 0 && whole !== null) maybePrepare(whole);
    return delay(out);
  },
  practiceScopes: () => delay(practiceScopes()),
  practiceForecast: (scope: PracticeScope, days = 7) => {
    checkScope(scope);
    return delay(practiceForecast(scope, days));
  },

  plan: (bookId) => {
    bookOf(bookId);
    return delay(planView(bookId));
  },
  savePlan: (bookId, body) => {
    const book = bookOf(bookId);
    if (!(body.daily_minutes >= 5 && body.daily_minutes <= 240)) fail(422, "daily_minutes must be between 5 and 240");
    if (!(body.days_per_week >= 1 && body.days_per_week <= 7)) fail(422, "days_per_week must be between 1 and 7");
    if (body.exam_date && isNaN(new Date(body.exam_date).getTime())) fail(422, "exam_date must be an ISO date");
    const chapterIds = new Set(book.chapters.map((c) => c.id));
    const nodeIds = new Set(nodesOf(bookId).map((n) => n.id));
    plans[bookId] = {
      goal_chapter_ids: (body.goal_chapter_ids ?? []).filter((id) => chapterIds.has(id)),
      goal_node_ids: (body.goal_node_ids ?? []).filter((id) => nodeIds.has(id)),
      daily_minutes: Math.round(body.daily_minutes),
      days_per_week: Math.round(body.days_per_week),
      exam_date: body.exam_date || null,
      is_default: false,
    };
    return delay(planView(bookId));
  },

  markUnknown: (nodeId) => delay({ node: forgetPlacement(nodeId) }),
  unmarkUnknown: (nodeId) => delay({ node: restorePlacement(nodeId) }),

  prepare: (bookId, _unitId) => {
    const book = bookOf(bookId);
    const running = activePrepare(bookId);
    if (running) return delay({ job_id: running.id });
    if (book.mode === "read") return delay({ job_id: null });
    const needs = stockNeeds[bookId];
    if (!needs || needs.review + needs.study === 0 || nodesOf(bookId).length === 0) return delay({ job_id: null });
    const job = startJob("prepare", bookId, {
      durationMs: 7000,
      stages: PREPARE_STAGES,
      onDone: () => {
        prepared.add(bookId);
        stockNeeds[bookId] = { review: 0, study: 0 };
      },
    });
    return delay({ job_id: job.id });
  },

  setBookMode: (bookId, mode) => {
    const book = bookOf(bookId);
    if (mode !== "study" && mode !== "read") fail(422, "mode must be study or read");
    let jobId: number | null = null;
    if (mode !== book.mode) {
      book.mode = mode;
      if (mode === "read") {
        for (const j of jobs) if (j.book_id === bookId && (j.kind === "prepare" || j.kind === "more") && (j.status === "queued" || j.status === "running" || j.status === "paused")) j.status = "cancelled";
      } else {
        // Writing starts from the section being read.
        jobId = startJob("prepare", bookId, { durationMs: 6000, stages: PREPARE_STAGES, onDone: () => prepared.add(bookId) }).id;
      }
    }
    return delay({ book: { ...book }, job_id: jobId });
  },

  renameBook: (bookId, title) => {
    const book = bookOf(bookId);
    const t = title.split(/\s+/).filter(Boolean).join(" ");
    if (!t) fail(422, "A book needs a title.");
    if (t.length > 300) fail(422, "Keep the title under 300 characters.");
    book.title = t;
    return delay({ ...book });
  },

  moreForConcept: (nodeId) => {
    const n = nodeOf(nodeId);
    const bookId = bookOfNode(nodeId);
    if (!studied(bookId)) fail(409, "This book is Read only: it has no practice problems. Switch it to Study on its page first.");
    const running = moreJobFor(`node:${nodeId}`);
    if (running !== null) return delay({ job_id: running, node_ids: [n.id] });
    const job = startJob("more", bookId, { durationMs: 5000, stages: ["practice problems", "checking them"], onDone: () => morePractice.set(n.id, (morePractice.get(n.id) ?? 0) + 2) });
    moreJobs.set(`node:${nodeId}`, job.id);
    return delay({ job_id: job.id, node_ids: [n.id] });
  },

  settings: () => delay(settings),
  saveSettings: (body) => {
    if (body.timezone !== undefined) {
      if (body.timezone) {
        try {
          new Intl.DateTimeFormat("en", { timeZone: body.timezone });
        } catch {
          fail(422, `unknown time zone '${body.timezone}'`);
        }
      }
      settings.timezone = body.timezone;
    }
    if (body.push !== undefined) settings.push = body.push;
    if (body.reminder_at !== undefined) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(body.reminder_at.trim());
      if (body.reminder_at && (!m || Number(m[1]) > 23 || Number(m[2]) > 59)) fail(422, "reminder_at: a time of day as HH:MM");
      settings.reminder_at = m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
    }
    return delay(settings);
  },

  memory: (bookId) => {
    if (bookId !== undefined) bookOf(bookId);
    return delay(memoryReport(bookId), 180);
  },
  readingStats: (bookId) => {
    if (bookId !== undefined) bookOf(bookId);
    return delay(readingStats(bookId), 150);
  },
  calibration: (bookId) => delay(calibrationLedger(bookId), 180),
} satisfies Partial<Api>;

/** Wraps the item-answer endpoint so answered items leave Practice's queue. */
export function withPracticeBookkeeping(api: Pick<Api, "answer">): Pick<Api, "answer"> {
  return {
    answer: (itemId, body) => {
      const first = !answered.has(itemId);
      const out = api.answer(itemId, body);
      answered.add(itemId);
      const node = items[itemId]?.view.node_id;
      if (node !== null && node !== undefined) lastItem = { node, at: Date.now() };
      earnAttempt(first); // XP for every attempt
      return out;
    },
  };
}
