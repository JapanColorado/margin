// Mock of the grading record, the access token, push subscriptions, and the self-experiment
// (create, edit, register, report, withdraw). The offline batch and its sync live in mock_offline.ts.

import { Api, BookExperiments, BuildStatus, ChapterSummary, Condition, Experiment, ExperimentBrief, ExperimentStatus, ExperimentUnitView, GradingStats, SealedTestSummary } from "./types";
import { DAY, addItem, books, chapters, delay, fail, freeAttempts, iso, jobs, newId, sealedTests, seeded, setExperimentChapters, startJob, testStatus } from "./mock";

const flag = (name: string): string | null => {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
};

function findChapter(id: number): { bookId: number; chapter: ChapterSummary } {
  for (const b of books) {
    const c = b.chapters.find((x) => x.id === id);
    if (c) return { bookId: b.id, chapter: c };
  }
  return fail(404, "Chapter not found");
}

// The questions every sealed form of the experiment's mock draws on.
const SEALED_FORM_ITEMS = [2301, 2302, 2303, 2304, 2305, 2306];
const sealed = (id: number, setup: string, question: string, exact: number, prob = true) =>
  addItem({
    view: { item_id: id, node_id: null, role: "sealed_test", kind: "numeric", title: null, setup_md: setup, question_md: question, answer: { kind: prob ? "probability" : "number", unit: null, hint: null }, options_md: null },
    exact: () => exact,
    solution_md: "",
    citations: [],
    sealed: true,
  });
sealed(2301, "A support team gets 3 urgent tickets for every 7 routine ones. Two tickets are picked at random from a batch of 10, without replacement.", "What is the probability that both are urgent?", 6 / 90);
sealed(2302, "A smoke detector sounds for 99% of real fires and on 1% of ordinary evenings. Real fires happen on 1 evening in 10 000.", "The detector sounds. What is the probability that there is a real fire?", (0.99 * 0.0001) / (0.99 * 0.0001 + 0.01 * 0.9999));
sealed(2303, "A courier fails to deliver a parcel on the first attempt with probability 0.2, independently each day, and tries again the next day.", "On average, how many attempts does a delivery take?", 1.25, false);
sealed(2304, "Two independent backups each fail in a given year with probability 0.1.", "What is the probability that at least one of them survives the year?", 0.99);
sealed(2305, "A stall sells a scratch card for 3 dollars. It pays 20 dollars with probability 0.1 and nothing otherwise.", "What is the expected net gain from buying one card, in dollars?", -1, false);
addItem({
  view: { item_id: 2306, node_id: null, role: "sealed_test", kind: "choice", title: null, setup_md: "A fair coin has landed tails six times in a row.", question_md: "Which is true of the seventh flip?", answer: null, options_md: ["Heads is more likely than tails.", "Heads and tails are equally likely.", "Tails is more likely than heads."] },
  correctIndex: 1,
  solution_md: "",
  citations: [],
  sealed: true,
});

// ================================================================ the grading record

// A few weeks of history, plus whatever has been graded and checked since the page loaded.
const GRADING_BASE = { n_graded: 41, n_checked: 12, n_agree: 10, sum_abs: 0.5, n_diffs: 12, n_self_graded: 2 };

function gradingStats(): GradingStats {
  let graded = GRADING_BASE.n_graded;
  let checked = GRADING_BASE.n_checked;
  let agree = GRADING_BASE.n_agree;
  let sumAbs = GRADING_BASE.sum_abs;
  let nDiffs = GRADING_BASE.n_diffs;
  let self = GRADING_BASE.n_self_graded;
  for (const a of freeAttempts.values()) {
    if (a.modelScore !== null) graded++;
    if (!a.check) continue;
    checked++;
    if (a.check.agree) agree++;
    if (a.modelScore !== null) {
      sumAbs += Math.abs(a.modelScore - a.check.own);
      nDiffs++;
    } else self++;
  }
  return { n_graded: graded, n_checked: checked, n_agree: agree, agreement: checked ? agree / checked : null, mean_abs_difference: nDiffs ? sumAbs / nDiffs : null, n_self_graded: self };
}

// ================================================================ the access token

// `?mocktoken=1` (kept in localStorage) makes the mock behave like a server with `server.token`
// set: every call but /api/auth answers 401 until the token below has been posted. The "cookie"
// is a sessionStorage entry, so it lasts as long as the tab.
export const MOCK_TOKEN = "let-me-in";
try {
  const q = new URLSearchParams(location.search).get("mocktoken");
  if (q === "1") localStorage.setItem("margin.mock.token", "1");
  if (q === "0") localStorage.removeItem("margin.mock.token");
} catch {
  /* no storage: no token mode */
}
export const tokenRequired = () => flag("margin.mock.token") === "1";
export const tokenHeld = () => {
  try {
    return sessionStorage.getItem("margin.mock.authed") === "1";
  } catch {
    return false;
  }
};

// ================================================================ push

const devices = new Set<string>();

// ================================================================ the self-experiment

const DELAYS = [1, 7, 28];
const PRIMARY = 28;
const ORDINARY_DELAY = 7; // the one unseen test an ordinary chapter has (stage0.sealed_delays_days)
const KILL_THRESHOLD = 1.3;
const KILL_WEEKS = 8;

interface MockExperiment {
  id: number;
  book_id: number;
  name: string;
  status: ExperimentStatus;
  prereg_md: string;
  prereg_sha: string | null;
  created_at: string;
  registered_at: string | null;
  withdrawn_at: string | null;
  seed: number;
  pairs: number[][];
  condition: Map<number, Condition>;
  /** At withdrawal: each chapter's study time and completion as they stood (the record). */
  record: Map<number, { seconds: number; completed_at: string | null }>;
}

const experiments: MockExperiment[] = [];
const exp = (id: number) => experiments.find((e) => e.id === id) ?? fail(404, "Experiment not found");
const isLive = (e: MockExperiment) => e.status === "draft" || e.status === "registered";
const liveOf = (bookId: number) => [...experiments].reverse().find((e) => e.book_id === bookId && isLive(e)) ?? null;
// The chapters of a drafted or running experiment are not in the placement quiz (mock.ts deriveBook).
setExperimentChapters(() => new Set(experiments.filter(isLive).flatMap((e) => e.pairs.flat())));
const isMatter = (c: ChapterSummary) => !!c.matter || /^(contents|index|preface|cover)/i.test(c.title);

function prereg(bookId: number, name: string, pairs: number[][]): string {
  const book = books.find((b) => b.id === bookId);
  const title = (id: number) => book?.chapters.find((c) => c.id === id)?.title ?? "?";
  const lines = pairs.map((p, i) => `${i + 1}. "${title(p[0])}" and "${title(p[1])}"`).join("\n");
  return `# Pre-registration: ${name}

Book: *${book?.title ?? ""}*. Written before any chapter is assigned or studied. Once
registered, this text is frozen; its hash and time are recorded.

## Question
Do Margin's questions between the paragraphs, and the practice that follows them, give more
verified learning per hour of study than reading the same kind of chapter in Margin's Reader
without them?

## Hypothesis
Efficiency with stops and practice is at least ${KILL_THRESHOLD}x that of reading only, on unseen tests taken
${PRIMARY} days after study.

## Chapters and pairing
${pairs.length * 2} chapters in ${pairs.length} pairs, matched by me for difficulty and length before assignment:

${lines}

## Assignment
Within each pair, one chapter is assigned to Margin (stops and practice) and the other to reading
only, by the app's random number generator, at registration, after this text is frozen. The
seed is recorded, and the draw depends on this text's hash.

## Procedure
- **Both arms** are read in Margin's Reader, a section at a time, from the same text. The time
  the Reader records is study time in both.
- **Margin chapters**: read with their stops, then practised and reviewed as Margin schedules
  them. Practice and review time on their concepts counts as study time too.
- **Reading-only chapters**: read with stops and practice turned off. Margin writes no practice
  for them and schedules nothing from them. I make no cards on them, and do not study them
  anywhere else, until their last test is taken.
- Chats and notes may be used in both arms alike.
- Each chapter is studied until I feel ready, then marked complete. That starts its tests.
- Unseen tests, written before study and kept out of it, are taken 1, 7 and 28 days after a chapter
  is marked complete. They are numeric or multiple choice and graded by code, so grading is
  blind to the arm.

## Outcomes
- **Primary**: verified-learning efficiency = unseen-test score at +${PRIMARY} days / study hours.
  Speed-up = efficiency(Margin) / efficiency(reading only) within a pair.
- Secondary: the same at +1 and +7 days; minutes per concept.

## Analysis
The geometric mean of the per-pair speed-ups, with a 95% bootstrap interval over pairs. With
this few pairs only a large effect can be detected, which is the effect being claimed.

## Decision rule
If, ${KILL_WEEKS} weeks after registration, the +${PRIMARY}-day speed-up is below ${KILL_THRESHOLD}x, strip the app back to the
mechanics that showed gains.

## Exclusions fixed in advance
A test is excluded if it has fewer than 5 verified questions, and a chapter if I study it outside
its arm. Exclusions are listed in the report, never silently dropped.

## Known threats
Carry-over between chapters, my own expectations, and novelty (so the experiment runs at least
${KILL_WEEKS} weeks). I am the only participant.
`;
}

/** Why a chapter cannot join an experiment, or null (as experiment.unit_problem on the server). */
function problem(ch: ChapterSummary, experimentId: number | null): string | null {
  if (isMatter(ch)) return `"${ch.title}" is front or back matter, not a chapter to study.`;
  if (experiments.some((e) => e.id !== experimentId && isLive(e) && e.pairs.flat().includes(ch.id))) return `"${ch.title}" is already part of another experiment.`;
  if (sealedTests.some((t) => t.chapter_id === ch.id && t.kind === "chapter")) return `"${ch.title}" already has its unseen tests: it has been opened as an ordinary chapter, or was in an earlier experiment.`;
  if (ch.stage0.status === "ready" || ch.study.total_seconds || ch.study.completed_at) return `"${ch.title}" has already been opened or studied.`;
  return null;
}

function validatePairs(bookId: number, pairs: number[][], experimentId: number | null) {
  if (!pairs.length || pairs.some((p) => p.length !== 2)) fail(422, "Give the chapters as pairs of two.");
  const flat = pairs.flat();
  if (new Set(flat).size !== flat.length) fail(422, "A chapter can be in only one pair.");
  const book = books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
  for (const id of flat) {
    const ch = book.chapters.find((c) => c.id === id) ?? fail(422, `chapter ${id} is not in this book`);
    const why = problem(ch, experimentId);
    if (why) fail(422, why);
  }
}

const gm = (xs: number[]) => Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length);
function bootstrap(ratios: number[]): [number | null, number | null] {
  if (ratios.length < 2) return [null, null];
  const rnd = seeded(20261123);
  const n = 2000;
  const stats = Array.from({ length: n }, () => gm(ratios.map(() => ratios[Math.floor(rnd() * ratios.length)]))).sort((a, b) => a - b);
  return [stats[Math.floor(0.025 * n)], stats[Math.floor(0.975 * n)]];
}

function experimentView(e: MockExperiment): Experiment {
  const book = books.find((b) => b.id === e.book_id);
  const withdrawn = e.status === "withdrawn";
  const eff = new Map<string, Record<number, number>>(); // `${pair}:${condition}`
  const excluded: string[] = [];
  const units: ExperimentUnitView[] = [];
  e.pairs.forEach((pair, pi) => {
    for (const id of pair) {
      const ch = book?.chapters.find((c) => c.id === id);
      if (!ch) continue;
      let tests = sealedTests.filter((t) => t.chapter_id === id && t.kind === "chapter" && t.delay_days !== undefined).sort((a, b) => (a.delay_days ?? 0) - (b.delay_days ?? 0));
      // Withdrawn: the record is what was taken by then (a test kept then is an ordinary one now).
      if (withdrawn) tests = tests.filter((t) => t.taken_at && e.withdrawn_at && t.taken_at <= e.withdrawn_at);
      const rec = withdrawn ? e.record.get(id) : undefined;
      const seconds = rec ? rec.seconds : ch.study.total_seconds;
      const completed = rec ? rec.completed_at : ch.study.completed_at;
      const hours = seconds / 3600;
      const own: Record<number, number> = {};
      for (const t of tests) {
        testStatus(t);
        if (t.status !== "taken" || t.score === null || hours <= 0) continue;
        if (t.n_items < 5) excluded.push(`"${ch.title}" ${t.label}: only ${t.n_items} verified sealed item(s)`);
        else own[t.delay_days as number] = t.score / hours;
      }
      const condition = e.condition.get(id) ?? null;
      if (condition) eff.set(`${pi + 1}:${condition}`, own);
      const nConcepts = ch.graph.n_nodes;
      units.push({
        chapter_id: id,
        title: ch.title,
        number: ch.number,
        pair_no: pi + 1,
        condition,
        stage0_status: ch.stage0.status as BuildStatus,
        prepared: e.status === "registered" && ch.stage0.status === "ready" && tests.length > 0,
        study_seconds: seconds,
        completed_at: completed,
        n_concepts: nConcepts,
        minutes_per_concept: hours > 0 && nConcepts ? Number(((hours * 60) / nConcepts).toFixed(2)) : null,
        tests: tests.map((t) => ({ ...(testStatus(t) as SealedTestSummary), delay_days: t.delay_days as number })),
        efficiency: Object.fromEntries(Object.entries(own).map(([d, v]) => [d, Number(v.toFixed(4))])),
      });
    }
  });
  const ratio = (p: number, d: number): number | null => {
    const a = eff.get(`${p}:margin`)?.[d];
    const b = eff.get(`${p}:baseline`)?.[d];
    return a !== undefined && b !== undefined && a > 0 && b > 0 ? a / b : null;
  };
  const by_delay: Experiment["summary"]["by_delay"] = {};
  for (const d of DELAYS) {
    const ratios = e.pairs.map((_p, i) => ratio(i + 1, d)).filter((x): x is number => x !== null);
    const [lo, hi] = bootstrap(ratios);
    by_delay[String(d)] = { n_pairs: ratios.length, speedup: ratios.length ? gm(ratios) : null, ci_low: lo, ci_high: hi };
  }
  const pairs = e.pairs.map((_p, i) => ({ pair_no: i + 1, speedup: Object.fromEntries(DELAYS.map((d) => [String(d), ratio(i + 1, d) === null ? null : Number((ratio(i + 1, d) as number).toFixed(3))])) }));
  const primary = by_delay[String(PRIMARY)];
  const end = withdrawn && e.withdrawn_at ? new Date(e.withdrawn_at).getTime() : Date.now();
  const weeks = e.registered_at ? (end - new Date(e.registered_at).getTime()) / (7 * DAY) : null;
  let kill: Pick<Experiment["summary"]["kill_rule"], "status" | "text">;
  if (e.status === "draft") kill = { status: "not_registered", text: "Register the experiment to assign the chapters and start the clock." };
  else if (withdrawn) {
    const n = units.reduce((k, u) => k + u.tests.length, 0);
    kill = { status: "withdrawn", text: `Withdrawn on ${(e.withdrawn_at ?? "").slice(0, 10)}${weeks !== null ? `, ${weeks.toFixed(1)} weeks after registration` : ""}. It is kept as the record: its text, hash and seed, and the ${n} test${n === 1 ? "" : "s"} taken by then, which count toward nothing.` };
  } else if (primary.speedup === null) kill = { status: "pending", text: `No pair has both +${PRIMARY}-day tests yet.` };
  else if (weeks !== null && weeks < KILL_WEEKS) kill = { status: "too_early", text: `+${PRIMARY}-day speed-up so far: ${primary.speedup.toFixed(2)}x over ${primary.n_pairs} pair(s). The rule is read at ${KILL_WEEKS} weeks; it has been ${weeks.toFixed(1)}.` };
  else if (primary.speedup >= KILL_THRESHOLD) kill = { status: "met", text: `+${PRIMARY}-day speed-up ${primary.speedup.toFixed(2)}x is at or above ${KILL_THRESHOLD}x: continue.` };
  else kill = { status: "not_met", text: `+${PRIMARY}-day speed-up ${primary.speedup.toFixed(2)}x is below ${KILL_THRESHOLD}x after ${KILL_WEEKS} weeks: strip back to the mechanics that showed gains.` };
  return {
    id: e.id,
    book_id: e.book_id,
    book_title: book?.title ?? "",
    name: e.name,
    status: e.status,
    prereg_md: e.prereg_md,
    prereg_sha: e.prereg_sha,
    registered_at: e.registered_at,
    withdrawn_at: e.withdrawn_at,
    seed: e.status === "draft" ? null : e.seed,
    delays: DELAYS,
    primary_delay: PRIMARY,
    units,
    pairs,
    summary: { by_delay, kill_rule: { ...kill, threshold: KILL_THRESHOLD, weeks: KILL_WEEKS, weeks_elapsed: weeks === null ? null : Number(weeks.toFixed(1)) }, excluded },
  };
}

function brief(e: MockExperiment): ExperimentBrief {
  const book = books.find((b) => b.id === e.book_id);
  return { id: e.id, book_id: e.book_id, book_title: book?.title ?? "", name: e.name, status: e.status, created_at: e.created_at, registered_at: e.registered_at, withdrawn_at: e.withdrawn_at, n_pairs: e.pairs.length };
}

function bookView(bookId: number): BookExperiments {
  const book = books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
  const cur = liveOf(bookId);
  return {
    book_id: bookId,
    book_title: book.title,
    mode: book.mode,
    current: cur ? experimentView(cur) : null,
    past: experiments
      .filter((e) => e.book_id === bookId && e.status === "withdrawn")
      .reverse()
      .map(brief),
    chapters: book.chapters.filter((c) => !isMatter(c)).map((c) => ({ id: c.id, number: c.number, title: c.title, problem: problem(c, cur?.status === "draft" ? cur.id : null) })),
  };
}

/** A chapter's three unseen tests; they stay locked until its study is marked complete. */
function sealUnit(experimentId: number, chapterId: number, condition: Condition, nItems = 6) {
  const { bookId, chapter } = findChapter(chapterId);
  const book = books.find((b) => b.id === bookId);
  for (const d of DELAYS) {
    sealedTests.push({
      id: newId(),
      kind: "chapter",
      book_id: bookId,
      book_title: book?.title ?? "",
      chapter_id: chapterId,
      chapter_title: chapter.title,
      experiment_id: experimentId,
      condition,
      label: `+${d}d`,
      n_items: nItems,
      available_at: null,
      status: "locked",
      score: null,
      n_correct: null,
      taken_at: null,
      items: SEALED_FORM_ITEMS.slice(0, nItems),
      delay_days: d,
    });
  }
}

/** Withdraw: as experiment.withdraw on the server (idempotent). */
function withdraw(e: MockExperiment, when = iso()) {
  if (e.status === "withdrawn") return;
  e.status = "withdrawn";
  e.withdrawn_at = when;
  for (const id of e.pairs.flat()) {
    const { chapter } = findChapter(id);
    e.record.set(id, { seconds: chapter.study.total_seconds, completed_at: chapter.study.completed_at });
    chapter.condition = null;
    const mine = sealedTests.filter((t) => t.chapter_id === id && t.kind === "chapter");
    const waiting = mine.filter((t) => !t.taken_at);
    const keep = waiting.find((t) => t.delay_days === ORDINARY_DELAY) ?? (mine.some((t) => t.taken_at) ? undefined : waiting[0]);
    for (const t of waiting) {
      if (t === keep) continue;
      if (keep) keep.items = [...keep.items, ...t.items.filter((i) => !keep.items.includes(i))];
      sealedTests.splice(sealedTests.indexOf(t), 1);
    }
    if (keep) {
      keep.n_items = keep.items.length;
      keep.experiment_id = null;
      keep.condition = null;
    }
  }
  for (const j of jobs) if (j.kind === "experiment" && j.book_id === e.book_id && (j.status === "queued" || j.status === "running")) j.status = "cancelled";
}

async function sha256(text: string): Promise<string> {
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    // An insecure origin has no SubtleCrypto: any stable digest will do for a fixture.
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, "0").repeat(8);
  }
}

// `localStorage["margin.mock.experiment"]` starts book 1 with an experiment, so each state of
// its page can be looked at:
//   draft       two pairs chosen, nothing registered
//   registered  registered a day ago and prepared, nothing studied yet
//   partial     five weeks in: one pair has every test, one is half-way, one not started
//   complete    every test taken, nine weeks in: the kill rule is read
//   withdrawn   the partial one, withdrawn two weeks ago: kept as the record
(function seedExperiment() {
  const mode = flag("margin.mock.experiment");
  if (!mode || !["draft", "registered", "partial", "complete", "withdrawn"].includes(mode)) return;
  const name = "Questions and practice against reading alone";
  if (mode === "draft") {
    const pairs = [
      [8, 9],
      [10, 11],
    ];
    experiments.push({ id: newId(), book_id: 1, name, status: "draft", prereg_md: prereg(1, name, pairs), prereg_sha: null, created_at: iso(-DAY), registered_at: null, withdrawn_at: null, seed: 1830442917, pairs, condition: new Map(), record: new Map() });
    return;
  }
  const complete = mode === "complete";
  const weeks = complete ? 9.3 : mode === "registered" ? 1 / 7 : mode === "withdrawn" ? 7.2 : 5.2;
  const pairs = [
    [8, 9],
    [10, 11],
    [3, 12],
  ];
  const e: MockExperiment = {
    id: newId(),
    book_id: 1,
    name,
    status: "registered",
    prereg_md: prereg(1, name, pairs),
    prereg_sha: "4c1f0b7a9e52d86300a1c5f2e9b7d4a86f3c0e1d5b2a7f948c6e3d1a0b9f8e7d",
    created_at: iso(-(weeks * 7 + 1) * DAY),
    registered_at: iso(-weeks * 7 * DAY),
    withdrawn_at: null,
    seed: 1830442917,
    pairs,
    condition: new Map<number, Condition>([
      [8, "margin"],
      [9, "baseline"],
      [10, "baseline"],
      [11, "margin"],
      [3, "margin"],
      [12, "baseline"],
    ]),
    record: new Map(),
  };
  experiments.push(e);
  // [chapter, study seconds, completed days ago (null: still studying), scores at +1 / +7 / +28]
  const rows: [number, number, number | null, (number | null)[]][] = complete
    ? [
        [8, 5400, 60, [5 / 6, 4 / 6, 4 / 6]],
        [9, 9000, 58, [4 / 6, 3 / 6, 3 / 6]],
        [10, 7800, 50, [4 / 6, 4 / 6, 3 / 6]],
        [11, 4500, 48, [5 / 6, 4 / 6, 3 / 6]],
        [3, 6000, 40, [5 / 6, 5 / 6, 4 / 6]],
        [12, 8400, 38, [5 / 6, 3 / 4, 4 / 6]],
      ]
    : mode === "registered"
      ? pairs.flat().map((id) => [id, 0, null, [null, null, null]] as [number, number, number | null, (number | null)[]])
      : [
          [8, 5400, 31, [5 / 6, 4 / 6, 4 / 6]],
          [9, 9000, 30, [4 / 6, 3 / 6, 3 / 6]],
          [10, 7800, 8, [4 / 6, null, null]],
          [11, 3100, null, [null, null, null]],
          [3, 0, null, [null, null, null]],
          [12, 0, null, [null, null, null]],
        ];
  const shift = mode === "withdrawn" ? -14 : 0; // days: the withdrawn fixture happened two weeks ago
  for (const [id, seconds, doneDays, scores] of rows) {
    const ch = chapters[id - 1];
    const condition = e.condition.get(id) as Condition;
    ch.condition = condition;
    ch.stage0 = { status: "ready", n_concepts: 4, n_items: condition === "margin" ? 24 : 0, n_rejected: 0 };
    ch.study = { total_seconds: seconds, completed_at: doneDays === null ? null : iso((-doneDays + shift) * DAY) };
    // In the finished fixture one sealed form came out short, to show an exclusion.
    const short = complete && id === 12;
    sealUnit(e.id, id, condition);
    const tests = sealedTests.filter((t) => t.chapter_id === id && t.delay_days !== undefined);
    tests.forEach((t, i) => {
      if (short && t.delay_days === 7) {
        t.n_items = 4;
        t.items = t.items.slice(0, 4);
      }
      if (doneDays === null) return;
      t.available_at = iso((-doneDays + shift + (t.delay_days as number)) * DAY);
      const score = scores[i];
      if (score === null) return;
      t.status = "taken";
      t.score = score;
      t.n_correct = Math.round(score * t.n_items);
      t.taken_at = iso((-doneDays + shift + (t.delay_days as number)) * DAY + 3 * 3600_000);
    });
  }
  if (mode === "withdrawn") withdraw(e, iso(-14 * DAY));
})();

// ================================================================ the API

export const mockStage4 = {
  grading: () => delay(gradingStats()),

  pushKey: () => delay({ public_key: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", n_devices: devices.size }),
  pushSubscribe: (subscription) => {
    if (!subscription?.endpoint) fail(422, "The subscription has no endpoint.");
    devices.add(subscription.endpoint as string);
    return delay({ ok: true as const, n_devices: devices.size });
  },
  pushUnsubscribe: (endpoint) => {
    devices.delete(endpoint);
    return delay({ ok: true as const, n_devices: devices.size });
  },
  pushTest: () => delay({ sent: devices.size, n_devices: devices.size }, 400),
  pushDue: () => delay({ due: [], next_at: null }),

  authState: () => delay({ required: tokenRequired(), ok: !tokenRequired() || tokenHeld() }, 30),
  auth: (token) => {
    if (tokenRequired() && token !== MOCK_TOKEN) fail(401, "That is not the access token.");
    try {
      sessionStorage.setItem("margin.mock.authed", "1");
    } catch {
      /* ignore */
    }
    return delay({ ok: true as const, required: tokenRequired() }, 200);
  },

  experiments: () => delay([...experiments].reverse().map(brief)),
  bookExperiments: (bookId) => delay(bookView(bookId)),
  createExperiment: (bookId, body) => {
    if (liveOf(bookId)) fail(409, "This book already has an experiment, drafted or running. Delete the draft, or withdraw the one running, first.");
    validatePairs(bookId, body.pairs, null);
    const name = body.name.trim().slice(0, 120) || "Self-experiment";
    const e: MockExperiment = {
      id: newId(),
      book_id: bookId,
      name,
      status: "draft",
      prereg_md: prereg(bookId, name, body.pairs),
      prereg_sha: null,
      created_at: iso(),
      registered_at: null,
      withdrawn_at: null,
      seed: 1 + Math.floor(Math.random() * 2 ** 31),
      pairs: body.pairs.map((p) => [...p]),
      condition: new Map(),
      record: new Map(),
    };
    experiments.push(e);
    return delay(experimentView(e));
  },
  editExperiment: (id, body) => {
    const e = exp(id);
    if (e.status !== "draft") fail(409, "A registered experiment is frozen.");
    if (body.pairs) {
      validatePairs(e.book_id, body.pairs, e.id);
      e.pairs = body.pairs.map((p) => [...p]);
      if (body.prereg_md === undefined) e.prereg_md = prereg(e.book_id, body.name ?? e.name, e.pairs);
    }
    if (body.name !== undefined) e.name = body.name.trim().slice(0, 120) || e.name;
    if (body.prereg_md !== undefined) e.prereg_md = body.prereg_md;
    return delay(experimentView(e));
  },
  deleteExperiment: (id) => {
    const e = exp(id);
    if (e.status !== "draft") fail(409, "A registered experiment cannot be deleted: its record is the point. Withdraw it instead.");
    experiments.splice(experiments.indexOf(e), 1);
    return delay({ ok: true as const });
  },
  registerExperiment: async (id) => {
    const e = exp(id);
    if (e.status !== "draft") fail(409, "This experiment is already registered.");
    validatePairs(e.book_id, e.pairs, e.id);
    // The text is frozen first; the assignment depends on its hash, so it cannot be chosen first.
    e.prereg_sha = await sha256(e.prereg_md);
    e.registered_at = iso();
    e.status = "registered";
    const rnd = seeded(e.seed ^ parseInt(e.prereg_sha.slice(0, 8), 16));
    for (const pair of e.pairs) {
      const first = rnd() < 0.5;
      pair.forEach((chapterId, i) => {
        const condition: Condition = (i === 0) === first ? "margin" : "baseline";
        e.condition.set(chapterId, condition);
        const { chapter } = findChapter(chapterId);
        chapter.condition = condition;
        chapter.stage0 = { ...chapter.stage0, status: "building" };
      });
    }
    // One job prepares what every chapter needs, the same for both arms: text, sections, unseen tests.
    const all = e.pairs.flat();
    const job = startJob("experiment", e.book_id, {
      durationMs: 8000,
      chapterIds: all,
      stages: ["transcribing pages", "extracting concepts", "cutting the chapters into sections", "unseen tests", "more unseen-test questions"],
      onDone: () => {
        if (e.status !== "registered") return;
        for (const chapterId of all) {
          const { chapter } = findChapter(chapterId);
          chapter.stage0 = { status: "ready", n_concepts: 4, n_items: 0, n_rejected: 0 };
          sealUnit(e.id, chapterId, e.condition.get(chapterId) as Condition);
        }
      },
    });
    return delay({ ...experimentView(e), job_ids: [job.id] });
  },
  withdrawExperiment: (id) => {
    const e = exp(id);
    if (e.status === "draft") fail(409, "A draft is not withdrawn: delete it instead.");
    if (e.status === "registered") {
      for (const chapterId of e.pairs.flat()) {
        const { chapter } = findChapter(chapterId);
        if (chapter.stage0.status === "building") chapter.stage0 = { ...chapter.stage0, status: "none" };
      }
    }
    withdraw(e);
    return delay(experimentView(e));
  },
  experimentById: (id) => delay(experimentView(exp(id))),
} satisfies Partial<Api>;
