// Every specialised word the interface uses, in one place: the name shown on screen and what it
// means in plain English. The term popovers (components/help.tsx) and the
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
  group: "Material" | "Your knowledge" | "Reading and practice" | "Planning" | "Measuring" | "Behind the scenes";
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
    short: "The book's concepts and how they depend on each other. Margin uses it to decide what you are ready to learn next.",
    more: "A link from A to B means A comes first. A model draws the map from the book, so it can be wrong in places; any concept or link can be corrected.",
  },
  prerequisite: {
    name: "needs",
    group: "Material",
    short: "A concept needs another when the other has to be understood first. You are only offered a concept once everything it needs is learned.",
  },
  prepared: {
    name: "prepared",
    group: "Material",
    short: "A section is prepared once the questions between its paragraphs and the practice problems on its concepts have been written and checked. Margin prepares a section or two ahead of where you are reading.",
    more: "It runs by itself as you open sections, within a daily budget; Prepare now on a book's page starts it at once. A section reached before it is ready opens as plain text, and its questions appear when they are. A chapter's unseen tests, end-of-chapter exercises and placement questions are written when you first open one of its sections.",
  },
  study_mode: {
    name: "study",
    group: "Material",
    short: "A book you study: Margin maps its concepts, puts questions between its paragraphs and writes practice problems, a section or two ahead of your reading.",
  },
  read_only: {
    name: "read only",
    group: "Material",
    short: "A book you only read: its text in the Reader, with your notes, chats and cards, but no concept map, no questions between paragraphs and no practice problems. Margin writes none of its material.",
    more: "A model is used only where the text needs one: finding chapters in a file without bookmarks, transcribing pages that cannot be read reliably, and putting tables and dense formulas into words for reading aloud. A book's page switches it to Study at any time; preparing then starts from the section you are reading.",
  },
  web_book: {
    name: "web page",
    group: "Material",
    short: "A page from the web kept as a book: an article, a forum post with its best comments, a whole sequence of posts, or a wiki page. It is read only at first, like any book you only read.",
    more: "Margin fetches the page once and keeps its text and images, so it reads the same tomorrow. LessWrong, the Alignment Forum and the EA Forum are read through their own interface, formulas included. Fetch a fresh copy reads the page again; notes and chat passages are found again in the new text, and any whose words are gone stay in their note or chat, unhighlighted.",
  },
  chat: {
    name: "chat",
    group: "Reading and practice",
    short: "A conversation with Claude. In the Reader it has the chapter's text, without passages still held back, and the concept map in brief; from a book's page, its contents and map but not its text; anywhere else, only what you send.",
    more: "A throwaway chat is deleted as soon as you leave it, unless you save it: for a quick question you will not want to find again.",
  },
  more_practice: {
    name: "more practice",
    group: "Reading and practice",
    short: "Asks for one more round of practice problems on a concept, or on the concepts of the section you have just read. They are written and checked in the background, in a minute or two.",
  },
  checked: {
    name: "checked",
    group: "Material",
    short: "Every question is solved two independent ways before you see it: exact code, and a second model working blind from the question alone. A question is only used when the two agree.",
  },

  // ----- your knowledge -----
  status: {
    name: "status",
    group: "Your knowledge",
    short: "What Margin currently believes about you and a concept: known, shaky, not known yet, or not seen yet. It changes with every answer you give.",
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
    short: "You have not answered anything about this concept, so Margin has no opinion on it.",
  },
  learned: {
    name: "learned",
    group: "Your knowledge",
    short: "You have studied the concept and answered its first questions correctly. It now comes back for review.",
  },
  mastered: {
    name: "mastered",
    group: "Your knowledge",
    short: "You have got it right on at least two different days and Margin is 95% sure you have it. Mastered concepts are reviewed less and less often.",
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

  // ----- reading and practice -----
  practice: {
    name: "practice",
    group: "Reading and practice",
    short: "One question at a time: reviews that are due first, then problems on what you have just read, a few new concepts a day (Settings, Practice). Stop whenever you like; what is left waits for next time.",
  },
  review: {
    name: "review",
    group: "Reading and practice",
    short: "A fresh question on a concept you learned earlier, asked just before you would forget it. It is always a new problem, never a repeat.",
  },
  due: {
    name: "due",
    group: "Reading and practice",
    short: "A concept is due when its recall chance has dropped far enough that reviewing it now does the most good.",
  },
  ready: {
    name: "ready to learn",
    group: "Reading and practice",
    short: "A new concept whose prerequisites you have already learned and whose material is prepared.",
  },
  read_book: {
    name: "read the book",
    group: "Reading and practice",
    short: "New material is the next section of your book, in the author's own words. Questions sit between the paragraphs, and the text goes on once you answer.",
    more: "Margin writes none of the text. It folds away passages the section can do without, asks a question on what you have just read, asks for a guess just before the book gives a result, and sets problems in the steps of the book's worked examples, with less done for you each time.",
  },
  read_aloud: {
    name: "read aloud",
    group: "Reading and practice",
    short: "The Reader reads the section to you, highlighting each sentence and word as it is said, and turns to the next section by itself. It works with the screen off.",
    more: "The best voice is Kokoro's, rendered ahead of time on a Colab GPU (Render on Colab, on a book's page); a section not rendered yet is read by this device's own voice. Formulas are read by rules, as a person would say them; a table or a dense formula is put into words by a small model first.",
  },
  skip_silence: {
    name: "skip silence",
    group: "Reading and practice",
    short: "Reading aloud with the long pauses inside sentences cut short, so it goes faster without speaking faster. The pause between sentences stays.",
  },
  render: {
    name: "render on Colab",
    group: "Behind the scenes",
    short: "Makes a book's read-aloud audio on a Google Colab GPU, in the voice set in Settings. Stop rendering releases the GPU at once; it is released anyway when the book is done.",
    more: "Each section is rendered once and kept on your Margin server. Colab is free within Google's limits; a long book can take an hour or more. Colab needs signing in once, from a terminal on the server (Settings, Read aloud, says how).",
  },
  predict: {
    name: "predict first",
    group: "Reading and practice",
    short: "In the reading, you guess a result just before the book gives it. Being surprised by the answer is what makes it stick.",
  },
  confidence: {
    name: "confidence",
    group: "Reading and practice",
    short: "With each answer you say how sure you are. It does not change your mark; it shows where you think you know something and do not.",
    more: "On a card it also sets how soon the card comes back: a right answer at 40, 70 or 95% is rated Shaky, Got it or Easy. You can change the rating before moving on.",
  },
  card: {
    name: "card",
    group: "Reading and practice",
    short: "A question you wrote, imported from Anki or made from the book: a front and back, a fill-in, a labelled picture, a choice, a calculation or a short answer. Cards sit in decks and come up in Practice with the concepts.",
  },
  deck: {
    name: "deck",
    group: "Reading and practice",
    short: "A named group of cards, which can hold smaller decks. Practising a deck includes the decks inside it.",
  },
  new_card: {
    name: "new card",
    group: "Reading and practice",
    short: "A card you have not practised yet. Only so many come up a day (set under Settings, Practice), so new cards never crowd out what is due.",
  },
  rating: {
    name: "rating",
    group: "Reading and practice",
    short: "How well you knew a card: Missed, Shaky, Got it or Easy. It decides when the card comes back; each button shows when that would be.",
  },
  streak: {
    name: "streak",
    group: "Reading and practice",
    short: "Days in a row on which you practised something. A streak freeze, earned along the way, covers a day you miss.",
  },
  daily_goal: {
    name: "daily goal",
    group: "Reading and practice",
    short: "How many questions you mean to answer a day, cards and concepts together. Set it, or turn rewards off, under Settings, Practice.",
  },
  xp: {
    name: "XP",
    group: "Reading and practice",
    short: "Points for each answer, more for harder questions and for runs without a long pause. They add up to your level; they do not affect what you are asked.",
  },
  spot_mistake: {
    name: "argue with the apprentice",
    group: "Reading and practice",
    short: "A worked solution written by a deliberately unreliable student, the apprentice. You find the wrong steps and argue why they are wrong, or accept the solution if it is sound. Opened from a concept, on the map or its chapter's page.",
  },
  apply: {
    name: "mission",
    group: "Reading and practice",
    short: "Two unfamiliar situations, set where your interests lie: you choose which method fits, compute, then say where the idea stops applying. It checks that you can use a concept outside the setting you learned it in. Opened from a concept.",
  },
  second_look: {
    name: "second look",
    group: "Reading and practice",
    short: "After a model marks a written answer you can score it yourself. If you disagree with the mark, yours replaces it.",
  },

  // ----- planning -----
  offline: {
    name: "offline practice",
    group: "Planning",
    short: "The questions waiting in what you picked in Practice, kept on this device to answer without a connection. Numbers, choices and cards are checked on the device; answers are sent, and written ones marked, when you are back online.",
  },
  plan: {
    name: "plan",
    group: "Planning",
    short: "Your goal (the whole book or some chapters), minutes a day and days a week. Margin uses it to estimate when you will finish.",
  },
  placement: {
    name: "placement quiz",
    group: "Planning",
    short: "A short adaptive quiz that finds out what you already know, so you are not taught it again.",
  },

  // ----- measuring -----
  unseen_test: {
    name: "unseen test",
    group: "Measuring",
    short: "A test made of questions that were set aside and never used for practice. You take it once and see only the score.",
    more: "Because nothing in an unseen test is ever taught from, its score is an honest measure of what you learned. The result never changes what you are taught or when.",
  },
  link_check: {
    name: "link check",
    group: "Measuring",
    short: "You look at a random sample of the map's links and say whether each is correct. It measures how reliable the concept map is.",
  },
  experiment: {
    name: "experiment",
    group: "Measuring",
    short: "A test, on you and any book, of whether Margin's questions and practice teach more per hour than reading alone: matched chapters, one read each way, compared with unseen tests later.",
    more: "It is set up from a book's page (or from Stats). It can be withdrawn at any time: it is then kept as a record, and its chapters become ordinary chapters again.",
  },
  reading_only: {
    name: "reading only",
    group: "Measuring",
    short: "A chapter the experiment set aside to be read without Margin's help: in the Reader, with its questions and practice turned off. Your time reading it is counted, as it is for the chapters read with Margin.",
  },
  arm: {
    name: "arm",
    group: "Measuring",
    short: "In the experiment each chapter is read one of two ways: with Margin (questions between the paragraphs, then practice), or reading only. The way a chapter is read is its arm.",
  },
  pair: {
    name: "pair",
    group: "Measuring",
    short: "Two chapters you judge about equally hard and long. Chance decides which is read with Margin and which is reading only, so the two can be compared fairly.",
  },
  prereg: {
    name: "pre-registration",
    group: "Measuring",
    short: "A short text, frozen before anything is assigned, saying what is measured and how the result will be read, so it cannot be read whichever way looks best afterwards.",
  },
  speedup: {
    name: "speed-up",
    group: "Measuring",
    short: "Unseen-test score per hour of study with Margin, divided by the same for the reading-only chapter of the pair. Above 1× means Margin taught more per hour.",
    more: "Pairs are combined by their geometric mean, and the 95% interval comes from resampling the pairs.",
  },
  kill_rule: {
    name: "decision rule",
    group: "Measuring",
    short: "Fixed when you register: if the speed-up is below a set level after a set number of weeks, the experiment says to cut Margin back to the parts that helped. Also called the kill rule.",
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
    short: "Work Margin does on its own, such as reading a book or writing questions. It can take minutes, and it picks up where it left off if interrupted.",
  },
  interests: {
    name: "interests",
    group: "Behind the scenes",
    short: "A few lines on your work and what you care about. Missions are set in situations from them. Optional, and only ever sent with a request to write a mission.",
  },
  usage: {
    name: "usage",
    group: "Behind the scenes",
    short: "How much model time Margin has used. Writing and checking material is the expensive part; reading and practice cost very little.",
  },
} satisfies Record<string, GlossaryEntry>;

export type TermKey = keyof typeof GLOSSARY;

export const GLOSSARY_GROUPS: GlossaryEntry["group"][] = ["Material", "Your knowledge", "Reading and practice", "Planning", "Measuring", "Behind the scenes"];

// ----- the plain names for the server's own vocabulary -----

/** A concept's status (the API's MasteryState). */
export const STATUS_NAME = { unknown: "not seen yet", cleared: "known", borderline: "shaky", not_mastered: "not known yet" } as const;
export const STATUS_TERM = { unknown: "not_seen", cleared: "known", borderline: "shaky", not_mastered: "not_known" } as const satisfies Record<string, TermKey>;

/** Recall chance in four bands (the API's Weather); "fog" is a concept never reviewed. */
export const RECALL_NAME = { clear: "fresh", cloudy: "fading", rain: "slipping", storm: "likely forgotten", fog: "not reviewed yet" } as const;
export const RECALL_RANGE = { clear: "90% or better", cloudy: "75 to 90%", rain: "50 to 75%", storm: "below 50%", fog: "no review yet" } as const;
