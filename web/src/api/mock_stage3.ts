// Mock of Stage 3: the Flawed Apprentice, transfer missions, the profile with its import of
// Claude's memory, and the in-app A/B report. Same rules as the server: nothing about an episode's
// planted errors before the exchange is over, a mission's pair type only once both situations
// are answered, the boundary question only after both.

import {
  AbOutcome,
  AbReport,
  AnswerSpec,
  Api,
  ApprenticeEpisode,
  ApprenticeReveal,
  ApprenticeTurn,
  ApprenticeVerdict,
  BoundaryResult,
  MemoryFile,
  Mission,
  MissionCaseResult,
  Profile,
  ProfileClaim,
  ProfileImport,
  ProfilePrior,
} from "./types";
import { DAY, MockRubric, PASS_SCORE, delay, fail, freeAttempts, gradeFree, iso, logGraded, newId, parseAnswer, recordLearner, sessions, startJob, wilson } from "./mock";
import { isCorrect } from "../lib/grading";

// ================================================================ Flawed Apprentice

interface MockBug {
  id: number;
  step: number;
  misconception_md: string;
  why_wrong_md: string;
  counterexample_md: string;
  defence_md: string;
  concede_md: string;
  /** What a sound argument against this step has to mention (the real referee is a model). */
  sound: RegExp;
}

interface MockEpisode {
  id: number;
  node_id: number;
  title: string;
  setup_md: string;
  question_md: string;
  answer: AnswerSpec;
  persona: string;
  steps: string[];
  claimed: number;
  exact: number;
  clean: boolean;
  bugs: MockBug[];
  correct_solution_md: string;
  defend_md: string;
  turns: (ApprenticeTurn & { convinced: number[] })[];
  used: boolean;
}

const MAX_TURNS = 3;
const TERMINAL: ApprenticeVerdict[] = ["convinced_all", "agreed_clean", "missed"];
/** An argument containing this phrase finds the referee unreachable (503), to try that path by hand. */
const REFEREE_DOWN_PHRASE = /referee offline/i;

export const episodes: Record<number, MockEpisode> = {
  // Two planted errors of understanding.
  7001: {
    id: 7001,
    node_id: 21,
    title: "Two positive tests",
    setup_md:
      "A test for a condition is positive for 90% of the people who have it and for 10% of the people who do not. 5% of people have the condition.\n\nSomeone takes the test twice. The two runs are independent given whether the person has the condition. Both come back positive.",
    question_md: "What is the probability that this person has the condition?",
    answer: { kind: "probability", unit: null, hint: null },
    persona: "A quick, confident classmate who trusts the headline number.",
    steps: [
      "The test is right 90% of the time. So after the first positive, the chance that they have the condition is 90%.",
      "The second positive is the same test giving the same answer. It tells me nothing I did not already know, so the chance stays where it was.",
      "So the probability that they have the condition is $0.9$.",
    ],
    claimed: 0.9,
    exact: 0.81,
    clean: false,
    bugs: [
      {
        id: 1,
        step: 1,
        misconception_md: "Reads $\\Pr(\\text{positive} \\mid \\text{condition}) = 0.9$ as $\\Pr(\\text{condition} \\mid \\text{positive})$, and ignores that only 5% of people have the condition.",
        why_wrong_md:
          "Most people do not have the condition, and 10% of them test positive too. Of 1000 people, 45 of the 50 with the condition test positive, and so do 95 of the 950 without it. After one positive the chance is $45/140 \\approx 0.32$, not $0.9$.",
        counterexample_md: "Make the condition rarer. If one person in a million had it, almost every positive would come from someone healthy, and this rule would still say 90%.",
        defence_md: "But the test is right 90% of the time. A positive from a test that good should be believed nine times in ten.",
        concede_md:
          "Oh. I read the 90% the wrong way round. It is the chance of a positive if they have the condition, and I used it as the chance of the condition given a positive. With only 5% having it, most positives come from people without it. I take that step back.",
        sound: /base|prior|5\s?%|0\.05|rare|most (people|positives)|healthy|false positive|without (it|the condition)|(do not|don't) have|\bgiven\b|other way|revers|invert|backwards|wrong way/i,
      },
      {
        id: 2,
        step: 2,
        misconception_md: "Treats a second, independent positive as a repeat of the first, so it carries no new evidence.",
        why_wrong_md:
          "The two runs are independent given the person's true state. Someone without the condition tests positive twice with probability $0.1 \\times 0.1 = 0.01$; someone with it, with probability $0.81$. The second positive multiplies the odds by 9 again.",
        counterexample_md: "Imagine ten independent positives in a row. If a repeat added nothing, ten positives would mean no more than one.",
        defence_md: "It is the same test on the same person. Why would asking it again tell me anything new?",
        concede_md: "Right, the runs are independent. A second positive is fresh evidence, so it has to move the number again. I withdraw that step.",
        sound: /independen|multipl|\bodds\b|new (evidence|information)|more (evidence|likely)|updat|0\.01|less likely|by chance|both (runs|tests|positives)/i,
      },
    ],
    correct_solution_md:
      "Work with 10 000 people. 500 have the condition, and $500 \\times 0.9 \\times 0.9 = 405$ of them test positive twice. 9 500 do not, and $9500 \\times 0.1 \\times 0.1 = 95$ of them test positive twice.\n\nThe chance that this person has the condition is\n\n$$\\frac{405}{405 + 95} = 0.81.$$",
    defend_md: "I don't think that step is the problem. It only reports what the steps before it gave me. If something is wrong, it is earlier.",
    turns: [],
    used: false,
  },
  // A clean solution: about a quarter of real episodes have nothing wrong with them.
  7002: {
    id: 7002,
    node_id: 43,
    title: "The first miss",
    setup_md: "A basketball player makes each free throw with probability 0.75, independently of the others. She keeps shooting until she misses.",
    question_md: "On average, how many throws does she take, counting the miss?",
    answer: { kind: "number", unit: "throws", hint: null },
    persona: "A careful classmate who writes every step out.",
    steps: [
      "A miss has probability $1 - 0.75 = 0.25$ on each throw, and the throws are independent.",
      "The number of throws up to and including the first miss is a waiting time for an event of probability $0.25$.",
      "The expected waiting time is $1/p$, so the answer is $1/0.25 = 4$ throws.",
    ],
    claimed: 4,
    exact: 4,
    clean: true,
    bugs: [],
    correct_solution_md: "The apprentice's solution is the correct one: a miss has probability $p = 0.25$ per throw, and the expected number of independent trials up to the first such event is $1/p = 4$.",
    defend_md: "I don't think that step is the problem. A miss is the event I am waiting for, it has probability 0.25 on every throw, and the throws do not affect each other. I have checked it again and it holds.",
    turns: [],
    used: false,
  },
};

function episodeState(ep: MockEpisode) {
  const convinced = new Set(ep.turns.flatMap((t) => t.convinced));
  const last = ep.turns.length ? ep.turns[ep.turns.length - 1].verdict : null;
  const done = (last !== null && TERMINAL.includes(last)) || ep.turns.length >= MAX_TURNS;
  const falseAlarms = ep.turns.filter((t) => t.verdict === "false_alarm").length;
  const score = ep.clean ? (last === "agreed_clean" ? 1 : 0) * (falseAlarms ? 0.5 : 1) : ep.bugs.length ? convinced.size / ep.bugs.length : 0;
  return { convinced, done, turnsLeft: done ? 0 : MAX_TURNS - ep.turns.length, score };
}

const reveal = (ep: MockEpisode): ApprenticeReveal => ({
  clean: ep.clean,
  bugs: ep.bugs.map((b) => ({ step: b.step, misconception_md: b.misconception_md, why_wrong_md: b.why_wrong_md, counterexample_md: b.counterexample_md })),
  correct_solution_md: ep.correct_solution_md,
  exact: ep.exact,
  claimed: ep.claimed,
});

const turnView = (t: MockEpisode["turns"][number]): ApprenticeTurn => ({ turn: t.turn, flagged_steps: t.flagged_steps, no_bug: t.no_bug, argument: t.argument, verdict: t.verdict, reply_md: t.reply_md });

function episodeView(ep: MockEpisode): ApprenticeEpisode {
  const st = episodeState(ep);
  return {
    id: ep.id,
    node_id: ep.node_id,
    title: ep.title,
    setup_md: ep.setup_md,
    question_md: ep.question_md,
    answer: ep.answer,
    persona: ep.persona,
    steps: ep.steps.map((text_md, i) => ({ n: i + 1, text_md })),
    claimed: ep.claimed,
    max_turns: MAX_TURNS,
    turns_left: st.turnsLeft,
    turns: ep.turns.map(turnView),
    convinced_steps: ep.bugs.filter((b) => st.convinced.has(b.id)).map((b) => b.step).sort((a, b) => a - b),
    done: st.done,
    score: st.done ? st.score : null,
    reveal: st.done ? reveal(ep) : null,
  };
}

// ================================================================ transfer missions

interface MockCase {
  item_id: number;
  text_md: string;
  question_md: string;
  answer: AnswerSpec;
  exact: number;
  correct_tool: number; // index into the authored tools
  solution_md: string;
  attempt: { chosen: number; value: number; numeric_ok: boolean } | null;
}

interface MockMission {
  id: number;
  node_id: number;
  theme: string;
  tools: string[]; // authored order; the last is "None of these"
  order: number[]; // display position -> authored index
  cases: MockCase[];
  boundary: { question_md: string; rubric: MockRubric; model_answer_md: string; result: BoundaryResult | null };
  pair_type: "same_surface" | "same_structure";
  used: boolean;
}

export const missions: Record<number, MockMission> = {
  8001: {
    id: 8001,
    node_id: 17,
    theme: "Shipping an Android app",
    tools: ["Multiply the probabilities (independent events)", "Add the probabilities (mutually exclusive events)", "Expected value (probability-weighted average)", "None of these"],
    order: [1, 2, 0, 3],
    cases: [
      {
        item_id: 8101,
        text_md:
          "Every build of your Android app goes through two checks before release. The automated test suite misses a given crash bug with probability 0.2. The manual QA pass, done by a different team with its own test plan, misses it with probability 0.3, whatever the suite did.\n\nA crash bug has slipped into this week's build.",
        question_md: "What is the probability that it gets past both checks and reaches users?",
        answer: { kind: "probability", unit: null, hint: null },
        exact: 0.06,
        correct_tool: 0,
        solution_md: "The two checks miss independently, so the chance that both miss is the product: $0.2 \\times 0.3 = 0.06$.",
        attempt: null,
      },
      {
        item_id: 8102,
        text_md:
          "Every crash report from your Android app is filed under exactly one cause. Last month 20% of the reports were null-pointer crashes and 30% were out-of-memory crashes.\n\nYou open one of last month's reports at random.",
        question_md: "What is the probability that it is a null-pointer crash or an out-of-memory crash?",
        answer: { kind: "probability", unit: null, hint: null },
        exact: 0.5,
        correct_tool: 1,
        solution_md:
          "A report has exactly one cause, so the two kinds cannot overlap and their probabilities add: $0.2 + 0.3 = 0.5$. Multiplying would answer a different question (one report with both causes, which cannot happen here).",
        attempt: null,
      },
    ],
    boundary: {
      question_md: "In the first situation you multiplied the two miss probabilities. Describe a release process in which multiplying them would NOT give the right answer, and say what you would need instead.",
      rubric: {
        points: [
          { point_md: "Says that multiplying needs the two checks to miss independently of each other", keys: /independen|depend|correlat|related|overlap|same (scenarios|cases|tests|plan|blind)|share/i },
          { point_md: "Gives a concrete way the checks could be linked, or names the replacement: $\\Pr(\\text{suite misses}) \\times \\Pr(\\text{QA misses} \\mid \\text{suite missed})$", keys: /conditional|\bgiven\b|blind spot|same (scenarios|cases|tests|plan)|overlap|re-?run|share|more likely|only (checks|tests|re)/i },
        ],
        wrong: [{ re: /always (multiply|works|right|valid)/i, claim: "Multiplying is not always valid: it needs independence." }],
      },
      model_answer_md:
        "Multiplying is only right when the checks miss independently. If QA simply re-runs the scenarios the automated suite already covers, a bug that slips past the suite is much more likely to slip past QA as well. Then you need the conditional probability: $\\Pr(\\text{suite misses}) \\times \\Pr(\\text{QA misses} \\mid \\text{suite missed})$, which is larger than $0.2 \\times 0.3$.",
      result: null,
    },
    pair_type: "same_surface",
    used: false,
  },
};

function caseResult(m: MockMission, c: MockCase): MissionCaseResult | null {
  if (!c.attempt) return null;
  return {
    tool_correct: c.attempt.chosen === c.correct_tool,
    correct_tool_index: m.order.indexOf(c.correct_tool),
    chosen_tool_index: m.order.indexOf(c.attempt.chosen),
    correct: c.attempt.numeric_ok,
    value: c.attempt.value,
    exact: c.exact,
    solution_md: c.solution_md,
  };
}

function missionView(m: MockMission): Mission {
  const cases = m.cases.map((c) => ({ item_id: c.item_id, text_md: c.text_md, question_md: c.question_md, answer: c.answer, result: caseResult(m, c) }));
  const answered = cases.every((c) => c.result !== null);
  return {
    id: m.id,
    theme: m.theme,
    tools: m.order.map((i) => m.tools[i]),
    cases,
    boundary: { question_md: m.boundary.question_md, result: m.boundary.result },
    // Which kind of pair it was would give the game away, so it is only told at the end.
    pair_type: answered ? m.pair_type : null,
    node_id: answered ? m.node_id : null,
    done: answered && m.boundary.result !== null,
  };
}

// ================================================================ profile

let redactNames: () => string[] = () => [];
/** mock_learn.ts owns the settings; it hands the current `redact_names` in through here. */
export function bindRedactNames(fn: () => string[]) {
  redactNames = fn;
}

interface MockClaim extends ProfileClaim {
  importId: number | null;
}
interface MockPrior extends ProfilePrior {
  claimId: number;
}

const profile = {
  interests: ["Android development", "economics", "bouldering"],
  background_md: "Second-year economics student. Comfortable with algebra and basic calculus; no formal probability course yet. Writes Kotlin for a small transit app.",
  projects: ["A transit-times app for Android", "Coursework: intermediate microeconomics"],
};
const claims: MockClaim[] = [
  { id: 1, kind: "interest", text: "Builds Android apps in Kotlin", evidence: "“Writes Kotlin for a small transit app”", source: "import", importId: 1 },
  { id: 2, kind: "competence", text: "Can compute the expected value of a simple bet", evidence: "“Computes the expected value of simple bets fluently”", source: "import", importId: 1 },
  { id: 3, kind: "confusion", text: "Mixes up P(A | B) with P(B | A) when reading test results", evidence: "“Has mixed up P(A | B) and P(B | A) when reading test results”", source: "import", importId: 1 },
  { id: 4, kind: "interest", text: "Studying economics", evidence: null, source: "manual", importId: null },
];
const priors: MockPrior[] = [
  { node_id: 41, node_name: "Expected value", book_id: 1, prior: 0.55, evidence: "Can compute the expected value of a simple bet: Computes the expected value of simple bets fluently", claimId: 2 },
  { node_id: 42, node_name: "Fair price", book_id: 1, prior: 0.4, evidence: "Can compute the expected value of a simple bet: Computes the expected value of simple bets fluently", claimId: 2 },
  { node_id: 23, node_name: "Order of conditioning", book_id: 1, prior: 0.05, evidence: "Mixes up P(A | B) with P(B | A): Has mixed up P(A | B) and P(B | A) when reading test results", claimId: 3 },
];

const MAX_CHARS = 120_000;
const imports: ProfileImport[] = [
  {
    id: 1,
    filename: "claude-memory-2026-10-30.zip",
    status: "done",
    stats: { files: 48, selected_files: 41, chars_selected: 31_240, max_chars: MAX_CHARS, skipped: 0, redactions: { email: 2, url: 3, name: 9, home_dir: 1 }, names_redacted: ["Sam Rivera"], extracted: { interest: 1, competence: 1, confusion: 1, dropped: 2, priors: 3 } },
    created_at: iso(-21 * DAY),
    job_id: null,
  },
];

// A synthetic memory export, as the server would show it after redaction: [name], [email] and
// the like are its placeholders. "Priya" has no cue (a title, "Name:"), so the redactor does not
// catch her unless she is in redact_names; a people/ file and two sensitive topics start unticked.
const MEMORY: { path: string; name: string; description: string; text: string; relevance: number }[] = [
  { path: "profile.md", name: "profile", description: "Basic facts about the user", relevance: 0.8, text: "- Name: [name]\n- Second-year economics student\n- Contact: [email]\n- Writes Kotlin for a small transit app\n- Comfortable with algebra and basic calculus; no formal probability course yet" },
  { path: "preferences.md", name: "preferences", description: "How the user likes to be helped", relevance: 0, text: "- Wants a worked example before the general rule\n- Prefers short answers with the working shown\n- Dislikes being told that something is easy" },
  {
    path: "topics/probability.md",
    name: "probability-selfstudy",
    description: "Self-directed probability study",
    relevance: 3.2,
    text: "- Explored Bayes' rule deeply, including base rates and the 1000-people table\n- Computes the expected value of simple bets fluently\n- Has mixed up P(A | B) and P(B | A) when reading test results\n- Took mutually exclusive events to be independent once, then corrected it",
  },
  { path: "topics/statistics.md", name: "statistics", description: "Statistics coursework", relevance: 1.9, text: "- Is studying confidence intervals this term\n- Simulated sums of two dice to check a formula and reasoned about the standard error\n- Works through problem sets with Priya in a weekly group" },
  { path: "topics/bouldering.md", name: "bouldering", description: "Climbing", relevance: 0, text: "- Boulders twice a week at a gym ([url:example-gym.com])\n- Projects V4 problems; likes overhangs" },
  { path: "topics/finances.md", name: "finances", description: "Money and budgeting", relevance: 0, text: "- Keeps a monthly budget in a spreadsheet\n- Saving for a laptop; card number [number]" },
  { path: "topics/health.md", name: "health", description: "Health", relevance: 0, text: "- Recovering from a finger injury from climbing\n- Sees a physiotherapist on Fridays" },
  { path: "areas/economics.md", name: "economics", description: "Economics degree", relevance: 0.6, text: "- Intermediate microeconomics this term\n- Understands tax incidence: depends on elasticities, not on who is charged\n- Had the sign of price elasticity backwards at first" },
  { path: "areas/writing.md", name: "writing", description: "Essays", relevance: 0, text: "- Drafts essays in Markdown, then exports them\n- Got feedback from Dr [name] on a tax essay" },
  { path: "projects/Transit App/index.md", name: "transit-app", description: "An Android app showing bus arrival times", relevance: 0, text: "" },
  {
    path: "projects/Transit App/overview.md",
    name: "overview",
    description: "What the app does and how it is built",
    relevance: 0.2,
    text: "- Building an Android app in Kotlin that shows live arrival times\n- Fixed a RecyclerView adapter that rebound stale rows after a refresh\n- Push notifications through FCM; a key was once pasted as api_key=[secret] and then rotated\n- Logs live under /home/[user]/logs",
  },
  { path: "projects/Transit App/decisions.md", name: "decisions", description: "Choices made for the app", relevance: 0.3, text: "- Chose coroutines over RxJava\n- Arrival estimates average the last 5 buses, as [[overview]] explains" },
  { path: "projects/Econ Coursework/overview.md", name: "econ-coursework", description: "Intermediate microeconomics", relevance: 0.9, text: "- Problem set 3 on elasticity: Q = 120 - 4P\n- Expects the [[probability-selfstudy]] material to come up in econometrics" },
  { path: "projects/Econ Coursework/people/priya.md", name: "priya", description: "A classmate", relevance: 0.4, text: "- Priya is in the same study group and explains tree diagrams well\n- Reachable as [handle]" },
];
const SENSITIVE = /(^|[^a-z])(health|medical|medicine|mental|therapy|finances?|financial|money|politics|political|religion|religious|faith|relationships?|dating|legal|sexuality)([^a-z]|$)/;
const heldBack = (path: string, name: string): MemoryFile["held_back"] => (path.toLowerCase().split("/").slice(0, -1).includes("people") ? "people" : SENSITIVE.test(`${path} ${name}`.toLowerCase()) ? "sensitive" : null);
// As on the server: a file is sent as "### path — description", then its body.
const charsOf = (f: { path: string; description: string; text: string }) => `### ${f.path}${f.description ? ` — ${f.description}` : ""}\n${f.text}\n\n`.length;

function restat(imp: ProfileImport) {
  const files = imp.files ?? [];
  imp.stats.selected_files = files.filter((f) => f.selected).length;
  imp.stats.chars_selected = files.filter((f) => f.selected).reduce((n, f) => n + f.chars, 0);
}

function buildImport(filename: string): ProfileImport {
  const single = /\.(txt|md)$/i.test(filename);
  const extra = redactNames().filter((n) => n.trim().length >= 2);
  const esc = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const scrub = (t: string) => extra.reduce((s, n) => s.replace(new RegExp(`\\b${esc(n)}\\b`, "gi"), "[name]"), t);
  const source = single ? [{ path: filename, name: filename.replace(/\.[^.]+$/, ""), description: "", relevance: 1.1, text: "- Lecture notes on conditional probability\n- Bayes' rule with a worked example on test accuracy" }] : MEMORY;
  const caught = extra.filter((n) => source.some((f) => new RegExp(`\\b${esc(n)}\\b`, "i").test(`${f.path} ${f.name} ${f.text}`)));
  const files: MemoryFile[] = source.map((f) => {
    const g = { path: scrub(f.path), name: scrub(f.name), description: scrub(f.description), text: scrub(f.text) };
    const held = heldBack(g.path, g.name);
    return { ...g, chars: charsOf(g), relevance: f.relevance, relevant: f.relevance >= 0.5, selected: !held, held_back: held };
  });
  const redactions: Record<string, number> = single ? (caught.length ? { name: caught.length } : {}) : { name: 3 + caught.length * 2, email: 1, url: 1, card: 1, secret: 1, home_dir: 1, handle: 1 };
  const imp: ProfileImport = {
    id: newId(),
    filename,
    status: "redacted",
    stats: { files: files.length, selected_files: 0, chars_selected: 0, max_chars: MAX_CHARS, skipped: single ? 0 : 2, redactions, names_redacted: [...(single ? [] : ["Sam Rivera"]), ...caught] },
    created_at: iso(),
    job_id: null,
    files,
  };
  restat(imp);
  return imp;
}

const profileView = (): Profile => ({
  ...profile,
  claims: [...claims].sort((a, b) => a.kind.localeCompare(b.kind) || a.id - b.id).map(({ importId: _i, ...c }) => c),
  priors: priors.map(({ claimId: _c, ...p }) => p),
  imports: [...imports].sort((a, b) => b.id - a.id),
});

// ================================================================ the in-app A/B

function outcome(nItems: number, nNodes: number, correct: number): AbOutcome {
  const [lo, hi] = wilson(correct, nItems);
  return { n_items: nItems, n_nodes: nNodes, correct, rate: nItems ? correct / nItems : null, ci_low: lo, ci_high: hi };
}

function abReport(bookId?: number): AbReport {
  const base = "Each concept is assigned once, at random, to one arm. The comparison is on sealed far-transfer items taken after the arm's activity; the interval resamples concepts. ";
  if (bookId !== undefined && bookId !== 1) {
    const empty = { n_assigned: 0, n_exposed: 0, mean_seconds: null, sealed: outcome(0, 0, 0), mission: outcome(0, 0, 0) };
    const none = { difference: null, ci_low: null, ci_high: null };
    return { arms: { apprentice: empty, self_explain: { ...empty } }, difference: { sealed: none, mission: { ...none } }, note: base + "No sealed far-transfer result exists yet for at least one arm." };
  }
  const used = Object.values(episodes).filter((e) => e.turns.length > 0).length;
  return {
    arms: {
      apprentice: { n_assigned: 14, n_exposed: 9 + used, mean_seconds: 412, sealed: outcome(22, 7, 16), mission: outcome(12, 6, 8) },
      self_explain: { n_assigned: 14, n_exposed: 10, mean_seconds: 371, sealed: outcome(24, 8, 14), mission: outcome(13, 7, 8) },
    },
    difference: {
      sealed: { difference: 16 / 22 - 14 / 24, ci_low: -0.118, ci_high: 0.391 },
      mission: { difference: 8 / 12 - 8 / 13, ci_low: -0.301, ci_high: 0.384 },
    },
    note: base + "With 7 concept(s) in the smaller arm, only a large difference would show.",
  };
}

// ================================================================ the API

export const mockStage3 = {
  apprentice: (episodeId) => delay(episodeView(episodes[episodeId] ?? fail(404, "Episode not found"))),

  apprenticeTurn: (episodeId, body) => {
    const ep = episodes[episodeId] ?? fail(404, "Episode not found");
    if (!sessions.has(body.session_id)) fail(404, "Session not found");
    const before = episodeState(ep);
    if (before.done) fail(409, "This exchange is over.");
    const flagged = Array.from(new Set(body.flagged_steps.filter((s) => s >= 1 && s <= ep.steps.length))).sort((a, b) => a - b);
    if (!body.no_bug && flagged.length === 0) fail(422, "Point at the step you think is wrong, or say the solution is correct.");
    if (!body.no_bug && body.argument.trim().split(/\s+/).filter(Boolean).length < 4) fail(422, "Say why that step is wrong: the apprentice only changes its mind for a reason.");
    if (!body.no_bug && !ep.clean && REFEREE_DOWN_PHRASE.test(body.argument)) fail(503, "The referee is unavailable right now; your turn was not used.");
    ep.used = true;

    let verdict: ApprenticeVerdict;
    let reply: string;
    let convinced: number[] = [];
    if (body.no_bug) {
      if (ep.clean) {
        verdict = "agreed_clean";
        reply = "Good, then we agree. I wasn't sure about the middle step myself, but it does hold.";
      } else {
        verdict = "missed";
        reply = "Great, so we agree it's right!";
      }
    } else if (ep.clean) {
      verdict = "false_alarm";
      reply = ep.defend_md;
    } else {
      const open = ep.bugs.filter((b) => !before.convinced.has(b.id));
      const found = open.filter((b) => flagged.includes(b.step));
      const newly = found.filter((b) => b.sound.test(body.argument));
      if (newly.length) {
        convinced = newly.map((b) => b.id);
        verdict = before.convinced.size + newly.length === ep.bugs.length ? "convinced_all" : "convinced";
        reply = newly[0].concede_md + (verdict === "convinced" ? " I still stand by the rest." : "");
      } else if (found.length) {
        verdict = "not_convinced";
        reply = `I'm not convinced. ${found[0].defence_md} What exactly is wrong with that?`;
      } else {
        verdict = "wrong_step";
        reply = ep.defend_md;
      }
    }
    ep.turns.push({ turn: ep.turns.length + 1, flagged_steps: flagged, no_bug: body.no_bug, argument: body.argument, verdict, reply_md: reply, convinced });
    const st = episodeState(ep);
    let learner = null;
    if (st.done) {
      const attemptId = newId();
      logGraded(body.session_id, ep.node_id, st.score >= PASS_SCORE, attemptId);
      learner = recordLearner(ep.node_id, "apprentice", st.score, { confidence: body.confidence });
    }
    return delay(
      {
        turn: turnView(ep.turns[ep.turns.length - 1]),
        verdict,
        reply_md: reply,
        convinced_steps: ep.bugs.filter((b) => st.convinced.has(b.id)).map((b) => b.step).sort((a, b) => a - b),
        turns_left: st.turnsLeft,
        done: st.done,
        score: st.done ? st.score : null,
        reveal: st.done ? reveal(ep) : null,
        learner,
      },
      1300,
    );
  },

  mission: (id) => delay(missionView(missions[id] ?? fail(404, "Mission not found"))),

  missionCase: (id, itemId, body) => {
    const m = missions[id] ?? fail(404, "Mission not found");
    const c = m.cases.find((x) => x.item_id === itemId) ?? fail(404, "That situation is not part of this mission.");
    if (!sessions.has(body.session_id)) fail(404, "Session not found");
    if (c.attempt) fail(409, "This situation has already been answered.");
    if (!(body.tool_index >= 0 && body.tool_index < m.order.length)) fail(422, "Choose which idea applies.");
    const value = parseAnswer(body.text, c.answer.kind);
    const numericOk = isCorrect(value, c.exact);
    c.attempt = { chosen: m.order[body.tool_index], value, numeric_ok: numericOk };
    m.used = true;
    const both = numericOk && c.attempt.chosen === c.correct_tool;
    const attemptId = newId();
    logGraded(body.session_id, m.node_id, both, attemptId, true);
    const learner = recordLearner(m.node_id, "mission", both, { confidence: body.confidence, transfer: true });
    return delay({ ...(caseResult(m, c) as MissionCaseResult), learner, mission: missionView(m) });
  },

  missionBoundary: (id, body) => {
    const m = missions[id] ?? fail(404, "Mission not found");
    if (!sessions.has(body.session_id)) fail(404, "Session not found");
    if (m.cases.some((c) => !c.attempt)) fail(403, "Answer both situations first.");
    const g = gradeFree(m.boundary.rubric, body.text);
    const attempt_id = newId();
    // The boundary answer is logged but does not move the learner model by itself.
    freeAttempts.set(attempt_id, { nodeId: null, source: "mission", score: g.score, modelScore: g.score, pending: g.pending, sessionId: null });
    m.boundary.result = { attempt_id, pending: g.pending, score: g.score, points: g.points, wrong_claims: g.wrong_claims, feedback_md: g.feedback_md, model_answer_md: m.boundary.model_answer_md };
    return delay(m.boundary.result, 1500);
  },

  profile: () => delay(profileView()),
  saveProfile: (body) => {
    const clean = (xs: string[]) => xs.map((x) => x.trim()).filter(Boolean);
    Object.assign(profile, { interests: clean(body.interests), projects: clean(body.projects), background_md: body.background_md });
    return delay(profileView());
  },
  importProfile: (file) => {
    if (!/\.(zip|txt|md)$/i.test(file.name)) fail(400, "Upload Claude's memory export (a .zip file), or a single .md or .txt file.");
    if (/empty/i.test(file.name)) fail(400, "No memory files (.md) were found in that file.");
    const imp = buildImport(file.name);
    imports.push(imp);
    return delay(imp, 700);
  },
  importDetail: (importId) => delay(imports.find((x) => x.id === importId) ?? fail(404, "Import not found")),
  setImportSelection: (importId, paths) => {
    const imp = imports.find((x) => x.id === importId) ?? fail(404, "Import not found");
    if (imp.status !== "redacted" || !imp.files) fail(409, "This import has already been processed or deleted.");
    const files = imp.files ?? [];
    const unknown = paths.find((p) => !files.some((f) => f.path === p));
    if (unknown !== undefined) fail(422, `not a file of this import: ${unknown}`);
    const total = files.filter((f) => paths.includes(f.path)).reduce((n, f) => n + f.chars, 0);
    if (total > MAX_CHARS) fail(422, `That selection is ${total.toLocaleString("en-US")} characters; at most ${MAX_CHARS.toLocaleString("en-US")} can be sent. Untick some files.`);
    for (const f of files) f.selected = paths.includes(f.path);
    restat(imp);
    return delay(imp, 150);
  },
  extractImport: (importId) => {
    const imp = imports.find((x) => x.id === importId) ?? fail(404, "Import not found");
    if (imp.status !== "redacted") fail(409, "This import has already been processed or deleted.");
    if (!imp.stats.selected_files) fail(422, "Tick at least one file to send.");
    imp.status = "extracting";
    const job = startJob("profile", 0, {
      durationMs: 5000,
      stages: ["read the ticked memory files", "extract claims", "match claims to concepts"],
      onDone: () => {
        imp.status = "done";
        delete imp.files;
        imp.stats.extracted = { interest: 1, competence: 1, confusion: 1, dropped: 1, priors: 2 };
        const c1 = newId();
        const c2 = newId();
        const c3 = newId();
        claims.push(
          { id: c1, kind: "interest", text: "Builds an Android transit app in Kotlin", evidence: "“Building an Android app in Kotlin that shows live arrival times”", source: "import", importId },
          { id: c2, kind: "competence", text: "Knows that tax incidence depends on elasticities, not on who is charged", evidence: "“Understands tax incidence: depends on elasticities, not on who is charged”", source: "import", importId },
          { id: c3, kind: "confusion", text: "Took mutually exclusive events to be independent", evidence: "“Took mutually exclusive events to be independent once, then corrected it”", source: "import", importId },
        );
        priors.push(
          { node_id: 12, node_name: "Mutual exclusivity", book_id: 1, prior: 0.2, evidence: "Took mutually exclusive events to be independent.", claimId: c3 },
          { node_id: 13, node_name: "Independence", book_id: 1, prior: 0.25, evidence: "Took mutually exclusive events to be independent.", claimId: c3 },
        );
      },
    });
    imp.job_id = job.id;
    return delay({ job_id: job.id });
  },
  deleteImport: (importId) => {
    const i = imports.findIndex((x) => x.id === importId);
    if (i === -1) fail(404, "Import not found");
    imports.splice(i, 1);
    return delay({ ok: true as const });
  },
  deleteClaim: (claimId) => {
    const i = claims.findIndex((c) => c.id === claimId);
    if (i === -1) fail(404, "Claim not found");
    claims.splice(i, 1);
    // A prior goes with the claim it rested on.
    for (let k = priors.length - 1; k >= 0; k--) if (priors[k].claimId === claimId) priors.splice(k, 1);
    return delay(profileView());
  },

  abReport: (bookId) => delay(abReport(bookId)),
} satisfies Partial<Api>;
