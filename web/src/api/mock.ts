// In-memory stand-in for the Crucible server (VITE_MOCK=1). It implements the same Api
// interface as the HTTP client and enforces the same rules (no answer before an attempt,
// sealed items never show solutions) so every screen can be exercised without a backend.

import {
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
  Graph,
  GraphEdge,
  GraphNode,
  ItemView,
  Job,
  MasteryState,
  NodeDetail,
  ReviewStats,
  ScenarioView,
  SealedTestSummary,
} from "./types";

const delay = <T>(v: T, ms = 110): Promise<T> => new Promise((r) => setTimeout(() => r(structuredClone(v)), ms));
const fail = (status: number, detail: string): never => {
  throw new ApiError(status, detail);
};
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const DAY = 86_400_000;

// ---------- answer parsing (the server does this for real) ----------

function parseAnswer(text: string): number {
  const t = text.trim();
  if (!t) fail(422, "Enter an answer.");
  let expr = t.replace(/,/g, "").replace(/(\d+(?:\.\d+)?)\s*%/g, "($1/100)").replace(/\^/g, "**");
  if (!/^[0-9+\-*/().\s e]+$/i.test(expr)) fail(422, `Could not read “${t}” as a number. Try a decimal, a fraction like 3/10, or a percentage.`);
  let v = NaN;
  try {
    v = Number(new Function(`"use strict"; return (${expr});`)());
  } catch {
    expr = "";
  }
  if (!isFinite(v)) fail(422, `Could not read “${t}” as a number. Try a decimal, a fraction like 3/10, or a percentage.`);
  return v;
}

function wilson(k: number, n: number): [number, number] | [null, null] {
  if (n === 0) return [null, null];
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - w) / d), Math.min(1, (c + w) / d)];
}

// ---------- fixtures: items ----------

const cite = (chunk_id: number, page: number, section: string, quote: string): Citation => ({ chunk_id, page, section, quote });

interface MockItem {
  view: ItemView;
  exact?: (p: Record<string, number>) => number;
  correctIndex?: number;
  solution_md: string;
  citations: Citation[];
  sealed: boolean;
}

interface MockScenario extends MockItem {
  scenario: ScenarioView;
  explanation_md: string;
  worked_example_md: string | null;
  misconception?: { value: (p: Record<string, number>) => number; md: string };
  exact_py: string;
}

const scenarios: Record<number, MockScenario> = {};
const items: Record<number, MockItem> = {};

function addScenario(nodeId: number, s: Omit<MockScenario, "view" | "sealed">) {
  const full: MockScenario = { ...s, view: s.scenario, sealed: false };
  scenarios[nodeId] = full;
  items[s.scenario.item_id] = full;
}
function addItem(it: MockItem) {
  items[it.view.item_id] = it;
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

// practice variants
const variantsByNode: Record<number, number[]> = { 101: [1101, 1102], 102: [1201, 1202], 103: [1301], 105: [1501] };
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

// sealed + diagnostic items (never shown with solutions)
const sealedItem = (id: number, nodeId: number | null, role: ItemView["role"], setup: string, question: string, exact: number, prob = true): void =>
  addItem({
    view: { item_id: id, node_id: nodeId, role, kind: "numeric", title: null, setup_md: setup, question_md: question, answer: { kind: prob ? "probability" : "number", unit: null, hint: null }, options_md: null },
    exact: () => exact,
    solution_md: "",
    citations: [],
    sealed: true,
  });
sealedItem(2001, 101, "sealed_test", "A bag holds 3 red and 2 blue marbles. You draw two without replacement.", "What is the probability that both are red?", 0.3);
sealedItem(2002, 102, "sealed_test", "You flip a fair coin three times and are told there was at least one head.", "What is the probability of exactly two heads?", 3 / 7);
sealedItem(2003, 103, "sealed_test", "A machine fails on any given day with probability 0.05, independently.", "What is the expected number of days up to and including the first failure?", 20, false);
sealedItem(2004, 101, "sealed_test", "Two fair dice are rolled.", "What is the probability that the product of the numbers is odd?", 0.25);
sealedItem(2101, null, "sealed_test", "A fair die is rolled twice.", "What is the probability that the second roll is strictly larger than the first?", 15 / 36);
sealedItem(2102, null, "sealed_test", "Events $A$ and $B$ are independent with $\\Pr(A)=0.4$ and $\\Pr(B)=0.5$.", "What is $\\Pr(A \\lor B)$?", 0.7);
sealedItem(2201, null, "sealed_check", "A fair coin is flipped 4 times.", "What is the probability of at least one tail?", 15 / 16);
sealedItem(2202, null, "sealed_check", "$\\Pr(A) = 0.3$ and $\\Pr(B \\mid A) = 0.5$.", "What is $\\Pr(A \\,\\&\\, B)$?", 0.15);

const diagItems: number[] = [3001, 3002, 3003, 3004, 3005, 3006];
sealedItem(3001, 5, "diagnostic", "A card is drawn from a standard 52-card deck.", "What is the probability that it is a heart or a king?", 16 / 52);
addItem({
  view: { item_id: 3002, node_id: 9, role: "diagnostic", kind: "choice", title: null, setup_md: "Events $A$ and $B$ satisfy $\\Pr(A \\mid B) = \\Pr(A)$.", question_md: "Which statement must be true?", answer: null, options_md: ["$A$ and $B$ are mutually exclusive.", "$\\Pr(B \\mid A) = \\Pr(B)$.", "$\\Pr(A) = \\Pr(B)$.", "$\\Pr(A \\,\\&\\, B) = 0$."] },
  correctIndex: 1,
  solution_md: "",
  citations: [],
  sealed: true,
});
sealedItem(3003, 14, "diagnostic", "A fair coin is flipped until the first head.", "What is the expected number of flips?", 2, false);
sealedItem(3004, 20, "diagnostic", "A lottery ticket costs \\$2 and pays \\$100 with probability 0.01, otherwise nothing.", "What is the expected net gain from buying one ticket, in dollars?", -1, false);
sealedItem(3005, 27, "diagnostic", "1% of a population has a disease. A test has a 95% true-positive rate and a 5% false-positive rate.", "What is the probability that a person who tests positive has the disease?", (0.95 * 0.01) / (0.95 * 0.01 + 0.05 * 0.99));
sealedItem(3006, 33, "diagnostic", "$X$ takes the values 0 and 10 with probability $\\tfrac12$ each.", "What is the variance of $X$?", 25, false);

// ---------- fixtures: books, chapters ----------

const chapterTitles = [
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

const chapters: ChapterSummary[] = chapterTitles.map((t, i) => mkChapter(i + 1, i + 1, t, 9 + i * 10));
chapters[0].condition = "crucible";
chapters[0].stage0 = { status: "ready", n_concepts: 3, n_items: 12, n_rejected: 1 };
chapters[0].study = { total_seconds: 1260, completed_at: null, running_since: null };
chapters[1].condition = "baseline";
chapters[1].stage0 = { status: "ready", n_concepts: 0, n_items: 6, n_rejected: 0 };
chapters[1].study = { total_seconds: 3120, completed_at: iso(-6 * DAY), running_since: null };
chapters[3].stage0 = { status: "error", n_concepts: 0, n_items: 0, n_rejected: 0 };

const bigChapters: ChapterSummary[] = Array.from({ length: 20 }, (_v, i) => ({ ...mkChapter(100 + i, i + 1, `Part ${i + 1}`, 1 + i * 25), graph: { status: "ready" as const, n_nodes: 20 } }));

const books: Book[] = [
  {
    id: 1,
    title: "Odds & Ends",
    author: "Jonathan Weisberg",
    format: "pdf",
    n_pages: 237,
    created_at: iso(-9 * DAY),
    chapters,
    graph: { status: "ready", n_nodes: 0, n_edges: 0 },
    diagnostic_bank: { status: "ready", n_items: 96, n_nodes_covered: 48 },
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
    diagnostic_bank: { status: "none", n_items: 0, n_nodes_covered: 0 },
  },
];

const concepts: Record<number, ConceptSummary[]> = {
  1: [
    { node_id: 101, name: "Informative versus uninformative evidence", description: "How the way evidence is produced determines what it tells you.", kind: "concept", order: 1, ready: true, n_variants: 2, studied_at: iso(-DAY), study_seconds: 760 },
    { node_id: 102, name: "Conditioning on what you learn", description: "Restrict to the cases consistent with the evidence, then renormalise.", kind: "procedure", order: 2, ready: true, n_variants: 2, studied_at: null, study_seconds: 0 },
    { node_id: 103, name: "Expected waiting time", description: "The mean number of independent trials until the first success is 1/p.", kind: "concept", order: 3, ready: true, n_variants: 1, studied_at: null, study_seconds: 0 },
    { node_id: 104, name: "Symmetry arguments", description: "When relabelling outcomes cannot change the problem, they are equally likely.", kind: "concept", order: 4, ready: false, n_variants: 0, studied_at: null, study_seconds: 0 },
    { node_id: 105, name: "Tax incidence", description: "Who bears a tax depends on how responsive buyers and sellers are, not on who hands the money over.", kind: "concept", order: 5, ready: true, n_variants: 1, studied_at: null, study_seconds: 0 },
  ],
};

const sealedTests: (SealedTestSummary & { items: number[] })[] = [
  { id: 1, kind: "chapter", book_id: 1, book_title: "Odds & Ends", chapter_id: 1, chapter_title: chapterTitles[0], condition: "crucible", label: "+7d", n_items: 4, available_at: null, status: "locked", score: null, n_correct: null, taken_at: null, items: [2001, 2002, 2003, 2004] },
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

interface MockGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  citations: Record<number, Citation[]>;
  reviews: Record<number, string>;
  sample: number[];
}

let nextEdgeId = 5000;
function seeded(seed: number) {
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

const graphs: Record<number, MockGraph> = { 1: buildGraph(1), 2: buildGraph(2) };
const graphOfNode = (id: number) => Object.values(graphs).find((g) => g.nodes.some((n) => n.id === id)) ?? fail(404, "Node not found");
const graphOfEdge = (id: number) => Object.values(graphs).find((g) => g.edges.some((e) => e.id === id)) ?? fail(404, "Edge not found");

function graphView(bookId: number): Graph {
  const g = graphs[bookId] ?? fail(404, "No graph for this book");
  const by_type: Record<EdgeType, number> = { prerequisite: 0, part_of: 0, contrasts_with: 0, confused_with: 0 };
  for (const e of g.edges) by_type[e.type]++;
  return { nodes: g.nodes, edges: g.edges, stats: { n_nodes: g.nodes.length, n_edges: g.edges.length, by_type } };
}
function nodeDetail(id: number): NodeDetail {
  const g = graphOfNode(id);
  const node = g.nodes.find((n) => n.id === id) as GraphNode;
  return { node, citations: g.citations[id] ?? [], edges_in: g.edges.filter((e) => e.dst === id), edges_out: g.edges.filter((e) => e.src === id) };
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

// ---------- mutable session state ----------

let nextId = 9000;
const sessions = new Set<number>();
const predicted = new Map<string, { attemptId: number; value: number; exact: number }>(); // `${session}:${item}`
const attempts = new Map<number, { itemId: number; value: number }>();
const retired = new Set<number>();
const audits: Record<number, { verdict: string; category?: string }> = {};
const auditSample = [1001, 1101, 1002, 1102, 1202, 1003, 1301, 1201, 1005];
const jobs: (Job & { startedAt: number; durationMs: number; onDone?: () => void })[] = [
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
const STAGES = ["transcribe pages", "extract concepts", "generate items", "verify items", "seal tests"];

function tickJobs() {
  const now = Date.now();
  for (const j of jobs) {
    if (j.status !== "queued" && j.status !== "running") continue;
    const frac = Math.min(1, (now - j.startedAt) / j.durationMs);
    j.status = frac >= 1 ? "done" : "running";
    const total = 20;
    j.progress = { stage: frac >= 1 ? "done" : STAGES[Math.min(STAGES.length - 1, Math.floor(frac * STAGES.length))], done: Math.round(frac * total), total, detail: null };
    j.cost_usd = Number((frac * 2.1).toFixed(3));
    j.updated_at = iso();
    j.log_tail = STAGES.slice(0, Math.floor(frac * STAGES.length) + 1).map((s, i) => `[${i + 1}/${STAGES.length}] ${s}`);
    if (frac >= 1 && j.onDone) {
      j.onDone();
      j.onDone = undefined;
    }
  }
}
const publicJob = (j: (typeof jobs)[number]): Job => {
  const { startedAt: _s, durationMs: _d, onDone: _o, ...rest } = j;
  return rest;
};

const findChapter = (id: number) => {
  for (const b of books) {
    const c = b.chapters.find((x) => x.id === id);
    if (c) return { book: b, chapter: c };
  }
  return fail(404, "Chapter not found");
};

function testStatus(t: (typeof sealedTests)[number]): SealedTestSummary {
  if (t.status !== "taken") t.status = t.available_at && new Date(t.available_at).getTime() <= Date.now() ? "available" : "locked";
  const { items: _i, ...rest } = t;
  return rest;
}

function grade(item: MockItem, body: { text?: string; choice_index?: number }, params: Record<string, number> = {}): { correct: boolean; value: number | null; exact: number | null } {
  if (item.view.kind === "choice") return { correct: body.choice_index === item.correctIndex, value: null, exact: null };
  if (!body.text) return { correct: false, value: null, exact: item.exact ? item.exact(params) : null };
  const value = parseAnswer(body.text);
  const exact = (item.exact as (p: Record<string, number>) => number)(params);
  const tol = Math.max(0.01, Math.abs(exact) * 0.02);
  return { correct: Math.abs(value - exact) <= tol, value, exact };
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
    kind: it.view.kind,
    concept: concepts[1].find((c) => c.node_id === it.view.node_id)?.name ?? null,
    chapter_title: chapterTitles[0],
    title: it.view.title,
    setup_md: it.view.setup_md,
    question_md: it.view.question_md,
    answer: it.view.answer,
    options_md: it.view.options_md,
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
              sc.scenario.sim.kind === "model"
                ? { name: "model agrees", ok: true, detail: "model() equals exact() at 14 parameter settings, largest relative gap 3e-13" }
                : { name: "simulation agrees", ok: true, detail: `estimand=mean; 5 parameter settings, max |z| = 1.7 (200,000 trials each)` },
            ]
          : []),
        { name: "independent solver", ok: true, detail: it.view.kind === "choice" ? "blind solver chose the same option" : "blind solver within tolerance" },
        { name: "citations found", ok: true, detail: `${it.citations.length} quote(s) located in the cited text` },
      ],
    },
  };
}

// diagnostic
interface DiagRun {
  progress: DiagnosticProgress;
  asked: number;
  startedAt: number;
  bookId: number;
}
const diagRuns = new Map<number, DiagRun>();
let latestDiag: DiagRun | null = null;
function diagProgress(r: DiagRun): DiagnosticProgress {
  if (r.progress.status === "running") r.progress.elapsed_seconds = Math.round((Date.now() - r.startedAt) / 1000);
  return r.progress;
}

// ---------- the API ----------

export const mockApi: Api = {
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
    return delay(books);
  },
  uploadBook: (file) => {
    const id = books.length + 10;
    const title = file.name.replace(/\.(pdf|epub)$/i, "");
    const chs = [mkChapter(id * 100 + 1, 1, "Chapter one", 1), mkChapter(id * 100 + 2, 2, "Chapter two", 11)].map((c) => ({ ...c, graph: { status: "none" as const, n_nodes: 0 } }));
    const book: Book = { id, title, author: null, format: /\.epub$/i.test(file.name) ? "epub" : "pdf", n_pages: 20, created_at: iso(), chapters: chs, graph: { status: "none", n_nodes: 0, n_edges: 0 }, diagnostic_bank: { status: "none", n_items: 0, n_nodes_covered: 0 } };
    books.push(book);
    graphs[id] = { nodes: [], edges: [], citations: {}, reviews: {}, sample: [] };
    return delay({ book, job_id: null }, 500);
  },
  book: (id) => delay(books.find((b) => b.id === id) ?? fail(404, "Book not found")),
  deleteBook: (id) => {
    const i = books.findIndex((b) => b.id === id);
    if (i === -1) fail(404, "Book not found");
    books.splice(i, 1);
    return delay({ ok: true as const });
  },
  build: (bookId, body) => {
    const book = books.find((b) => b.id === bookId) ?? fail(404, "Book not found");
    const chs = body.kind === "chapter" ? book.chapters.filter((c) => body.chapter_ids?.includes(c.id)) : [];
    for (const c of chs) c.stage0 = { ...c.stage0, status: "building" };
    if (body.kind === "graph") book.graph = { ...book.graph, status: "building" };
    if (body.kind === "diagnostic_bank") book.diagnostic_bank = { ...book.diagnostic_bank, status: "building" };
    const job = {
      id: nextId++,
      kind: body.kind,
      book_id: bookId,
      chapter_ids: body.chapter_ids ?? [],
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
      onDone: () => {
        for (const c of chs) {
          c.condition = body.baseline ? "baseline" : "crucible";
          c.stage0 = { status: "ready", n_concepts: body.baseline ? 0 : 3, n_items: body.baseline ? 6 : 12, n_rejected: 0 };
        }
        if (body.kind === "graph") book.graph = { ...book.graph, status: "ready" };
        if (body.kind === "diagnostic_bank") book.diagnostic_bank = { status: "ready", n_items: 96, n_nodes_covered: 48 };
      },
    };
    jobs.unshift(job);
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
    const value = parseAnswer(body.text);
    if (s.scenario.answer?.kind === "probability" && (value < 0 || value > 1)) fail(422, "A probability must be between 0 and 1.");
    const exact = (s.exact as (p: Record<string, number>) => number)(body.params);
    const tol = Math.max(s.scenario.tolerance.abs, s.scenario.tolerance.rel * Math.abs(exact));
    const abs_error = Math.abs(value - exact);
    const verdict = abs_error <= tol ? "hit" : abs_error <= 3 * tol ? "near" : "miss";
    const attempt_id = nextId++;
    predicted.set(`${body.session_id}:${itemId}`, { attemptId: attempt_id, value, exact });
    attempts.set(attempt_id, { itemId, value });
    return delay({ attempt_id, value, exact, verdict: verdict as "hit" | "near" | "miss", abs_error, confident_miss: verdict === "miss" && body.confidence === 3 });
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
    return delay({ explanation_md: s.explanation_md, worked_example_md: s.worked_example_md, misconception_md: hitMisconception ? (s.misconception as { md: string }).md : null, citations: s.citations });
  },
  bridge: (_itemId, body) => {
    const a = attempts.get(body.attempt_id);
    if (!a) fail(404, "Attempt not found");
    return delay({ bridge_md: `You predicted **${Number((a as { value: number }).value.toPrecision(4))}**. The step worth looking at is the one where you treated the remaining possibilities as equally likely — the explanation below shows why they are not.` }, 1800);
  },
  variants: (nodeId) => delay((variantsByNode[nodeId] ?? []).filter((id) => !retired.has(id)).map((id) => items[id].view)),
  answer: (itemId, body) => {
    const it = items[itemId] ?? fail(404, "Item not found");
    if (it.sealed) fail(403, "Sealed items are only served by sealed tests.");
    const g = grade(it, body);
    const res: AnswerResult = { attempt_id: nextId++, correct: g.correct, value: g.value, exact: g.exact, correct_index: it.correctIndex ?? null, solution_md: it.solution_md, citations: it.citations };
    return delay(res);
  },
  completeConcept: (nodeId, body) => {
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
    for (const t of sealedTests) if (t.chapter_id === chapterId && !t.available_at) t.available_at = iso(7 * DAY);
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
    const n = graphs[bookId]?.nodes.length ?? 0;
    const run: DiagRun = {
      bookId,
      asked: 0,
      startedAt: Date.now(),
      progress: {
        run_id: nextId++,
        status: "running",
        n_answered: 0,
        elapsed_seconds: 0,
        time_budget_seconds: (body.time_budget_min ?? 30) * 60,
        max_items: body.max_items ?? diagItems.length,
        counts: { unknown: n, cleared: 0, borderline: 0, not_mastered: 0 },
        expected_remaining: diagItems.length,
      },
    };
    diagRuns.set(run.progress.run_id, run);
    latestDiag = run;
    return delay(diagProgress(run));
  },
  latestDiagnostic: (bookId) => delay(latestDiag && latestDiag.bookId === bookId ? diagProgress(latestDiag) : null),
  diagnosticNext: (runId) => {
    const r = diagRuns.get(runId) ?? fail(404, "Diagnostic run not found");
    const done = r.asked >= diagItems.length || r.progress.status === "finished";
    return delay({ done, item: done ? null : items[diagItems[r.asked]].view, progress: diagProgress(r) }, 400);
  },
  diagnosticAnswer: (runId, body) => {
    const r = diagRuns.get(runId) ?? fail(404, "Diagnostic run not found");
    const it = items[body.item_id] ?? fail(404, "Item not found");
    const correct = body.dont_know ? false : grade(it, body).correct;
    r.asked++;
    r.progress.n_answered++;
    r.progress.expected_remaining = Math.max(0, diagItems.length - r.asked);
    // Evidence spreads over the graph: a right answer clears the node and what it rests on.
    const g = graphs[r.bookId];
    const idx = Math.min(g.nodes.length - 1, r.asked * 7);
    const lo = Math.max(0, idx - 6);
    for (let i = lo; i <= idx; i++) {
      const n = g.nodes[i];
      n.state = correct ? (i === lo ? "borderline" : "cleared") : i === idx ? "not_mastered" : "borderline";
      n.p_mastery = n.state === "cleared" ? 0.94 : n.state === "borderline" ? 0.5 : 0.1;
    }
    const counts: Record<MasteryState, number> = { unknown: 0, cleared: 0, borderline: 0, not_mastered: 0 };
    for (const n of g.nodes) counts[n.state]++;
    r.progress.counts = counts;
    return delay({ progress: diagProgress(r) });
  },
  diagnosticFinish: (runId) => {
    const r = diagRuns.get(runId) ?? fail(404, "Diagnostic run not found");
    diagProgress(r);
    r.progress.status = "finished";
    let check = sealedTests.find((t) => t.kind === "diagnostic_check" && t.book_id === r.bookId);
    if (!check && r.progress.counts.cleared > 0) {
      check = { id: 50 + sealedTests.length, kind: "diagnostic_check", book_id: r.bookId, book_title: "Odds & Ends", chapter_id: null, chapter_title: null, condition: null, label: "diagnostic check", n_items: 2, available_at: iso(-1000), status: "available", score: null, n_correct: null, taken_at: null, items: [2201, 2202] };
      sealedTests.push(check);
    }
    return delay({ progress: r.progress, check_test_id: check ? check.id : null });
  },
};
