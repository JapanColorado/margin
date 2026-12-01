// Mock of the Reader (VITE_MOCK=1): chapter 6 of book 1, "Conditional Probability", in three
// sittings. The text is written for the fixtures in the manner of a textbook. The rules (what a
// predict stop holds back until it is answered, which step of a faded problem is asked, when a
// note on a wrong answer is given) are reader/engine.ts, the same port the offline session uses.
//
//   6.1  every kind of stop: a question on what was just read (choice), a prediction before the
//        book gives its result (numeric; two blocks held back), two faded problems after the
//        book's worked example (two steps each), and the concept's simulation at the end; a
//        passage folded as filler, an aside, a figure described in words and one drawn
//   6.2  one question whose foreseen wrong answer (1/4) has a note; a table; a subsection
//   6.3  plain text not laid out yet, and passed over by the sessions (its concept is known)
//
// Every other chapter has one plain sitting per concept (see chapterUnits), with the concept's
// simulation at its end when it has one: so "The tax wedge" is read with its drawn scene.
import type { Api, Block, Book, ItemView, ReaderAnswerBody, ReaderAnswerKey, ReaderContents, ReaderResult, ReaderTextBlock, ReaderUnit, ReaderUnitKey } from "./types";
import { books, delay, fail, graphs, logGraded, newId, predictedEver, recordLearner, scenarios } from "./mock";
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

type BlockIn = Partial<ReaderTextBlock> & Pick<ReaderTextBlock, "type" | "md">;
const blocksOf = (page: number, list: (BlockIn & { p?: number })[]): ReaderTextBlock[] =>
  list.map((b, i) => ({ i, page: b.p ?? b.page ?? page, level: b.level ?? null, role: b.role ?? "body", label: b.label ?? null, image: b.image ?? false, type: b.type, md: b.md }));

const words = (blocks: ReaderTextBlock[]) => blocks.reduce((n, b) => n + b.md.split(/\s+/).filter(Boolean).length, 0);

interface MockUnit {
  full: FullUnit;
  read_at: string | null;
  /** Every concept in it is known: the sessions pass it over until it is read. */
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
        concepts,
        prev_unit_id: null,
        next_unit_id: null,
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
    kind: "ladder",
    after_block: 12,
    node_id: 21,
    from_block: 11,
    rungs: [
      {
        title: "Three coins",
        setup_md: "Three fair coins are tossed. Given that at least two land heads, what is the probability that all three do?",
        steps: [
          { name: "Keep the outcomes where the condition holds", work_md: "Of the eight equally likely outcomes, four have at least two heads: $HHH$, $HHT$, $HTH$, $THH$.", item: null },
          {
            name: "Count among those kept",
            work_md: "One of the four outcomes kept is $HHH$, so the answer is $\\tfrac14$.",
            item: numeric(7611, 21, "Given at least two heads, what is the probability that all three coins land heads?", {
              exact: 0.25,
              solution_md: "$HHH$ is one of the four outcomes kept: $\\tfrac14$.",
              mistakes: [{ value: 1 / 8, why_md: "$\\tfrac18$ counts $HHH$ among all eight outcomes; the condition keeps only four of them." }],
            }),
          },
        ],
      },
      {
        title: "Two dice",
        setup_md: "Two fair dice are rolled. Given that the total is 4, what is the probability that both dice show 2?",
        steps: [
          {
            name: "Keep the outcomes where the condition holds",
            work_md: "Three of the 36 equally likely rolls total 4: $(1, 3)$, $(2, 2)$ and $(3, 1)$.",
            item: numeric(7612, 21, "Of the 36 equally likely rolls of two dice, how many have a total of 4?", { exact: 3, kind: "number", integer: true, solution_md: "$(1, 3)$, $(2, 2)$ and $(3, 1)$: three rolls." }),
          },
          {
            name: "Count among those kept",
            work_md: "One of the three rolls kept is $(2, 2)$, so the answer is $\\tfrac13$.",
            item: numeric(7613, 21, "Given a total of 4, what is the probability that both dice show 2?", {
              exact: 1 / 3,
              solution_md: "$(2, 2)$ is one of the three rolls kept: $\\tfrac13$.",
              mistakes: [{ value: 1 / 36, why_md: "$\\tfrac1{36}$ is the chance of $(2, 2)$ among all 36 rolls; the condition keeps only three." }],
            }),
          },
        ],
      },
    ],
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
    md: "Given the condition, the test is positive in 8 cases out of 10. Given a positive test, the condition is present in 8 cases out of 17, a little under half. The two conditional probabilities answer different questions.",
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
]);

const chapter6: MockUnit[] = [
  unit(601, 1, "6.1 Conditional probability", "ready", b601, stops601, [
    { node_id: 21, name: "Conditional probability", after_block: 4 },
    { node_id: 22, name: "Conditioning as restriction", after_block: 7 },
  ]),
  unit(602, 2, "6.2 Order matters", "ready", b602, stops602, [{ node_id: 23, name: "Order of conditioning", after_block: 2 }]),
  unit(603, 3, "6.3 Base rates", "text", b603, [], [{ node_id: 24, name: "Base rates", after_block: 1 }], true),
];

/**
 * The concept's verified simulation, offered at the end of the subsection that introduces it
 * (node 21's scenario lives in mock_learn.ts, which is loaded before this module is used).
 */
function tryStops(u: MockUnit): FullStop[] {
  const out: FullStop[] = [];
  for (const c of u.full.base.concepts) {
    const sc = scenarios[c.node_id];
    if (!sc) continue;
    let at = c.after_block;
    const blocks = u.full.blocks;
    while (at + 1 < blocks.length && blocks[at + 1].type !== "heading") at++;
    out.push({ id: null, kind: "try", after_block: at, node_id: c.node_id, node_name: c.name, item_id: sc.scenario.item_id });
  }
  return out;
}

// ----- every other chapter -----

/** Simulations of the fixtures that are not on the map's nodes (their concept ids are 105-109). */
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

/**
 * The real server writes a chapter's units on first use. Here every chapter but the sixth gets
 * one plain sitting per concept, made from the concept's description: the book's own text in a
 * real book. A concept with a verified simulation has it offered at the end of its sitting.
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
    return unit(ch.id * 100 + k + 1, k + 1, title, scenarios[n.id] ? "ready" : "text", blocks, [], concepts, n.state === "cleared", where);
  });
  // Book 1's chapter 12 also carries the economics simulations of the fixtures (a response
  // curve, two curves with gaps, a drawn area), each at the end of a sitting of its own.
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

// ---------- state ----------

const results = new Map<number, ReaderResult>();

function unitOf(id: number): MockUnit {
  const chapterId = Math.floor(id / 100); // units are numbered chapter * 100 + their place
  const found = (books.some((b) => b.chapters.some((c) => c.id === chapterId)) ? chapterUnits(chapterId) : []).find((u) => u.full.base.id === id);
  return found ?? fail(404, "Unit not found");
}

const allLoaded = (): MockUnit[] => [...chapter6, ...Array.from(generated.values()).flat()];

function fullOf(u: MockUnit): FullUnit {
  return { ...u.full, stops: [...u.full.stops, ...tryStops(u)] };
}

function view(u: MockUnit): ReaderUnit {
  const v = viewOf(fullOf(u), results, (itemId) => predictedEver.has(itemId));
  const nStops = u.full.stops.length;
  const stopLoad = u.full.stops.reduce((n, s) => n + (s.kind === "ladder" ? 5 : 1), 0);
  const nTry = v.stops.filter((s) => s.kind === "try").length;
  const siblings = chapterUnits(u.full.base.chapter_id);
  const i = siblings.indexOf(u);
  return {
    ...v,
    read_at: u.read_at,
    n_stops: nStops,
    est_minutes: Math.round((u.full.base.n_words / 180 + stopLoad + 3 * nTry) * 10) / 10,
    prev_unit_id: i > 0 ? siblings[i - 1].full.base.id : null,
    next_unit_id: i + 1 < siblings.length ? siblings[i + 1].full.base.id : null,
  };
}

/** Marks a unit read, and its concepts studied: the standalone page's "done", and a session's read block when it is finished. */
export function markUnitRead(unitId: number): void {
  const u = unitOf(unitId);
  u.read_at ??= new Date().toISOString();
  for (const c of u.full.base.concepts) {
    const n = graphs[u.full.base.book_id]?.nodes.find((x) => x.id === c.node_id);
    if (n) n.studied_at ??= new Date().toISOString();
  }
}

/** A daily session's "read" block for one unit. */
function readBlock(u: MockUnit): Block {
  const v = view(u);
  return { type: "read", title: "Read", unit_id: v.id, unit_title: v.title, chapter_id: v.chapter_id, node_ids: v.concepts.map((c) => c.node_id), node_names: v.concepts.map((c) => c.name), est_minutes: v.est_minutes, done: false };
}

/**
 * What a session reads for a concept chosen on the Today page: the sitting that introduces it,
 * and with `minutes` of 40 or more the next one in the chapter as well, when it is laid out,
 * unread, and not all known (the Director's budget, simplified).
 */
export function readBlocksFor(nodeId: number, minutes: number): Block[] {
  const n = Object.values(graphs)
    .flatMap((g) => g.nodes)
    .find((x) => x.id === nodeId);
  if (!n) return [];
  const list = chapterUnits(n.chapter_id);
  const at = list.findIndex((u) => u.read_at === null && u.full.base.concepts.some((c) => c.node_id === nodeId));
  if (at === -1) return [];
  const out = [readBlock(list[at])];
  const next = list[at + 1];
  if (minutes >= 40 && next && next.read_at === null && !next.known && next.full.base.status === "ready") out.push(readBlock(next));
  return out;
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
 * A unit for an offline bundle: its view as it stands, and the key the phone grades and
 * reveals from (sealed by the caller), and the scenario items of its simulations.
 */
export function offlineUnit(unitId: number): { view: ReaderUnit; key: ReaderUnitKey; tries: number[] } {
  const u = unitOf(unitId);
  const v = view(u);
  const full = fullOf(u);
  const held: ReaderUnitKey["blocks"] = {};
  for (const b of v.blocks) if (b.type === "hidden") held[String(b.i)] = { ...(full.blocks.find((x) => x.i === b.i) as ReaderTextBlock), role: "body" };
  const answers: ReaderUnitKey["answers"] = {};
  for (const id of questionsOf(full).keys()) answers[String(id)] = keys[id];
  const ladders: ReaderUnitKey["ladders"] = {};
  for (const s of full.stops) if (s.kind === "ladder") ladders[String(s.id)] = s.rungs.map((r) => r.steps.map((st) => ({ work_md: st.work_md, item: st.item })));
  const tries = v.stops.flatMap((s) => (s.kind === "try" ? [s.node_id] : []));
  return { view: v, key: { blocks: held, answers, ladders }, tries };
}

// ---------- the API ----------

type ReaderApi = Pick<Api, "readerContents" | "readerUnit" | "readerFigureUrl" | "readerAnswer" | "readerDone">;

export const mockReader: ReaderApi = {
  readerContents: (chapterId) => {
    const list = chapterUnits(chapterId);
    const book = books.find((b) => b.chapters.some((c) => c.id === chapterId)) as Book;
    const out: ReaderContents = {
      chapter_id: chapterId,
      book_id: book.id,
      title: book.chapters.find((c) => c.id === chapterId)?.title ?? "Chapter",
      units: list.map((u) => {
        const { blocks: _b, stops: _s, concepts, book_id: _k, chapter_title: _c, paged: _p, prev_unit_id: _pr, next_unit_id: _n, ...summary } = view(u);
        return { ...summary, node_ids: concepts.map((c) => c.node_id), passed_over: u.known && u.read_at === null };
      }),
    };
    return delay(out);
  },

  readerUnit: (unitId) => delay(view(unitOf(unitId))),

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
    logGraded(body.session_id, q.nodeId, result.correct, result.attempt_id);
    return delay({ result, learner, unit: view(u) });
  },

  readerDone: (unitId) => {
    markUnitRead(unitId);
    return delay(view(unitOf(unitId)));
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
