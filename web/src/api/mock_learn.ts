// Mock of Stage 2: the plan, Today, the daily session, the micro and pre-sleep queues, the
// prepare job, settings, and the memory and calibration reports.
//
// Book 1 ("Odds & Ends") is a book in mid-course: a saved plan, a session that contains every
// block type, queues with questions in them and reports with data. Book 2 is brand new: no
// reviews, nothing to learn until material has been written ("Prepare now").

import {
  Api,
  Block,
  BlockItem,
  BlockReason,
  CalibrationLedger,
  CalibrationLevel,
  ConfigField,
  ConfigValue,
  ConfigView,
  DailySession,
  FrontierOption,
  GraphNode,
  ItemView,
  MemoryReport,
  Plan,
  PlanForecast,
  RetentionBin,
  SelfExplainResult,
  SessionSummary,
  Settings,
  Today,
  Weather,
} from "./types";
import {
  CALIBRATION_LEVELS,
  DAY,
  MockRubric,
  addItem,
  addScenario,
  books,
  chapterTitles,
  cite,
  delay,
  dueAtOf,
  fail,
  flagUnknown,
  forgetPlacement,
  restorePlacement,
  freeAttempts,
  gradeFree,
  graphs,
  isLearned,
  isMastered,
  iso,
  items,
  jobs,
  learners,
  newId,
  recallOf,
  scenarios,
  sealedTests,
  sessionLog,
  sessions,
  startJob,
  testStatus,
  tickJobs,
  weatherOf,
  wilson,
} from "./mock";
import { bindRedactNames, episodes, missions } from "./mock_stage3";
import { markUnitRead, readBlocksFor, unitFor } from "./mock_reader";

// ---------- fixtures: material on the knowledge map's own nodes ----------

// A new concept for today: graph node 21, "Conditional probability".
addScenario(21, {
  scenario: {
    item_id: 10021,
    node_id: 21,
    role: "prediction",
    kind: "numeric",
    title: "At least one six",
    setup_md: "You roll two fair six-sided dice behind a screen. A friend looks at both and tells you, truthfully, that **at least one of them shows a six**.",
    question_md: "What is the probability that both dice show a six?",
    answer: { kind: "probability", unit: null, hint: null },
    options_md: null,
    params: [],
    sim: {
      estimand: "mean",
      outcome: "bernoulli",
      js: `function trial(params, rng) {
  const a = rng.int(1, 6), b = rng.int(1, 6);
  const label = a + " and " + b;
  if (a !== 6 && b !== 6) return { value: null, label: label + " — no six" };
  return { value: a === 6 && b === 6, label: label };
}`,
    },
    tolerance: { abs: 0.01, rel: 0 },
  },
  exact: () => 1 / 11,
  exact_py: "from sympy import Rational\n\ndef exact(params):\n    return Rational(1, 11)",
  misconception: {
    value: () => 1 / 6,
    md: "You answered $\\tfrac16$: one die is known to be a six, so the other is a six with probability $\\tfrac16$. That would be right if you had been told *which* die shows the six. “At least one” is weaker information: it leaves eleven equally likely rolls, and only one of them is the double six.",
  },
  solution_md: "",
  citations: [cite(210, 58, "6.1 Conditional probability", "Pr(A | B) = Pr(A & B) / Pr(B): restrict attention to the cases where B is true.")],
});

/** The same content as an existing scenario, as a separate item on a node of the knowledge map. */
function cloneScenario(fromNode: number, toNode: number, itemId: number) {
  const src = scenarios[fromNode];
  const { view: _v, sealed: _s, ...rest } = src;
  addScenario(toNode, { ...rest, scenario: { ...src.scenario, item_id: itemId, node_id: toNode } });
}
function cloneItem(fromItem: number, itemId: number, nodeId: number, role: ItemView["role"] = "variant") {
  const src = items[fromItem];
  addItem({ ...src, view: { ...src.view, item_id: itemId, node_id: nodeId, role } });
}
cloneScenario(103, 43, 10043); // "Expected waiting time"

// A concept whose scenario is a drawing (sim.kind "scene"). The fixture map has no economics
// node, so one is added: it is the third choice of what to learn next on the Today page.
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
cloneScenario(108, SCENE_NODE, 10049);
cloneScenario(101, 3, 10003); // "Informative evidence": studied last week

cloneItem(1101, 5001, 3); // three cards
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

const free = (seconds: number | null, spoken: boolean) => ({ seconds, spoken });
addItem({
  view: { item_id: 5203, node_id: 3, role: "recall", kind: "free", title: null, setup_md: "", question_md: "From memory: in the three-door game, why does the host opening a goat door make switching better than staying?", answer: null, options_md: null, free: free(null, false) },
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
addItem({
  view: {
    item_id: 5204,
    node_id: 13,
    role: "oral",
    kind: "free",
    title: null,
    setup_md: "",
    question_md: "Explain to a sceptical colleague, in about 90 seconds: what does it mean for two events to be independent, and why does a run of five reds not make black more likely on the next spin?",
    answer: null,
    options_md: null,
    free: free(90, true),
  },
  solution_md:
    "Two events are independent when learning that one happened does not change the probability of the other. Spins of a fair wheel are like that: the wheel has no memory, so the next spin has the same chances whatever came before. Expecting black to be “due” is the gambler's fallacy: frequencies even out over many spins because later spins swamp a streak, not because anything compensates for it.",
  rubric: {
    points: [
      { point_md: "Independent means that learning one outcome does not change the probability of the other", keys: /(does not|doesn't|do not|don't|no|not) (change|affect|influence|alter)|unaffected|same probability|tells you nothing|no information/i },
      { point_md: "The wheel has no memory: each spin has the same chances whatever came before", keys: /memory|each spin|every spin|same (chance|chances|odds|probability)|regardless|whatever came/i },
      { point_md: "Names the mistake: expecting a streak to be paid back (the gambler's fallacy)", keys: /gambler|even out|\bdue\b|balance|paid back|compensat|law of (large numbers|averages)/i },
    ],
  },
  citations: [cite(130, 39, "4.1 Independence", "A and B are independent when the truth of one does not change the probability of the other.")],
  sealed: false,
});

// Micro-retrieval: one tap each.
const micro = (id: number, nodeId: number, question: string, options: string[], correct: number, why: string) =>
  addItem({ view: { item_id: id, node_id: nodeId, role: "micro", kind: "choice", title: null, setup_md: "", question_md: question, answer: null, options_md: options }, correctIndex: correct, solution_md: why, citations: [], sealed: false });
micro(5401, 13, "Two fair coin flips. The first lands heads. The chance that the second lands heads is…", ["less than $\\tfrac12$", "exactly $\\tfrac12$", "more than $\\tfrac12$"], 1, "The flips are independent: the first tells you nothing about the second.");
micro(5402, 17, "$\\Pr(A) = 0.5$ and $\\Pr(B) = 0.4$, independent. $\\Pr(A \\,\\&\\, B)$ is…", ["$0.9$", "$0.2$", "$0.45$"], 1, "Independent events multiply: $0.5 \\times 0.4 = 0.2$.");
micro(5403, 3, "Three doors, the host shows a goat, you switch. You win with probability…", ["$\\tfrac13$", "$\\tfrac12$", "$\\tfrac23$"], 2, "Your first pick is wrong two times in three, and switching then wins.");

// The pre-sleep five.
addItem({
  view: { item_id: 5501, node_id: 17, role: "variant", kind: "numeric", title: null, setup_md: "$\\Pr(A) = 0.3$, $\\Pr(B) = 0.5$, and the two events are independent.", question_md: "What is $\\Pr(A \\,\\&\\, B)$?", answer: { kind: "probability", unit: null, hint: null }, options_md: null },
  exact: () => 0.15,
  solution_md: "Independent events multiply: $0.3 \\times 0.5 = 0.15$.",
  citations: [],
  sealed: false,
});
cloneItem(1102, 5502, 3); // host opens a door at random
addItem({
  view: { item_id: 5503, node_id: 15, role: "recall", kind: "free", title: null, setup_md: "", question_md: "In two sentences: why is the gambler's fallacy a fallacy?", answer: null, options_md: null, free: free(null, false) },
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

const RECALL: { id: number; reason: BlockReason }[] = [
  { id: 5201, reason: "due" },
  { id: 5202, reason: "overconfident" },
  { id: 5203, reason: "shaky" },
];
const PRACTICE: Record<number, { id: number; reason: BlockReason }[]> = {
  21: [
    { id: 5101, reason: "new" },
    { id: 5001, reason: "contrast" },
    { id: 5102, reason: "new" },
  ],
  43: [
    { id: 5111, reason: "new" },
    { id: 5001, reason: "due" },
  ],
  // "The tax wedge": every way of answering on a figure, and a numeric item with a drawing (e2e/graph.cjs).
  [SCENE_NODE]: [
    { id: 5601, reason: "new" },
    { id: 5602, reason: "new" },
    { id: 5603, reason: "contrast" },
    { id: 5604, reason: "new" },
    { id: 5605, reason: "new" },
    { id: 5606, reason: "new" },
  ],
};
const EPISODE_FOR: Record<number, number> = { 21: 7001, 43: 7002 };
const ORAL_ITEM = 5204;
// "Explain it yourself": a prompt per concept read earlier in the book, with the key points the
// stand-in grader looks for. No prediction or scenario is involved.
const EXPLAIN_PROMPTS: Record<number, { item_id: number; prompt_md: string; seconds: number; points: MockRubric["points"] }> = {
  3: {
    item_id: 10903,
    prompt_md:
      "In your own words: what makes a piece of evidence informative, as the book explains it? Use the three-door game to show it: why does the host opening a goat door make switching the better choice?",
    seconds: 300,
    points: [
      { point_md: "Evidence is informative because of how it was produced: the host knows where the car is and never opens that door, so his choice is not random.", keys: /know|not random|never (open|reveal|show)|constrain|produced/i },
      { point_md: "So the first pick keeps its chance of one in three, and the other closed door carries the remaining two thirds.", keys: /2\/3|two[ -]thirds|1\/3|one in three|first pick/i },
    ],
  },
};
const SELF_EXPLAIN = { node: 3, item: EXPLAIN_PROMPTS[3].item_id };
const MISSION_ID = 8001;
const microQueue = [5401, 5402, 5403];
const presleepQueue: { id: number; repeat: boolean }[] = [
  { id: 5501, repeat: false },
  { id: 5502, repeat: true },
  { id: 5503, repeat: false },
  { id: 5504, repeat: false },
  { id: 5505, repeat: true },
];
/** Items answered since the page loaded: they leave the queues and count as repeats later. */
const answered = new Set<number>();

// ---------- helpers over the knowledge map ----------

const nodesOf = (bookId: number): GraphNode[] => graphs[bookId]?.nodes ?? [];
const nodeOf = (id: number): GraphNode => {
  for (const g of Object.values(graphs)) {
    const n = g.nodes.find((x) => x.id === id);
    if (n) return n;
  }
  return fail(404, "Concept not found");
};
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
  micro_times: ["10:30", "15:30"],
  bedtime: "22:30",
  push: false,
  redact_names: [],
  calibration_levels: CALIBRATION_LEVELS,
  target_retention: 0.9,
  prepare_auto: true,
};
bindRedactNames(() => settings.redact_names);

// ---------- configuration (config.toml as the Settings page edits it) ----------

const f = (value: ConfigValue, kind: ConfigField["kind"], min: number | null = null, max: number | null = null, choices: string[] | null = null): ConfigField => ({
  value, default: Array.isArray(value) ? [...value] : value, locked: null, kind, min, max, choices,
});
const MODELS = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const ROLE_DEFAULTS: [string, string, string][] = [
  ["structure", "claude-haiku-5-5", "low"], ["transcribe", "claude-haiku-5-5", "low"], ["cartographer", "claude-sonnet-5-5", "high"],
  ["smith", "claude-sonnet-5-5", "high"], ["solver", "claude-opus-5-5", "medium"], ["grader", "claude-haiku-5-5", "low"],
  ["examiner", "claude-sonnet-5-5", "medium"], ["apprentice", "claude-sonnet-5-5", "low"], ["profiler", "claude-sonnet-5-5", "low"],
  ["adjudicator", "claude-fable-5-2", "high"], ["varier", "claude-sonnet-5-5", "medium"],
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
    "review.warm_recall": f(5, "int", 0, 15),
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
    "verify.adjudicate": f("rich", "enum", null, null, ["off", "rich", "all"]),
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

function hhmm(s: string): string {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(s);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) fail(422, `'${s}' is not a time of day (use HH:MM)`);
  const [, h, min] = m as RegExpExecArray;
  return `${h.padStart(2, "0")}:${min}`;
}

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

/** Candidates for "what to learn next": [node id, has a verified scenario]. */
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

// ---------- composing a session ----------

const dailies: DailySession[] = [];
const exposedSelfExplain = new Set<number>();
/** Nodes that crossed into "mastered" while a daily session was active, by session id. */
const masteredIn = new Map<number, Set<number>>();

function blockItem(id: number, reason: BlockReason): BlockItem {
  const it = items[id];
  const nodeId = it.view.node_id as number;
  return { item_id: id, node_id: nodeId, node_name: nodeOf(nodeId).name, kind: it.view.kind, role: it.view.role === "recall" ? "recall" : "variant", repeat: answered.has(id), reason, done: false };
}

function compose(bookId: number, opts: { minutes: number; light: boolean; prefer?: number }): Block[] {
  const blocks: Block[] = [{ type: "forecast", title: "Forecast your score", est_minutes: 0.3, done: false }];
  // New material is read in the book (mock_reader.ts): the sitting that introduces the concept chosen.
  const options = frontierIds(bookId);
  if (bookId !== 1) {
    // A book with no review stock yet: reading is all there is.
    if (!opts.light && options.length) blocks.push(...readBlocksFor(opts.prefer !== undefined && options.includes(opts.prefer) ? opts.prefer : options[0], opts.minutes).slice(0, 1));
    blocks.push({ type: "close", title: "Close", est_minutes: 1, done: false });
    return blocks;
  }

  const warm = RECALL.map((r) => blockItem(r.id, r.reason));
  blocks.push({ type: "recall", title: "Warm recall", est_minutes: warm.length * 1.5, items: warm, done: false });

  if (!opts.light) {
    const chosen = opts.prefer !== undefined && options.includes(opts.prefer) ? opts.prefer : options[0];
    if (chosen !== undefined && opts.minutes >= 10) {
      const reads = readBlocksFor(chosen, opts.minutes);
      if (reads.length) blocks.push(reads[0]);
      // The real Director gives a session one "argue" block, by the concept's arm of the
      // A/B. This fixture session has both arms' activities so every block type is on show.
      const episodeId = EPISODE_FOR[chosen];
      if (opts.minutes >= 25 && episodeId !== undefined && !episodes[episodeId].used) {
        blocks.push({ type: "apprentice", title: "Flawed Apprentice", node_id: chosen, node_name: nodeOf(chosen).name, episode_id: episodeId, est_minutes: 6, done: false });
      }
      // A long session reads on into the next sitting of the chapter.
      if (reads.length > 1) blocks.push(reads[1]);
    }
    if (opts.minutes >= 25 && !exposedSelfExplain.has(SELF_EXPLAIN.node)) {
      blocks.push({ type: "self_explain", title: "Explain it yourself", node_id: SELF_EXPLAIN.node, node_name: nodeOf(SELF_EXPLAIN.node).name, item_id: SELF_EXPLAIN.item, est_minutes: 5, done: false });
    }
    const practice = (chosen !== undefined ? (PRACTICE[chosen] ?? [{ id: 5001, reason: "due" as BlockReason }]) : []).map((p) => blockItem(p.id, p.reason));
    if (practice.length) blocks.push({ type: "practice", title: "Practice", est_minutes: practice.length * 1.5, items: practice, done: false });
  }
  if ((opts.light || opts.minutes >= 30) && !missions[MISSION_ID].used) {
    blocks.push({ type: "mission", title: "Transfer mission", mission_id: MISSION_ID, node_id: missions[MISSION_ID].node_id, node_name: nodeOf(missions[MISSION_ID].node_id).name, est_minutes: 5, done: false });
  }
  if (!opts.light && opts.minutes >= 40 && !answered.has(ORAL_ITEM)) {
    const nodeId = items[ORAL_ITEM].view.node_id as number;
    blocks.push({ type: "oral", title: "Explain aloud", item_id: ORAL_ITEM, node_id: nodeId, node_name: nodeOf(nodeId).name, est_minutes: 3, done: false });
  }
  blocks.push({ type: "close", title: "Close", est_minutes: 1, done: false });
  return blocks;
}

const nothingToDo = (blocks: Block[]) => blocks.every((b) => b.type === "forecast" || b.type === "close");

/**
 * What the next `n` sessions would contain, for the offline bundle: no apprentice blocks (they
 * need the referee), and every session after the first is provisional, composed as if the
 * earlier ones went well.
 */
export function offlineSessions(bookId: number, n: number): { minutes: number; provisional: boolean; blocks: Block[] }[] {
  bookOf(bookId);
  const minutes = planOf(bookId).daily_minutes;
  const out: { minutes: number; provisional: boolean; blocks: Block[] }[] = [];
  const first = compose(bookId, { minutes, light: false }).filter((b) => b.type !== "apprentice");
  if (!nothingToDo(first)) out.push({ minutes, provisional: false, blocks: first });
  if (out.length && n >= 2 && bookId === 1 && !nodeOf(SCENE_NODE).studied_at) {
    // The day after: two reviews that the first session does not use, and the next concept.
    const warm = [blockItem(5501, "due"), blockItem(5504, "due"), blockItem(5607, "due")];
    out.push({
      minutes,
      provisional: true,
      blocks: [
        { type: "forecast", title: "Forecast your score", est_minutes: 0.3, done: false },
        { type: "recall", title: "Warm recall", est_minutes: warm.length * 1.5, items: warm, done: false },
        ...readBlocksFor(SCENE_NODE, minutes).slice(0, 1),
        { type: "close", title: "Close", est_minutes: 1, done: false },
      ],
    });
  }
  return out;
}

/** What an offline bundle carries for a self_explain block: the prompt (graded on sync). */
export function explainPromptFor(nodeId: number): { item_id: number; prompt_md: string; seconds: number } | null {
  const p = EXPLAIN_PROMPTS[nodeId];
  return p ? { item_id: p.item_id, prompt_md: p.prompt_md, seconds: p.seconds } : null;
}

/** A session done offline arrives with its own blocks and start time (offline-sync replays into it). */
export function adoptOffline(bookId: number, log: { started_at: string; minutes: number; blocks: Block[] }): DailySession {
  bookOf(bookId);
  const session_id = newId();
  sessions.add(session_id);
  const blocks = structuredClone(log.blocks).map((b) => ({ ...b, done: false, ...(b.items ? { items: b.items.map((i) => ({ ...i, done: false })) } : {}) }));
  const d: DailySession = { id: newId(), book_id: bookId, session_id, day: log.started_at.slice(0, 10), status: "active", minutes: log.minutes, light: false, blocks, forecast: null, actual: null, n_graded: null, summary: null, started_at: log.started_at, ended_at: null };
  dailies.push(d);
  return d;
}
const daily = (id: number): DailySession => dailies.find((d) => d.id === id) ?? fail(404, "Session not found");
const activeDaily = (bookId: number) => dailies.find((d) => d.book_id === bookId && d.status === "active") ?? null;

function summarise(d: DailySession): SessionSummary {
  const log = sessionLog.get(d.session_id) ?? [];
  const n = log.length;
  const k = log.filter((x) => x.correct).length;
  const names = (ids: Iterable<number | null>) => Array.from(new Set(Array.from(ids).filter((x): x is number => x !== null))).map((id) => nodeOf(id).name);
  return {
    n_graded: n,
    n_correct: k,
    score: n ? k / n : null,
    forecast: d.forecast,
    // The concepts met in the sittings read.
    n_concepts: d.blocks.reduce((k, b) => k + (b.done && b.type === "read" ? (b.node_ids?.length ?? 0) : 0), 0),
    n_retrievals: log.filter((x) => x.retrieval).length,
    // crossed into "mastered" during the session, and still there at the end of it
    newly_mastered: names(Array.from(masteredIn.get(d.session_id) ?? []).filter((id) => {
      const st = learners.get(id);
      return st !== undefined && isMastered(st);
    })),
    missed: names(log.filter((x) => !x.correct).map((x) => x.nodeId)).sort(),
    due_tomorrow: learnerCounts(d.book_id).dueTomorrow,
    presleep: d.book_id === 1 ? presleepQueue.filter((q) => !answered.has(q.id)).length : 0,
    plan: planForecast(d.book_id, planOf(d.book_id)),
  };
}

// The learner model lives in mock.ts; a session only needs to know which nodes became
// mastered while it ran, so compare before and after around each graded call.
function watchMastery<T>(sessionId: number | undefined, nodeIds: (number | null | undefined)[], fn: () => T): T {
  const ids = nodeIds.filter((x): x is number => typeof x === "number");
  const mastered = (id: number) => {
    const st = learners.get(id);
    return st !== undefined && isMastered(st);
  };
  const before = new Set(ids.filter(mastered));
  const out = fn();
  if (sessionId !== undefined) {
    const set = masteredIn.get(sessionId) ?? new Set<number>();
    for (const id of ids) if (mastered(id) && !before.has(id)) set.add(id);
    masteredIn.set(sessionId, set);
  }
  return out;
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
    return { n: 0, brier: null, overconfidence: null, levels: emptyLevels(), by_topic: [], trend: [], predictions: { levels: emptyLevels(), n: 0, brier: null }, forecasts: [], forecast_bias: null, forecast_mae: null };
  }
  const title = (id: number) => chapterTitles[id - 1] ?? `Chapter ${id}`;
  const past: [number, number, number][] = [
    [0.8, 0.64, 11],
    [0.75, 0.69, 13],
    [0.7, 0.73, 15],
    [0.75, 0.71, 14],
    [0.8, 0.77, 13],
    [0.75, 0.79, 14],
  ];
  const forecasts = [
    ...past.map(([forecast, actual, n_graded], i) => ({ daily_session_id: 100 + i, day: dayOf(-(past.length - i) - Math.floor((past.length - i) / 3)), forecast, actual, n_graded })),
    ...dailies.filter((d) => d.book_id === 1 && d.status === "done" && d.forecast !== null && d.actual !== null).map((d) => ({ daily_session_id: d.id, day: d.day, forecast: d.forecast as number, actual: d.actual as number, n_graded: d.n_graded ?? 0 })),
  ];
  const errs = forecasts.map((f) => f.forecast - f.actual);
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
    predictions: { levels: [level(1, 9, 2), level(2, 14, 3), level(3, 7, 1)], n: 30, brier: 0.412 },
    forecasts,
    forecast_bias: errs.reduce((a, b) => a + b, 0) / errs.length,
    forecast_mae: errs.reduce((a, b) => a + Math.abs(b), 0) / errs.length,
  };
}

// ---------- the API ----------

const PREPARE_STAGES = ["review problems", "study material", "apprentice episodes", "missions", "oral prompts"];

export const mockLearn = {
  today: (bookId, opts) => {
    tickJobs();
    bookOf(bookId);
    const plan = planView(bookId);
    const c = learnerCounts(bookId);
    const all = nodesOf(bookId);
    const front = frontier(bookId);
    // The three options only shape the preview: what a session started with them would contain.
    const light = !!opts?.light;
    const want = opts?.minutes ? Math.min(240, Math.max(3, opts.minutes)) : light ? 10 : plan.daily_minutes;
    const preview = compose(bookId, { minutes: want, light, prefer: opts?.prefer_node_id });
    const done = dailies.filter((d) => d.book_id === bookId && d.status === "done");
    const needs = stockNeeds[bookId] ?? { review: 0, study: 0 };
    const waiting = prepared.has(bookId) ? (bookId === 1 ? needs.study : 0) : all.length ? 3 : 0;
    const view: Today = {
      book_id: bookId,
      day: dayOf(),
      plan,
      counts: {
        total: all.length,
        learned: c.learned,
        mastered: c.mastered,
        due: c.due,
        prove: all.filter((n) => !learners.has(n.id) && n.state === "borderline").length,
        learnable: front.length,
        waiting_for_material: waiting,
      },
      session: activeDaily(bookId),
      done_today: done.length ? done[done.length - 1] : null,
      preview: { minutes: want, est_minutes: Number(preview.reduce((s, b) => s + b.est_minutes, 0).toFixed(1)), blocks: preview.map((b) => ({ type: b.type, title: b.title, est_minutes: b.est_minutes, n_items: b.items?.length ?? null })) },
      frontier: front,
      micro: { n: bookId === 1 ? microQueue.filter((id) => !answered.has(id)).length : 0 },
      presleep: { n: bookId === 1 ? presleepQueue.filter((q) => !answered.has(q.id)).length : 0 },
      stock: {
        review_needed: needs.review,
        study_needed: needs.study,
        // Upcoming concepts whose section is still plain text: its questions are written by preparing.
        read_needed: front.filter((f) => unitFor(f.node_id)?.plain).length,
        job_id: activePrepare(bookId)?.id ?? null,
        spent_today_usd: bookId === 1 ? 0.42 : 0,
        auto: settings.prepare_auto,
      },
      sealed_available: sealedTests.map(testStatus).filter((t) => t.book_id === bookId && t.status === "available").length,
      week: bookId === 1 ? { sessions: 3 + done.length, minutes: 124 + done.reduce((s, d) => s + d.minutes, 0) } : { sessions: done.length, minutes: done.reduce((s, d) => s + d.minutes, 0) },
      due_forecast: dueForecast(bookId, 7),
    };
    return delay(view);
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

  startDaily: (bookId, body) => {
    bookOf(bookId);
    const active = activeDaily(bookId);
    if (active) return delay(active);
    const light = !!body.light;
    const minutes = body.minutes ?? (light ? 10 : planOf(bookId).daily_minutes);
    if (!(minutes >= 3 && minutes <= 240)) fail(422, "minutes must be between 3 and 240");
    const blocks = compose(bookId, { minutes, light, prefer: body.prefer_node_id });
    if (nothingToDo(blocks)) fail(409, "Nothing is due and nothing new is ready. Build study material for the next chapter, or let the prepare job finish.");
    const session_id = newId();
    sessions.add(session_id);
    const d: DailySession = { id: newId(), book_id: bookId, session_id, day: dayOf(), status: "active", minutes, light, blocks, forecast: null, actual: null, n_graded: null, summary: null, started_at: iso(), ended_at: null };
    dailies.push(d);
    return delay(d);
  },
  dailySession: (id) => delay(daily(id)),
  dailyForecast: (id, body) => {
    const d = daily(id);
    d.forecast = Math.min(1, Math.max(0, body.score));
    for (const b of d.blocks) if (b.type === "forecast") b.done = true;
    return delay(d);
  },
  blockDone: (id, index, body) => {
    const d = daily(id);
    const b = d.blocks[index] ?? fail(404, "No such block");
    if (body.item_id !== undefined && b.items) {
      const it = b.items.find((x) => x.item_id === body.item_id) ?? fail(404, "That item is not in this block.");
      it.done = true;
      b.done = b.items.every((x) => x.done);
    } else {
      b.done = true;
      for (const it of b.items ?? []) it.done = true;
      // Finishing a sitting marks it read, and its concepts studied.
      if (b.type === "read" && b.unit_id !== undefined) markUnitRead(b.unit_id);
      if (b.type === "self_explain" && b.node_id !== undefined) exposedSelfExplain.add(b.node_id);
    }
    return delay(d);
  },
  markUnknown: (nodeId) => {
    const node = forgetPlacement(nodeId);
    // What is left of the session in progress loses the concept: its questions, a mission or an oral explanation on it.
    const d = dailies.find((x) => x.status === "active" && nodesOf(x.book_id).some((n) => n.id === nodeId)) ?? null;
    for (const b of d?.blocks ?? []) {
      if (b.items) {
        for (const it of b.items) if (it.node_id === nodeId && !it.done) it.done = it.dropped = true;
        if (b.items.length && b.items.every((x) => x.done)) b.done = true;
      } else if (b.node_id === nodeId && (b.type === "mission" || b.type === "oral") && !b.done) {
        b.done = b.dropped = true;
      }
    }
    return delay({ node, daily_session: d });
  },
  unmarkUnknown: (nodeId) => {
    const node = restorePlacement(nodeId);
    const d = dailies.find((x) => x.status === "active" && nodesOf(x.book_id).some((n) => n.id === nodeId)) ?? null;
    for (const b of d?.blocks ?? []) {
      if (b.items) {
        const back = b.items.filter((it) => it.node_id === nodeId && it.dropped);
        for (const it of back) {
          delete it.dropped;
          it.done = answered.has(it.item_id); // answered before the mark: not asked again
        }
        if (back.length) b.done = b.items.every((x) => x.done);
      } else if (b.node_id === nodeId && b.dropped) {
        delete b.dropped;
        b.done = false;
      }
    }
    return delay({ node, daily_session: d });
  },
  endDaily: (id, _body) => {
    const d = daily(id);
    if (d.status === "done") return delay(d);
    const summary = summarise(d);
    Object.assign(d, { status: "done", ended_at: iso(), actual: summary.score, n_graded: summary.n_graded, summary });
    // The end of a session is when the server tops up tomorrow's material in the background.
    if (settings.prepare_auto && d.book_id === 1 && !activePrepare(1) && stockNeeds[1].review + stockNeeds[1].study > 0) {
      startJob("prepare", 1, { durationMs: 8000, stages: PREPARE_STAGES, onDone: () => (stockNeeds[1] = { review: 0, study: 0 }) });
    }
    return delay(d);
  },

  selfExplainContext: (nodeId) => {
    const p = EXPLAIN_PROMPTS[nodeId] ?? fail(404, "No prompt to explain this concept has been written.");
    return delay({ item_id: p.item_id, node_name: nodeOf(nodeId).name, prompt_md: p.prompt_md, seconds: p.seconds });
  },

  selfExplain: (nodeId, body) => {
    const p = EXPLAIN_PROMPTS[nodeId] ?? fail(404, "No prompt to explain this concept has been written.");
    if (!sessions.has(body.session_id)) fail(404, "Session not found");
    const g = gradeFree({ points: p.points }, body.text);
    const attempt_id = newId();
    // A self-explanation is logged for the A/B; it does not move the learner model.
    freeAttempts.set(attempt_id, { nodeId: null, source: "practice", score: g.score, modelScore: g.score, pending: g.pending, sessionId: null });
    exposedSelfExplain.add(nodeId);
    const out: SelfExplainResult = { attempt_id, pending: g.pending, score: g.score, points: g.points, wrong_claims: g.wrong_claims, feedback_md: g.feedback_md, model_answer_md: "", citations: graphs[1].citations[nodeId] ?? [] };
    return delay(out, 1500);
  },

  micro: (bookId) => {
    bookOf(bookId);
    return delay({ items: bookId === 1 ? microQueue.filter((id) => !answered.has(id)).map((id) => flagUnknown(items[id].view)) : [] });
  },
  presleep: (bookId) => {
    bookOf(bookId);
    return delay({ items: bookId === 1 ? presleepQueue.filter((q) => !answered.has(q.id)).map((q) => ({ ...flagUnknown(items[q.id].view), repeat: q.repeat })) : [] });
  },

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
    if (body.micro_times !== undefined) settings.micro_times = Array.from(new Set(body.micro_times.map(hhmm))).sort().slice(0, 6);
    if (body.bedtime !== undefined) settings.bedtime = hhmm(body.bedtime);
    if (body.push !== undefined) settings.push = body.push;
    if (body.redact_names !== undefined) settings.redact_names = body.redact_names.map((n) => n.trim()).filter(Boolean).slice(0, 50);
    return delay(settings);
  },

  memory: (bookId) => {
    bookOf(bookId);
    return delay(memoryReport(bookId), 180);
  },
  calibration: (bookId) => delay(calibrationLedger(bookId), 180),
} satisfies Partial<Api>;

/**
 * Wraps the graded endpoints so a daily session can tell which nodes became mastered during
 * it, and so answered items leave the queues.
 */
export function withSessionBookkeeping(api: Pick<Api, "answer" | "apprenticeTurn" | "missionCase">): Pick<Api, "answer" | "apprenticeTurn" | "missionCase"> {
  return {
    answer: (itemId, body) =>
      watchMastery(body.session_id, [items[itemId]?.view.node_id], () => {
        const out = api.answer(itemId, body);
        answered.add(itemId);
        return out;
      }),
    apprenticeTurn: (episodeId, body) => watchMastery(body.session_id, [episodes[episodeId]?.node_id], () => api.apprenticeTurn(episodeId, body)),
    missionCase: (id, itemId, body) => watchMastery(body.session_id, [missions[id]?.node_id], () => api.missionCase(id, itemId, body)),
  };
}
