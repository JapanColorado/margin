// Mock of the grading record, the access token, push subscriptions, and experiments (create,
// edit, register, report). The offline batch and its sync live in mock_offline.ts.

import { Api, BuildStatus, ChapterSummary, Condition, Experiment, ExperimentUnitView, GradingStats, SealedTestSummary } from "./types";
import { DAY, addItem, books, chapters, delay, fail, freeAttempts, iso, newId, sealedTests, seeded, setExperimentChapters, startJob, testStatus } from "./mock";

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

// ================================================================ the self-experiment proper

const DELAYS = [1, 7, 28];
const PRIMARY = 28;
const KILL_THRESHOLD = 1.3;
const KILL_WEEKS = 8;

interface MockExperiment {
  id: number;
  book_id: number;
  name: string;
  status: Experiment["status"];
  prereg_md: string;
  prereg_sha: string | null;
  registered_at: string | null;
  seed: number;
  pairs: number[][];
  condition: Map<number, Condition>;
}

const experiments: MockExperiment[] = [];
const exp = (id: number) => experiments.find((e) => e.id === id) ?? fail(404, "Experiment not found");
const newest = (bookId: number) => [...experiments].reverse().find((e) => e.book_id === bookId) ?? null;
// An experiment's units, draft or registered, are never in the placement quiz (mock.ts deriveBook).
setExperimentChapters(() => new Set(experiments.flatMap((e) => e.pairs.flat())));

function prereg(bookId: number, name: string, pairs: number[][]): string {
  const book = books.find((b) => b.id === bookId);
  const title = (id: number) => book?.chapters.find((c) => c.id === id)?.title ?? "?";
  const lines = pairs.map((p, i) => `${i + 1}. "${title(p[0])}" and "${title(p[1])}"`).join("\n");
  return `# Pre-registration: ${name}

Book: *${book?.title ?? ""}*. Written before any unit is assigned or studied. Once
registered, this text is frozen; its hash and time are recorded.

## Question
Does studying with Margin give more verified learning per hour than studying the textbook
on my own?

## Hypothesis
Efficiency with Margin is at least ${KILL_THRESHOLD}x the baseline on sealed tests taken ${PRIMARY} days
after study.

## Units and pairing
${pairs.length * 2} chapter-sized units in ${pairs.length} pairs, matched by me for difficulty and length before assignment:

${lines}

## Assignment
Within each pair, one unit is assigned to Margin and the other to the baseline by the
app's random number generator, at registration, after this text is frozen. The seed is recorded.

## Procedure
- **Margin units**: studied in the app (reading, practice, reviews, everything it offers).
- **Baseline units**: read the chapter, do end-of-chapter problems, self-test however I normally
  would. No AI. Time is logged with the app's timer.
- Each unit is studied until I feel ready, then marked complete.
- Sealed tests, built before study and held out from it, are taken at +1, +7 and +${PRIMARY} days.

## Outcomes
- **Primary**: verified-learning efficiency = sealed score at +${PRIMARY} days / study hours.
  Speed-up = efficiency(Margin) / efficiency(baseline) within a pair.
- Secondary: the same at +1 and +7 days.

## Decision rule
If, ${KILL_WEEKS} weeks after registration, the +${PRIMARY}-day speed-up is below ${KILL_THRESHOLD}x, strip the app back to the
mechanics that showed gains.

## Exclusions fixed in advance
A unit is excluded if its sealed form has fewer than 5 verified items, or if I study it outside
its assigned condition. Exclusions are listed in the report, never silently dropped.
`;
}

function validatePairs(bookId: number, pairs: number[][], experimentId: number | null) {
  if (!pairs.length || pairs.some((p) => p.length !== 2)) fail(422, "Give the units as pairs of two chapters.");
  const flat = pairs.flat();
  if (new Set(flat).size !== flat.length) fail(422, "A chapter can be in only one pair.");
  const book = books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
  for (const id of flat) {
    const ch = book.chapters.find((c) => c.id === id) ?? fail(422, `chapter ${id} is not in this book`);
    if (ch.stage0.status !== "none" || ch.study.total_seconds || ch.study.completed_at) fail(422, `"${ch.title}" has already been built or studied; an experimental unit must be untouched.`);
    if (experiments.some((e) => e.id !== experimentId && e.pairs.flat().includes(id))) fail(422, `"${ch.title}" is already part of another experiment.`);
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
  const eff = new Map<string, Record<number, number>>(); // `${pair}:${condition}`
  const excluded: string[] = [];
  const units: ExperimentUnitView[] = [];
  e.pairs.forEach((pair, pi) => {
    for (const id of pair) {
      const ch = book?.chapters.find((c) => c.id === id);
      if (!ch) continue;
      const tests = sealedTests.filter((t) => t.chapter_id === id && t.kind === "chapter" && t.delay_days !== undefined).sort((a, b) => (a.delay_days ?? 0) - (b.delay_days ?? 0));
      const hours = ch.study.total_seconds / 3600;
      const own: Record<number, number> = {};
      for (const t of tests) {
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
        study_seconds: ch.study.total_seconds,
        completed_at: ch.study.completed_at,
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
  const weeks = e.registered_at ? (Date.now() - new Date(e.registered_at).getTime()) / (7 * DAY) : null;
  let kill: Pick<Experiment["summary"]["kill_rule"], "status" | "text">;
  if (e.status === "draft") kill = { status: "not_registered", text: "Register the experiment to assign the units and start the clock." };
  else if (primary.speedup === null) kill = { status: "pending", text: `No pair has both +${PRIMARY}-day tests yet.` };
  else if (weeks !== null && weeks < KILL_WEEKS) kill = { status: "too_early", text: `+${PRIMARY}-day speed-up so far: ${primary.speedup.toFixed(2)}x over ${primary.n_pairs} pair(s). The rule is read at ${KILL_WEEKS} weeks; it has been ${weeks.toFixed(1)}.` };
  else if (primary.speedup >= KILL_THRESHOLD) kill = { status: "met", text: `+${PRIMARY}-day speed-up ${primary.speedup.toFixed(2)}x is at or above ${KILL_THRESHOLD}x: continue.` };
  else kill = { status: "not_met", text: `+${PRIMARY}-day speed-up ${primary.speedup.toFixed(2)}x is below ${KILL_THRESHOLD}x after ${KILL_WEEKS} weeks: strip back to the mechanics that showed gains.` };
  return {
    id: e.id,
    book_id: e.book_id,
    name: e.name,
    status: e.status,
    prereg_md: e.prereg_md,
    prereg_sha: e.prereg_sha,
    registered_at: e.registered_at,
    seed: e.status === "draft" ? null : e.seed,
    delays: DELAYS,
    primary_delay: PRIMARY,
    units,
    pairs,
    summary: { by_delay, kill_rule: { ...kill, threshold: KILL_THRESHOLD, weeks: KILL_WEEKS, weeks_elapsed: weeks === null ? null : Number(weeks.toFixed(1)) }, excluded },
  };
}

/** A unit's three sealed forms; they stay locked until its study is marked complete. */
function sealUnit(chapterId: number, condition: Condition, nItems = 6) {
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

// `localStorage["margin.mock.experiment"] = "partial" | "complete"` starts book 1 with an
// experiment that was registered weeks ago, so the report's later states can be looked at:
//   partial   one pair has every test, one pair is half-way, one has not been started
//   complete  every test taken, nine weeks in: the kill rule is read
(function seedExperiment() {
  const mode = flag("margin.mock.experiment");
  if (mode !== "partial" && mode !== "complete") return;
  const complete = mode === "complete";
  const weeks = complete ? 9.3 : 5.2;
  const e: MockExperiment = {
    id: newId(),
    book_id: 1,
    name: "Margin against the textbook",
    status: complete ? "finished" : "registered",
    prereg_md: prereg(1, "Margin against the textbook", [
      [8, 9],
      [10, 11],
      [3, 12],
    ]),
    prereg_sha: "4c1f0b7a9e52d86300a1c5f2e9b7d4a86f3c0e1d5b2a7f948c6e3d1a0b9f8e7d",
    registered_at: iso(-weeks * 7 * DAY),
    seed: 1830442917,
    pairs: [
      [8, 9],
      [10, 11],
      [3, 12],
    ],
    condition: new Map<number, Condition>([
      [8, "margin"],
      [9, "baseline"],
      [10, "baseline"],
      [11, "margin"],
      [3, "margin"],
      [12, "baseline"],
    ]),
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
    : [
        [8, 5400, 31, [5 / 6, 4 / 6, 4 / 6]],
        [9, 9000, 30, [4 / 6, 3 / 6, 3 / 6]],
        [10, 7800, 8, [4 / 6, null, null]],
        [11, 3100, null, [null, null, null]],
        [3, 0, null, [null, null, null]],
        [12, 0, null, [null, null, null]],
      ];
  for (const [id, seconds, doneDays, scores] of rows) {
    const ch = chapters[id - 1];
    const condition = e.condition.get(id) as Condition;
    ch.condition = condition;
    ch.stage0 = { status: "ready", n_concepts: condition === "margin" ? 4 : 0, n_items: condition === "margin" ? 30 : 18, n_rejected: 0 };
    ch.study = { total_seconds: seconds, completed_at: doneDays === null ? null : iso(-doneDays * DAY), running_since: null };
    // In the finished fixture one sealed form came out short, to show an exclusion.
    const short = complete && id === 12;
    sealUnit(id, condition);
    const tests = sealedTests.filter((t) => t.chapter_id === id && t.delay_days !== undefined);
    tests.forEach((t, i) => {
      if (short && t.delay_days === 7) {
        t.n_items = 4;
        t.items = t.items.slice(0, 4);
      }
      if (doneDays === null) return;
      t.available_at = iso((-doneDays + (t.delay_days as number)) * DAY);
      const score = scores[i];
      if (score === null) return;
      t.status = "taken";
      t.score = score;
      t.n_correct = Math.round(score * t.n_items);
      t.taken_at = iso((-doneDays + (t.delay_days as number)) * DAY + 3 * 3600_000);
    });
  }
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

  experiment: (bookId) => {
    const e = newest(bookId);
    return delay(e ? experimentView(e) : null);
  },
  createExperiment: (bookId, body) => {
    if (experiments.some((e) => e.book_id === bookId && e.status === "draft")) fail(409, "This book already has a draft experiment. Register or delete it first.");
    validatePairs(bookId, body.pairs, null);
    const name = body.name.trim().slice(0, 120) || "Self-experiment";
    const e: MockExperiment = { id: newId(), book_id: bookId, name, status: "draft", prereg_md: prereg(bookId, name, body.pairs), prereg_sha: null, registered_at: null, seed: 1 + Math.floor(Math.random() * 2 ** 31), pairs: body.pairs.map((p) => [...p]), condition: new Map() };
    experiments.push(e);
    return delay(experimentView(e));
  },
  editExperiment: (id, body) => {
    const e = exp(id);
    if (e.status !== "draft") fail(409, "A registered experiment cannot be edited.");
    if (body.pairs) {
      validatePairs(e.book_id, body.pairs, e.id);
      e.pairs = body.pairs.map((p) => [...p]);
    }
    if (body.name !== undefined) e.name = body.name.trim().slice(0, 120) || e.name;
    if (body.prereg_md !== undefined) e.prereg_md = body.prereg_md;
    return delay(experimentView(e));
  },
  deleteExperiment: (id) => {
    const e = exp(id);
    if (e.status !== "draft") fail(409, "A registered experiment cannot be deleted.");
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
    const job_ids: number[] = [];
    for (const pair of e.pairs) {
      const first = rnd() < 0.5;
      pair.forEach((chapterId, i) => {
        const condition: Condition = (i === 0) === first ? "margin" : "baseline";
        e.condition.set(chapterId, condition);
        const { bookId, chapter } = findChapter(chapterId);
        chapter.stage0 = { ...chapter.stage0, status: "building" };
        const job = startJob("chapter", bookId, {
          durationMs: 6000 + job_ids.length * 1500,
          chapterIds: [chapterId],
          onDone: () => {
            chapter.condition = condition;
            chapter.stage0 = { status: "ready", n_concepts: condition === "margin" ? 4 : 0, n_items: condition === "margin" ? 30 : 18, n_rejected: 0 };
            sealUnit(chapterId, condition);
          },
        });
        job_ids.push(job.id);
      });
    }
    return delay({ ...experimentView(e), job_ids });
  },
  experimentById: (id) => delay(experimentView(exp(id))),
} satisfies Partial<Api>;
