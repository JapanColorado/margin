// Mock of the starter textbooks and the first-run guide.
//
// The guide is finished by default, so no screen is sent to /welcome and every older smoke
// test sees the library it always has. `?mockwelcome=new` (kept in localStorage as
// margin.mock.welcome) starts like a first visit: an empty library and a guide never run.
// `?mockwelcome=started` keeps the library and leaves the guide half done, at the "book" step.
// `?mockwelcome=0` goes back to the default. In "new" mode the health checks also say that
// Claude is not signed in, to show what the guide says about it.
//
// Importing builds a book in the shape of the others: every chapter, the mapped ones with
// concepts in a graph, the ready ones built for study, and material prepared so that Today has
// something to offer. "Calculus Volume 1" fails its download the first time (file "missing").

import { Api, Book, ChapterSummary, GraphEdge, GraphNode, Onboarding, Starter, StarterImport } from "./types";
import { DAY, books, delay, fail, graphs, iso, jobs } from "./mock";
import { prepared } from "./mock_learn";

const FLAG = "margin.mock.welcome";
let mode: string | null = null;
try {
  const q = new URLSearchParams(location.search).get("mockwelcome");
  if (q === "new" || q === "started") localStorage.setItem(FLAG, q);
  if (q === "0") localStorage.removeItem(FLAG);
  mode = localStorage.getItem(FLAG);
} catch {
  /* no storage: the default */
}

interface MockStarter extends Omit<Starter, "book_id" | "file_missing"> {
  chapters: string[];
  /** Concept names for the first chapters; the rest are numbered. */
  names?: string[][];
  /** The first download fails. */
  flaky?: boolean;
  bookId?: number;
  failedOnce?: boolean;
  fileMissing?: boolean;
}

const fixtures: MockStarter[] = [
  {
    slug: "grinstead-snell-probability",
    title: "Introduction to Probability",
    author: "Charles M. Grinstead and J. Laurie Snell",
    subject: "Probability",
    blurb: "A first course in probability built around simulation: discrete and continuous distributions, conditional probability, the law of large numbers and the central limit theorem, Markov chains and random walks.",
    license: { name: "GNU Free Documentation License 1.2", url: "https://www.gnu.org/licenses/old-licenses/fdl-1.2.html", note: null },
    attribution: "Introduction to Probability, second revised edition, by Charles M. Grinstead and J. Laurie Snell. Published by the American Mathematical Society; made freely available under the GNU FDL.",
    homepage: "https://math.dartmouth.edu/~prob/prob/prob.pdf",
    n_pages: 520,
    download_mb: 3.4,
    built: { n_chapters: 12, n_chapters_mapped: 12, n_concepts: 96, n_items: 148, ready_chapters: [{ number: 1, title: "Discrete Probability Distributions" }, { number: 2, title: "Continuous Probability Densities" }], has_diagnostic: true },
    chapters: ["Discrete Probability Distributions", "Continuous Probability Densities", "Combinatorics", "Conditional Probability", "Distributions and Densities", "Expected Value and Variance", "Sums of Random Variables", "Law of Large Numbers", "Central Limit Theorem", "Generating Functions", "Markov Chains", "Random Walks and Ruin"],
    names: [
      ["Sample space", "Distribution function", "Simulating a random experiment", "Equally likely outcomes", "Events and their probabilities", "Infinite sample spaces", "Odds", "Relative frequency"],
      ["Density function", "Uniform density", "Cumulative distribution function", "Exponential density", "Geometric probability", "Simulating a continuous experiment", "Areas as probabilities", "Rejection sampling"],
    ],
  },
  {
    slug: "openstax-calculus-1",
    title: "Calculus Volume 1",
    author: "Gilbert Strang and Edwin Herman",
    subject: "Calculus",
    blurb: "Functions, limits, derivatives and integrals for a first semester of single-variable calculus, with worked examples in every section.",
    license: { name: "CC BY-NC-SA 4.0", url: "https://creativecommons.org/licenses/by-nc-sa/4.0/", note: "Non-commercial use; adaptations are shared under the same licence." },
    attribution: "Calculus Volume 1 by Gilbert Strang and Edwin Herman, OpenStax, licensed under CC BY-NC-SA 4.0. Access for free at openstax.org.",
    homepage: "https://openstax.org/details/books/calculus-volume-1",
    n_pages: 873,
    download_mb: 46,
    built: { n_chapters: 6, n_chapters_mapped: 6, n_concepts: 92, n_items: 131, ready_chapters: [{ number: 1, title: "Functions and Graphs" }, { number: 2, title: "Limits" }], has_diagnostic: false },
    chapters: ["Functions and Graphs", "Limits", "Derivatives", "Applications of Derivatives", "Integration", "Applications of Integration"],
    names: [["Functions", "Domain and range", "Composition of functions", "Inverse functions", "Exponential functions", "Logarithms"], ["The limit of a function", "One-sided limits", "Limit laws", "Continuity", "The squeeze theorem", "Infinite limits"]],
    flaky: true,
  },
  {
    slug: "openstax-microeconomics",
    title: "Principles of Microeconomics",
    author: "Steven A. Greenlaw, David Shapiro and Daniel MacDonald",
    subject: "Economics",
    blurb: "Scarcity and choice, supply and demand, elasticity, and how firms and markets behave, with examples from around the world.",
    license: { name: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/", note: null },
    attribution: "Principles of Microeconomics 3e by Steven A. Greenlaw, David Shapiro and Daniel MacDonald, OpenStax, licensed under CC BY 4.0. Access for free at openstax.org.",
    homepage: null,
    n_pages: 640,
    download_mb: 38,
    built: { n_chapters: 8, n_chapters_mapped: 5, n_concepts: 61, n_items: 87, ready_chapters: [{ number: 3, title: "Demand and Supply" }], has_diagnostic: false },
    chapters: ["Welcome to Economics", "Choice in a World of Scarcity", "Demand and Supply", "Labour and Financial Markets", "Elasticity", "Consumer Choices", "Production, Costs and Industry Structure", "Perfect Competition"],
  },
];

const inLibrary = (s: MockStarter) => s.bookId !== undefined && books.some((b) => b.id === s.bookId);

function view(s: MockStarter): Starter {
  const { chapters: _c, names: _n, flaky: _f, bookId, failedOnce: _o, fileMissing, ...rest } = s;
  const here = inLibrary(s);
  return { ...rest, book_id: here ? (bookId as number) : null, file_missing: here && !!fileMissing };
}

let nextBookId = 100;
let nextEdge = 900_000;

function buildBook(s: MockStarter): Book {
  const id = nextBookId++;
  const n = s.chapters.length;
  const per = Math.floor(s.n_pages / n);
  const readyNumbers = new Set(s.built.ready_chapters.map((c) => c.number));
  const mapped = s.built.n_chapters_mapped;
  const perChapter = Math.max(1, Math.round(s.built.n_concepts / Math.max(1, mapped)));
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const chapters: ChapterSummary[] = s.chapters.map((title, i) => {
    const number = i + 1;
    const isMapped = i < mapped;
    const ready = readyNumbers.has(number);
    const ch: ChapterSummary = {
      id: id * 100 + number,
      number,
      title,
      page_start: 1 + i * per,
      page_end: (i + 1) * per,
      condition: ready ? "margin" : null,
      stage0: ready ? { status: "ready", n_concepts: perChapter, n_items: Math.round(s.built.n_items / Math.max(1, readyNumbers.size)), n_rejected: 0 } : { status: "none", n_concepts: 0, n_items: 0, n_rejected: 0 },
      graph: isMapped ? { status: "ready", n_nodes: perChapter } : { status: "none", n_nodes: 0 },
      study: { total_seconds: 0, completed_at: null, running_since: null },
    };
    if (isMapped) {
      for (let k = 0; k < perChapter; k++) {
        const nodeId = 150_000 + id * 1000 + i * 50 + k;
        const name = s.names?.[i]?.[k] ?? `${title}: idea ${k + 1}`;
        nodes.push({ id: nodeId, chapter_id: ch.id, chapter_number: number, name, kind: k % 3 === 2 ? "procedure" : "concept", description: `What “${name.toLowerCase()}” means and how ${title} uses it.`, p_mastery: null, state: "unknown", n_items: 2, studied_at: null, learner: null });
        if (k > 0) edges.push({ id: nextEdge++, src: nodeId - 1, dst: nodeId, type: "prerequisite", confidence: 0.8, origin: "model", rationale: "The later idea is defined in terms of the earlier one." });
      }
      if (i > 0) edges.push({ id: nextEdge++, src: 150_000 + id * 1000 + (i - 1) * 50, dst: 150_000 + id * 1000 + i * 50, type: "prerequisite", confidence: 0.7, origin: "model", rationale: "The chapter builds on the one before it." });
    }
    return ch;
  });
  graphs[id] = { nodes, edges, citations: {}, reviews: {}, sample: edges.slice(0, 10).map((e) => e.id) };
  prepared.add(id);
  return {
    id,
    title: s.title,
    author: s.author,
    format: "pdf",
    source_url: null,
    mode: "study",
    resume: { chapter_id: chapters[0]?.id ?? null, unit_id: null },
    last_read_at: null,
    n_pages: s.n_pages,
    created_at: iso(),
    chapters,
    graph: mapped > 0 ? { status: "ready", n_nodes: nodes.length, n_edges: edges.length } : { status: "none", n_nodes: 0, n_edges: 0 },
    diagnostic_bank: {
      ...(s.built.has_diagnostic ? { status: "ready" as const, n_items: Math.round(nodes.length * 1.5), n_nodes_covered: nodes.length } : { status: "none" as const, n_items: 0, n_nodes_covered: 0 }),
      n_nodes_total: nodes.length,
      taken: false,
      topup_chapter_ids: [],
    },
    n_concepts_studied: 0,
  };
}

// ---------------------------------------------------------------- the guide

const guide: { started_at: string | null; completed_at: string | null; step: string | null; book_id: number | null } =
  mode === "new"
    ? { started_at: null, completed_at: null, step: null, book_id: null }
    : mode === "started"
      ? { started_at: iso(-3600_000), completed_at: null, step: "book", book_id: null }
      : { started_at: iso(-9 * DAY), completed_at: iso(-9 * DAY), step: "start", book_id: 1 };

if (mode === "new") {
  // A first visit: nothing in the library and no builds.
  books.splice(0, books.length);
  jobs.splice(0, jobs.length);
}

const STEPS = new Set(["setup", "book", "you", "plan", "start"]);

function guideView(): Onboarding {
  const book_id = guide.book_id !== null && books.some((b) => b.id === guide.book_id) ? guide.book_id : null;
  const show = guide.completed_at === null && (books.length === 0 || guide.started_at !== null);
  return { show, started_at: guide.started_at, completed_at: guide.completed_at, step: guide.step, book_id, n_books: books.length };
}

export const mockStarters = {
  // A first visit is on a machine that is not signed in to Claude yet.
  ...(mode === "new"
    ? {
        health: () =>
          delay({
            ok: false,
            version: "0.1.0-mock",
            auth_mode: "subscription" as const,
            data_dir: "~/.local/share/margin",
            checks: [
              { name: "Claude Agent SDK", ok: false, detail: "not signed in: `claude` has no login on this machine" },
              { name: "auth", ok: true, detail: "subscription mode: uses the plan you are signed in to with `claude`" },
              { name: "node", ok: true, detail: "v22.3.0 at /usr/bin/node; figure code is checked with Node's permission model" },
              { name: "sandbox", ok: true, detail: "bubblewrap" },
              { name: "pdf", ok: true, detail: "PyMuPDF 1.24.0" },
            ],
          }),
      }
    : {}),
  starters: () => delay(fixtures.map(view)),
  importStarter: (slug) => {
    const s = fixtures.find((f) => f.slug === slug) ?? fail(404, `No starter textbook called '${slug}'`);
    let book = inLibrary(s) ? books.find((b) => b.id === s.bookId) : undefined;
    const existed = !!book;
    if (!book) {
      book = buildBook(s);
      books.push(book);
      s.bookId = book.id;
      s.fileMissing = false;
    }
    let res: StarterImport;
    if (existed && !s.fileMissing) {
      res = { book, file: "present", note: null };
    } else if (s.flaky && !s.failedOnce) {
      s.failedOnce = true;
      s.fileMissing = true;
      res = { book, file: "missing", note: "The download from openstax.org did not finish (the connection was reset)." };
    } else {
      s.fileMissing = false;
      res = { book, file: "downloaded", note: null };
    }
    return delay(res, 1400);
  },
  onboarding: () => delay(guideView(), 60),
  setOnboarding: (body) => {
    if (body.step !== undefined && !STEPS.has(body.step)) fail(400, `'${body.step}' is not a step of the guide`);
    if (body.book_id !== undefined && body.book_id !== null && !books.some((b) => b.id === body.book_id)) fail(404, "Book not found");
    if (body.restart) {
      guide.completed_at = null;
      guide.step = null;
      guide.started_at = iso();
    }
    if (body.step !== undefined) {
      guide.step = body.step;
      guide.started_at ??= iso();
    }
    if (body.book_id !== undefined) guide.book_id = body.book_id;
    if (body.completed) {
      guide.completed_at = iso();
      guide.started_at ??= iso();
    }
    return delay(guideView(), 60);
  },
} satisfies Partial<Api>;
