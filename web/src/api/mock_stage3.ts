// Mock of the Flawed Apprentice and transfer missions, opened from a concept: the first open of a
// concept with practice problems "writes" one (a short job), later opens are instant. Same rules
// as the server: nothing about an episode's planted errors before the exchange is over, a
// mission's pair type only once both situations are answered, the boundary question only after
// both.

import {
  AnswerSpec,
  Api,
  ApprenticeEpisode,
  ApprenticeReveal,
  ApprenticeTurn,
  ApprenticeVerdict,
  BoundaryResult,
  MaterialBrief,
  Mission,
  MissionCaseResult,
  OpenMaterial,
} from "./types";
import { MockRubric, delay, fail, freeAttempts, gradeFree, graphs, items, jobs, materialOf, newId, parseAnswer, recordLearner, retired, sessions, startJob } from "./mock";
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

// ================================================================ opening one from a concept

const bookOfNode = (nodeId: number): number => Number(Object.entries(graphs).find(([, g]) => g.nodes.some((n) => n.id === nodeId))?.[0] ?? fail(404, "Concept not found"));
const hasPractice = (nodeId: number) => Object.values(items).some((it) => it.view.node_id === nodeId && it.view.role === "variant" && !it.sealed && !retired.has(it.view.item_id));
const activeJob = (kind: "apprentice" | "mission", nodeId: number) => writing.get(`${kind}:${nodeId}`) ?? null;
/** Jobs writing one now, by `${kind}:${node}`. */
const writing = new Map<string, number>();
const NO_PRACTICE = "This concept has no practice problems yet. They are written when its chapter is prepared.";

/** The newest one for the concept (with `fresh`, the newest not yet started). */
function latest(kind: "apprentice" | "mission", nodeId: number, fresh: boolean): number | null {
  const all = kind === "apprentice" ? Object.values(episodes) : Object.values(missions);
  const mine = all.filter((x) => x.node_id === nodeId && (!fresh || !x.used)).sort((a, b) => b.id - a.id);
  return mine[0]?.id ?? null;
}

function brief(kind: "apprentice" | "mission", nodeId: number): MaterialBrief {
  const ready = latest(kind, nodeId, false) !== null;
  const job = activeJob(kind, nodeId);
  const available = ready || job !== null || hasPractice(nodeId);
  return { available, ready, writing: job !== null, reason: available ? null : NO_PRACTICE };
}
materialOf.brief = brief;

/** The fixture each newly written one is copied from. */
const TEMPLATE = { apprentice: 7001, mission: 8001 } as const;

function open(kind: "apprentice" | "mission", nodeId: number, fresh: boolean): OpenMaterial {
  const id = latest(kind, nodeId, fresh);
  if (id !== null) return { id, job_id: null };
  const key = `${kind}:${nodeId}`;
  const running = writing.get(key);
  if (running !== undefined && jobs.some((j) => j.id === running && (j.status === "queued" || j.status === "running"))) return { id: null, job_id: running };
  if (!hasPractice(nodeId)) fail(409, NO_PRACTICE);
  const job = startJob(kind, bookOfNode(nodeId), {
    durationMs: 2500,
    stages: [kind === "apprentice" ? "apprentice episode" : "transfer mission"],
    onDone: () => {
      writing.delete(key);
      const newIdOf = newId();
      if (kind === "apprentice") {
        const t = structuredClone(episodes[TEMPLATE.apprentice]);
        episodes[newIdOf] = { ...t, id: newIdOf, node_id: nodeId, turns: [], used: false };
      } else {
        const t = structuredClone(missions[TEMPLATE.mission]);
        missions[newIdOf] = {
          ...t,
          id: newIdOf,
          node_id: nodeId,
          used: false,
          cases: t.cases.map((c) => ({ ...c, item_id: newId(), attempt: null })),
          boundary: { ...t.boundary, result: null },
        };
      }
    },
  });
  writing.set(key, job.id);
  return { id: null, job_id: job.id };
}

export const mockStage3 = {
  openApprentice: (nodeId, fresh) => delay(open("apprentice", nodeId, !!fresh)),
  openMission: (nodeId, fresh) => delay(open("mission", nodeId, !!fresh)),
  apprentice: (episodeId) => delay(episodeView(episodes[episodeId] ?? fail(404, "Episode not found"))),

  apprenticeTurn: (episodeId, body) => {
    const ep = episodes[episodeId] ?? fail(404, "Episode not found");
    if (body.session_id !== undefined && !sessions.has(body.session_id)) fail(404, "Session not found");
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
    if (body.session_id !== undefined && !sessions.has(body.session_id)) fail(404, "Session not found");
    if (c.attempt) fail(409, "This situation has already been answered.");
    if (!(body.tool_index >= 0 && body.tool_index < m.order.length)) fail(422, "Choose which idea applies.");
    const value = parseAnswer(body.text, c.answer.kind);
    const numericOk = isCorrect(value, c.exact);
    c.attempt = { chosen: m.order[body.tool_index], value, numeric_ok: numericOk };
    m.used = true;
    const both = numericOk && c.attempt.chosen === c.correct_tool;
    const learner = recordLearner(m.node_id, "mission", both, { confidence: body.confidence, transfer: true });
    return delay({ ...(caseResult(m, c) as MissionCaseResult), learner, mission: missionView(m) });
  },

  missionBoundary: (id, body) => {
    const m = missions[id] ?? fail(404, "Mission not found");
    if (body.session_id !== undefined && !sessions.has(body.session_id)) fail(404, "Session not found");
    if (m.cases.some((c) => !c.attempt)) fail(403, "Answer both situations first.");
    const g = gradeFree(m.boundary.rubric, body.text);
    const attempt_id = newId();
    // The boundary answer is logged but does not move the learner model by itself.
    freeAttempts.set(attempt_id, { nodeId: null, source: "mission", score: g.score, modelScore: g.score, pending: g.pending, sessionId: null });
    m.boundary.result = { attempt_id, pending: g.pending, score: g.score, points: g.points, wrong_claims: g.wrong_claims, feedback_md: g.feedback_md, model_answer_md: m.boundary.model_answer_md };
    return delay(m.boundary.result, 1500);
  },

} satisfies Partial<Api>;
