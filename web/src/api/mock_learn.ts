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
  PracticeCounts,
  PracticeEntry,
  PracticeNext,
  PracticeReason,
  PracticeScope,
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
  recallOf,
  retired,
  startJob,
  tickJobs,
  weatherOf,
  wilson,
  preparing,
} from "./mock";
import { unitFor } from "./mock_reader";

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
  view: { item_id: 5201, node_id: 17, role: "variant", kind: "numeric", title: null, setup_md: "A bag holds 4 red and 6 blue marbles. You draw one, put it back, and draw again.", question_md: "What is the probability that both draws are red?", answer: { kind: "probability", unit: null, hint: null }, options_md: null },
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
  context: PracticeEntry["context"];
  reason: PracticeReason;
}

const servable = (id: number) => !!items[id] && !items[id].sealed && !retired.has(id) && !answered.has(id);

function slotsOf(bookId: number, scope: PracticeScope): { slots: Slot[]; counts: PracticeCounts } {
  const holds = (nodeId: number | null) => {
    if (nodeId === null) return false;
    if (scope.node_id !== undefined) return nodeId === scope.node_id;
    if (scope.chapter_id !== undefined) return findNode(nodeId)?.chapter_id === scope.chapter_id;
    return true;
  };
  const taken = new Set<number>();
  const slots: Slot[] = [];
  const nodes = { review: new Set<number>(), practice: new Set<number>() };
  if (bookId === 1) {
    for (const r of REVIEW) {
      const nid = items[r.id]?.view.node_id ?? null;
      if (!servable(r.id) || !holds(nid)) continue;
      slots.push({ id: r.id, context: "review", reason: r.reason });
      taken.add(r.id);
      nodes.review.add(nid as number);
    }
    for (const [nid, ids] of Object.entries(PRACTICE)) {
      const node = Number(nid);
      if (!nodeOf(node).studied_at || !holds(node)) continue;
      for (const id of ids) {
        if (!servable(id) || taken.has(id)) continue;
        slots.push({ id, context: "practice", reason: learners.get(node)?.stability ? "shaky" : "new" });
        taken.add(id);
        nodes.practice.add(node);
      }
    }
  }
  let extra = 0;
  if (scope.chapter_id !== undefined || scope.node_id !== undefined) {
    // The rest of the unanswered problems in what was chosen: a whole chapter offers only the
    // concepts already read or known; a single concept offers its own.
    for (const it of Object.values(items)) {
      const id = it.view.item_id;
      const nid = it.view.node_id;
      if (it.view.role !== "variant" || !servable(id) || taken.has(id) || !holds(nid) || nid === null || !nodesOf(bookId).some((n) => n.id === nid)) continue;
      if (scope.node_id === undefined && !nodeOf(nid).studied_at && !isLearned(learners.get(nid) ?? { p: 0 } as never)) continue;
      slots.push({ id, context: "practice", reason: "extra" });
      taken.add(id);
      extra++;
    }
  }
  return { slots, counts: { due: nodes.review.size, practice: nodes.practice.size, prove: 0, extra, answered_today: answered.size } };
}

function practiceNext(scope: PracticeScope): PracticeNext {
  const bookId = scope.book_id ?? (scope.node_id !== undefined ? bookOfNode(scope.node_id) : scope.chapter_id !== undefined ? bookOfChapter(scope.chapter_id) : fail(422, "Give a book, a chapter or a concept."));
  bookOf(bookId);
  const { slots, counts } = slotsOf(bookId, scope);
  const first = slots[0];
  if (!first) return { next: null, counts, book_id: bookId };
  const view = flagUnknown(items[first.id].view);
  const nid = view.node_id as number;
  const n = nodeOf(nid);
  return { next: { kind: "item", context: first.context, reason: first.reason, repeat: false, node_id: nid, node_name: n.name, chapter_id: n.chapter_id, item: view }, counts, book_id: bookId };
}

/** What the offline batch carries: the queue as it stands, without answers. */
export function practiceBatch(bookId: number, n: number): PracticeEntry[] {
  const out: PracticeEntry[] = [];
  for (const sl of slotsOf(bookId, { book_id: bookId }).slots.slice(0, n)) {
    const view = items[sl.id].view;
    const node = nodeOf(view.node_id as number);
    out.push({ kind: "item", context: sl.context, reason: sl.reason, repeat: false, node_id: node.id, node_name: node.name, chapter_id: node.chapter_id, item: { ...view, can_mark_unknown: false } });
  }
  // The second batch's review, answered on the figure, after the rest.
  if (bookId === 1 && out.length < n && servable(5607)) {
    const view = items[5607].view;
    const node = nodeOf(view.node_id as number);
    out.push({ kind: "item", context: "review", reason: "due", repeat: false, node_id: node.id, node_name: node.name, chapter_id: node.chapter_id, item: { ...view, can_mark_unknown: false } });
  }
  return out;
}

// ---------- Today ----------

function nextReading(bookId: number): TodayBook["read"] {
  const front = frontier(bookId);
  const f = front[0];
  if (!f || f.unit_id === null) return null;
  return { unit_id: f.unit_id, unit_title: f.unit_title ?? f.name, chapter_id: f.chapter_id, chapter_title: f.chapter_title, chapter_number: f.chapter_number, est_minutes: f.minutes, n_units: 1, new_concepts: [f.name] };
}

function todayBook(bookId: number): TodayBook {
  const book = bookOf(bookId);
  const c = learnerCounts(bookId);
  const needs = stockNeeds[bookId] ?? { review: 0, study: 0 };
  const front = frontier(bookId);
  return {
    book_id: bookId,
    title: book.title,
    read: nextReading(bookId),
    practice: slotsOf(bookId, { book_id: bookId }).counts,
    concepts: { total: nodesOf(bookId).length, learned: c.learned, mastered: c.mastered },
    plan: planView(bookId),
    due_forecast: dueForecast(bookId, 7),
    stock: {
      review_needed: needs.review,
      study_needed: needs.study,
      // Upcoming concepts whose section is still plain text: its questions are written by preparing.
      read_needed: prepared.has(bookId) ? front.filter((f) => unitFor(f.node_id)?.plain).length : nodesOf(bookId).length ? 3 : 0,
      job_id: activePrepare(bookId)?.id ?? null,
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
  interests: "",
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
  ["examiner", "claude-sonnet-5-5", "medium"], ["apprentice", "claude-sonnet-5-5", "low"], ["varier", "claude-sonnet-5-5", "medium"],
];
const config: ConfigView = {
  path: "~/.local/share/margin/config.toml",
  fields: {
    "auth.mode": f("subscription", "enum", null, null, ["subscription", "api_key"]),
    "limits.max_job_usd": f(40, "float", 0.5, 1000),
    "limits.concurrency": { ...f(3, "int", 1, 8), value: 4, locked: "MARGIN_CONCURRENCY" }, // one value set by the environment, to show the lock
    "limits.transcribe": f("auto", "enum", null, null, ["auto", "all", "none"]),
    "prepare.auto": f(true, "bool"),
    "prepare.max_usd_per_day": f(3, "float", 0, 100),
    "prepare.lookahead_days": f(3, "int", 1, 14),
    "review.target_retention": f(0.9, "float", 0.7, 0.97),
    "review.stock": f(2, "int", 0, 6),
    "calibration.levels": f([...CALIBRATION_LEVELS], "floats", 0.01, 0.99),
    "session.minutes": f(45, "int", 10, 240),
    "diagnostic.time_budget_min": f(30, "int", 5, 120),
    "diagnostic.max_items": f(40, "int", 5, 120),
    "apprentice.clean_share": f(0.25, "float", 0, 0.6),
    "apprentice.max_turns": f(3, "int", 1, 6),
    "stage0.target_concepts": f(15, "int", 4, 40),
    "stage0.variants_per_concept": f(3, "int", 1, 6),
    "stage0.sealed_fraction": f(0.25, "float", 0, 0.5),
    "stage0.sealed_delays_days": f([7], "ints", 1, 90),
    "cards.new_per_day": f(20, "int", 0, 500),
    "cards.desired_retention": f(0.9, "float", 0.7, 0.99),
    "cards.variants": f(true, "bool"),
    "rewards.enabled": f(true, "bool"),
    "rewards.daily_goal": f(20, "int", 1, 500),
  },
  roles: ROLE_DEFAULTS.map(([role, model, effort]) => ({ role, model, effort, default_model: model, default_effort: effort, model_locked: null, effort_locked: null })),
  models: MODELS,
  efforts: ["low", "medium", "high", "xhigh", "max"],
  api_key: { source: null, hint: null },
  token: { set: false, locked: null },
};
let storedKey: string | null = null;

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
  if (key === "stage0.sealed_delays_days" && (xs.length < 1 || xs.length > 4)) fail(422, `${key} must be a list of 1 to 4 numbers`);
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

function memoryReport(bookId: number): MemoryReport {
  const c = learnerCounts(bookId);
  const base = {
    weather: c.weather,
    n_learned: c.learned,
    n_mastered: c.mastered,
    n_transfer_verified: c.verified,
    n_nodes: nodesOf(bookId).length,
    target_retention: settings.target_retention,
    due_forecast: dueForecast(bookId, 14),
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
    const view: TodayView = { day: dayOf(), books: books.filter((b) => graphs[b.id] && b.chapters.length > 0).map((b) => todayBook(b.id)) };
    return delay(view);
  },

  practiceNext: (scope) => {
    const out = practiceNext(scope);
    if (out.next === null && out.counts.answered_today > 0 && scope.chapter_id === undefined && scope.node_id === undefined) maybePrepare(out.book_id);
    return delay(out);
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

  prepare: (bookId) => {
    bookOf(bookId);
    const running = activePrepare(bookId);
    if (running) return delay({ job_id: running.id });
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
    if (body.interests !== undefined) {
      if (body.interests.length > 2000) fail(422, "Keep your interests under 2000 characters.");
      settings.interests = body.interests.trim();
    }
    return delay(settings);
  },

  memory: (bookId) => {
    bookOf(bookId);
    return delay(memoryReport(bookId), 180);
  },
  calibration: (bookId) => delay(calibrationLedger(bookId), 180),
} satisfies Partial<Api>;

/** Wraps the item-answer endpoint so answered items leave Practice's queue. */
export function withPracticeBookkeeping(api: Pick<Api, "answer">): Pick<Api, "answer"> {
  return {
    answer: (itemId, body) => {
      const out = api.answer(itemId, body);
      answered.add(itemId);
      return out;
    },
  };
}
