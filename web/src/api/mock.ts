// In-memory stand-in for the Crucible server (VITE_MOCK=1). It implements the same Api
// interface as the HTTP client and enforces the same rules (no answer before an attempt,
// sealed items never show solutions) so every screen can be exercised without a backend.
//
// This file holds the fixtures and endpoints of Stages 0 and 1, plus the pieces every later
// stage shares (items, the learner model, the stand-in grader, jobs). Stage 2 lives in
// mock_learn.ts, Stage 3 in mock_stage3.ts; mock_api.ts assembles the three into one Api.

import {
  AnswerContext,
  AnswerResult,
  Api,
  ApiError,
  AuditItem,
  AuditStats,
  Book,
  ChapterDetail,
  ChapterSummary,
  Citation,
  ConceptSummary,
  DiagnosticProgress,
  EdgeType,
  ExperimentReport,
  Figure,
  Graph,
  GraphAnswer,
  GraphReveal,
  GraphSpec,
  GraphEdge,
  GraphNode,
  ItemView,
  Job,
  LearnerDelta,
  LearnerView,
  MasteryState,
  NodeDetail,
  ReviewStats,
  RubricMark,
  ScenarioView,
  SealedTestSummary,
  Verdict,
  Weather,
} from "./types";
import { graphCorrect, graphMarked, isCorrect, parseAnswer as parseTyped, predictionVerdict } from "../lib/grading";
import { CROSS_FIGURE, ELASTIC_FIGURE, FIGURE_JS, PLACE_REVEAL, POINTS_FIGURE, SHIFT_REVEAL, TAX_FIGURE } from "./mock_figures";

/** 0 while an offline session is being replayed (mock_offline.ts): its many calls should not each wait. */
export const pace = { scale: 1 };
export const delay = <T>(v: T, ms = 110): Promise<T> => new Promise((r) => setTimeout(() => r(structuredClone(v)), ms * pace.scale));
export const fail = (status: number, detail: string): never => {
  throw new ApiError(status, detail);
};
export const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
export const DAY = 86_400_000;

// ---------- answer parsing (the server does this for real) ----------

/** The server's own parser (lib/grading.ts is a port of it); an unreadable answer is a 422. */
export function parseAnswer(text: string, kind?: "probability" | "number" | null): number {
  try {
    return parseTyped(text, kind);
  } catch (e) {
    return fail(422, e instanceof Error ? e.message : String(e));
  }
}

export function wilson(k: number, n: number): [number, number] | [null, null] {
  if (n === 0) return [null, null];
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - w) / d), Math.min(1, (c + w) / d)];
}

// ---------- fixtures: items ----------

export const cite = (chunk_id: number, page: number, section: string, quote: string): Citation => ({ chunk_id, page, section, quote });

/** What the stand-in grader looks for in a free-text answer: a key point is "met" when its pattern matches. */
export interface MockRubric {
  points: { point_md: string; keys: RegExp }[];
  wrong?: { re: RegExp; claim: string }[];
}

export interface MockItem {
  view: ItemView;
  exact?: (p: Record<string, number>) => number;
  correctIndex?: number;
  solution_md: string; // free items: the model answer
  citations: Citation[];
  sealed: boolean;
  rubric?: MockRubric; // free items
  /** Free items: the "grader" is unreachable the first time this item is answered. */
  graderDown?: boolean;
  /** Numeric items whose answer is a whole number: it must be exact. */
  integer?: boolean;
  /** Graph items: the key, and the figure to show afterwards. */
  graphKey?: GraphReveal;
  /** Numeric and choice items: wrong answers the author foresaw, each with one sentence on it (option: a display index). */
  mistakes?: { option?: number; value?: number; why_md: string }[];
}

/** The note on a wrong answer: only for a mistake the author foresaw (the server's `note_for`). */
export function noteFor(item: MockItem, correct: boolean, value: number | null, choice: number | null | undefined): string | null {
  if (correct) return null;
  for (const m of item.mistakes ?? []) {
    if (item.view.kind === "choice" && choice !== undefined && choice !== null && m.option === choice) return m.why_md;
    if (item.view.kind === "numeric" && value !== null && m.value !== undefined && isCorrect(value, m.value, !!item.integer)) return m.why_md;
  }
  return null;
}

export interface MockScenario extends MockItem {
  scenario: ScenarioView;
  explanation_md: string;
  worked_example_md: string | null;
  misconception?: { value: (p: Record<string, number>) => number; md: string };
  exact_py: string;
}

// Fixtures are written without the `free` field; it is filled in here.
type ViewInput = Omit<ItemView, "free"> & { free?: ItemView["free"] };
type ScenarioInput = Omit<ScenarioView, "free"> & { free?: ItemView["free"] };

export const scenarios: Record<number, MockScenario> = {};
export const items: Record<number, MockItem> = {};

export function addScenario(nodeId: number, s: Omit<MockScenario, "view" | "sealed" | "scenario"> & { scenario: ScenarioInput }) {
  const scenario: ScenarioView = { ...s.scenario, free: s.scenario.free ?? null };
  const full: MockScenario = { ...s, scenario, view: scenario, sealed: false };
  scenarios[nodeId] = full;
  items[scenario.item_id] = full;
}
export function addItem(it: Omit<MockItem, "view"> & { view: ViewInput }) {
  items[it.view.item_id] = { ...it, view: { ...it.view, free: it.view.free ?? null } };
}

addScenario(101, {
  scenario: {
    item_id: 1001,
    node_id: 101,
    role: "prediction",
    kind: "numeric",
    title: "Switching doors",
    setup_md:
      "A game show has **{{doors}}** doors. Behind one is a car; behind the others, goats. You pick a door. The host, who knows where the car is, opens one of the *other* doors to reveal a goat. You then switch to one of the remaining closed doors, chosen at random.",
    question_md: "What is the probability that you win the car by switching?",
    answer: { kind: "probability", unit: null, hint: null },
    options_md: null,
    params: [{ name: "doors", label: "Number of doors", min: 3, max: 10, step: 1, default: 3, integer: true }],
    sim: {
      estimand: "mean",
      outcome: "bernoulli",
      js: `function trial(params, rng) {
  const n = params.doors;
  const car = rng.int(0, n - 1);
  const pick = rng.int(0, n - 1);
  const goats = [];
  for (let d = 0; d < n; d++) if (d !== pick && d !== car) goats.push(d);
  const opened = rng.choice(goats);
  const rest = [];
  for (let d = 0; d < n; d++) if (d !== pick && d !== opened) rest.push(d);
  const final = rng.choice(rest);
  return { value: final === car, label: "car " + (car + 1) + ", picked " + (pick + 1) + ", host opened " + (opened + 1) + ", switched to " + (final + 1) };
}`,
    },
    tolerance: { abs: 0.02, rel: 0 },
  },
  exact: (p) => (p.doors - 1) / (p.doors * (p.doors - 2)),
  exact_py: "from sympy import Rational\n\ndef exact(params):\n    n = params['doors']\n    return Rational(n - 1, n * (n - 2))",
  misconception: {
    value: () => 0.5,
    md: "You answered $\\tfrac12$: two closed doors, so it *looks* like a coin flip. But the host's choice was not random — he can never open the car door — so the two remaining doors are not equally likely.",
  },
  explanation_md:
    "Your first pick is right with probability $\\tfrac{1}{n}$, and nothing the host does changes that: he can always find a goat to show.\n\nSo with probability $\\tfrac{n-1}{n}$ the car is behind one of the doors you did *not* pick. After the host opens a goat door, $n-2$ of those remain, and the car is equally likely to be behind each:\n\n$$\\Pr(\\text{win by switching}) = \\frac{n-1}{n}\\cdot\\frac{1}{n-2}.$$\n\nWith three doors this is $\\tfrac23$, twice the chance of sticking. The host's knowledge is what makes switching better: he *filters* the unpicked doors for you.",
  worked_example_md:
    "With $n = 4$ doors: you are wrong at first with probability $\\tfrac34$. Two unpicked doors remain closed, so switching wins with probability $\\tfrac34 \\cdot \\tfrac12 = \\tfrac38$, against $\\tfrac14$ for staying.",
  solution_md: "",
  citations: [cite(11, 12, "1.2 The Monty Hall problem", "The host's choice is constrained by where the prize is, so his opening a door carries information.")],
});

addScenario(102, {
  scenario: {
    item_id: 1002,
    node_id: 102,
    role: "prediction",
    kind: "numeric",
    title: "Two children",
    setup_md: "A family has two children. You learn that **at least one of them is a boy**. Assume each child is a boy or a girl with probability $\\tfrac12$, independently.",
    question_md: "What is the probability that both children are boys?",
    answer: { kind: "probability", unit: null, hint: null },
    options_md: null,
    params: [],
    sim: {
      estimand: "mean",
      outcome: "bernoulli",
      js: `function trial(params, rng) {
  const a = rng.bernoulli(0.5), b = rng.bernoulli(0.5);
  const kids = (a ? "B" : "G") + (b ? "B" : "G");
  if (!a && !b) return { value: null, label: kids + " — no boy" };
  return { value: a && b, label: kids };
}`,
    },
    tolerance: { abs: 0.02, rel: 0 },
  },
  exact: () => 1 / 3,
  exact_py: "from sympy import Rational\n\ndef exact(params):\n    return Rational(1, 3)",
  misconception: {
    value: () => 0.5,
    md: "You answered $\\tfrac12$, which is the answer to a different question: “the *older* child is a boy — is the younger one too?” Knowing only that *at least one* is a boy rules out one family type, not two.",
  },
  explanation_md:
    "Conditioning means throwing away the cases that did not happen and renormalising what is left.\n\nThere are four equally likely families: BB, BG, GB, GG. “At least one boy” removes only GG. Of the three that remain, one is BB:\n\n$$\\Pr(BB \\mid \\text{at least one boy}) = \\frac{\\Pr(BB)}{\\Pr(\\text{at least one boy})} = \\frac{1/4}{3/4} = \\frac13.$$",
  worked_example_md: null,
  solution_md: "",
  citations: [cite(21, 58, "6.1 Conditional probability", "Pr(A | B) = Pr(A & B) / Pr(B): restrict attention to the cases where B is true.")],
});

addScenario(103, {
  scenario: {
    item_id: 1003,
    node_id: 103,
    role: "prediction",
    kind: "numeric",
    title: "Waiting for a particular face",
    setup_md: "You roll a fair **{{sides}}**-sided die again and again until it first shows its highest face.",
    question_md: "On average, how many rolls does this take (counting the successful roll)?",
    answer: { kind: "number", unit: "rolls", hint: null },
    options_md: null,
    params: [{ name: "sides", label: "Sides on the die", min: 2, max: 20, step: 1, default: 6, integer: true }],
    sim: {
      estimand: "mean",
      outcome: "numeric",
      js: `function trial(params, rng) {
  let rolls = 0;
  while (true) {
    rolls++;
    if (rng.int(1, params.sides) === params.sides) return rolls;
  }
}`,
    },
    tolerance: { abs: 0, rel: 0.03 },
  },
  exact: (p) => p.sides,
  exact_py: "def exact(params):\n    return params['sides']",
  explanation_md:
    "Each roll succeeds with probability $p = \\tfrac1n$, independently of the past. The number of rolls $T$ up to the first success has a *geometric* distribution, and\n\n$$\\mathbb{E}[T] = \\frac1p = n.$$\n\nOne way to see it: after a failed first roll you are back where you started, having spent one roll. So $\\mathbb{E}[T] = 1 + (1-p)\\,\\mathbb{E}[T]$, which solves to $1/p$.\n\nNotice in the histogram that the *most likely* single outcome is 1 roll, even though the average is $n$: the distribution has a long right tail.",
  worked_example_md: null,
  solution_md: "",
  citations: [cite(31, 121, "11.3 Expected waiting time", "If each trial succeeds with probability p, the expected number of trials until the first success is 1/p.")],
});

// A deterministic scenario (sim.kind "model"): no randomness, drawn as a response curve.
addScenario(105, {
  scenario: {
    item_id: 1005,
    node_id: 105,
    role: "prediction",
    kind: "numeric",
    title: "A tax collected from sellers",
    setup_md:
      "In a competitive market, buyers demand $Q = 100 - {{b}}\\,p$ units when they pay a price of $p$ dollars, and sellers supply $Q = 10 + 2\\,p_s$ units when they receive $p_s$ dollars per unit.\n\nThe government introduces a tax of **{{t}}** dollars per unit, collected from **sellers**, so sellers keep $p_s = p - {{t}}$.",
    question_md: "By how many dollars does the price that buyers pay rise?",
    answer: { kind: "number", unit: "dollars", hint: null },
    options_md: null,
    params: [
      { name: "b", label: "Demand slope b", min: 0.2, max: 6, step: 0.2, default: 1, integer: false },
      { name: "t", label: "Tax per unit", min: 0, max: 6, step: 0.5, default: 3, integer: false },
    ],
    sim: {
      kind: "model",
      estimand: "mean",
      outcome: "deterministic",
      sweep_param: "b",
      // Finds each equilibrium by bisection on excess demand, rather than using the formula.
      js: `function model(params) {
  function buyersPrice(tax) {
    let lo = 0, hi = 500;
    for (let i = 0; i < 80; i++) {
      const p = (lo + hi) / 2;
      const demanded = 100 - params.b * p;
      const supplied = 10 + 2 * (p - tax);
      if (demanded > supplied) lo = p; else hi = p;
    }
    return (lo + hi) / 2;
  }
  return buyersPrice(params.t) - buyersPrice(0);
}`,
    },
    tolerance: { abs: 0, rel: 0.05 },
  },
  exact: (p) => (2 * p.t) / (p.b + 2),
  exact_py: "from sympy import Rational, nsimplify\n\ndef exact(params):\n    b = nsimplify(params['b'])\n    t = nsimplify(params['t'])\n    return 2 * t / (b + 2)",
  misconception: {
    value: (p) => p.t,
    md: "You answered the full tax: the picture in which sellers simply add the tax to the price. They would if buyers bought just as much at any price. Here a higher price loses sales, so sellers end up absorbing part of the tax in the price they keep.",
  },
  explanation_md:
    "The tax drives a wedge of $t$ between what buyers pay and what sellers keep: $p_s = p - t$. The market still has to clear, so\n\n$$100 - b\\,p = 10 + 2\\,(p - t) \\quad\\Longrightarrow\\quad p = \\frac{90 + 2t}{b + 2}.$$\n\nWithout the tax $p = \\tfrac{90}{b+2}$, so the buyers' price rises by\n\n$$\\Delta p = \\frac{2}{b + 2}\\,t .$$\n\nBuyers bear the fraction $\\tfrac{2}{b+2}$ of the tax and sellers the rest. That fraction does not depend on who hands the money to the government. It depends on how responsive each side is: the steeper demand is in $p$ (larger $b$, more responsive buyers), the less of the tax buyers bear — which is what the curve shows as you move $b$.",
  worked_example_md:
    "With $b = 1$ and $t = 3$: before the tax $100 - p = 10 + 2p$ gives $p = 30$. With the tax $100 - p = 10 + 2(p - 3)$ gives $p = 32$. Buyers pay $2$ dollars more; sellers keep $32 - 3 = 29$, which is $1$ dollar less. The $3$ dollar tax splits $2 : 1$.",
  solution_md: "",
  citations: [cite(41, 62, "2.6 Effects of a sales tax", "The incidence of a tax on consumers is the share of the tax that falls on them, which depends on the elasticities of supply and demand.")],
});

// Two edge cases of the model contract, reachable by node id (?node=106 / ?node=107) but not
// listed in any chapter: a curve with a gap (the model has no answer at one setting) over an
// integer parameter, and a model with no parameters at all (a single value, no curve).
addScenario(106, {
  scenario: {
    item_id: 1006,
    node_id: 106,
    role: "prediction",
    kind: "numeric",
    title: "Spreading a fixed cost",
    setup_md: "A workshop pays 120 dollars a day in rent whatever it makes, plus 3 dollars in materials for each chair. Today it makes **{{q}}** chairs.",
    question_md: "What is its average cost per chair, in dollars?",
    answer: { kind: "number", unit: "dollars", hint: null },
    options_md: null,
    params: [{ name: "q", label: "Chairs made", min: 0, max: 40, step: 1, default: 10, integer: true }],
    sim: {
      kind: "model",
      estimand: "mean",
      outcome: "deterministic",
      sweep_param: "q",
      js: `function model(params) {
  let total = 120;
  for (let i = 0; i < params.q; i++) total += 3;
  return total / params.q;
}`,
    },
    tolerance: { abs: 0, rel: 0.05 },
  },
  exact: (p) => (120 + 3 * p.q) / p.q,
  exact_py: "from sympy import Rational\n\ndef exact(params):\n    q = params['q']\n    return Rational(120 + 3 * q, q)",
  explanation_md: "Average cost is total cost divided by output: $AC = \\tfrac{120 + 3q}{q} = \\tfrac{120}{q} + 3$. The rent is spread over more chairs as $q$ grows, so average cost falls towards the 3 dollars of materials. At $q = 0$ there is nothing to divide by, which is why the curve has no point there.",
  worked_example_md: null,
  solution_md: "",
  citations: [cite(42, 236, "7.2 Short-run costs", "Average cost is total cost divided by the units of output produced.")],
});

addScenario(107, {
  scenario: {
    item_id: 1007,
    node_id: 107,
    role: "prediction",
    kind: "numeric",
    title: "Covering the rent",
    setup_md: "The same workshop pays 120 dollars a day in rent and 3 dollars in materials per chair, and sells each chair for 9 dollars.",
    question_md: "How many chairs must it sell in a day to break even?",
    answer: { kind: "number", unit: "chairs", hint: null },
    options_md: null,
    params: [],
    sim: {
      kind: "model",
      estimand: "mean",
      outcome: "deterministic",
      sweep_param: null,
      js: `function model(params) {
  let q = 0;
  while (9 * q < 120 + 3 * q) q++;
  return q;
}`,
    },
    tolerance: { abs: 0, rel: 0 },
  },
  exact: () => 20,
  exact_py: "def exact(params):\n    return 120 // (9 - 3)",
  explanation_md: "Each chair sold contributes $9 - 3 = 6$ dollars towards the rent, so breaking even takes $120 / 6 = 20$ chairs.",
  worked_example_md: null,
  solution_md: "",
  citations: [cite(42, 236, "7.2 Short-run costs", "Fixed cost does not vary with the level of output.")],
});

// A drawn scenario (sim.kind "scene"): a supply-and-demand cross with a per-unit tax. The answer
// is the height of a marked point, so the drawing withholds that point until the prediction is in.
export const SCENE_JS = `function scene(params) {
  const t = params.t;
  const qMax = 50;
  const demand = (q) => 100 - 2 * q;
  const supply = (q) => 10 + q;
  const q0 = 30;                 // 100 - 2q = 10 + q
  const q1 = (90 - t) / 3;       // 100 - 2q = 10 + t + q
  const buyers = demand(q1);
  const sellers = buyers - t;
  return {
    answer: buyers,
    x: { label: "Quantity (units)", min: 0, max: qMax },
    y: { label: "Price (dollars)", min: 0, max: 110 },
    curves: [
      { id: "demand", label: "Demand", points: [[0, demand(0)], [qMax, demand(qMax)]] },
      { id: "supply", label: "Supply before the tax", points: [[0, supply(0)], [qMax, supply(qMax)]], style: "dashed", group: "supply" },
      { id: "supply_tax", label: "Supply with the tax", points: [[0, supply(0) + t], [qMax, supply(qMax) + t]], group: "supply" },
    ],
    points: [
      { id: "before", label: "Before the tax", x: q0, y: demand(q0), on: ["demand", "supply"] },
      { id: "after", label: "Buyers pay", x: q1, y: buyers, on: ["demand", "supply_tax"] },
      { id: "keep", label: "Sellers keep", x: q1, y: sellers, on: ["supply"] },
    ],
    regions: [
      { id: "revenue", label: "Tax revenue", polygon: [[0, sellers], [q1, sellers], [q1, buyers], [0, buyers]] },
    ],
    answer_from: { point: "after", coord: "y" },
  };
}`;

addScenario(108, {
  scenario: {
    item_id: 1008,
    node_id: 108,
    role: "prediction",
    kind: "numeric",
    title: "A tax in the supply-and-demand diagram",
    setup_md:
      "Buyers demand $Q = 50 - \\tfrac12 p$ units at a price of $p$ dollars, and sellers supply $Q = p_s - 10$ units when they keep $p_s$ dollars per unit. Without a tax the market clears at 30 units and a price of 40 dollars.\n\nA tax of **{{t}}** dollars per unit is now collected from sellers. In the diagram the supply curve moves up by the tax.",
    question_md: "What price do buyers pay once the market has settled, in dollars?",
    answer: { kind: "number", unit: "dollars", hint: null },
    options_md: null,
    params: [{ name: "t", label: "Tax per unit", min: 0, max: 30, step: 3, default: 12, integer: false }],
    sim: { kind: "scene", estimand: "mean", outcome: "deterministic", sweep_param: null, js: SCENE_JS },
    tolerance: { abs: 0, rel: 0.02 },
  },
  exact: (p) => 40 + (2 * p.t) / 3,
  exact_py: "from sympy import Rational, nsimplify\n\ndef exact(params):\n    t = nsimplify(params['t'])\n    return 40 + Rational(2, 3) * t",
  misconception: {
    value: (p) => 40 + p.t,
    md: "You added the whole tax to the old price. That is where the price would land if buyers bought the same 30 units at any price. They do not: at a higher price they buy less, the market slides back along the demand curve, and sellers end up absorbing part of the tax.",
  },
  explanation_md:
    "The tax lifts the supply curve by $t$: to offer any quantity, sellers now need $t$ dollars more from buyers. The new crossing is where\n\n$$100 - 2Q = 10 + t + Q \\quad\\Longrightarrow\\quad Q = 30 - \\tfrac{t}{3}, \\qquad p = 40 + \\tfrac{2t}{3}.$$\n\nSo buyers pay two thirds of the tax and sellers, who keep $p - t = 40 - \\tfrac{t}{3}$, bear the other third. The split follows the slopes: demand here is twice as steep as supply, so buyers are the less responsive side and carry the larger share. The shaded rectangle is what the government collects: the tax times the quantity still traded.",
  worked_example_md:
    "With $t = 12$: $Q = 30 - 4 = 26$ units. Buyers pay $100 - 2 \\times 26 = 48$ dollars, sellers keep $48 - 12 = 36$ dollars, and the tax raises $12 \\times 26 = 312$ dollars.",
  solution_md: "",
  citations: [cite(41, 62, "2.6 Effects of a sales tax", "A specific tax shifts the supply curve up by the amount of the tax; the new equilibrium lies where it crosses the demand curve.")],
});

// An edge case of the scene contract, reachable by node id (?node=109) but not listed in any
// chapter: the code throws at some slider settings, and the answer is a region's area.
addScenario(109, {
  scenario: {
    item_id: 1009,
    node_id: 109,
    role: "prediction",
    kind: "numeric",
    title: "The area under a price line",
    setup_md: "A stall sells **{{q}}** jars of honey at 6 dollars each.",
    question_md: "What is its revenue, in dollars?",
    answer: { kind: "number", unit: "dollars", hint: null },
    options_md: null,
    params: [{ name: "q", label: "Jars sold", min: 1, max: 12, step: 1, default: 5, integer: true }],
    sim: {
      kind: "scene",
      estimand: "mean",
      outcome: "deterministic",
      sweep_param: null,
      js: `function scene(params) {
  const q = params.q;
  if (q > 9) throw new Error("the stall only has 9 jars");
  return {
    answer: 6 * q,
    x: { label: "Jars", min: 0, max: 12 },
    y: { label: "Price (dollars)", min: 0, max: 10 },
    curves: [{ id: "price", label: "Price", points: [[0, 6], [12, 6]] }],
    regions: [{ id: "revenue", label: "Revenue", polygon: [[0, 0], [q, 0], [q, 6], [0, 6]] }],
    answer_from: { region: "revenue" },
  };
}`,
    },
    tolerance: { abs: 0, rel: 0 },
  },
  exact: (p) => 6 * p.q,
  exact_py: "def exact(params):\n    return 6 * params['q']",
  explanation_md: "Revenue is price times quantity: the area of the rectangle under the price line, out to the quantity sold.",
  worked_example_md: null,
  solution_md: "",
  citations: [cite(42, 236, "7.2 Short-run costs", "Revenue is the price multiplied by the quantity sold.")],
});

// practice variants
export const variantsByNode: Record<number, number[]> = { 101: [1101, 1102], 102: [1201, 1202], 103: [1301], 105: [1501] };
addItem({
  view: { item_id: 1101, node_id: 101, role: "variant", kind: "numeric", title: null, setup_md: "Three cards lie face down: one is red on both sides, one is white on both sides, one is red on one side and white on the other. You draw a card at random and see a red face.", question_md: "What is the probability that the other side is also red?", answer: { kind: "probability", unit: null, hint: null }, options_md: null },
  exact: () => 2 / 3,
  solution_md: "There are three red *faces*, each equally likely to be the one you see. Two of them belong to the red–red card, so the answer is $\\tfrac23$ — not $\\tfrac12$. As with the doors, how the evidence was produced matters.",
  citations: [cite(12, 14, "1.3 Variations", "Count the ways the evidence could have arisen, not the hypotheses that remain.")],
  sealed: false,
});
addItem({
  view: { item_id: 1102, node_id: 101, role: "variant", kind: "choice", title: null, setup_md: "In the three-door game, suppose the host does **not** know where the car is and opens one of the other two doors at random. It happens to reveal a goat.", question_md: "Should you switch?", answer: null, options_md: ["Yes — switching still wins with probability $\\tfrac23$.", "It no longer matters — both doors now win with probability $\\tfrac12$.", "No — staying now wins with probability $\\tfrac23$."] },
  correctIndex: 1,
  solution_md: "When the host opens a door at random, a goat appearing is *evidence* that your first pick was the car (if you had picked a goat, he would have revealed the car half the time). The two effects cancel exactly and both doors are equally likely.",
  citations: [cite(12, 15, "1.3 Variations", "If the host's choice is random, the reveal is uninformative about which closed door hides the prize.")],
  sealed: false,
});
addItem({
  view: { item_id: 1201, node_id: 102, role: "variant", kind: "numeric", title: null, setup_md: "You roll two fair six-sided dice and are told that the sum is at least 10.", question_md: "What is the probability that both dice show the same number?", answer: { kind: "probability", unit: null, hint: null }, options_md: null },
  exact: () => 2 / 6,
  solution_md: "Sums of at least 10: (4,6), (5,5), (6,4), (5,6), (6,5), (6,6) — six equally likely outcomes. Two are doubles, so the probability is $\\tfrac26 = \\tfrac13$.",
  citations: [cite(21, 59, "6.1 Conditional probability", "Restrict attention to the cases where B is true.")],
  sealed: false,
});
addItem({
  view: { item_id: 1202, node_id: 102, role: "variant", kind: "numeric", title: null, setup_md: "A test for a condition is positive for 90% of people who have it and for 5% of people who do not. 2% of the population has the condition.", question_md: "Someone tests positive. What is the probability that they have the condition?", answer: { kind: "probability", unit: null, hint: "Fractions and percentages are fine." }, options_md: null },
  exact: () => (0.9 * 0.02) / (0.9 * 0.02 + 0.05 * 0.98),
  solution_md: "$$\\Pr(C \\mid +) = \\frac{0.9 \\times 0.02}{0.9 \\times 0.02 + 0.05 \\times 0.98} = \\frac{0.018}{0.067} \\approx 0.269.$$\n\nMost positives come from the large healthy group.",
  citations: [cite(22, 71, "8.1 Bayes' theorem", "Pr(H | E) = Pr(E | H) Pr(H) / Pr(E).")],
  sealed: false,
});
addItem({
  view: { item_id: 1301, node_id: 103, role: "variant", kind: "numeric", title: null, setup_md: "A basketball player makes each free throw with probability 0.8, independently.", question_md: "On average, how many free throws does she take up to and including her first *miss*?", answer: { kind: "number", unit: "throws", hint: null }, options_md: null },
  exact: () => 5,
  solution_md: "A miss has probability $p = 0.2$ per throw, so the expected number of throws up to the first miss is $1/p = 5$.",
  citations: [cite(31, 121, "11.3 Expected waiting time", "The expected number of trials until the first success is 1/p.")],
  sealed: false,
});

addItem({
  view: { item_id: 1501, node_id: 105, role: "variant", kind: "numeric", title: null, setup_md: "Demand is $Q = 60 - 2p$ and supply is $Q = 3p_s$. A tax of 5 dollars per unit is collected from **buyers**, so a buyer pays $p_s + 5$ in total.", question_md: "By how many dollars does the price that sellers receive fall?", answer: { kind: "number", unit: "dollars", hint: null }, options_md: null },
  exact: () => 2,
  solution_md: "Before the tax: $60 - 2p = 3p$, so $p = 12$. With the tax buyers pay $p_s + 5$: $60 - 2(p_s + 5) = 3p_s$, so $p_s = 10$. Sellers receive $2$ dollars less, and buyers pay $15$, which is $3$ dollars more. The split is the same as if the tax were collected from sellers.",
  citations: [cite(41, 62, "2.6 Effects of a sales tax", "It does not matter whether the tax is collected from consumers or from firms.")],
  sealed: false,
});

// Graph questions (answered on the figure) and a numeric item that carries a figure: the
// practice of "The tax wedge" in the daily session (PRACTICE in mock_learn.ts), one in an
// unseen test, one in the placement quiz, one in the second offline session.
const econCite = [cite(490, 232, "12.5 A tax in the diagram", "…a specific tax shifts the supply curve up by the amount of the tax…")];
const graphItem = (
  id: number,
  nodeId: number,
  role: ItemView["role"],
  setup: string,
  question: string,
  figure: Figure,
  graph: GraphSpec,
  key: GraphReveal,
  solution: string,
  sealed = false,
): void =>
  addItem({
    view: { item_id: id, node_id: nodeId, role, kind: "graph", title: null, setup_md: setup, question_md: question, answer: null, options_md: null, figure, graph, calculator: "none" },
    graphKey: key,
    solution_md: sealed ? "" : solution,
    citations: sealed ? [] : econCite,
    sealed,
  });
const TAX_SETUP = "Demand is $P = 100 - 2Q$ and supply is $P = 10 + Q$. A tax of 15 dollars per unit is collected from sellers, which moves supply up to the dashed line.";
graphItem(
  5601,
  49,
  "variant",
  TAX_SETUP,
  "Which area is the consumer surplus after the tax?",
  TAX_FIGURE,
  { mode: "regions", directions: null },
  { correct: { marks: ["r1"] }, figure_after: null },
  "Buyers now pay 50 and buy 25 units. Their surplus is the triangle under demand and above 50: **A**. B is the tax collected, C what sellers keep as surplus, D is lost to both.",
);
graphItem(
  5602,
  49,
  "variant",
  "Demand is $P = 100 - 2Q$ and supply is $P = 10 + Q$.",
  "Which marked point is where the market clears?",
  POINTS_FIGURE,
  { mode: "point", directions: null },
  { correct: { marks: ["p2"] }, figure_after: null },
  "The market clears where the curves cross: $100 - 2Q = 10 + Q$ gives $Q = 30$, $P = 40$, the point **B**. A lies on demand only and C on supply only.",
);
graphItem(
  5603,
  49,
  "variant",
  "Both demand curves pass through the marked point P.",
  "On which curve is demand more elastic at P?",
  ELASTIC_FIGURE,
  { mode: "curve", directions: null },
  { correct: { marks: ["c1"] }, figure_after: null },
  "Through the same point, the flatter curve is the more elastic: a small change in price moves the quantity a lot. That is **Demand A**.",
);
graphItem(
  5604,
  49,
  "variant",
  "An early frost destroys part of the orange crop.",
  "Which curve moves, and which way?",
  CROSS_FIGURE,
  { mode: "shift", directions: ["left", "right"] },
  SHIFT_REVEAL,
  "The frost makes oranges scarcer at every price: **supply moves left**. Buyers' wishes have not changed, so demand stays put. The new equilibrium has a higher price and a smaller quantity.",
);
graphItem(
  5605,
  49,
  "variant",
  "Demand is $P = 100 - 2Q$ and supply is $P = 10 + Q$.",
  "Put a point where the market clears.",
  CROSS_FIGURE,
  { mode: "place", directions: null },
  PLACE_REVEAL,
  "Set the two prices equal: $100 - 2Q = 10 + Q$, so $Q = 30$ and $P = 40$.",
);
addItem({
  view: { item_id: 5606, node_id: 49, role: "variant", kind: "numeric", title: null, setup_md: TAX_SETUP, question_md: "How much tax is collected, in dollars?", answer: { kind: "number", unit: "dollars", hint: null }, options_md: null, figure: TAX_FIGURE },
  exact: () => 375,
  solution_md: "With the tax, $100 - 2Q = 25 + Q$, so 25 units are traded. Each carries 15 dollars of tax: $25 \\times 15 = 375$, the rectangle B.",
  citations: econCite,
  sealed: false,
});
// The second offline session's review: the place question, answered on the device.
graphItem(5607, 49, "variant", "Demand is $P = 100 - 2Q$ and supply is $P = 10 + Q$.", "Put a point where the market clears.", CROSS_FIGURE, { mode: "place", directions: null }, PLACE_REVEAL, "Set the two prices equal: $100 - 2Q = 10 + Q$, so $Q = 30$ and $P = 40$.");

// sealed + diagnostic items (never shown with solutions)
const sealedItem = (id: number, nodeId: number | null, role: ItemView["role"], setup: string, question: string, exact: number, prob = true, calculator?: ItemView["calculator"]): void =>
  addItem({
    view: { item_id: id, node_id: nodeId, role, kind: "numeric", title: null, setup_md: setup, question_md: question, answer: { kind: prob ? "probability" : "number", unit: null, hint: null }, options_md: null, calculator },
    exact: () => exact,
    solution_md: "",
    citations: [],
    sealed: true,
  });
sealedItem(2001, 101, "sealed_test", "A bag holds 3 red and 2 blue marbles. You draw two without replacement.", "What is the probability that both are red?", 0.3);
sealedItem(2002, 102, "sealed_test", "You flip a fair coin three times and are told there was at least one head.", "What is the probability of exactly two heads?", 3 / 7);
sealedItem(2003, 103, "sealed_test", "A machine fails on any given day with probability 0.05, independently.", "What is the expected number of days up to and including the first failure?", 20, false);
sealedItem(2004, 101, "sealed_test", "Two fair dice are rolled.", "What is the probability that the product of the numbers is odd?", 0.25);
// A graph question in an unseen test: no key, no reveal.
graphItem(2005, 105, "sealed_test", TAX_SETUP, "Which areas together are the surplus that buyers and sellers keep after the tax?", TAX_FIGURE, { mode: "regions", directions: null }, { correct: { marks: ["r1", "r3"] }, figure_after: null }, "", true);
// Test 2 carries the calculator's levels (e2e/calculator.cjs): 2101 allows arithmetic only,
// 2102 the full calculator and has two givens in its text; the check's 2201 allows none.
sealedItem(2101, null, "sealed_test", "A fair die is rolled twice.", "What is the probability that the second roll is strictly larger than the first?", 15 / 36, true, "arithmetic");
sealedItem(2102, null, "sealed_test", "Events $A$ and $B$ are independent, with probabilities $a = 0.4$ and $b = 0.5$.", "What is $\\Pr(A \\lor B)$?", 0.7);
sealedItem(2201, null, "sealed_check", "A fair coin is flipped 4 times.", "What is the probability of at least one tail?", 15 / 16, true, "none");
sealedItem(2202, null, "sealed_check", "$\\Pr(A) = 0.3$ and $\\Pr(B \\mid A) = 0.5$.", "What is $\\Pr(A \\,\\&\\, B)$?", 0.15);

// The third question is answered on a figure (pages.cjs answers it "I don't know"; placement.cjs marks it).
const diagItems: number[] = [3001, 3002, 3007, 3004, 3005, 3006];
sealedItem(3001, 5, "diagnostic", "A card is drawn from a standard 52-card deck.", "What is the probability that it is a heart or a king?", 16 / 52);
addItem({
  view: { item_id: 3002, node_id: 9, role: "diagnostic", kind: "choice", title: null, setup_md: "Events $A$ and $B$ satisfy $\\Pr(A \\mid B) = \\Pr(A)$.", question_md: "Which statement must be true?", answer: null, options_md: ["$A$ and $B$ are mutually exclusive.", "$\\Pr(B \\mid A) = \\Pr(B)$.", "$\\Pr(A) = \\Pr(B)$.", "$\\Pr(A \\,\\&\\, B) = 0$."] },
  correctIndex: 1,
  solution_md: "",
  citations: [],
  sealed: true,
});
sealedItem(3003, 14, "diagnostic", "A fair coin is flipped until the first head.", "What is the expected number of flips?", 2, false);
graphItem(3007, 14, "diagnostic", "Demand is $P = 100 - 2Q$ and supply is $P = 10 + Q$.", "Which marked point is where the market clears?", POINTS_FIGURE, { mode: "point", directions: null }, { correct: { marks: ["p2"] }, figure_after: null }, "", true);
sealedItem(3004, 20, "diagnostic", "A lottery ticket costs \\$2 and pays \\$100 with probability 0.01, otherwise nothing.", "What is the expected net gain from buying one ticket, in dollars?", -1, false);
sealedItem(3005, 27, "diagnostic", "1% of a population has a disease. A test has a 95% true-positive rate and a 5% false-positive rate.", "What is the probability that a person who tests positive has the disease?", (0.95 * 0.01) / (0.95 * 0.01 + 0.05 * 0.99));
sealedItem(3006, 33, "diagnostic", "$X$ takes the values 0 and 10 with probability $\\tfrac12$ each.", "What is the variance of $X$?", 25, false);

// ---------- fixtures: books, chapters ----------

export const chapterTitles = [
  "The Monty Hall Problem",
  "Logic and Arguments",
  "Truth Tables",
  "The Gambler's Fallacy",
  "Calculating Probabilities",
  "Conditional Probability",
  "Calculating Probabilities, Part 2",
  "Bayes' Theorem",
  "Multiple Conditions",
  "Probability and Induction",
  "Expected Value",
  "Utility",
];

function mkChapter(id: number, number: number, title: string, start: number): ChapterSummary {
  return {
    id,
    number,
    title,
    page_start: start,
    page_end: start + 9,
    condition: null,
    stage0: { status: "none", n_concepts: 0, n_items: 0, n_rejected: 0 },
    graph: { status: "ready", n_nodes: 4 },
    study: { total_seconds: 0, completed_at: null, running_since: null },
  };
}

export const chapters: ChapterSummary[] = chapterTitles.map((t, i) => mkChapter(i + 1, i + 1, t, 9 + i * 10));
chapters[0].condition = "crucible";
chapters[0].stage0 = { status: "ready", n_concepts: 3, n_items: 12, n_rejected: 1 };
chapters[0].study = { total_seconds: 1260, completed_at: null, running_since: null };
chapters[1].condition = "baseline";
chapters[1].stage0 = { status: "ready", n_concepts: 0, n_items: 6, n_rejected: 0 };
chapters[1].study = { total_seconds: 3120, completed_at: iso(-6 * DAY), running_since: null };
chapters[3].stage0 = { status: "error", n_concepts: 0, n_items: 0, n_rejected: 0 };
// Two more chapters built for Crucible study: the capstone fixtures of mock_stage4.ts live on them.
for (const i of [5, 6]) {
  chapters[i].condition = "crucible";
  chapters[i].stage0 = { status: "ready", n_concepts: 4, n_items: 14, n_rejected: 0 };
}

const bigChapters: ChapterSummary[] = Array.from({ length: 20 }, (_v, i) => ({ ...mkChapter(100 + i, i + 1, `Part ${i + 1}`, 1 + i * 25), graph: { status: "ready" as const, n_nodes: 20 } }));

export const books: Book[] = [
  {
    id: 1,
    title: "Odds & Ends",
    author: "Jonathan Weisberg",
    format: "pdf",
    n_pages: 237,
    created_at: iso(-9 * DAY),
    chapters,
    graph: { status: "ready", n_nodes: 0, n_edges: 0 },
    diagnostic_bank: { status: "ready", n_items: 88, n_nodes_covered: 44, n_nodes_total: 44, taken: false, topup_chapter_ids: [] },
    n_concepts_studied: 0,
  },
  {
    id: 2,
    title: "A Large Synthetic Textbook (400 concepts)",
    author: null,
    format: "epub",
    n_pages: 500,
    created_at: iso(-2 * DAY),
    chapters: bigChapters,
    graph: { status: "ready", n_nodes: 0, n_edges: 0 },
    diagnostic_bank: { status: "none", n_items: 0, n_nodes_covered: 0, n_nodes_total: 0, taken: false, topup_chapter_ids: [] },
    n_concepts_studied: 0,
  },
];

const concepts: Record<number, ConceptSummary[]> = {
  1: [
    { node_id: 101, name: "Informative versus uninformative evidence", description: "How the way evidence is produced determines what it tells you.", kind: "concept", order: 1, ready: true, n_variants: 2, studied_at: iso(-DAY), study_seconds: 760 },
    { node_id: 102, name: "Conditioning on what you learn", description: "Restrict to the cases consistent with the evidence, then renormalise.", kind: "procedure", order: 2, ready: true, n_variants: 2, studied_at: null, study_seconds: 0 },
    { node_id: 103, name: "Expected waiting time", description: "The mean number of independent trials until the first success is 1/p.", kind: "concept", order: 3, ready: true, n_variants: 1, studied_at: null, study_seconds: 0 },
    { node_id: 104, name: "Symmetry arguments", description: "When relabelling outcomes cannot change the problem, they are equally likely.", kind: "concept", order: 4, ready: false, n_variants: 0, studied_at: null, study_seconds: 0 },
    { node_id: 105, name: "Tax incidence", description: "Who bears a tax depends on how responsive buyers and sellers are, not on who hands the money over.", kind: "concept", order: 5, ready: true, n_variants: 1, studied_at: null, study_seconds: 0 },
    { node_id: 108, name: "The tax wedge", description: "A per-unit tax separates the price buyers pay from the price sellers keep, and shrinks the quantity traded.", kind: "representation", order: 6, ready: true, n_variants: 0, studied_at: null, study_seconds: 0 },
  ],
};

export const sealedTests: (SealedTestSummary & { items: number[]; delay_days?: number })[] = [
  { id: 1, kind: "chapter", book_id: 1, book_title: "Odds & Ends", chapter_id: 1, chapter_title: chapterTitles[0], condition: "crucible", label: "+7d", n_items: 5, available_at: null, status: "locked", score: null, n_correct: null, taken_at: null, items: [2001, 2002, 2003, 2004, 2005] },
  { id: 2, kind: "chapter", book_id: 1, book_title: "Odds & Ends", chapter_id: 2, chapter_title: chapterTitles[1], condition: "baseline", label: "+7d", n_items: 2, available_at: iso(DAY), status: "locked", score: null, n_correct: null, taken_at: null, items: [2101, 2102] },
];

// ---------- fixtures: graph ----------

const conceptNames: string[][] = [
  ["Sample space", "Equally likely outcomes", "Informative evidence", "Symmetry arguments"],
  ["Validity", "Soundness", "Inductive strength", "Propositions"],
  ["Connectives", "Truth tables", "Logical equivalence", "Mutual exclusivity"],
  ["Independence", "Fair processes", "Gambler's fallacy", "Law of large numbers (informal)"],
  ["Multiplication rule", "Addition rule", "Tautology rule", "Probability trees"],
  ["Conditional probability", "Conditioning as restriction", "Order of conditioning", "Base rates"],
  ["General multiplication rule", "General addition rule", "Negation rule", "Law of total probability"],
  ["Bayes' theorem", "Likelihood", "Prior and posterior", "Base-rate neglect"],
  ["Multiple conditions", "Conditional independence", "Chain rule", "Screening off"],
  ["Inductive arguments", "Confirmation", "Problem of induction", "Evidential relevance"],
  ["Expected value", "Fair price", "Expected waiting time", "Linearity of expectation"],
  ["Utility", "Diminishing marginal utility", "Expected utility", "Risk aversion"],
];

export interface MockGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  citations: Record<number, Citation[]>;
  reviews: Record<number, string>;
  sample: number[];
}

let nextEdgeId = 5000;
export function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildGraph(bookId: number): MockGraph {
  const rnd = seeded(bookId * 977);
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const citations: Record<number, Citation[]> = {};
  const chs = bookId === 1 ? chapters : bigChapters;
  const perChapter = bookId === 1 ? 4 : 20;
  let id = bookId === 1 ? 1 : 10_000;
  chs.forEach((ch, ci) => {
    for (let k = 0; k < perChapter; k++) {
      const name = bookId === 1 ? conceptNames[ci][k] : `Concept ${ci + 1}.${k + 1}`;
      const state: MasteryState = bookId === 1 ? "unknown" : (["unknown", "unknown", "cleared", "borderline", "not_mastered"] as MasteryState[])[Math.floor(rnd() * 5)];
      nodes.push({
        id,
        chapter_id: ch.id,
        chapter_number: ch.number,
        name,
        kind: (["concept", "concept", "procedure", "representation", "condition"] as const)[Math.floor(rnd() * 5)],
        description: bookId === 1 ? `What “${name.toLowerCase()}” means, when it applies, and how it is used in ${ch.title}.` : `Synthetic concept ${ci + 1}.${k + 1}.`,
        p_mastery: state === "unknown" ? null : state === "cleared" ? 0.95 : state === "borderline" ? 0.55 : 0.12,
        state,
        n_items: 2,
        studied_at: null,
        learner: null, // filled in when the node is served (see learnerView)
      });
      citations[id] = [cite(id * 10, ch.page_start + k, `${ch.number}.${k + 1} ${name}`, `…a passage of the textbook that introduces ${name.toLowerCase()}…`)];
      id++;
    }
  });
  const add = (src: number, dst: number, type: EdgeType, conf: number) => {
    if (src === dst || edges.some((e) => e.src === src && e.dst === dst && e.type === type)) return;
    edges.push({ id: nextEdgeId++, src, dst, type, confidence: conf, origin: "model", rationale: type === "prerequisite" ? "The later concept is defined in terms of the earlier one." : "The text sets these side by side." });
  };
  nodes.forEach((n, i) => {
    const within = i % perChapter;
    if (within > 0 && rnd() < 0.75) add(nodes[i - 1 - Math.floor(rnd() * Math.min(within, 2))].id, n.id, "prerequisite", 0.7 + rnd() * 0.3);
    if (i >= perChapter && rnd() < 0.7) add(nodes[i - perChapter + Math.floor(rnd() * 2) - within + Math.floor(rnd() * perChapter)].id, n.id, "prerequisite", 0.6 + rnd() * 0.35);
    if (i >= perChapter * 2 && rnd() < 0.25) add(nodes[Math.floor(rnd() * (i - perChapter))].id, n.id, "prerequisite", 0.5 + rnd() * 0.3);
    if (within > 0 && rnd() < 0.18) add(nodes[i - within].id, n.id, "part_of", 0.8);
    if (i > 2 && rnd() < 0.12) add(nodes[i - 2].id, n.id, "contrasts_with", 0.7);
    if (i > 3 && rnd() < 0.1) add(nodes[i - 3].id, n.id, "confused_with", 0.65);
  });
  const prereq = edges.map((e) => e.id);
  const sample: number[] = [];
  const pool = [...prereq];
  while (sample.length < Math.min(50, prereq.length) && pool.length) sample.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
  return { nodes, edges, citations, reviews: {}, sample };
}

export const graphs: Record<number, MockGraph> = { 1: buildGraph(1), 2: buildGraph(2) };
export const graphOfNode = (id: number) => Object.values(graphs).find((g) => g.nodes.some((n) => n.id === id)) ?? fail(404, "Node not found");
const graphOfEdge = (id: number) => Object.values(graphs).find((g) => g.edges.some((e) => e.id === id)) ?? fail(404, "Edge not found");

function graphView(bookId: number): Graph {
  const g = graphs[bookId] ?? fail(404, "No graph for this book");
  const by_type: Record<EdgeType, number> = { prerequisite: 0, part_of: 0, contrasts_with: 0, confused_with: 0 };
  for (const e of g.edges) by_type[e.type]++;
  return { nodes: g.nodes.map(withLearner), edges: g.edges, stats: { n_nodes: g.nodes.length, n_edges: g.edges.length, by_type } };
}
function nodeDetail(id: number): NodeDetail {
  const g = graphOfNode(id);
  const node = g.nodes.find((n) => n.id === id) as GraphNode;
  return { node: withLearner(node), can_mark_unknown: canMarkUnknown(id), marked_unknown: isMarkedUnknown(id), citations: g.citations[id] ?? [], edges_in: g.edges.filter((e) => e.dst === id), edges_out: g.edges.filter((e) => e.src === id) };
}
function wouldCycle(g: MockGraph, src: number, dst: number): boolean {
  // adding src -> dst closes a cycle if src is reachable from dst
  const seen = new Set<number>();
  const stack = [dst];
  while (stack.length) {
    const cur = stack.pop() as number;
    if (cur === src) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const e of g.edges) if (e.type === "prerequisite" && e.src === cur) stack.push(e.dst);
  }
  return false;
}
function reviewStats(bookId: number): ReviewStats {
  const g = graphs[bookId];
  const verdicts = Object.values(g.reviews);
  const correct = verdicts.filter((v) => v === "correct").length;
  const [lo, hi] = wilson(correct, verdicts.length);
  const by_verdict: Record<string, number> = {};
  for (const v of verdicts) by_verdict[v] = (by_verdict[v] ?? 0) + 1;
  return { target: g.sample.length, reviewed: verdicts.length, correct, precision: verdicts.length ? correct / verdicts.length : null, ci_low: lo, ci_high: hi, by_verdict };
}

function syncBookCounts() {
  for (const b of books) {
    const g = graphs[b.id];
    b.graph = { ...b.graph, n_nodes: g.nodes.length, n_edges: g.edges.length };
  }
}
syncBookCounts();

// ---------- learner model (a crude stand-in for crucible/learner/model.py) ----------
//
// Mastery is a two-state Bayesian update; memory is "recall = 0.9 ^ (elapsed / stability)",
// with stability growing on a success and collapsing on a lapse. Enough for the screens to
// show beliefs that move the way the real model's do.

export const CALIBRATION_LEVELS: [number, number, number] = [0.4, 0.7, 0.95];
export const PASS_SCORE = 0.6;

export interface MockLearner {
  p: number;
  stability: number | null; // days
  lastReview: number | null; // epoch ms
  firstCorrect: number | null; // epoch ms of the first correct retrieval
  reps: number;
  lapses: number;
  spacedOk: boolean;
  transferN: number;
  transferK: number;
  transferVerified: boolean;
  calibN: number;
  calibConf: number;
  calibHit: number;
}

export const learners = new Map<number, MockLearner>();

const newLearner = (p = 0.1): MockLearner => ({ p, stability: null, lastReview: null, firstCorrect: null, reps: 0, lapses: 0, spacedOk: false, transferN: 0, transferK: 0, transferVerified: false, calibN: 0, calibConf: 0, calibHit: 0 });

export function recallOf(st: MockLearner, now = Date.now()): number | null {
  if (st.stability === null || st.lastReview === null) return null;
  return Math.pow(0.9, Math.max(0, now - st.lastReview) / DAY / st.stability);
}
export const dueAtOf = (st: MockLearner): number | null => (st.stability === null || st.lastReview === null ? null : st.lastReview + st.stability * DAY);
export const isLearned = (st: MockLearner) => st.p >= 0.8;
export const isMastered = (st: MockLearner) => st.p >= 0.95 && st.spacedOk;
export function weatherOf(recall: number | null): Weather {
  if (recall === null) return "fog";
  return recall >= 0.9 ? "clear" : recall >= 0.75 ? "cloudy" : recall >= 0.5 ? "rain" : "storm";
}
const stateOf = (p: number): MasteryState => (p >= 0.85 ? "cleared" : p >= 0.4 ? "borderline" : "not_mastered");

function viewOfLearner(st: MockLearner): LearnerView {
  const recall = recallOf(st);
  const due = dueAtOf(st);
  return {
    p_mastery: Number(st.p.toFixed(4)),
    learned: isLearned(st),
    mastered: isMastered(st),
    spaced_ok: st.spacedOk,
    recall: recall === null ? null : Number(recall.toFixed(4)),
    weather: weatherOf(recall),
    stability_days: st.stability === null ? null : Number(st.stability.toFixed(2)),
    due_at: due === null ? null : new Date(due).toISOString(),
    reps: st.reps,
    lapses: st.lapses,
    transfer: { n: st.transferN, score: st.transferN ? Number(((st.transferK + 1) / (st.transferN + 2)).toFixed(3)) : null, verified: st.transferVerified },
    overconfidence: st.calibN >= 3 ? Number(((st.calibConf - st.calibHit) / st.calibN).toFixed(3)) : null,
  };
}

/**
 * Concepts the placement quiz placed and no lesson has taught: the ones a learner may mark as
 * not known. 26 has only the quiz's estimate; 18 has been reviewed since, and is in the bedtime
 * five. One leaves the set when it is marked.
 */
export const placedUntaught = new Set<number>([18, 26]);
export function canMarkUnknown(nodeId: number | null): boolean {
  if (nodeId === null || !placedUntaught.has(nodeId)) return false;
  const st = learners.get(nodeId);
  return st ? st.stability !== null || st.p >= 0.5 : (findGraphNode(nodeId)?.p_mastery ?? 0) >= 0.5;
}
/** An item as its endpoints send it: with whether its concept may be marked as not known. */
export const flagUnknown = <T extends ItemView>(view: T): T => ({ ...view, can_mark_unknown: canMarkUnknown(view.node_id) });
/** What each marked concept looked like before the mark, for the undo. */
const beforeMark = new Map<number, { learner: MockLearner | undefined; p: number | null; state: MasteryState; studied_at: string | null }>();
export const isMarkedUnknown = (nodeId: number): boolean => beforeMark.has(nodeId) && !findGraphNode(nodeId)?.studied_at;
/** The mark taken back: the concept stands as it did before. */
export function restorePlacement(nodeId: number): GraphNode {
  if (!isMarkedUnknown(nodeId)) fail(409, "This concept is not marked as not known, or it has been taught since.");
  const was = beforeMark.get(nodeId)!;
  beforeMark.delete(nodeId);
  placedUntaught.add(nodeId);
  if (was.learner) learners.set(nodeId, was.learner);
  else learners.delete(nodeId);
  const node = findGraphNode(nodeId) as GraphNode;
  Object.assign(node, { p_mastery: was.p, state: was.state, studied_at: was.studied_at });
  return withLearner(node);
}
/** Back to a concept nothing is known about, with no memory: it is taught, not reviewed. */
export function forgetPlacement(nodeId: number): GraphNode {
  if (!canMarkUnknown(nodeId)) fail(409, "Only a concept the placement quiz placed, and that you have not been taught yet, can be marked as not known.");
  const now = findGraphNode(nodeId) as GraphNode;
  beforeMark.set(nodeId, { learner: learners.get(nodeId), p: now.p_mastery, state: now.state, studied_at: now.studied_at });
  placedUntaught.delete(nodeId);
  learners.set(nodeId, newLearner(0.1));
  const node = findGraphNode(nodeId) as GraphNode;
  node.p_mastery = 0.1;
  node.state = stateOf(0.1);
  node.studied_at = null;
  return withLearner(node);
}

/** A node as the server sends it: with the learner's view, or null when nothing is known. */
export function withLearner(n: GraphNode): GraphNode {
  const st = learners.get(n.id);
  // A node the diagnostic has placed but that was never retrieved: a belief, and no memory.
  const learner = st ? viewOfLearner(st) : n.p_mastery !== null ? viewOfLearner(newLearner(n.p_mastery)) : null;
  return { ...n, learner };
}

const findGraphNode = (id: number): GraphNode | undefined => {
  for (const g of Object.values(graphs)) {
    const n = g.nodes.find((x) => x.id === id);
    if (n) return n;
  }
  return undefined;
};

/** A node's name, wherever it lives: the knowledge map, or a chapter's list of concepts. */
export function nodeName(id: number): string {
  return findGraphNode(id)?.name ?? Object.values(concepts).flat().find((c) => c.node_id === id)?.name ?? "Concept";
}

// P(outcome | has the component), P(outcome | lacks it) for a pre-instruction prediction.
const PREDICT_LIK: Record<Verdict, [number, number]> = { hit: [0.5, 0.04], near: [0.2, 0.12], miss: [0.3, 0.84] };

/**
 * Every graded interaction goes through here. `outcome` is a boolean, or a 0..1 score for
 * model-graded text; for a prediction pass the verdict instead.
 */
export function recordLearner(
  nodeId: number | null,
  source: "predict" | "practice" | "review" | "recall" | "micro" | "presleep" | "mission" | "apprentice" | "oral" | "read",
  outcome: boolean | number | null,
  opts: { confidence?: number; verdict?: Verdict; transfer?: boolean } = {},
): LearnerDelta | null {
  if (nodeId === null) return null;
  const now = Date.now();
  let st = learners.get(nodeId);
  if (!st) {
    st = newLearner(findGraphNode(nodeId)?.p_mastery ?? 0.1);
    learners.set(nodeId, st);
  }
  const pBefore = st.p;
  const recallBefore = recallOf(st, now);
  const wasMastered = isMastered(st);
  if (source === "predict") {
    const [has, lacks] = PREDICT_LIK[opts.verdict ?? "miss"];
    st.p = (st.p * has) / (st.p * has + (1 - st.p) * lacks);
    st.p += (1 - st.p) * 0.25; // the collision and the instruction that follow teach
  } else if (outcome !== null) {
    const ok = typeof outcome === "number" ? outcome >= PASS_SCORE : outcome;
    const slip = 0.1;
    const guess = 0.1;
    st.p = ok ? (st.p * (1 - slip)) / (st.p * (1 - slip) + (1 - st.p) * guess) : (st.p * slip) / (st.p * slip + (1 - st.p) * (1 - guess));
    st.p += (1 - st.p) * 0.1;
    // An answer given with the book open, or an argument with the apprentice, is not a retrieval.
    if (source !== "apprentice" && source !== "read") {
      if (ok) {
        st.stability = st.stability === null ? 1.5 : st.stability * (1.6 + 1.4 * (1 - (recallBefore ?? 1)));
        if (st.firstCorrect !== null && now - st.firstCorrect >= DAY) st.spacedOk = true;
        st.firstCorrect ??= now;
      } else {
        st.stability = Math.max(0.4, (st.stability ?? 1) * 0.35);
        st.lapses++;
      }
      st.reps++;
      st.lastReview = now;
    }
    if (opts.transfer) {
      st.transferN++;
      if (ok) st.transferK++;
    }
    if (opts.confidence === 1 || opts.confidence === 2 || opts.confidence === 3) {
      st.calibN++;
      st.calibConf += CALIBRATION_LEVELS[opts.confidence - 1];
      st.calibHit += ok ? 1 : 0;
    }
  }
  st.p = Math.min(0.98, Math.max(0.01, st.p));
  const node = findGraphNode(nodeId);
  if (node) {
    node.p_mastery = Number(st.p.toFixed(4));
    node.state = stateOf(st.p);
  }
  const due = dueAtOf(st);
  return {
    node_id: nodeId,
    node_name: nodeName(nodeId),
    p_before: Number(pBefore.toFixed(4)),
    p_mastery: Number(st.p.toFixed(4)),
    learned: isLearned(st),
    mastered: isMastered(st),
    newly_mastered: isMastered(st) && !wasMastered,
    recall_before: recallBefore === null ? null : Number(recallBefore.toFixed(4)),
    due_at: due === null ? null : new Date(due).toISOString(),
    stability_days: st.stability === null ? null : Number(st.stability.toFixed(2)),
  };
}

// Book 1 has been studied for a few weeks: the first five chapters are learned, with memories
// of every strength. Chapter 6 onward is untouched (fogged), apart from two nodes a diagnostic
// placed. Book 2 keeps only its diagnostic states: beliefs without memories.
(function seedLearners() {
  const rnd = seeded(4242);
  // elapsed / stability: 0.9 ^ ratio gives recalls of .98 .94 .88 .77 .59 .43
  const ratios = [0.2, 0.6, 1.2, 2.5, 5, 8, 0.4, 1.0, 0.3, 1.6];
  const now = Date.now();
  for (const n of graphs[1].nodes) {
    if (n.id > 20) continue;
    const st = newLearner(0.82 + rnd() * 0.16);
    st.stability = 2 + Math.floor(rnd() * 30);
    st.lastReview = now - ratios[(n.id * 3) % ratios.length] * st.stability * DAY;
    st.reps = 2 + Math.floor(rnd() * 6);
    st.lapses = rnd() < 0.3 ? 1 + Math.floor(rnd() * 2) : 0;
    st.spacedOk = rnd() < 0.8;
    st.firstCorrect = st.lastReview - 5 * DAY;
    st.transferN = rnd() < 0.5 ? 1 + Math.floor(rnd() * 3) : 0;
    st.transferK = Math.round(st.transferN * (0.5 + rnd() * 0.5));
    st.transferVerified = [1, 2, 5, 9].includes(n.id);
    st.calibN = st.reps;
    st.calibHit = Math.max(0, st.reps - st.lapses - (rnd() < 0.4 ? 1 : 0));
    st.calibConf = st.reps * (0.6 + rnd() * 0.35);
    learners.set(n.id, st);
    n.p_mastery = Number(st.p.toFixed(4));
    n.state = stateOf(st.p);
    n.studied_at = iso(-(6 + (n.id % 9)) * DAY);
  }
  // The nodes today's session leans on get known, unremarkable states.
  const pin = (id: number, p: number, stability: number, ratio: number, over: number) => {
    const st = learners.get(id) as MockLearner;
    Object.assign(st, { p, stability, lastReview: now - ratio * stability * DAY, firstCorrect: now - (ratio * stability + 4) * DAY, spacedOk: true, reps: 4, lapses: 1, calibN: 4, calibHit: 3, calibConf: 3 + over * 4 });
    const n = graphs[1].nodes.find((x) => x.id === id) as GraphNode;
    n.p_mastery = p;
    n.state = stateOf(p);
  };
  pin(3, 0.84, 6, 3.2, -0.05); // "Informative evidence": shaky
  pin(13, 0.9, 12, 0.9, 0.0); // "Independence": one good answer short of mastered
  pin(15, 0.88, 9, 1.4, 0.2); // "Gambler's fallacy": overconfident
  pin(17, 0.9, 5, 1.3, 0.0); // "Multiplication rule": due
  for (const [id, p] of [[26, 0.55], [29, 0.3]] as const) {
    const n = graphs[1].nodes.find((x) => x.id === id) as GraphNode;
    n.p_mastery = p;
    n.state = stateOf(p);
  }
})();

// ---------- the stand-in grader for free-text answers ----------

export interface MockGrade {
  pending: boolean;
  score: number | null;
  points: RubricMark[];
  wrong_claims: string[];
  feedback_md: string;
}

/** An answer containing this phrase finds the "grader" unreachable (to try the pending path by hand). */
export const GRADER_DOWN_PHRASE = /grader offline/i;

export function gradeFree(rubric: MockRubric, text: string, down = false): MockGrade {
  const answer = text.trim();
  if (down || GRADER_DOWN_PHRASE.test(answer)) {
    return { pending: true, score: null, points: rubric.points.map((p) => ({ point_md: p.point_md, met: null, note: "" })), wrong_claims: [], feedback_md: "" };
  }
  if (answer.split(/\s+/).filter(Boolean).length < 3) {
    return { pending: false, score: 0, points: rubric.points.map((p) => ({ point_md: p.point_md, met: false, note: "" })), wrong_claims: [], feedback_md: "There is not enough here to grade." };
  }
  const points: RubricMark[] = rubric.points.map((p) => {
    const met = p.keys.test(answer);
    return { point_md: p.point_md, met, note: met ? "Stated." : "Not in your answer." };
  });
  const wrong_claims = (rubric.wrong ?? []).filter((w) => w.re.test(answer)).map((w) => w.claim);
  const nMet = points.filter((p) => p.met).length;
  const score = Math.max(0, nMet / Math.max(1, points.length) - (wrong_claims.length ? 0.25 : 0));
  const missing = points.filter((p) => !p.met);
  const feedback_md =
    (wrong_claims.length ? "One statement in your answer is wrong; see below. " : "") +
    (missing.length === 0 ? "Every key point is in your answer." : `You left out ${missing.length === 1 ? "one key point" : `${missing.length} key points`}; compare with the model answer.`);
  return { pending: false, score: Number(score.toFixed(3)), points, wrong_claims, feedback_md };
}

/** Model-graded attempts, so that a spot-check can find them. */
export const freeAttempts = new Map<
  number,
  {
    /** null for self-explanations and mission boundary answers: never evidence for the learner model. */
    nodeId: number | null;
    source: Parameters<typeof recordLearner>[1];
    score: number | null;
    /** What the grader gave (null when it was unreachable). */
    modelScore: number | null;
    pending: boolean;
    sessionId: number | null;
    /** The learner's spot-check, once made. */
    check?: { agree: boolean; own: number };
  }
>();

/** Graded outcomes per session, for the end-of-session summary. */
export const sessionLog = new Map<number, { nodeId: number | null; correct: boolean; attemptId: number; retrieval: boolean }[]>();
export function logGraded(sessionId: number | null | undefined, nodeId: number | null, correct: boolean, attemptId: number, retrieval = false) {
  if (sessionId === null || sessionId === undefined) return;
  const list = sessionLog.get(sessionId) ?? [];
  const prev = list.find((x) => x.attemptId === attemptId);
  if (prev) prev.correct = correct;
  else list.push({ nodeId, correct, attemptId, retrieval });
  sessionLog.set(sessionId, list);
}
/** Recent graded answers (newest last): the worked example fades as these go well. */
export const recentAnswers: boolean[] = [];

// ---------- mutable session state ----------

let nextId = 9000;
export const newId = () => nextId++;
export const sessions = new Set<number>();
const predicted = new Map<string, { attemptId: number; value: number; exact: number; verdict: Verdict }>(); // `${session}:${item}`
/** Items that have had a prediction in any session (self-explanation unlocks on this). */
export const predictedEver = new Set<number>();
/** The first prediction on each item: what the self-explanation block shows the learner. */
export const firstPrediction = new Map<number, { value: number; params: Record<string, number> }>();
const attempts = new Map<number, { itemId: number; value: number }>();
export const retired = new Set<number>();
const audits: Record<number, { verdict: string; category?: string }> = {};
const auditSample = [1001, 1101, 1002, 1102, 1202, 1003, 1301, 1201, 1005, 1008, 5601, 5605];
export type MockJob = Job & { startedAt: number; durationMs: number; onDone?: () => void; stages?: string[]; serial?: boolean; baseline?: boolean; onStart?: () => void };
export const jobs: MockJob[] = [
  {
    id: 1,
    kind: "chapter",
    book_id: 1,
    chapter_ids: [4],
    status: "error",
    progress: { stage: "verify items", done: 9, total: 15, detail: "concept 9 of 15" },
    cost_usd: 1.42,
    error: "3 scenarios failed verification twice; rerun to regenerate them.",
    resume_at: null,
    created_at: iso(-3 * 3600_000),
    updated_at: iso(-3 * 3600_000 + 9 * 60_000),
    log_tail: ["transcribed 10 pages", "extracted 15 concepts", "verify: scenario 'Independent flips' sim 0.2491±0.0019 vs exact 0.25 ok", "verify: scenario 'Streaks' blind solver disagrees (0.3125 vs 0.34375) — rejected"],
    startedAt: 0,
    durationMs: 0,
  },
];
// The server's own stage names (pipeline/build.py), so the job card's plain wording is exercised.
const STAGES = ["transcribing pages", "extracting concepts", "building study material", "sealed test"];

/** Queue a background job that finishes by itself after `durationMs`. */
export function startJob(kind: Job["kind"], bookId: number, opts: { durationMs?: number; stages?: string[]; chapterIds?: number[]; onDone?: () => void } = {}): MockJob {
  const job: MockJob = {
    id: nextId++,
    kind,
    book_id: bookId,
    chapter_ids: opts.chapterIds ?? [],
    status: "queued",
    progress: { stage: "queued", done: 0, total: 20, detail: null },
    cost_usd: 0,
    error: null,
    resume_at: null,
    created_at: iso(),
    updated_at: iso(),
    log_tail: [],
    startedAt: Date.now(),
    durationMs: opts.durationMs ?? 9000,
    stages: opts.stages,
    onDone: opts.onDone,
  };
  jobs.unshift(job);
  return job;
}

export function tickJobs() {
  const now = Date.now();
  // Oldest first: build jobs on one book run one at a time, in the order they were started,
  // as on the server; the others run side by side.
  for (const j of [...jobs].reverse()) {
    if (j.status !== "queued" && j.status !== "running") continue;
    if (j.status === "queued" && j.serial) {
      const busy = jobs.some((o) => o !== j && o.serial && o.book_id === j.book_id && o.status === "running");
      if (busy) {
        j.startedAt = now;
        continue;
      }
      j.startedAt = now;
      j.onStart?.();
      j.onStart = undefined;
    }
    const frac = Math.min(1, (now - j.startedAt) / j.durationMs);
    j.status = frac >= 1 ? "done" : "running";
    const total = 20;
    const stages = j.stages ?? STAGES;
    j.progress = { stage: frac >= 1 ? "done" : stages[Math.min(stages.length - 1, Math.floor(frac * stages.length))], done: Math.round(frac * total), total, detail: null };
    j.cost_usd = Number((frac * (j.stages ? 0.4 : 2.1)).toFixed(3));
    j.updated_at = iso();
    j.log_tail = stages.slice(0, Math.floor(frac * stages.length) + 1).map((s, i) => `[${i + 1}/${stages.length}] ${s}`);
    if (frac >= 1 && j.onDone) {
      j.onDone();
      j.onDone = undefined;
    }
  }
}
export const publicJob = (j: MockJob): Job => {
  const { startedAt: _s, durationMs: _d, onDone: _o, stages: _g, serial: _r, baseline: _b, onStart: _t, ...rest } = j;
  return rest;
};

const findChapter = (id: number) => {
  for (const b of books) {
    const c = b.chapters.find((x) => x.id === id);
    if (c) return { book: b, chapter: c };
  }
  return fail(404, "Chapter not found");
};

export function testStatus(t: (typeof sealedTests)[number]): SealedTestSummary {
  if (t.status !== "taken") t.status = t.available_at && new Date(t.available_at).getTime() <= Date.now() ? "available" : "locked";
  const { items: _i, ...rest } = t;
  return rest;
}

export function grade(item: MockItem, body: { text?: string; choice_index?: number; graph?: GraphAnswer }, params: Record<string, number> = {}): { correct: boolean; value: number | null; exact: number | null } {
  if (item.view.kind === "choice") return { correct: body.choice_index === item.correctIndex, value: null, exact: null };
  if (item.view.kind === "graph") {
    const { graph, figure } = item.view;
    const ok = !!graph && !!figure && !!item.graphKey && graphCorrect(graph, figure, item.graphKey.correct, body.graph);
    return { correct: ok, value: null, exact: null };
  }
  if (!body.text) return { correct: false, value: null, exact: item.exact ? item.exact(params) : null };
  const value = parseAnswer(body.text, item.view.answer?.kind);
  const exact = (item.exact as (p: Record<string, number>) => number)(params);
  return { correct: isCorrect(value, exact, !!item.integer), value, exact };
}

function auditStats(): AuditStats {
  const vs = Object.values(audits);
  const wrong = vs.filter((v) => v.verdict === "wrong").length;
  const correct = vs.filter((v) => v.verdict === "correct").length;
  const decided = wrong + correct;
  const [lo, hi] = wilson(wrong, decided);
  const by_category: Record<string, number> = {};
  for (const v of vs) if (v.category) by_category[v.category] = (by_category[v.category] ?? 0) + 1;
  return { target: auditSample.length, audited: vs.length, correct, wrong, unclear: vs.length - decided, error_rate: decided ? wrong / decided : null, ci_low: lo, ci_high: hi, by_category };
}

function auditItem(id: number): AuditItem {
  const it = items[id];
  const sc = it as MockScenario;
  const isScenario = "scenario" in it;
  const params = isScenario ? sc.scenario.params : [];
  const defaults = Object.fromEntries(params.map((p) => [p.name, p.default]));
  const exact = it.exact ? it.exact(defaults) : null;
  return {
    item_id: id,
    role: it.view.role,
    kind: it.view.kind === "choice" ? "choice" : it.view.kind === "graph" ? "graph" : "numeric",
    concept: concepts[1].find((c) => c.node_id === it.view.node_id)?.name ?? (it.view.node_id === 49 ? "The tax wedge" : null),
    chapter_title: chapterTitles[0],
    title: it.view.title,
    setup_md: it.view.setup_md,
    question_md: it.view.question_md,
    answer: it.view.answer,
    options_md: it.view.options_md,
    figure: it.view.figure ?? null,
    graph: it.view.graph ?? null,
    graph_key: it.graphKey ?? null,
    figure_js: it.view.figure ? FIGURE_JS : null,
    exact,
    correct_index: it.correctIndex ?? null,
    params,
    exact_py: isScenario ? sc.exact_py : it.view.kind === "numeric" ? `def exact(params):\n    return ${exact}` : null,
    sim_js: isScenario ? sc.scenario.sim.js : null,
    book_id: 1,
    // Scenario 1001 is served the way an older server would: code only, no sim spec.
    ...(isScenario && id !== 1001 ? { sim: { kind: sc.scenario.sim.kind ?? "trial", estimand: sc.scenario.sim.estimand, outcome: sc.scenario.sim.outcome, sweep_param: sc.scenario.sim.sweep_param ?? null } } : {}),
    explanation_md: isScenario ? sc.explanation_md : null,
    worked_example_md: isScenario ? sc.worked_example_md : null,
    solution_md: it.solution_md || null,
    citations: it.citations,
    verification: {
      checks: [
        ...(it.view.kind === "numeric" ? [{ name: "exact code runs", ok: true, detail: `exact = ${exact} at default parameters` }] : []),
        ...(isScenario
          ? [
              sc.scenario.sim.kind === "scene"
                ? { name: "scene agrees", ok: true, detail: "scene().answer equals exact() at 11 parameter settings; the answer read off the drawing matches; every marked point lies on its curves" }
                : sc.scenario.sim.kind === "model"
                ? { name: "model agrees", ok: true, detail: "model() equals exact() at 14 parameter settings, largest relative gap 3e-13" }
                : { name: "simulation agrees", ok: true, detail: `estimand=mean; 5 parameter settings, max |z| = 1.7 (200,000 trials each)` },
            ]
          : []),
        ...(it.view.figure ? [{ name: "figure code runs", ok: true, detail: "figure() returns a valid drawing; every mark the key names is in it" }] : []),
        { name: "independent solver", ok: true, detail: it.view.kind === "choice" ? "blind solver chose the same option" : it.view.kind === "graph" ? "blind solver marked the same answer" : "blind solver within tolerance" },
        { name: "citations found", ok: true, detail: `${it.citations.length} quote(s) located in the cited text` },
      ],
    },
  };
}

// ---------- the placement quiz: which chapters have questions, which a finished quiz placed ----------
//
// As on the server (diagnostic/scope.py): placement questions come with each chapter prepared
// for study; a chapter of an experiment, a textbook-only chapter and front or back matter never
// get any; a chapter prepared after the quiz was taken, and not yet studied, is offered a top-up.

interface MockPlacement {
  questions: Set<number>; // chapters with placement questions
  covered: Set<number>; // chapters placed by a finished quiz
  taken: boolean;
  studied: Set<number>; // chapters with study evidence
  bankError: boolean;
}
const placementState: Record<number, MockPlacement> = {
  // Odds & Ends: questions for every chapter but the textbook-only one; chapter 1 is being studied.
  1: { questions: new Set(chapters.filter((c) => c.condition !== "baseline").map((c) => c.id)), covered: new Set(), taken: false, studied: new Set([1]), bankError: false },
};
/** The experiment's units (set by mock_stage4.ts): never in the placement quiz. */
let experimentChapterIds: () => Set<number> = () => new Set();
export const setExperimentChapters = (fn: () => Set<number>) => {
  experimentChapterIds = fn;
};

function placementOf(b: Book): MockPlacement {
  if (!placementState[b.id]) {
    // A book made elsewhere in the mock (a starter, an upload): questions for its prepared
    // chapters when it came with a quiz.
    const withQuestions = b.diagnostic_bank.n_items > 0 ? b.chapters.filter((c) => c.stage0.status === "ready" || c.graph.n_nodes > 0) : [];
    placementState[b.id] = { questions: new Set(withQuestions.map((c) => c.id)), covered: new Set(), taken: false, studied: new Set(), bankError: false };
  }
  return placementState[b.id];
}

const isMatter = (c: ChapterSummary) => !!c.matter || /^(contents|index|preface|cover)/i.test(c.title);
function excludedReason(c: ChapterSummary): "experiment" | "textbook_only" | "matter" | null {
  if (isMatter(c)) return "matter";
  if (experimentChapterIds().has(c.id)) return "experiment";
  if (c.condition === "baseline") return "textbook_only";
  return null;
}
const nodesOf = (bookId: number, chapterId: number) => (graphs[bookId]?.nodes ?? []).filter((n) => n.chapter_id === chapterId);
const activeBuilds = (bookId: number) => jobs.filter((j) => j.book_id === bookId && j.serial && (j.status === "queued" || j.status === "running"));

/** Fill in what the server computes: placement fields, queued chapters, studied concepts. */
export function deriveBook(b: Book): Book {
  const st = placementOf(b);
  const builds = activeBuilds(b.id);
  const writing = new Set(builds.filter((j) => j.kind === "chapter" && !j.baseline).flatMap((j) => j.chapter_ids));
  const bankJob = builds.some((j) => j.kind === "diagnostic_bank");
  let nTotal = 0;
  let nCovered = 0;
  const topup: number[] = [];
  for (const c of b.chapters) {
    const inJob = builds.some((j) => j.kind === "chapter" && j.chapter_ids.includes(c.id));
    if (inJob && c.stage0.status !== "building" && c.stage0.status !== "ready") c.stage0 = { ...c.stage0, status: "queued" };
    if (!inJob && c.stage0.status === "queued") c.stage0 = { ...c.stage0, status: "none" };
    const why = excludedReason(c);
    const n = nodesOf(b.id, c.id).length;
    const covered = !why && st.questions.has(c.id) ? n : 0;
    if (!why) {
      nTotal += n;
      nCovered += covered;
    }
    const topupHere = st.taken && !why && covered > 0 && !st.covered.has(c.id) && !st.studied.has(c.id) && !writing.has(c.id) && !bankJob;
    if (topupHere) topup.push(c.id);
    c.placement = { status: why ? "excluded" : !covered ? "none" : st.covered.has(c.id) ? "taken" : "ready", excluded_reason: why, n_nodes_covered: covered, topup: topupHere };
  }
  const building = bankJob || [...writing].some((id) => !excludedReason(b.chapters.find((c) => c.id === id) as ChapterSummary));
  b.diagnostic_bank = {
    status: building ? "building" : st.bankError ? "error" : nCovered > 0 ? "ready" : "none",
    n_items: nCovered * 2,
    n_nodes_covered: nCovered,
    n_nodes_total: nTotal,
    taken: st.taken,
    topup_chapter_ids: topup,
  };
  b.n_concepts_studied = b.chapters.filter((c) => st.studied.has(c.id)).reduce((k, c) => k + Math.max(1, nodesOf(b.id, c.id).filter((n) => n.studied_at !== null).length || 3), 0);
  return b;
}

/** Concepts for a chapter whose concepts were just found (an uploaded book's map or chapter build). */
function addConcepts(bookId: number, ch: ChapterSummary, count: number) {
  const g = graphs[bookId];
  if (!g || nodesOf(bookId, ch.id).length > 0) return;
  const base = 700_000 + bookId * 1000 + (ch.number ?? 0) * 20;
  const names = ["What the chapter opens with", "Its main rule", "A worked case", "Where the rule stops working"];
  for (let k = 0; k < count; k++) {
    const name = `${ch.title}: ${names[k % names.length].toLowerCase()}`;
    g.nodes.push({ id: base + k, chapter_id: ch.id, chapter_number: ch.number, name, kind: k === 1 ? "procedure" : "concept", description: `What “${name}” means and how it is used.`, p_mastery: null, state: "unknown", n_items: 2, studied_at: null, learner: null });
    if (k > 0) g.edges.push({ id: nextEdgeId++, src: base + k - 1, dst: base + k, type: "prerequisite", confidence: 0.8, origin: "model", rationale: "The later concept is defined in terms of the earlier one." });
  }
  ch.graph = { status: "ready", n_nodes: count };
}

/** The concepts a run places: a top-up's chapters, or every chapter the quiz may cover. */
function scopeNodes(book: Book, chapterIds: number[] | null): GraphNode[] {
  const allowed = new Set(chapterIds ?? book.chapters.filter((c) => !excludedReason(c)).map((c) => c.id));
  return (graphs[book.id]?.nodes ?? []).filter((n) => allowed.has(n.chapter_id));
}
function countStates(nodes: GraphNode[]): Record<MasteryState, number> {
  const counts: Record<MasteryState, number> = { unknown: 0, cleared: 0, borderline: 0, not_mastered: 0 };
  for (const n of nodes) counts[n.state]++;
  return counts;
}

// diagnostic
interface DiagRun {
  progress: DiagnosticProgress;
  asked: number;
  startedAt: number;
  bookId: number;
  items: number[];
}
const diagRuns = new Map<number, DiagRun>();
function diagProgress(r: DiagRun): DiagnosticProgress {
  if (r.progress.status === "running") r.progress.elapsed_seconds = Math.round((Date.now() - r.startedAt) / 1000);
  return r.progress;
}

// ---------- the API ----------

const ANSWERABLE: ItemView["role"][] = ["variant", "recall", "micro", "oral"];

function sourceFor(role: ItemView["role"], context: AnswerContext): Parameters<typeof recordLearner>[1] {
  if (role === "recall" || role === "micro" || role === "oral") return context === "presleep" ? "presleep" : role;
  return context === "review" || context === "prove" ? "review" : context === "presleep" ? "presleep" : context === "micro" ? "micro" : "practice";
}

const graderWasDown = new Set<number>();

export const mockCore = {
  health: () =>
    delay({
      ok: false,
      version: "0.1.0-mock",
      auth_mode: "subscription" as const,
      data_dir: "~/.local/share/crucible",
      checks: [
        { name: "claude login", ok: true, detail: "signed in with a Claude plan; no ANTHROPIC_API_KEY in the environment" },
        { name: "node", ok: true, detail: "v22.3.0 — used to verify simulations headlessly" },
        { name: "python sandbox", ok: false, detail: "bubblewrap not found; generated code runs with resource limits only" },
        { name: "web build", ok: true, detail: "web/dist present" },
      ],
    }),
  usage: () =>
    delay({
      total_cost_usd: 6.83,
      calls: 214,
      by_role: [
        { role: "transcribe", model: "claude-sonnet-5-5", calls: 28, cost_usd: 0.61, input_tokens: 91_000, output_tokens: 38_000, cache_read_tokens: 0 },
        { role: "concepts", model: "claude-opus-5-5", calls: 3, cost_usd: 0.74, input_tokens: 54_000, output_tokens: 21_000, cache_read_tokens: 0 },
        { role: "items", model: "claude-opus-5-5", calls: 45, cost_usd: 4.12, input_tokens: 118_000, output_tokens: 162_000, cache_read_tokens: 1_920_000 },
        { role: "solver", model: "claude-sonnet-5-5", calls: 132, cost_usd: 1.31, input_tokens: 88_000, output_tokens: 61_000, cache_read_tokens: 240_000 },
        { role: "bridge", model: "claude-sonnet-5-5", calls: 6, cost_usd: 0.05, input_tokens: 9_000, output_tokens: 2_400, cache_read_tokens: 31_000 },
      ],
      by_job: [{ job_id: 1, kind: "chapter", cost_usd: 1.42, calls: 61 }],
    }),

  books: () => {
    tickJobs();
    syncBookCounts();
    books.forEach(deriveBook);
    return delay(books);
  },
  uploadBook: (file) => {
    const id = books.length + 10;
    const title = file.name.replace(/\.(pdf|epub)$/i, "");
    const chs = [mkChapter(id * 100 + 1, 1, "Chapter one", 1), mkChapter(id * 100 + 2, 2, "Chapter two", 11)].map((c) => ({ ...c, graph: { status: "none" as const, n_nodes: 0 } }));
    const book: Book = {
      id, title, author: null, format: /\.epub$/i.test(file.name) ? "epub" : "pdf", n_pages: 20, created_at: iso(), chapters: chs, graph: { status: "none", n_nodes: 0, n_edges: 0 },
      diagnostic_bank: { status: "none", n_items: 0, n_nodes_covered: 0, n_nodes_total: 0, taken: false, topup_chapter_ids: [] }, n_concepts_studied: 0,
    };
    books.push(book);
    graphs[id] = { nodes: [], edges: [], citations: {}, reviews: {}, sample: [] };
    placementState[id] = { questions: new Set(), covered: new Set(), taken: false, studied: new Set(), bankError: false };
    return delay({ book: deriveBook(book), job_id: null }, 500);
  },
  book: (id) => {
    tickJobs();
    syncBookCounts();
    return delay(deriveBook(books.find((b) => b.id === id) ?? fail(404, "Book not found")));
  },
  deleteBook: (id) => {
    const i = books.findIndex((b) => b.id === id);
    if (i === -1) fail(404, "Book not found");
    books.splice(i, 1);
    return delay({ ok: true as const });
  },
  build: (bookId, body) => {
    const book = books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
    const st = placementOf(book);
    const chs = body.kind === "chapter" ? book.chapters.filter((c) => body.chapter_ids?.includes(c.id)) : [];
    if (body.kind === "chapter") {
      if (!chs.length) fail(400, "chapter_ids is required for a chapter build");
      // A chapter already waiting or being prepared is not queued twice.
      const fresh = chs.filter((c) => !activeBuilds(bookId).some((j) => j.kind === "chapter" && j.chapter_ids.includes(c.id)));
      if (!fresh.length) return delay({ job_id: activeBuilds(bookId).find((j) => j.kind === "chapter" && j.chapter_ids.includes(chs[0].id))?.id as number });
      chs.splice(0, chs.length, ...fresh);
    }
    if (body.kind === "diagnostic_bank") {
      const eligible = book.chapters.filter((c) => !excludedReason(c) && nodesOf(bookId, c.id).length > 0);
      if (!eligible.length) fail(409, "This book has no concepts to write placement questions for yet. Map its concepts or prepare a chapter first.");
    }
    const one = chs.length === 1 ? chs[0].title : "";
    const stages =
      body.kind === "chapter"
        ? ["transcribing pages", `extracting concepts: ${one}`, `building study material: ${one}`, `sealed test: ${one}`, ...(body.baseline ? [] : ["writing placement questions"])]
        : body.kind === "graph"
          ? ["transcribing pages", "extracting knowledge components", "linking chapters"]
          : ["writing placement questions"];
    const job: MockJob = {
      id: nextId++,
      kind: body.kind,
      book_id: bookId,
      chapter_ids: chs.map((c) => c.id),
      status: "queued" as const,
      progress: { stage: "queued", done: 0, total: 20, detail: null },
      cost_usd: 0,
      error: null,
      resume_at: null,
      created_at: iso(),
      updated_at: iso(),
      log_tail: [],
      startedAt: Date.now(),
      durationMs: 9000,
      serial: true,
      baseline: !!body.baseline,
      stages,
      onStart: () => {
        for (const c of chs) c.stage0 = { ...c.stage0, status: "building" };
        if (body.kind === "graph") book.graph = { ...book.graph, status: "building" };
      },
      onDone: () => {
        for (const c of chs) {
          c.condition = body.baseline ? "baseline" : "crucible";
          c.stage0 = { status: "ready", n_concepts: body.baseline ? 0 : 3, n_items: body.baseline ? 6 : 12, n_rejected: 0 };
          addConcepts(bookId, c, 3);
          // Placement questions come with the chapter: never for textbook only or an experiment's unit.
          if (!body.baseline && !excludedReason(c)) st.questions.add(c.id);
        }
        if (body.kind === "graph") {
          for (const c of book.chapters) if (!isMatter(c)) addConcepts(bookId, c, 4);
          book.graph = { ...book.graph, status: "ready" };
        }
        if (body.kind === "diagnostic_bank") {
          for (const c of book.chapters) if (!excludedReason(c) && nodesOf(bookId, c.id).length > 0) st.questions.add(c.id);
          st.bankError = false;
        }
      },
    };
    jobs.unshift(job);
    for (const c of chs) if (c.stage0.status !== "ready") c.stage0 = { ...c.stage0, status: "queued" };
    return delay({ job_id: job.id });
  },
  patchChapter: (id, body) => {
    const { chapter } = findChapter(id);
    Object.assign(chapter, body);
    return delay(chapter);
  },
  jobs: () => {
    tickJobs();
    return delay(jobs.map(publicJob), 60);
  },
  job: (id) => {
    tickJobs();
    return delay(publicJob(jobs.find((j) => j.id === id) ?? fail(404, "Job not found")));
  },
  cancelJob: (id) => {
    const j = jobs.find((x) => x.id === id) ?? fail(404, "Job not found");
    j.status = "cancelled";
    return delay(publicJob(j));
  },
  resumeJob: (id) => {
    const j = jobs.find((x) => x.id === id) ?? fail(404, "Job not found");
    j.status = "running";
    j.error = null;
    j.startedAt = Date.now();
    j.durationMs = 6000;
    return delay(publicJob(j));
  },
  pageImageUrl: (_bookId, page) => {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='800' height='1000'><rect width='100%' height='100%' fill='#fdfcf8'/><text x='60' y='90' font-family='Georgia' font-size='26' fill='#333'>Textbook page ${page}</text>${Array.from({ length: 24 }, (_v, i) => `<rect x='60' y='${140 + i * 32}' width='${560 + ((i * 53) % 120)}' height='10' fill='#ddd8cc'/>`).join("")}</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  },
  chunk: (id) => delay({ id, text_md: "…the surrounding passage of the textbook would appear here…", page_start: 12, page_end: 12, section: "1.2" }),

  chapter: (id) => {
    tickJobs();
    const { book, chapter } = findChapter(id);
    deriveBook(book);
    const detail: ChapterDetail = {
      ...chapter,
      book_id: book.id,
      book_title: book.title,
      concepts: chapter.condition === "crucible" ? (concepts[id] ?? concepts[1]) : [],
      sealed_tests: sealedTests.filter((t) => t.chapter_id === id).map(testStatus),
    };
    return delay(detail);
  },
  startSession: (body) => {
    const id = nextId++;
    sessions.add(id);
    const list = concepts[body.chapter_id] ?? concepts[1];
    const queue = body.node_ids?.length ? body.node_ids : list.filter((c) => c.ready && !c.studied_at && !retired.has(scenarios[c.node_id]?.scenario.item_id)).map((c) => c.node_id);
    return delay({ session_id: id, queue });
  },
  scenario: (nodeId) => {
    const s = scenarios[nodeId];
    if (!s || retired.has(s.scenario.item_id)) fail(404, "No verified scenario for this concept");
    return delay(s.scenario);
  },
  predict: (itemId, body) => {
    const s = items[itemId] as MockScenario;
    if (!s || !("scenario" in s)) fail(404, "Item not found");
    const value = parseAnswer(body.text, s.scenario.answer?.kind);
    const exact = (s.exact as (p: Record<string, number>) => number)(body.params);
    const abs_error = Math.abs(value - exact);
    const verdict: Verdict = predictionVerdict(value, exact, s.scenario.tolerance, s.scenario.answer?.kind);
    const attempt_id = nextId++;
    // Only the first, uninstructed prediction on an item is evidence about the learner.
    const first = !predictedEver.has(itemId);
    predicted.set(`${body.session_id}:${itemId}`, { attemptId: attempt_id, value, exact, verdict });
    if (first) firstPrediction.set(itemId, { value, params: { ...body.params } });
    predictedEver.add(itemId);
    attempts.set(attempt_id, { itemId, value });
    const learner = first ? recordLearner(s.scenario.node_id, "predict", null, { verdict, confidence: body.confidence }) : null;
    return delay({ attempt_id, value, exact, verdict, abs_error, confident_miss: verdict === "miss" && body.confidence === 3, learner });
  },
  exact: (itemId, body) => {
    if (!predicted.has(`${body.session_id}:${itemId}`)) fail(403, "Make a prediction before exploring.");
    const s = items[itemId];
    return delay({ exact: (s.exact as (p: Record<string, number>) => number)(body.params) }, 350);
  },
  explain: (attemptId) => {
    if (!attempts.has(attemptId)) fail(404, "Attempt not found");
    return delay({ ok: true as const });
  },
  instruction: (itemId, sessionId) => {
    const p = predicted.get(`${sessionId}:${itemId}`);
    if (!p) fail(403, "No answer before an attempt: make a prediction first.");
    const s = items[itemId] as MockScenario;
    const defaults = Object.fromEntries(s.scenario.params.map((x) => [x.name, x.default]));
    const hitMisconception = s.misconception && Math.abs((p as { value: number }).value - s.misconception.value(defaults)) < 0.011;
    // As the server now does: nothing model-written, only the note on the tempting answer and the book's passage.
    return delay({ explanation_md: "", worked_example_md: null, misconception_md: hitMisconception ? (s.misconception as { md: string }).md : null, citations: s.citations, scaffold: "none" as const });
  },
  variants: (nodeId) => delay((variantsByNode[nodeId] ?? []).filter((id) => !retired.has(id)).map((id) => items[id].view)),
  item: (itemId) => {
    const it = items[itemId];
    if (!it || it.sealed || retired.has(itemId) || !ANSWERABLE.includes(it.view.role)) fail(404, "Item not found");
    return delay(flagUnknown(it.view));
  },
  answer: (itemId, body) => {
    const it = items[itemId] ?? fail(404, "Item not found");
    if (it.sealed) fail(403, "Sealed items are only served by sealed tests.");
    if (!ANSWERABLE.includes(it.view.role)) fail(404, "Item not found");
    if (body.session_id !== undefined && !sessions.has(body.session_id)) fail(404, "Session not found");
    const context: AnswerContext = body.context ?? "practice";
    const source = sourceFor(it.view.role, context);
    // A micro answer states no confidence: whatever is sent is ignored, and it stays out of
    // the calibration ledger.
    const confidence = context === "micro" ? undefined : (body.confidence ?? 2);
    const attempt_id = nextId++;
    if (it.view.kind === "free") {
      // The real call waits for a grading model; this one waits for a timer.
      // "I have no idea" is graded as nothing met, without calling the grader.
      const down = !body.unknown && !!it.graderDown && !graderWasDown.has(itemId);
      if (down) graderWasDown.add(itemId);
      const g = gradeFree(it.rubric ?? { points: [] }, body.unknown ? "" : (body.text ?? ""), down);
      freeAttempts.set(attempt_id, { nodeId: it.view.node_id, source, score: g.score, modelScore: g.score, pending: g.pending, sessionId: body.session_id ?? null });
      const correct = g.score === null ? null : g.score >= PASS_SCORE;
      if (correct !== null) {
        recentAnswers.push(correct);
        logGraded(body.session_id, it.view.node_id, correct, attempt_id, true);
      }
      const res: AnswerResult = {
        attempt_id,
        correct,
        value: null,
        exact: null,
        correct_index: null,
        solution_md: it.solution_md,
        citations: it.citations,
        learner: g.pending ? null : recordLearner(it.view.node_id, source, g.score, { confidence }),
        score: g.score,
        points: g.points,
        wrong_claims: g.wrong_claims,
        feedback_md: g.feedback_md,
        pending: g.pending,
      };
      return delay(res, 1600);
    }
    if (!body.unknown && it.view.kind === "choice" && body.choice_index === undefined) fail(422, "Choose an option.");
    if (!body.unknown && it.view.kind === "graph" && !(it.view.graph && graphMarked(it.view.graph, body.graph))) fail(422, "Mark your answer on the graph.");
    const g = body.unknown ? { correct: false, value: null, exact: it.exact ? it.exact({}) : null } : grade(it, body);
    recentAnswers.push(g.correct);
    logGraded(body.session_id, it.view.node_id, g.correct, attempt_id, source !== "practice");
    const res: AnswerResult = {
      attempt_id,
      correct: g.correct,
      value: g.value,
      exact: g.exact,
      correct_index: it.correctIndex ?? null,
      ...(it.view.kind === "graph" ? { graph: it.graphKey ?? null } : {}),
      solution_md: it.solution_md,
      citations: it.citations,
      learner: recordLearner(it.view.node_id, source, g.correct, { confidence: body.unknown && confidence !== undefined ? 1 : confidence }),
      note_md: body.unknown ? null : noteFor(it, g.correct, g.value, body.choice_index),
    };
    return delay(res);
  },
  spotCheck: (attemptId, body) => {
    const att = freeAttempts.get(attemptId) ?? fail(400, "Only model-graded answers can be spot-checked.");
    let score = att.score;
    if (!body.agree || att.pending) {
      if (body.score === undefined) fail(422, "Give your own score when you disagree with the grade.");
      score = Math.min(1, Math.max(0, body.score as number));
    }
    att.check = { agree: body.agree && !att.pending, own: score as number };
    let learner: (LearnerView & { node_id: number }) | null = null;
    if (score !== att.score || att.pending) {
      // A changed outcome is replayed through the learner model. Self-explanations and mission
      // boundary answers (no node) are never evidence for it.
      if (att.nodeId !== null) {
        recordLearner(att.nodeId, att.source, score);
        logGraded(att.sessionId, att.nodeId, (score as number) >= PASS_SCORE, attemptId, true);
        const st = learners.get(att.nodeId);
        if (st) learner = { node_id: att.nodeId, ...viewOfLearner(st) };
      }
      att.score = score;
      att.pending = false;
    }
    return delay({ ok: true as const, score: score as number, learner });
  },
  completeConcept: (nodeId, body) => {
    if (!sessions.has(body.session_id)) fail(404, "Session not found");
    const c = Object.values(concepts).flat().find((x) => x.node_id === nodeId);
    if (c) {
      c.studied_at = iso();
      c.study_seconds += body.seconds;
    }
    chapters[0].study.total_seconds += body.seconds;
    return delay({ ok: true as const });
  },
  endSession: () => delay({ ok: true as const }),
  reportItem: (itemId) => {
    retired.add(itemId);
    return delay({ ok: true as const });
  },

  timer: (chapterId, action) => {
    const { chapter } = findChapter(chapterId);
    if (action === "start" && !chapter.study.running_since) chapter.study.running_since = iso();
    if (action === "stop" && chapter.study.running_since) {
      chapter.study.total_seconds += Math.round((Date.now() - new Date(chapter.study.running_since).getTime()) / 1000);
      chapter.study.running_since = null;
    }
    return delay({ total_seconds: chapter.study.total_seconds, running_since: chapter.study.running_since });
  },
  studyComplete: (chapterId) => {
    const { chapter } = findChapter(chapterId);
    if (chapter.study.running_since) {
      chapter.study.total_seconds += Math.round((Date.now() - new Date(chapter.study.running_since).getTime()) / 1000);
      chapter.study.running_since = null;
    }
    chapter.study.completed_at = iso();
    for (const t of sealedTests) if (t.chapter_id === chapterId && !t.available_at) t.available_at = iso((t.delay_days ?? 7) * DAY);
    return delay(chapter);
  },

  sealedTests: () => delay(sealedTests.map(testStatus)),
  startTest: (id, body) => {
    const t = sealedTests.find((x) => x.id === id) ?? fail(404, "Test not found");
    testStatus(t);
    if (t.status === "taken") fail(409, "This sealed test has already been taken.");
    if (t.status === "locked" && !body.force) fail(403, "This sealed test is still locked.");
    return delay({ session_id: nextId++, items: t.items.map((i) => items[i].view) });
  },
  submitTest: (id, body) => {
    const t = sealedTests.find((x) => x.id === id) ?? fail(404, "Test not found");
    const per_item = t.items.map((itemId) => {
      const a = body.answers.find((x) => x.item_id === itemId);
      let correct = false;
      try {
        correct = !!a && grade(items[itemId], a).correct;
      } catch {
        correct = false; // unparseable answers count as wrong on a test
      }
      return { item_id: itemId, correct };
    });
    const n_correct = per_item.filter((p) => p.correct).length;
    t.status = "taken";
    t.score = n_correct / t.items.length;
    t.n_correct = n_correct;
    t.taken_at = iso();
    return delay({ score: t.score, n_correct, n_items: t.items.length, per_item });
  },
  experiments: () => {
    const unit = (c: ChapterSummary, nConcepts: number, want: number | null) => {
      const tests = sealedTests.filter((t) => t.chapter_id === c.id).map((t) => ({ label: t.label, score: t.score, taken_at: t.taken_at }));
      const score = tests.find((t) => t.score !== null)?.score ?? null;
      return {
        chapter_id: c.id,
        title: c.title,
        book_title: "Odds & Ends",
        condition: c.condition as "crucible" | "baseline",
        study_seconds: c.study.total_seconds,
        n_concepts: nConcepts,
        minutes_per_concept: nConcepts ? c.study.total_seconds / 60 / nConcepts : null,
        tests,
        efficiency: score !== null && c.study.total_seconds > 0 ? score / (c.study.total_seconds / 3600) : null,
        want_to_return_avg: want,
      };
    };
    const units = [unit(chapters[0], 3, 4.0), unit(chapters[1], 0, null)];
    const [a, b] = [units[0].efficiency, units[1].efficiency];
    const rep: ExperimentReport = {
      units,
      summary: {
        crucible_efficiency: a,
        baseline_efficiency: b,
        speedup: a !== null && b !== null && b > 0 ? a / b : null,
        note: a !== null && b !== null ? "One chapter per arm: this is a single comparison, not an estimate. Add matched pairs before reading anything into the ratio." : "Waiting for a sealed test in both arms before a speed-up can be computed.",
      },
    };
    return delay(rep);
  },

  auditNext: () => {
    const next = auditSample.find((id) => !(id in audits) && !retired.has(id));
    return delay({ item: next !== undefined ? auditItem(next) : null, stats: auditStats() });
  },
  auditSubmit: (itemId, body) => {
    audits[itemId] = { verdict: body.verdict, category: body.category };
    if (body.verdict === "wrong") retired.add(itemId);
    return delay(auditStats());
  },
  auditStats: () => delay(auditStats()),

  graph: (bookId) => delay(graphView(bookId), 200),
  node: (id) => delay(nodeDetail(id)),
  patchNode: (id, body) => {
    const node = graphOfNode(id).nodes.find((n) => n.id === id) as GraphNode;
    Object.assign(node, body);
    return delay(node);
  },
  deleteNode: (id) => {
    const g = graphOfNode(id);
    g.nodes = g.nodes.filter((n) => n.id !== id);
    g.edges = g.edges.filter((e) => e.src !== id && e.dst !== id);
    return delay({ ok: true as const });
  },
  mergeNode: (id, intoId) => {
    const g = graphOfNode(id);
    const into = g.nodes.find((n) => n.id === intoId) ?? fail(404, "Target concept not found");
    for (const e of g.edges) {
      if (e.src === id) e.src = intoId;
      if (e.dst === id) e.dst = intoId;
    }
    g.edges = g.edges.filter((e) => e.src !== e.dst);
    g.nodes = g.nodes.filter((n) => n.id !== id);
    return delay(into);
  },
  addEdge: (bookId, body) => {
    const g = graphs[bookId] ?? fail(404, "Book not found");
    if (body.src === body.dst) fail(422, "A concept cannot link to itself.");
    if (body.type === "prerequisite" && wouldCycle(g, body.src, body.dst)) fail(409, "That prerequisite link would create a cycle.");
    const e: GraphEdge = { id: nextEdgeId++, src: body.src, dst: body.dst, type: body.type, confidence: 1, origin: "user", rationale: null };
    g.edges.push(e);
    return delay(e);
  },
  patchEdge: (id, body) => {
    const g = graphOfEdge(id);
    const e = g.edges.find((x) => x.id === id) as GraphEdge;
    if (body.type) e.type = body.type;
    if (body.reverse) [e.src, e.dst] = [e.dst, e.src];
    e.origin = "user";
    return delay(e);
  },
  deleteEdge: (id) => {
    const g = graphOfEdge(id);
    g.edges = g.edges.filter((e) => e.id !== id);
    return delay({ ok: true as const });
  },
  reviewNext: (bookId) => {
    const g = graphs[bookId] ?? fail(404, "Book not found");
    const nextId_ = g.sample.find((id) => !(id in g.reviews) && g.edges.some((e) => e.id === id));
    const edge = nextId_ !== undefined ? (g.edges.find((e) => e.id === nextId_) as GraphEdge) : null;
    return delay({ edge, src: edge ? nodeDetail(edge.src) : null, dst: edge ? nodeDetail(edge.dst) : null, stats: reviewStats(bookId) });
  },
  reviewEdge: (edgeId, body) => {
    const bookId = Number(Object.keys(graphs).find((k) => graphs[Number(k)].sample.includes(edgeId)) ?? fail(404, "Edge not found"));
    const g = graphs[bookId];
    g.reviews[edgeId] = body.verdict;
    const e = g.edges.find((x) => x.id === edgeId);
    if (e && body.verdict === "wrong") g.edges = g.edges.filter((x) => x.id !== edgeId);
    if (e && body.verdict === "wrong_direction") [e.src, e.dst] = [e.dst, e.src];
    return delay(reviewStats(bookId));
  },
  reviewStats: (bookId) => delay(reviewStats(bookId)),

  startDiagnostic: (bookId, body) => {
    const book = deriveBook(books.find((b) => b.id === bookId) ?? fail(404, "Book not found"));
    const st = placementOf(book);
    let scope: number[] | null = null;
    if (body.chapter_ids?.length) {
      scope = [];
      for (const id of body.chapter_ids) {
        const c = book.chapters.find((x) => x.id === id) ?? fail(400, `Chapter ${id} is not in this book.`);
        const name = c.number !== null ? `Chapter ${c.number}` : `“${c.title}”`;
        const why = excludedReason(c);
        if (why === "experiment") fail(409, `${name} is part of your experiment, so it is never in the placement quiz.`);
        if (why === "textbook_only") fail(409, `${name} is studied from the textbook only, so it is never in the placement quiz.`);
        if (why === "matter") fail(409, `${name} is not a chapter to study, so it has no placement questions.`);
        scope.push(id);
      }
      if (!scope.some((id) => st.questions.has(id))) fail(409, "These chapters have no placement questions yet. They are written when a chapter is prepared.");
    } else if (book.diagnostic_bank.n_items === 0) {
      fail(409, "This book has no placement questions yet. They are written when a chapter is prepared.");
    }
    // One quiz at a time per book: starting again sets aside the one in progress.
    for (const r of diagRuns.values()) if (r.bookId === bookId && r.progress.status === "running") r.progress.status = "abandoned";
    const n = scopeNodes(book, scope).length;
    const asked = scope ? diagItems.slice(0, 2) : diagItems;
    const run: DiagRun = {
      bookId,
      asked: 0,
      startedAt: Date.now(),
      items: asked,
      progress: {
        run_id: nextId++,
        status: "running",
        n_answered: 0,
        elapsed_seconds: 0,
        time_budget_seconds: (body.time_budget_min ?? 30) * 60,
        max_items: body.max_items ?? asked.length,
        counts: { unknown: n, cleared: 0, borderline: 0, not_mastered: 0 },
        expected_remaining: asked.length,
        chapter_ids: scope,
        covered_chapter_ids: null,
        n_not_taught: null,
      },
    };
    diagRuns.set(run.progress.run_id, run);
    return delay(diagProgress(run));
  },
  latestDiagnostic: (bookId) => {
    const runs = [...diagRuns.values()].filter((r) => r.bookId === bookId && r.progress.status !== "abandoned");
    return delay(runs.length ? diagProgress(runs[runs.length - 1]) : null);
  },
  diagnosticNext: (runId) => {
    const r = diagRuns.get(runId) ?? fail(404, "Diagnostic run not found");
    if (r.progress.status === "abandoned") fail(409, "This placement quiz was set aside when a new one was started.");
    const done = r.asked >= r.items.length || r.progress.status === "finished";
    return delay({ done, item: done ? null : items[r.items[r.asked]].view, progress: diagProgress(r) }, 400);
  },
  diagnosticAnswer: (runId, body) => {
    const r = diagRuns.get(runId) ?? fail(404, "Diagnostic run not found");
    if (r.progress.status !== "running") fail(409, r.progress.status === "abandoned" ? "This placement quiz was set aside when a new one was started." : "This placement quiz is already finished.");
    const it = items[body.item_id] ?? fail(404, "Item not found");
    // As on the server, the diagnostic grades leniently: an answer that cannot be read (or a
    // "probability" outside 0..1) counts as wrong; it is not refused.
    let correct = false;
    if (!body.dont_know) {
      try {
        correct = grade(it, body).correct;
      } catch {
        correct = false;
      }
    }
    r.asked++;
    r.progress.n_answered++;
    r.progress.expected_remaining = Math.max(0, r.items.length - r.asked);
    // Evidence spreads over the run's concepts: a right answer clears the node and what it rests on.
    const book = books.find((b) => b.id === r.bookId) as Book;
    const nodes = scopeNodes(book, r.progress.chapter_ids);
    if (nodes.length) {
      const step = Math.max(1, Math.floor(nodes.length / Math.max(1, r.items.length)));
      const idx = Math.min(nodes.length - 1, r.asked * step);
      const lo = Math.max(0, idx - step);
      for (let i = lo; i <= idx; i++) {
        const n = nodes[i];
        n.state = correct ? (i === lo && step > 1 ? "borderline" : "cleared") : i === idx ? "not_mastered" : "borderline";
        n.p_mastery = n.state === "cleared" ? 0.94 : n.state === "borderline" ? 0.5 : 0.1;
      }
    }
    r.progress.counts = countStates(nodes);
    return delay({ progress: diagProgress(r) });
  },
  diagnosticFinish: (runId) => {
    const r = diagRuns.get(runId) ?? fail(404, "Diagnostic run not found");
    if (r.progress.status === "abandoned") fail(409, "This placement quiz was set aside when a new one was started.");
    diagProgress(r);
    if (r.progress.status !== "finished") {
      const book = books.find((b) => b.id === r.bookId) as Book;
      const st = placementOf(book);
      const inScope = r.progress.chapter_ids ?? book.chapters.filter((c) => !excludedReason(c)).map((c) => c.id);
      const covered = inScope.filter((id) => st.questions.has(id));
      covered.forEach((id) => st.covered.add(id));
      st.taken = true;
      const nodes = scopeNodes(book, r.progress.chapter_ids);
      r.progress.status = "finished";
      r.progress.covered_chapter_ids = covered;
      r.progress.counts = countStates(nodes);
      // Placed as known (0.90 or more): not taught. Below that, a two-question check or a lesson.
      r.progress.n_not_taught = nodes.filter((n) => (n.p_mastery ?? 0) >= 0.9).length;
    }
    let check = sealedTests.find((t) => t.kind === "diagnostic_check" && t.book_id === r.bookId);
    if (!check && r.progress.counts.cleared > 0) {
      check = { id: 50 + sealedTests.length, kind: "diagnostic_check", book_id: r.bookId, book_title: books.find((b) => b.id === r.bookId)?.title ?? "", chapter_id: null, chapter_title: null, condition: null, label: "diagnostic check", n_items: 2, available_at: iso(-1000), status: "available", score: null, n_correct: null, taken_at: null, items: [2201, 2202] };
      sealedTests.push(check);
    }
    return delay({ progress: r.progress, check_test_id: check ? check.id : null });
  },
} satisfies Partial<Api>;
