// Mock of the Reader (VITE_MOCK=1): chapter 6 of book 1, "Conditional Probability", in three
// sittings. The text is written for the fixtures in the manner of a textbook. The rules (what a
// predict stop holds back until it is answered, when a note on a wrong answer is given) are
// reader/engine.ts.
//
//   6.1  every kind of stop: a question on what was just read (choice), a prediction before the
//        book gives its result (numeric; two blocks held back), a whole problem after the
//        book's worked example; a passage folded as filler, an aside, a figure
//        described in words and one drawn
//   6.2  one question whose foreseen wrong answer (1/4) has a note; a table; a subsection; a
//        figure it names that the book printed in 6.3 (figures_ahead)
//   6.3  plain text not laid out yet, and passed over by Today (its concept is known)
//
// Every other chapter has one plain sitting per concept (see chapterUnits). Book 3 is Read only:
// two sittings per chapter, shown without stops, as is any book switched to Read only. A Study
// unit whose questions a prepare job is writing says so (`writing`); More practice at a section's
// end starts a job of kind "more" (mockReader.moreForUnit).
import type { Api, Book, ChapterRef, ChapterSummary, Citation, ItemView, MarkReadReport, MarkUnreadReport, ReaderAnswerBody, ReaderAnswerKey, ReaderContents, ReaderExcerpt, ReaderPlace, ReaderResult, ReaderTextBlock, ReaderUnit } from "./types";
import { books, chapterOrder, DAY, delay, fail, graphs, iso, items, jobs, learners, newId, noteMarked, preparing, READ_ONLY_BOOK, reading, recordLearner, sealedTests, startJob, tickJobs } from "./mock";
import { askable, FullStop, FullUnit, gradeReaderAnswer, questionsOf, ReaderAnswerError, viewOf } from "../reader/engine";

export const READER_CHAPTER = 6;
export const READER_BOOK = 1;

// ---------- building the fixtures ----------

const READER_ROLE: ItemView["role"] = "reader";
const keys: Record<string, ReaderAnswerKey> = {};

function numeric(
  id: number,
  nodeId: number,
  question_md: string,
  o: { exact: number; kind?: "probability" | "number"; integer?: boolean; setup_md?: string; solution_md?: string; mistakes?: { value: number; why_md: string }[] },
): ItemView {
  keys[id] = {
    kind: "numeric",
    exact: o.exact,
    integer: !!o.integer,
    correct_index: null,
    solution_md: o.solution_md ?? "",
    mistakes: (o.mistakes ?? []).map((m) => ({ option: null, value: m.value, why_md: m.why_md })),
    graph: null,
  };
  return {
    item_id: id,
    node_id: nodeId,
    role: READER_ROLE,
    kind: "numeric",
    title: null,
    setup_md: o.setup_md ?? "",
    question_md,
    answer: { kind: o.kind ?? "probability", unit: null, hint: o.integer ? "A whole number." : null },
    options_md: null,
    free: null,
    calculator: "arithmetic",
  };
}

function choice(id: number, nodeId: number, question_md: string, options_md: string[], correct: number, solution_md: string, mistakes: { option: number; why_md: string }[] = []): ItemView {
  keys[id] = { kind: "choice", exact: null, integer: false, correct_index: correct, solution_md, mistakes: mistakes.map((m) => ({ option: m.option, value: null, why_md: m.why_md })), graph: null };
  return { item_id: id, node_id: nodeId, role: READER_ROLE, kind: "choice", title: null, setup_md: "", question_md, answer: null, options_md, free: null, calculator: "none" };
}

export type BlockIn = Partial<ReaderTextBlock> & Pick<ReaderTextBlock, "type" | "md">;
const blocksOf = (page: number, list: (BlockIn & { p?: number })[]): ReaderTextBlock[] =>
  list.map((b, i) => ({ i, page: b.p ?? b.page ?? page, level: b.level ?? null, role: b.role ?? "body", label: b.label ?? null, image: b.image ?? false, type: b.type, md: b.md }));

const words = (blocks: ReaderTextBlock[]) => blocks.reduce((n, b) => n + b.md.split(/\s+/).filter(Boolean).length, 0);

interface MockUnit {
  full: FullUnit;
  read_at: string | null;
  /** Every concept in it is known: Today passes it over until it is read. */
  known: boolean;
}

interface Where {
  chapter_id: number;
  book_id: number;
  chapter_title: string;
  paged: boolean;
}
const CHAPTER_6: Where = { chapter_id: READER_CHAPTER, book_id: READER_BOOK, chapter_title: "Conditional Probability", paged: true };

function unit(
  id: number,
  ord: number,
  title: string,
  status: "text" | "ready",
  blocks: ReaderTextBlock[],
  stops: FullStop[],
  concepts: { node_id: number; name: string; after_block: number }[],
  known = false,
  where: Where = CHAPTER_6,
): MockUnit {
  const pages = blocks.map((b) => b.page).filter((p): p is number => p !== null);
  return {
    full: {
      base: {
        id,
        chapter_id: where.chapter_id,
        ord,
        title,
        page_start: pages.length ? Math.min(...pages) : null,
        page_end: pages.length ? Math.max(...pages) : null,
        n_words: words(blocks),
        status,
        read_at: null,
        n_stops: 0,
        est_minutes: 0,
        book_id: where.book_id,
        chapter_title: where.chapter_title,
        paged: where.paged,
        plain: false,
        writing: false,
        more_job_id: null,
        concepts,
        prev_unit_id: null,
        next_unit_id: null,
        next_chapter: null,
      },
      blocks,
      stops,
      keys,
    },
    read_at: null,
    known,
  };
}

// ----- 6.1 -----

const b601 = blocksOf(59, [
  { type: "heading", level: 2, md: "6.1 Conditional probability" },
  {
    type: "para",
    md: "Sometimes we learn something that bears on a question without settling it. A card is drawn and we are told only that it is red; a patient's test comes back positive. The probabilities we assigned before should change, and the question of this section is how. The answer is the idea of *conditional probability*: the probability of one proposition given that another is true.",
  },
  {
    type: "para",
    role: "cut",
    md: "This idea has a long history, and philosophers still argue about what exactly it means. We will not settle those arguments here. For now it is enough to have a working definition, and to see it at work on a few examples.",
  },
  { type: "heading", level: 3, md: "The definition" },
  {
    type: "para",
    md: "We write $\\Pr(A \\mid B)$ for the probability of $A$ given $B$. The idea is to restrict attention to the cases where $B$ is true, and to ask what share of *those* cases are also cases where $A$ is true. That share is the probability of $A$ and $B$ together, divided by the probability of $B$:",
  },
  { type: "math", md: "$$\\Pr(A \\mid B) = \\frac{\\Pr(A \\,\\&\\, B)}{\\Pr(B)}.$$" },
  {
    type: "para",
    p: 60,
    md: "Take a fair six-sided die. Before it is rolled, the probability of a six is $1/6$. Now suppose it has been rolled, and you are told only that the result is even. Given that information, how likely is a six?",
  },
  {
    type: "para",
    p: 60,
    md: "There are three even results, 2, 4 and 6, and they are equally likely. Only one of them is a six. So once we restrict attention to the even results, a six is one case in three. The definition gives the same answer:",
  },
  { type: "math", p: 60, md: "$$\\Pr(6 \\mid \\text{even}) = \\frac{\\Pr(6 \\,\\&\\, \\text{even})}{\\Pr(\\text{even})} = \\frac{1/6}{1/2} = \\frac13.$$" },
  {
    type: "figure",
    p: 60,
    label: "Figure 6.1",
    md: "Figure 6.1: The six faces of a die, with the three even faces circled. Restricting attention to the circled faces leaves one six among three.",
  },
  {
    type: "quote",
    p: 60,
    role: "aside",
    md: "> **Note.** Some books write $\\Pr_B(A)$ for $\\Pr(A \\mid B)$, and some put the condition first. The notation differs from book to book; the idea is the same.",
  },
  { type: "para", p: 61, md: "**Example.** Two fair coins are tossed. Given that at least one lands heads, what is the probability that both do?" },
  {
    type: "list",
    p: 61,
    md: "1. List the equally likely outcomes: $HH$, $HT$, $TH$, $TT$.\n2. Keep the outcomes where the condition holds: $HH$, $HT$, $TH$.\n3. Count the cases where both land heads among those kept: one of three, so the answer is $\\tfrac13$.",
  },
  {
    type: "para",
    p: 61,
    md: "In each case the method is the same: list the cases, keep those where the condition holds, and count. When the cases are not equally likely, the definition still applies, with probabilities in place of counts.",
  },
  {
    type: "figure",
    p: 61,
    label: "Figure 6.2",
    image: true,
    md: "Figure 6.2: A rectangle standing for all the cases, with a circle for $B$ inside it and a circle for $A$ overlapping it. $\\Pr(A \\mid B)$ is the share of the $B$ circle that the overlap covers.",
  },
]);

const stops601: FullStop[] = [
  {
    id: 6101,
    kind: "recall",
    after_block: 5,
    reveal_to: null,
    node_id: 21,
    item: choice(
      7601,
      21,
      "In $\\Pr(A \\mid B)$, which cases does the definition keep in view?",
      ["Only the cases where $B$ is true", "Only the cases where $A$ is true", "Every case, weighted by $\\Pr(A)$", "The cases where $A$ or $B$ is true"],
      0,
      "The proposition after the bar is what you learned, so its cases are the ones kept: $\\Pr(A \\mid B)$ divides by $\\Pr(B)$.",
      [{ option: 1, why_md: "Keeping the cases where $A$ is true gives $\\Pr(B \\mid A)$: the bar keeps the cases of what stands to its right." }],
    ),
  },
  {
    id: 6102,
    kind: "predict",
    after_block: 6,
    reveal_to: 8,
    node_id: 22,
    item: numeric(7602, 22, "Given that the roll is even, what is the probability that it is a six?", {
      exact: 1 / 3,
      mistakes: [{ value: 1 / 6, why_md: "$\\tfrac16$ is the chance of a six before anything is known: being told the roll is even rules out three of the six faces." }],
    }),
  },
  {
    id: 6103,
    kind: "example",
    after_block: 12,
    reveal_to: null,
    node_id: 21,
    item: numeric(7611, 21, "Given that at least two land heads, what is the probability that all three do?", {
      exact: 0.25,
      setup_md: "Three fair coins are tossed.",
      solution_md:
        "Of the eight equally likely outcomes, four have at least two heads: $HHH$, $HHT$, $HTH$, $THH$.\n\nOne of the four outcomes kept is $HHH$, so the answer is $\\tfrac14$.",
      mistakes: [{ value: 1 / 8, why_md: "$\\tfrac18$ counts $HHH$ among all eight outcomes; the condition keeps only four of them." }],
    }),
  },
];

// ----- 6.2 -----

const b602 = blocksOf(62, [
  { type: "heading", level: 2, md: "6.2 Order matters" },
  { type: "para", md: "It is tempting to think that $\\Pr(A \\mid B)$ and $\\Pr(B \\mid A)$ are the same. They are not, and confusing them is one of the most common mistakes in reasoning about evidence." },
  {
    type: "para",
    md: "Consider a standard deck of 52 cards. The probability that a card is a king given that it is a face card is $4/12 = 1/3$: of the twelve face cards, four are kings. But the probability that a card is a face card given that it is a king is 1, since every king is a face card.",
  },
  { type: "math", md: "$$\\Pr(\\text{king} \\mid \\text{face}) = \\tfrac13, \\qquad \\Pr(\\text{face} \\mid \\text{king}) = 1.$$" },
  { type: "heading", level: 3, p: 63, md: "A table of cases" },
  { type: "para", p: 63, md: "Counting cases in a table makes the difference easy to see. Here are 100 patients, sorted by whether they have a condition and by what a test says:" },
  {
    type: "table",
    p: 63,
    md: "| | Test positive | Test negative | Total |\n|---|---|---|---|\n| Condition | 8 | 2 | 10 |\n| No condition | 9 | 81 | 90 |\n| Total | 17 | 83 | 100 |",
  },
  {
    type: "para",
    p: 63,
    md: "Given the condition, the test is positive in 8 cases out of 10. Given a positive test, the condition is present in 8 cases out of 17, a little under half. The two conditional probabilities answer different questions, as Figure 6.3 shows.",
  },
]);

const stops602: FullStop[] = [
  {
    id: 6201,
    kind: "recall",
    after_block: 3,
    reveal_to: null,
    node_id: 23,
    item: numeric(7621, 23, "A card is drawn from a standard deck of 52. What is the probability that it is a heart, given that it is red?", {
      exact: 0.5,
      solution_md: "There are 26 red cards and 13 of them are hearts: $13/26 = \\tfrac12$.",
      mistakes: [{ value: 0.25, why_md: "$\\tfrac14$ is the chance of a heart before anything is known; given that the card is red, only the 26 red cards are in play." }],
    }),
  },
];

// ----- 6.3 -----

const b603 = blocksOf(64, [
  { type: "heading", level: 2, md: "6.3 Base rates" },
  {
    type: "para",
    md: "How common something is before any evidence comes in is its *base rate*. In the table of the last section the condition had a base rate of 10 in 100, and that number did as much as the test to decide what a positive result means.",
  },
  {
    type: "para",
    md: "A test can be good at detecting a condition and still leave a positive result more likely to be a false alarm than not. That happens whenever the condition is rare enough that the few false positives among the many healthy outnumber the true positives among the few who are ill.",
  },
  { type: "para", md: "The next chapter turns this observation into a rule, Bayes' theorem, which says exactly how a base rate and the reliability of a test combine." },
  {
    type: "figure",
    label: "Figure 6.3",
    image: true,
    md: "Figure 6.3: The table's 100 patients as squares: 10 with the condition, 8 of them positive, and 9 positives among the 90 without it.",
  },
]);

const chapter6: MockUnit[] = [
  unit(601, 1, "6.1 Conditional probability", "ready", b601, stops601, [
    { node_id: 21, name: "Conditional probability", after_block: 4 },
    { node_id: 22, name: "Conditioning as restriction", after_block: 7 },
  ]),
  unit(602, 2, "6.2 Order matters", "ready", b602, stops602, [{ node_id: 23, name: "Order of conditioning", after_block: 2 }]),
  unit(603, 3, "6.3 Base rates", "text", b603, [], [{ node_id: 24, name: "Base rates", after_block: 1 }], true),
];

// ----- every other chapter -----

/** Concepts of the fixtures that are not on the map's nodes (their ids are 105-109). */
const EXTRA_12: { node: number; name: string; md: string }[] = [
  {
    node: 105,
    name: "Tax incidence",
    md: "Who bears a tax depends on how responsive buyers and sellers are, not on who hands the money over. When buyers cut back sharply as the price rises, sellers keep less of the price and carry most of the tax.",
  },
  {
    node: 106,
    name: "Spreading a fixed cost",
    md: "A fixed cost does not change with the quantity produced, so the more units are made, the less of it each one carries. Average fixed cost falls steadily as output grows, but never reaches zero.",
  },
  {
    node: 107,
    name: "Covering the rent",
    md: "A firm covers its fixed costs only once the margin on each unit, summed over enough units, reaches them. Below that quantity every sale still leaves part of the rent unpaid.",
  },
  {
    node: 109,
    name: "Revenue as an area",
    md: "On a diagram with price up the side and quantity along the bottom, revenue is the area of the rectangle under the price line, out to the quantity sold.",
  },
];

/** Book 3's text: two sittings per chapter, cut from its pages with no model. */
const RIVER_TEXT: Record<number, [string, string[]][]> = {
  300: [
    ["Springs and seepage", ["Most rivers begin not at a single spring but in a wide, damp hollow where water seeps out of the ground along a line of weakness in the rock.", "In wet months the seepage joins into rills; in dry months the head of the stream retreats downhill, so that the place where a river begins moves with the seasons."]],
    ["Catchments", ["Every point on the land drains to some river. The area that drains to one point on a river is its catchment, and the line that separates two catchments is a divide.", "Divides are rarely sharp ridges. On a plateau the divide may be a barely noticeable swell, crossed by roads without anyone remarking on it."]],
  ],
  301: [
    ["The long profile", ["Drawn from source to mouth, the height of a river's bed makes a curve that is steep near the source and flattens towards the sea. This curve is the river's long profile.", "A river with a smooth, concave profile has had time to adjust its bed to the water and sediment it carries."]],
    ["Knickpoints", ["Where a band of hard rock crosses the river, or where the sea level has fallen, the profile has a step in it, a knickpoint. Waterfalls and rapids mark them.", "Knickpoints move upstream as the river wears them back, sometimes by a few centimetres a year, sometimes in a single flood."]],
  ],
  302: [
    ["Bankfull", ["Most of the year a river runs well inside its banks. Every year or two it fills its channel to the brim: the bankfull flow, which does most of the work of shaping the channel.", "Larger floods spill over the banks and spread across the flat land beside the river."]],
    ["Building the floodplain", ["Water that leaves the channel slows down at once and drops the coarsest of its load close to the bank, building low ridges called levees.", "Finer silt settles further out, in the still water of the flooded plain, so that each flood leaves a thin layer over the land."]],
  ],
};

function readOnlyUnits(chapterId: number, where: Where, start: number, number: number | null): MockUnit[] {
  return (RIVER_TEXT[chapterId] ?? []).map(([title, paras], k) => {
    const heading = `${number !== null ? `${number}.` : ""}${k + 1} ${title}`;
    const blocks = blocksOf(start + k * 3, [{ type: "heading", level: 2, md: heading }, ...paras.map((md) => ({ type: "para" as const, md }))]);
    return unit(chapterId * 100 + k + 1, k + 1, heading, "text", blocks, [], [], false, where);
  });
}

/**
 * The real server writes a chapter's units on first use. Here every chapter but the sixth gets
 * one plain sitting per concept, made from the concept's description: the book's own text in a
 * real book. A concept with practice problems counts as prepared ("ready").
 */
const generated = new Map<number, MockUnit[]>();

function chapterUnits(chapterId: number): MockUnit[] {
  if (chapterId === READER_CHAPTER) return chapter6;
  const known = generated.get(chapterId);
  if (known) return known;
  const book = books.find((b) => b.chapters.some((c) => c.id === chapterId));
  const ch = book?.chapters.find((c) => c.id === chapterId);
  if (!book || !ch) return fail(404, "Chapter not found");
  const where: Where = { chapter_id: ch.id, book_id: book.id, chapter_title: ch.title, paged: book.format === "pdf" };
  if (book.id === READ_ONLY_BOOK) {
    const out = readOnlyUnits(ch.id, where, ch.page_start, ch.number);
    generated.set(chapterId, out);
    return out;
  }
  const make = otherText.get(book.id);
  if (make) {
    const out = otherUnits(ch.id, where, make, ch.page_start);
    generated.set(chapterId, out);
    return out;
  }
  const nodes = (graphs[book.id]?.nodes ?? []).filter((n) => n.chapter_id === ch.id);
  const out = nodes.map((n, k) => {
    const title = `${ch.number !== null ? `${ch.number}.` : ""}${k + 1} ${n.name}`;
    const blocks = blocksOf(ch.page_start + k * 2, [
      { type: "heading", level: 2, md: title },
      { type: "para", md: n.description },
      {
        type: "para",
        p: ch.page_start + k * 2 + 1,
        md: `The examples that follow apply ${n.name.toLowerCase()} to the cases met so far in the chapter, and the exercises at the end of the chapter return to it.`,
      },
    ]);
    const concepts = [{ node_id: n.id, name: n.name, after_block: 1 }];
    const prepared = Object.values(items).some((it) => it.view.node_id === n.id && it.view.role === "variant");
    return unit(ch.id * 100 + k + 1, k + 1, title, prepared ? "ready" : "text", blocks, [], concepts, n.state === "cleared", where);
  });
  // Book 1's chapter 12 also carries the economics concepts of the fixtures, each in a sitting of its own.
  if (book.id === READER_BOOK && ch.id === 12) {
    for (const [k, x] of EXTRA_12.entries()) {
      const ord = out.length + 1;
      const title = `12.${ord} ${x.name}`;
      const blocks = blocksOf(ch.page_start + 10 + k * 2, [
        { type: "heading", level: 2, md: title },
        { type: "para", md: x.md },
      ]);
      out.push(unit(ch.id * 100 + ord, ord, title, "ready", blocks, [], [{ node_id: x.node, name: x.name, after_block: 1 }], false, where));
    }
  }
  generated.set(chapterId, out);
  return out;
}

// ----- books whose text another fixture module supplies -----

/** Sections of a book made elsewhere in the fixtures (mock_audio.ts: the web books), by chapter: [title, blocks] each. */
export const otherText = new Map<number, (chapterId: number) => { title: string; blocks: BlockIn[] }[]>();

function otherUnits(chapterId: number, where: Where, make: (chapterId: number) => { title: string; blocks: BlockIn[] }[], page: number): MockUnit[] {
  // A web page has no page numbers.
  return make(chapterId).map((x, k) => unit(chapterId * 100 + k + 1, k + 1, x.title, "text", blocksOf(page, x.blocks).map((b) => ({ ...b, page: null })), [], [], false, where));
}

/** A book's text changed (Fetch a fresh copy): its sections are made again, keeping their ids and reading marks. */
export function textChanged(bookId: number): void {
  const book = books.find((b) => b.id === bookId);
  const make = otherText.get(bookId);
  if (!book || !make) return;
  for (const ch of book.chapters) {
    const old = generated.get(ch.id);
    if (!old) continue;
    const where: Where = { chapter_id: ch.id, book_id: book.id, chapter_title: ch.title, paged: false };
    const fresh = otherUnits(ch.id, where, make, ch.page_start);
    for (const u of fresh) u.read_at = old.find((o) => o.full.base.id === u.full.base.id)?.read_at ?? null;
    generated.set(ch.id, fresh);
  }
}

// ---------- state ----------

const results = new Map<number, ReaderResult>();

function unitOf(id: number): MockUnit {
  const chapterId = Math.floor(id / 100); // units are numbered chapter * 100 + their place
  const found = (books.some((b) => b.chapters.some((c) => c.id === chapterId)) ? chapterUnits(chapterId) : []).find((u) => u.full.base.id === id);
  return found ?? fail(404, "Unit not found");
}

const allLoaded = (): MockUnit[] => [...chapter6, ...Array.from(generated.values()).flat()];

const isReadOnly = (bookId: number) => books.find((b) => b.id === bookId)?.mode === "read";
const live = (j: { status: string }) => j.status === "queued" || j.status === "running" || j.status === "paused";

/** More practice being written for a section (key `unit:<id>`) or a concept (`node:<id>`). */
export const moreJobs = new Map<string, number>();
export function moreJobFor(key: string): number | null {
  const id = moreJobs.get(key);
  return id !== undefined && jobs.some((j) => j.id === id && live(j)) ? id : null;
}

/** A Read-only book's unit, or any unit while its book is Read only: the text alone. */
function plainView(u: MockUnit): FullUnit {
  const f = u.full as FullUnit;
  return { ...f, base: { ...f.base, concepts: [] }, stops: [], blocks: f.blocks.map((b) => (b.role === "cut" ? { ...b, role: "body" as const } : b)) };
}

function view(u: MockUnit): ReaderUnit {
  const plain = isReadOnly(u.full.base.book_id);
  const full = plain ? plainView(u) : (u.full as FullUnit);
  const v = viewOf(full, results, chapterUnits(u.full.base.chapter_id).map((x) => x.full as FullUnit));
  const nStops = full.stops.length;
  const stopLoad = full.stops.reduce((n, s) => n + (s.kind === "ladder" ? 5 : s.kind === "example" ? 3 : 1), 0);
  const siblings = chapterUnits(u.full.base.chapter_id);
  const i = siblings.indexOf(u);
  tickJobs();
  const writing = !plain && u.full.base.status === "text" && jobs.some((j) => j.kind === "prepare" && j.book_id === u.full.base.book_id && live(j));
  return {
    ...v,
    book_title: books.find((b) => b.id === u.full.base.book_id)?.title ?? "",
    plain,
    writing,
    more_job_id: plain ? null : moreJobFor(`unit:${u.full.base.id}`),
    read_at: u.read_at,
    n_stops: nStops,
    est_minutes: Math.round((u.full.base.n_words / 180 + stopLoad) * 10) / 10,
    prev_unit_id: i > 0 ? siblings[i - 1].full.base.id : null,
    next_unit_id: i + 1 < siblings.length ? siblings[i + 1].full.base.id : null,
    next_chapter: i + 1 < siblings.length || u.read_at === null ? null : nextChapter(u),
  };
}

/** After a chapter's last section is read: the chapter Continue reading opens next (api/reader.py::next_chapter). */
function nextChapter(u: MockUnit): ReaderUnit["next_chapter"] {
  const b = books.find((x) => x.id === u.full.base.book_id);
  if (!b) return null;
  const [nu, ch] = nextPlace(b);
  if (ch === null || ch === u.full.base.chapter_id) return null;
  return { chapter_id: ch, title: b.chapters.find((c) => c.id === ch)?.title ?? "", unit_id: nu ? nu.full.base.id : null };
}

/** The sitting that introduces a concept (the first not read yet, else the first): for Today's choices and its stock. */
export function unitFor(nodeId: number): { unit_id: number; unit_title: string; minutes: number; plain: boolean } | null {
  const n = Object.values(graphs)
    .flatMap((g) => g.nodes)
    .find((x) => x.id === nodeId);
  if (!n) return null;
  const list = chapterUnits(n.chapter_id).filter((u) => u.full.base.concepts.some((c) => c.node_id === nodeId));
  const u = list.find((x) => x.read_at === null) ?? list[0];
  if (!u) return null;
  const v = view(u);
  return { unit_id: v.id, unit_title: v.title, minutes: v.est_minutes, plain: v.status === "text" };
}

/**
 * Where a concept's citations are in the Reader (anchors.place_citation on the server, which finds
 * the quote): here, the block after which the sitting that introduces the concept has introduced it.
 */
export function placeCitations(cites: Citation[], nodeId: number | null): Citation[] {
  const n =
    nodeId === null
      ? undefined
      : Object.values(graphs)
          .flatMap((g) => g.nodes)
          .find((x) => x.id === nodeId);
  const u = n ? chapterUnits(n.chapter_id).find((x) => x.full.base.concepts.some((c) => c.node_id === nodeId)) : undefined;
  const block = u?.full.base.concepts.find((c) => c.node_id === nodeId)?.after_block ?? null;
  return cites.map((c) => ({ ...c, unit_id: u ? u.full.base.id : null, block: u ? block : null }));
}

/** The first block on a page of a book (1-based), in its sections. */
function pagePlace(bookId: number, page: number): ReaderPlace {
  const book = books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
  for (const ch of book.chapters.filter((c) => c.page_start <= page && page <= c.page_end)) {
    for (const u of chapterUnits(ch.id)) {
      const b = u.full.blocks.find((x) => x.page === page);
      if (b) return { unit_id: u.full.base.id, block: b.i };
    }
  }
  return { unit_id: null, block: null };
}

// ---------- the reading position, the order of reading, and marking read (learner/ahead.py, learner/marking.py) ----------

/** The unit opened last in each book: its reading position. */
const opened = new Map<number, number>();
/** Every unit ever opened (`reader_units.opened_at` set): reached, so an excerpt of it may be shown. */
const everOpened = new Set<number>();
/** The chapter a book's reading starts in with nothing opened (its fixture's `resume`; on the server, the page an imported book was left at). */
const startChapters = new Map<number, number | null>();
const startChapter = (b: Book): number | null => {
  if (!startChapters.has(b.id)) startChapters.set(b.id, b.resume.chapter_id);
  return startChapters.get(b.id) ?? null;
};
/** A chapter cut into sections: on the server, once its text is prepared; here, once its sections were first asked for. */
const cut = (chapterId: number) => chapterId === READER_CHAPTER || generated.has(chapterId);

/** Read, or known already (a Study book's: every concept in it known), so the order of reading passes over it. */
const finished = (u: MockUnit) => u.read_at !== null || (u.known && !isReadOnly(u.full.base.book_id));

/** Where the book's reading stands (learner/ahead.py::standing): the chapters read, and what each waits for. */
interface Standing {
  /** What each chapter comes after (Graph.chapters); null for a Read-only book, where nothing waits. */
  links: Map<number, number[]> | null;
  /** Chapters read: reading complete, or cut with every section read or known. */
  read: Set<number>;
}

function standing(b: Book): Standing {
  const read = new Set<number>();
  for (const c of b.chapters) {
    if (c.study.completed_at) read.add(c.id);
    else if (cut(c.id)) {
      const list = chapterUnits(c.id);
      if (list.length && list.every(finished)) read.add(c.id);
    }
  }
  return { links: b.mode === "read" ? null : new Map(chapterOrder(b.id).map((c) => [c.id, c.after])), read };
}

/** The chapters this one comes after that are not read yet: it is open once there are none. */
const waitsFor = (st: Standing, chapterId: number): number[] => (st.links ? (st.links.get(chapterId) ?? []).filter((p) => !st.read.has(p)) : []);

const refOf = (c: ChapterSummary): ChapterRef => ({ id: c.id, number: c.number, title: c.title });
const refsOf = (b: Book, ids: number[]): ChapterRef[] => b.chapters.filter((c) => ids.includes(c.id)).map(refOf);

/**
 * Where "Continue reading" goes (learner/ahead.py::next_place): [unit, its chapter], or [null, a
 * chapter not cut yet], or [null, null] when everything open is read. The unit opened last while
 * it is unread; else the rest of its chapter (after it, then any passed by); once that chapter is
 * through, the next open chapter not read yet after it in book order, else from the start. With
 * nothing opened: the start chapter if it is open and not read, else as above from there.
 */
function nextPlace(b: Book): [MockUnit | null, number | null] {
  const ids = b.chapters.filter((c) => !c.matter).map((c) => c.id);
  if (!ids.length) return [null, null];
  const st = standing(b);
  const isOpen = (c: number) => waitsFor(st, c).length === 0;
  const pos = opened.get(b.id) ?? null;
  let cur: number | null = null;
  let at: MockUnit | null = null;
  let last = -1;
  if (pos !== null) {
    const u = unitOf(pos);
    if (u.read_at === null) return [u, u.full.base.chapter_id];
    cur = u.full.base.chapter_id;
    at = u;
    last = ids.indexOf(cur);
  } else {
    const start = startChapter(b);
    const s = start !== null && ids.includes(start) ? start : ids[0];
    last = ids.indexOf(s) - 1;
    if (!st.read.has(s) && isOpen(s)) cur = s;
  }
  for (;;) {
    if (cur === null) {
      const next = [...ids.slice(last + 1), ...ids.slice(0, last + 1)].find((c) => !st.read.has(c) && isOpen(c));
      if (next === undefined) return [null, null];
      cur = next;
      at = null;
    }
    if (!cut(cur)) return [null, cur];
    const list = chapterUnits(cur);
    if (!list.length) return [null, cur];
    const i = at ? list.indexOf(at) : -1;
    const pending = list.filter((u) => !finished(u));
    const first = pending.find((u) => list.indexOf(u) > i) ?? pending[0];
    if (first) return [first, cur];
    st.read.add(cur);
    last = ids.indexOf(cur);
    cur = null;
  }
}

function readingResume(b: Book): Book["resume"] {
  const [u, ch] = nextPlace(b);
  if (u) return { chapter_id: u.full.base.chapter_id, unit_id: u.full.base.id };
  if (ch !== null) return { chapter_id: ch, unit_id: null };
  // Everything read: where reading stopped.
  const pos = opened.get(b.id) ?? null;
  if (pos !== null) return { chapter_id: unitOf(pos).full.base.chapter_id, unit_id: pos };
  return { chapter_id: b.chapters[0]?.id ?? null, unit_id: null };
}

/**
 * The unit Book.resume names, for Today's Read door; null when it names none. `prepare`: the
 * chapter it names has its text cut if it has none yet, as the book's prepare job would have done.
 */
export function resumeUnit(bookId: number, prepare = false): ReaderUnit | null {
  const b = books.find((x) => x.id === bookId);
  if (!b) return null;
  let r = readingResume(b);
  if (r.unit_id === null && r.chapter_id !== null && prepare && !cut(r.chapter_id)) {
    chapterUnits(r.chapter_id);
    r = readingResume(b);
  }
  if (r.unit_id === null) return null;
  const u = unitOf(r.unit_id);
  return u.read_at === null ? view(u) : null;
}

/** Hands the book view (mock.ts, which this module imports, so not at load) each chapter's reading and the reading position. */
export function installReading(): void {
  reading.fill = (b) => {
    const st = standing(b);
    for (const c of b.chapters) {
      const list = cut(c.id) ? chapterUnits(c.id) : [];
      c.reading = { n_units: list.length, n_read: list.filter((u) => u.read_at !== null).length, read: st.read.has(c.id), after: refsOf(b, waitsFor(st, c.id)) };
    }
    b.resume = readingResume(b);
  };
}

const nodesIn = (bookId: number, chapterIds: number[]) => (graphs[bookId]?.nodes ?? []).filter((n) => chapterIds.includes(n.chapter_id));
const anchoredIn = (bookId: number, list: MockUnit[]) => {
  const ids = new Set(list.flatMap((u) => u.full.base.concepts.map((c) => c.node_id)));
  return (graphs[bookId]?.nodes ?? []).filter((n) => ids.has(n.id));
};
const hasPractice = (nodeId: number) => Object.values(items).some((it) => it.view.node_id === nodeId && it.view.role === "variant");
const PRACTICE_MINUTES_PER_CHAPTER = 13;

function bookOrFail(bookId: number): Book {
  return books.find((b) => b.id === bookId) ?? fail(404, "book not found");
}

/** What is asked for: exactly one of chapter_ids and unit_ids. */
function asked(b: Book, body: { chapter_ids?: number[] | null; unit_ids?: number[] | null }): { whole: ChapterSummary[]; sections: MockUnit[] } {
  const hasCh = body.chapter_ids !== undefined && body.chapter_ids !== null;
  const hasU = body.unit_ids !== undefined && body.unit_ids !== null;
  if (hasCh === hasU) fail(422, "Give chapter_ids or unit_ids, one of the two.");
  const ids = (hasCh ? body.chapter_ids : body.unit_ids) as number[];
  if (!ids.length) fail(422, hasCh ? "Choose at least one chapter." : "Choose at least one section.");
  if (hasCh) {
    const stray = ids.find((id) => !b.chapters.some((c) => c.id === id));
    if (stray !== undefined) fail(422, `chapter ${stray} is not in this book`);
    return { whole: b.chapters.filter((c) => ids.includes(c.id)), sections: [] };
  }
  const sections = ids.map((id) => {
    const u = unitOf(id);
    if (u.full.base.book_id !== b.id) fail(404, "section not found in this book");
    return u;
  });
  return { whole: [], sections };
}

function completeChapter(c: ChapterSummary, now: string): void {
  if (c.study.completed_at) return;
  c.study = { ...c.study, completed_at: now };
  // A locked test across it whose chapters are all complete again opens after its delay (learner/unseen.py::reopen).
  for (const t of sealedTests) if (t.kind === "span" && t.status !== "taken" && t.available_at === null && t.chapter_ids.includes(c.id)) t.available_at = iso((t.delay_days ?? 7) * DAY);
}

/** A Study book's chapter whose every section is read (counting `also`): reading it through completes it (marking.complete_if_read). */
function completesWhenRead(b: Book, c: ChapterSummary, also: Set<MockUnit> = new Set()): boolean {
  if (b.mode !== "study" || c.study.completed_at || !cut(c.id)) return false;
  const list = chapterUnits(c.id);
  return list.length > 0 && list.every((u) => u.read_at !== null || also.has(u));
}

/** Marks a unit read, and its concepts studied (the Reader's "done"); its chapter's last one completes the chapter. */
export function markUnitRead(unitId: number): void {
  const u = unitOf(unitId);
  u.read_at ??= new Date().toISOString();
  for (const c of u.full.base.concepts) {
    const n = graphs[u.full.base.book_id]?.nodes.find((x) => x.id === c.node_id);
    if (n) n.studied_at ??= new Date().toISOString();
  }
  const b = books.find((x) => x.id === u.full.base.book_id);
  const ch = b?.chapters.find((c) => c.id === u.full.base.chapter_id);
  if (b && ch && completesWhenRead(b, ch)) completeChapter(ch, iso());
}

/** Sections read, their concepts studied, in a Study book each whole chapter's every concept studied, and chapters read through complete. */
function applyRead(b: Book, whole: ChapterSummary[], list: MockUnit[], complete: ChapterSummary[]): void {
  const now = iso();
  const study = b.mode === "study";
  for (const u of list) u.read_at ??= now;
  for (const n of [...anchoredIn(b.id, list), ...(study ? nodesIn(b.id, whole.map((c) => c.id)) : [])]) n.studied_at ??= now;
  if (study) for (const c of complete) completeChapter(c, now);
  if (list.length) b.last_read_at = now;
}

/** What a stop's seal holds (api/offline_read.py), before it is encoded. */
export interface MockSeal {
  key: ReaderAnswerKey;
  blocks: ReaderTextBlock[];
  figure_refs?: ReaderUnit["figure_refs"];
  figures_ahead?: ReaderUnit["figures_ahead"];
}

/**
 * The next n sections of a book to keep for offline reading (api/offline_read.py::offline_batch):
 * from where Continue reading goes, on through the chapter and into the next ones in book order,
 * stopping at the first Study section whose stops are not written (6.3) or a chapter not cut.
 * Each as the Reader shows it now, with its stops' seals (held blocks and keys) not yet encoded.
 */
export function keptForOffline(bookId: number, n: number): { view: ReaderUnit; seals: Record<string, MockSeal> }[] {
  const b = books.find((x) => x.id === bookId) ?? fail(404, "book not found");
  const [first] = nextPlace(b);
  if (!first) return [];
  const ids = b.chapters.filter((c) => !c.matter).map((c) => c.id);
  const list: MockUnit[] = [];
  for (const ch of ids.slice(ids.indexOf(first.full.base.chapter_id))) {
    if (!cut(ch)) break;
    const units: MockUnit[] = chapterUnits(ch);
    const from: number = ch === first.full.base.chapter_id ? units.indexOf(first) : 0;
    let stop = false;
    for (const u of units.slice(from) as MockUnit[]) {
      if (finished(u) && u !== first) continue;
      if (!isReadOnly(bookId) && u.full.base.status !== "ready") {
        stop = true;
        break;
      }
      list.push(u);
      if (list.length >= n) break;
    }
    if (stop || list.length >= n) break;
  }
  return list.map((u) => {
    const v = view(u);
    const seals: Record<string, MockSeal> = {};
    if (!v.plain) {
      const sim = new Map(results);
      for (const s of u.full.stops) {
        if (s.kind === "ladder" || results.has(s.item.item_id)) continue;
        const seal: MockSeal = { key: keys[s.item.item_id], blocks: [] };
        if (s.reveal_to !== null) {
          // Answered in order: this stop's view has every earlier prediction answered too.
          sim.set(s.item.item_id, { attempt_id: 0, correct: false, unknown: true, value: null, choice_index: null, exact: null, correct_index: null, solution_md: "", note_md: null });
          const after = viewOf(u.full as FullUnit, sim, chapterUnits(u.full.base.chapter_id).map((x) => x.full as FullUnit));
          seal.blocks = u.full.blocks.filter((x) => x.i > s.after_block && x.i <= (s.reveal_to as number));
          seal.figure_refs = after.figure_refs;
          seal.figures_ahead = after.figures_ahead;
        }
        seals[String(s.item.item_id)] = seal;
      }
    }
    return { view: { ...v, writing: false, more_job_id: null, next_chapter: null }, seals };
  });
}

type MarkApi = Pick<Api, "markRead" | "markUnread">;

export const mockMarking: MarkApi = {
  markRead: (bookId, body) => {
    const b = bookOrFail(bookId);
    const study = b.mode === "study";
    const req = asked(b, body);
    const { whole, sections } = req;
    const toPrepare = whole.filter((c) => !cut(c.id));
    const wholeCut = whole.filter((c) => cut(c.id));
    const scope = [...wholeCut.flatMap((c) => chapterUnits(c.id)), ...sections];
    const unread = scope.filter((u) => u.read_at === null);
    const concepts = new Map([...anchoredIn(bookId, scope), ...(study ? nodesIn(bookId, whole.map((c) => c.id)) : [])].map((n) => [n.id, n]));
    const fresh = [...concepts.values()].filter((n) => n.studied_at === null);
    const noPractice = [...concepts.values()].filter((n) => !hasPractice(n.id));
    const unmapped = study ? toPrepare.filter((c) => nodesIn(bookId, [c.id]).length === 0) : [];
    const needChapters = new Set([...noPractice.map((n) => n.chapter_id), ...unmapped.map((c) => c.id)]);
    const now = new Set(scope);
    const touched = b.chapters.filter((c) => wholeCut.includes(c) || sections.some((u) => u.full.base.chapter_id === c.id));
    const complete = study ? [...touched.filter((c) => completesWhenRead(b, c, now)), ...toPrepare.filter((c) => !c.study.completed_at)] : [];
    const report: MarkReadReport = {
      book_id: bookId,
      mode: b.mode,
      dry_run: !!body.dry_run,
      sections: unread.length,
      already_read: scope.length - unread.length,
      to_prepare: toPrepare.map(refOf),
      concepts: study ? fresh.length : 0,
      unmapped: unmapped.map(refOf),
      completed: complete.map(refOf),
      practice: study ? { concepts: noPractice.length, chapters: needChapters.size, minutes: PRACTICE_MINUTES_PER_CHAPTER * needChapters.size } : { concepts: 0, chapters: 0, minutes: 0 },
      placement_check: study && (fresh.length > 0 || unmapped.length > 0),
      job_id: null,
      prepare_job_id: null,
    };
    if (body.dry_run) return delay(report);
    if (report.placement_check) noteMarked(bookId, [...new Set([...fresh.map((n) => n.chapter_id), ...unmapped.map((c) => c.id)])], true);
    applyRead(b, wholeCut, scope, complete.filter((c) => !toPrepare.includes(c)));
    if (toPrepare.length) {
      // Their text is prepared and cut into sections first, then they are marked (the `mark_read` job).
      const job = startJob("mark_read", bookId, {
        durationMs: 4000,
        chapterIds: toPrepare.map((c) => c.id),
        stages: ["marking read"],
        onDone: () => {
          applyRead(b, toPrepare, toPrepare.flatMap((c) => chapterUnits(c.id)), toPrepare);
          preparing.maybe(bookId);
        },
      });
      report.job_id = job.id;
    } else if (unread.length || fresh.length) preparing.maybe(bookId);
    return delay(report);
  },

  markUnread: (bookId, body) => {
    const b = bookOrFail(bookId);
    const study = b.mode === "study";
    const req = asked(b, body);
    const { whole, sections } = req;
    const list = [...whole.filter((c) => cut(c.id)).flatMap((c) => chapterUnits(c.id)), ...sections];
    const concepts = new Map([...anchoredIn(bookId, list), ...(study ? nodesIn(bookId, whole.map((c) => c.id)) : [])].map((n) => [n.id, n]));
    const studied = [...concepts.values()].filter((n) => n.studied_at !== null);
    const kept = studied.filter((n) => learners.has(n.id));
    const out = studied.filter((n) => !learners.has(n.id));
    // The chapters these sections are in are no longer complete (unless an unseen test of theirs was taken).
    const touched = b.chapters.filter((c) => whole.includes(c) || sections.some((u) => u.full.base.chapter_id === c.id));
    const done = study ? touched.filter((c) => c.study.completed_at) : [];
    const taken = (c: ChapterSummary) => sealedTests.some((t) => t.chapter_ids.includes(c.id) && t.status === "taken");
    const report: MarkUnreadReport = {
      book_id: bookId,
      mode: b.mode,
      dry_run: !!body.dry_run,
      sections: list.filter((u) => u.read_at !== null).length,
      concepts_out: study ? out.length : 0,
      concepts_kept: study ? kept.length : 0,
      reopened: done.filter((c) => !taken(c)).map(refOf),
      tests_kept: done.filter(taken).map(refOf),
    };
    if (body.dry_run) return delay(report);
    for (const u of list) u.read_at = null;
    for (const n of out) n.studied_at = null;
    noteMarked(bookId, [...new Set(out.map((n) => n.chapter_id))], false);
    for (const c of done.filter((x) => !taken(x))) {
      c.study = { ...c.study, completed_at: null };
      for (const t of sealedTests) if (t.kind === "span" && t.chapter_ids.includes(c.id) && t.status !== "taken") (t.available_at = null), (t.status = "locked");
    }
    return delay(report);
  },
};

// ---------- the API ----------

type ReaderApi = Pick<Api, "readerContents" | "readerUnit" | "readerExcerpt" | "pagePlace" | "readerFigureUrl" | "readerAnswer" | "readerDone" | "moreForUnit">;

export const mockReader: ReaderApi = {
  readerContents: (chapterId) => {
    const list = chapterUnits(chapterId);
    const book = books.find((b) => b.chapters.some((c) => c.id === chapterId)) as Book;
    const out: ReaderContents = {
      chapter_id: chapterId,
      book_id: book.id,
      title: book.chapters.find((c) => c.id === chapterId)?.title ?? "Chapter",
      plain: book.mode === "read",
      job_id: null,
      after: refsOf(book, waitsFor(standing(book), chapterId)),
      units: list.map((u) => {
        const { blocks: _b, stops: _s, concepts, book_id: _k, book_title: _bt, chapter_title: _c, paged: _p, plain: _pl, writing: _w, more_job_id: _m, prev_unit_id: _pr, next_unit_id: _n, next_chapter: _nc, ...summary } = view(u);
        return { ...summary, node_ids: concepts.map((c) => c.node_id), passed_over: u.known && u.read_at === null };
      }),
    };
    return delay(out);
  },

  readerUnit: (unitId) => {
    const u = unitOf(unitId);
    // Opening a unit makes it the book's reading position (learner/ahead.py on the server).
    const book = books.find((b) => b.id === u.full.base.book_id);
    if (book) {
      startChapter(book);
      opened.set(book.id, unitId);
      everOpened.add(unitId);
      Object.assign(book, { resume: { chapter_id: u.full.base.chapter_id, unit_id: unitId }, last_read_at: iso() });
    }
    return delay(view(u));
  },

  // Beside a citation: the text alone, opening nothing (api/reader.py's get_excerpt).
  readerExcerpt: (unitId) => {
    const u = unitOf(unitId);
    const v = view(u);
    if (!v.plain && v.status === "text" && u.read_at === null && !everOpened.has(unitId)) fail(403, "This section has not been reached yet: open it in the Reader.");
    const pages = new Map(u.full.blocks.map((b) => [b.i, b.page]));
    const out: ReaderExcerpt = {
      id: v.id,
      book_id: v.book_id,
      chapter_id: v.chapter_id,
      title: v.title,
      chapter_title: v.chapter_title,
      page_start: v.page_start,
      page_end: v.page_end,
      paged: v.paged,
      plain: v.plain,
      blocks: v.blocks.map((b) => (b.type === "hidden" ? { ...b, page: pages.get(b.i) ?? null } : b)),
    };
    return delay(out);
  },

  pagePlace: (bookId, page) => delay(pagePlace(bookId, page)),

  // The fixture's drawing: a small picture in place of a page of the book.
  readerFigureUrl: () => FIGURE_URL,

  readerAnswer: (itemId, body: ReaderAnswerBody) => {
    const u = allLoaded().find((x) => questionsOf(x.full).has(itemId)) ?? fail(404, "Not a reader question");
    if (!askable(view(u), itemId)) fail(409, "Answer the step before this one first.");
    const q = questionsOf(u.full).get(itemId) as { item: ItemView; nodeId: number | null };
    const key = keys[itemId];
    let result: ReaderResult;
    try {
      result = gradeReaderAnswer(q.item, key, body, newId());
    } catch (e) {
      return fail(422, e instanceof ReaderAnswerError ? e.message : String(e));
    }
    results.set(itemId, result);
    // An answer given with the text in front of you moves the mastery estimate, not the memory model.
    const learner = recordLearner(q.nodeId, "read", result.correct, body.unknown ? {} : { confidence: body.confidence ?? 2 });
    return delay({ result, learner, unit: view(u) });
  },

  readerDone: (unitId) => {
    markUnitRead(unitId);
    const u = unitOf(unitId);
    const book = books.find((b) => b.id === u.full.base.book_id);
    if (book) book.last_read_at = iso();
    preparing.maybe(u.full.base.book_id);
    return delay(view(u));
  },

  moreForUnit: (unitId) => {
    const u = unitOf(unitId);
    if (isReadOnly(u.full.base.book_id)) fail(409, "This book is Read only: it has no practice problems. Switch it to Study on its page first.");
    const nodeIds = u.full.base.concepts.map((c) => c.node_id);
    if (!nodeIds.length) fail(409, "This section introduces no concepts, so there is nothing to practise from it.");
    const key = `unit:${unitId}`;
    const running = moreJobFor(key);
    if (running !== null) return delay({ job_id: running, node_ids: nodeIds });
    const job = startJob("more", u.full.base.book_id, { durationMs: 5000, stages: ["practice problems", "checking them"] });
    moreJobs.set(key, job.id);
    return delay({ job_id: job.id, node_ids: nodeIds });
  },
};

const FIGURE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" width="640" height="360">
<rect x="6" y="6" width="308" height="168" fill="#fbfaf6" stroke="#2b2b2b" stroke-width="2"/>
<circle cx="190" cy="92" r="58" fill="rgba(44,93,143,0.18)" stroke="#2c5d8f" stroke-width="2"/>
<circle cx="125" cy="92" r="50" fill="rgba(168,68,7,0.14)" stroke="#a84407" stroke-width="2"/>
<text x="216" y="96" font-family="Georgia, serif" font-size="20" fill="#2c5d8f">B</text>
<text x="92" y="96" font-family="Georgia, serif" font-size="20" fill="#a84407">A</text>
<text x="18" y="28" font-family="Georgia, serif" font-size="14" fill="#2b2b2b">all cases</text>
</svg>`;
const FIGURE_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(FIGURE_SVG)}`;
