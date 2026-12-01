// Every specialised word the interface uses, in one place: the name shown on screen and what it
// means in plain English. The term popovers (components/help.tsx), the first-visit cards and the
// "How it works" page all read from here, so a word is explained the same way everywhere.
//
// Rules for an entry: `name` is the word as the interface writes it (lower case unless it is a
// screen's title); `short` is one or two sentences that stand alone; `more` is optional detail
// shown on the How it works page only. No exclamation marks (the smoke tests check interface copy).

export interface GlossaryEntry {
  name: string;
  short: string;
  more?: string;
  /** The heading it is filed under on the How it works page. */
  group: "Material" | "Your knowledge" | "A session" | "Between sessions" | "Measuring" | "Behind the scenes";
}

export const GLOSSARY = {
  // ----- material -----
  concept: {
    name: "concept",
    group: "Material",
    short: "One idea, method or definition from the book, small enough to learn in a single sitting. A chapter usually holds 10 to 20.",
  },
  map: {
    name: "concept map",
    group: "Material",
    short: "The book's concepts and how they depend on each other. Crucible uses it to decide what you are ready to learn next.",
    more: "A link from A to B means A has to be understood before B. The map is drawn by a model from the book, so it can be wrong in places: you can correct any concept or link.",
  },
  prerequisite: {
    name: "needs",
    group: "Material",
    short: "A concept needs another when the other has to be understood first. You are only offered a concept once everything it needs is learned.",
  },
  prepared: {
    name: "prepared",
    group: "Material",
    short: "A chapter is prepared once its practice questions and simulations have been written and checked. Until then it cannot be studied.",
    more: "You start preparing a chapter yourself, from the Library or the chapter's page. It takes a few minutes, uses your Claude access and runs in the background; the chapter's placement questions are written with it.",
  },
  checked: {
    name: "checked",
    group: "Material",
    short: "Every question is solved three independent ways before you see it: exact code, a simulation, and a second model working blind. A question is only used when all three agree.",
  },
  simulation: {
    name: "simulation",
    group: "Material",
    short: "A small interactive model of the situation in a question. You predict the result first, then run it and see how close you were.",
  },

  // ----- your knowledge -----
  status: {
    name: "status",
    group: "Your knowledge",
    short: "What Crucible currently believes about you and a concept: known, shaky, not known yet, or not seen yet. It changes with every answer you give.",
  },
  known: {
    name: "known",
    group: "Your knowledge",
    short: "Your answers so far say you have this concept.",
  },
  shaky: {
    name: "shaky",
    group: "Your knowledge",
    short: "The evidence is mixed: some right answers, some wrong. A couple more questions will settle it.",
  },
  not_known: {
    name: "not known yet",
    group: "Your knowledge",
    short: "Your answers so far say you do not have this concept yet.",
  },
  not_seen: {
    name: "not seen yet",
    group: "Your knowledge",
    short: "You have not answered anything about this concept, so Crucible has no opinion on it.",
  },
  learned: {
    name: "learned",
    group: "Your knowledge",
    short: "You have studied the concept and answered its first questions correctly. It now comes back for review.",
  },
  mastered: {
    name: "mastered",
    group: "Your knowledge",
    short: "You have got it right on at least two different days and Crucible is 95% sure you have it. Mastered concepts are reviewed less and less often.",
  },
  recall: {
    name: "recall chance",
    group: "Your knowledge",
    short: "The estimated chance that you could answer a question on this concept right now. It falls as time passes and jumps back up when you review.",
    more: "Fresh is 90% or better, fading is 75 to 90%, slipping is 50 to 75%, and likely forgotten is below 50%. A review is scheduled for about when a concept would drop out of fresh.",
  },
  applied: {
    name: "applied",
    group: "Your knowledge",
    short: "You have used the concept correctly in a situation that looks different from the ones you practised on. This is the real test of understanding.",
  },
  judgement: {
    name: "self-judgement",
    group: "Your knowledge",
    short: "How well your confidence matches your results. If you say certain and are right 70% of the time, you are overconfident, and those concepts come back sooner.",
  },
  memory_strength: {
    name: "memory strength",
    group: "Your knowledge",
    short: "Roughly how many days it takes for your recall chance to fall from 100% to 90%. It grows each time you review successfully.",
  },

  // ----- a session -----
  session: {
    name: "session",
    group: "A session",
    short: "One sitting of study, sized to the minutes you chose. It mixes reviews of older concepts with the next section of your book.",
  },
  review: {
    name: "review",
    group: "A session",
    short: "A fresh question on a concept you learned earlier, asked just before you would forget it. It is always a new problem, never a repeat.",
  },
  due: {
    name: "due",
    group: "A session",
    short: "A concept is due when its recall chance has dropped far enough that reviewing it now does the most good.",
  },
  ready: {
    name: "ready to learn",
    group: "A session",
    short: "A new concept whose prerequisites you have already learned and whose material is prepared.",
  },
  read_book: {
    name: "read the book",
    group: "A session",
    short: "New material is the next section of your book, in the author's own words. Questions sit between the paragraphs, and the text goes on once you answer.",
    more: "Crucible writes none of the text. It folds away passages the section can do without, asks a question on what you have just read, asks for a guess just before the book gives a result, and sets problems in the steps of the book's worked examples, with less done for you each time.",
  },
  predict: {
    name: "predict first",
    group: "A session",
    short: "You guess a result before you see it: before the book gives it in the reading, or before a simulation runs. Being surprised by the answer is what makes it stick.",
  },
  score_forecast: {
    name: "score forecast",
    group: "A session",
    short: "Before a session you guess the share of questions you will get right. Comparing the guess with the result trains your sense of what you really know.",
  },
  confidence: {
    name: "confidence",
    group: "A session",
    short: "With each answer you say how sure you are. It does not change your mark; it shows where you think you know something and do not.",
  },
  spot_mistake: {
    name: "spot the mistake",
    group: "A session",
    short: "A worked solution written by a deliberately unreliable student. You find the wrong steps and say why they are wrong, or accept the solution if it is sound.",
  },
  explain: {
    name: "explain it yourself",
    group: "A session",
    short: "You explain a concept you have read in the book, in your own words and from memory. It is marked against key points from the book, and the book's passage is shown afterwards.",
  },
  explain_aloud: {
    name: "explain aloud",
    group: "A session",
    short: "The same as explaining in writing, but spoken. The browser turns your speech into text, which you can edit before handing it in.",
  },
  apply: {
    name: "apply it",
    group: "A session",
    short: "Two unfamiliar situations where you first choose which method fits, then compute. It checks that you can use a concept outside the setting you learned it in.",
  },
  light_day: {
    name: "light session",
    group: "A session",
    short: "A ten-minute session for a busy day: quick reviews and one apply-it exercise, nothing new.",
  },
  second_look: {
    name: "second look",
    group: "A session",
    short: "After a model marks a written answer you can score it yourself. If you disagree with the mark, yours replaces it.",
  },

  // ----- between sessions -----
  quick_questions: {
    name: "quick questions",
    group: "Between sessions",
    short: "One-tap questions on whatever you are closest to forgetting. A minute or two, any time of day.",
  },
  bedtime_five: {
    name: "bedtime five",
    group: "Between sessions",
    short: "Five questions from the hardest material of the day, to answer shortly before sleep, when it helps memory most.",
  },
  offline: {
    name: "offline session",
    group: "Between sessions",
    short: "A session downloaded to this device so it can be done without a connection. Written answers are marked when you are back online.",
  },
  plan: {
    name: "plan",
    group: "Between sessions",
    short: "Your goal (the whole book or some chapters), minutes a day and days a week. Crucible uses it to estimate when you will finish.",
  },
  placement: {
    name: "placement quiz",
    group: "Between sessions",
    short: "A short adaptive quiz that finds out what you already know, so you are not taught it again.",
  },
  project: {
    name: "chapter project",
    group: "Between sessions",
    short: "A larger task at the end of a chapter that uses several of its concepts together: a model to write, a memo, or a derivation.",
  },

  // ----- measuring -----
  unseen_test: {
    name: "unseen test",
    group: "Measuring",
    short: "A test made of questions that were set aside and never used for practice. You take it once and see only the score.",
    more: "Because nothing in an unseen test is ever taught from, its score is an honest measure of what you learned. The result never changes what you are taught or when.",
  },
  cumulative_exam: {
    name: "cumulative exam",
    group: "Measuring",
    short: "An unseen test covering everything you have studied so far in the book, written on request.",
  },
  question_check: {
    name: "question check",
    group: "Measuring",
    short: "You solve a random sample of questions by hand and say whether Crucible's answer is right. It measures how often the material itself is wrong.",
  },
  link_check: {
    name: "link check",
    group: "Measuring",
    short: "You look at a random sample of the map's links and say whether each is correct. It measures how reliable the concept map is.",
  },
  experiment: {
    name: "experiment",
    group: "Measuring",
    short: "A test of whether Crucible beats plain reading for you: matched chapters, one studied each way, compared with unseen tests later.",
  },
  textbook_only: {
    name: "textbook only",
    group: "Measuring",
    short: "A chapter set aside for the experiment. You study it from the book alone, timing yourself, and Crucible prepares only its unseen tests.",
  },
  ab: {
    name: "spot-the-mistake trial",
    group: "Measuring",
    short: "After you read a new concept it gets one of two follow-ups, chosen at random: spotting the mistakes in a worked solution, or explaining the concept in your own words. Later results show which helps you more.",
  },
  pilot: {
    name: "pilot",
    group: "Measuring",
    short: "A first, informal look: every chapter you studied either way, compared as it stands. Quick to read, but the chapters were not paired or assigned by chance, so it is only a hint.",
  },
  arm: {
    name: "arm",
    group: "Measuring",
    short: "In the experiment each chapter is studied one of two ways: with Crucible, or read from the textbook only. The way a chapter is studied is its arm.",
  },
  pair: {
    name: "pair",
    group: "Measuring",
    short: "Two chapters you judge about equally hard and long. Chance decides which is studied with Crucible and which from the textbook only, so the two can be compared fairly.",
  },
  prereg: {
    name: "pre-registration",
    group: "Measuring",
    short: "A short text, frozen before anything is assigned, that says what is measured and how the result will be read. It stops the result being read whichever way looks best afterwards.",
  },
  speedup: {
    name: "speed-up",
    group: "Measuring",
    short: "Unseen-test score per hour of study with Crucible, divided by the same for the textbook-only chapter of the pair. Above 1× means Crucible taught more per hour.",
    more: "Pairs are combined by their geometric mean, and the 95% interval comes from resampling the pairs.",
  },
  kill_rule: {
    name: "decision rule",
    group: "Measuring",
    short: "Fixed when you register: if the speed-up is below a set level after a set number of weeks, the experiment says to cut Crucible back to the parts that helped. Also called the kill rule.",
  },
  exclusion: {
    name: "exclusion",
    group: "Measuring",
    short: "A test left out of the result. That happens only for a reason fixed in advance (too few checked questions in it), and every exclusion is listed.",
  },

  // ----- behind the scenes -----
  job: {
    name: "background job",
    group: "Behind the scenes",
    short: "Work Crucible does on its own, such as reading a book or writing questions. It can take minutes, and it picks up where it left off if interrupted.",
  },
  profile: {
    name: "profile",
    group: "Behind the scenes",
    short: "Your interests and background. Crucible uses them to choose examples you will care about. Everything here is optional.",
  },
  usage: {
    name: "usage",
    group: "Behind the scenes",
    short: "How much model time Crucible has used. Writing and checking material is the expensive part; a study session costs very little.",
  },
} satisfies Record<string, GlossaryEntry>;

export type TermKey = keyof typeof GLOSSARY;

export const GLOSSARY_GROUPS: GlossaryEntry["group"][] = ["Material", "Your knowledge", "A session", "Between sessions", "Measuring", "Behind the scenes"];

// ----- the plain names for the server's own vocabulary -----

/** A concept's status (the API's MasteryState). */
export const STATUS_NAME = { unknown: "not seen yet", cleared: "known", borderline: "shaky", not_mastered: "not known yet" } as const;
export const STATUS_TERM = { unknown: "not_seen", cleared: "known", borderline: "shaky", not_mastered: "not_known" } as const satisfies Record<string, TermKey>;

/** Recall chance in four bands (the API's Weather); "fog" is a concept never reviewed. */
export const RECALL_NAME = { clear: "fresh", cloudy: "fading", rain: "slipping", storm: "likely forgotten", fog: "not reviewed yet" } as const;
export const RECALL_RANGE = { clear: "90% or better", cloudy: "75 to 90%", rain: "50 to 75%", storm: "below 50%", fog: "no review yet" } as const;
