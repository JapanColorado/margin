// How Margin works: the whole loop on one page, then every term the interface uses.
// The term popovers and first-visit cards link here (/help#<term key>).
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { resetIntros } from "../components/help";
import { GLOSSARY, GLOSSARY_GROUPS, GlossaryEntry } from "../lib/glossary";
import "../styles/help.css";

const STEPS: { title: string; text: string; where?: { to: string; label: string } }[] = [
  {
    title: "Add a textbook",
    text: "Upload a PDF or EPUB, or pick a starter book (those come ready). For your own book, press Map its concepts: Margin reads it and lists its concepts, the individual ideas and methods, chapter by chapter, and which ones depend on which.",
    where: { to: "/", label: "Library" },
  },
  {
    title: "Prepare a chapter",
    text: "Open the book from the Library and press Prepare on a chapter. Margin writes the questions set between its paragraphs, practice problems for each concept and placement questions. Every answer is worked out two independent ways before you see it, and the question is thrown away unless both agree. It takes a few minutes per chapter, uses model time and runs in the background. As you read on, Margin also writes material for the next few concepts by itself, within a daily budget.",
    where: { to: "/", label: "Library" },
  },
  {
    title: "Say what you already know (optional)",
    text: "A short placement quiz finds the concepts you already have, so that reading starts where you actually are. A book's page offers it once its first chapter is ready, and a short top-up for each chapter you prepare later.",
    where: { to: "/", label: "Library" },
  },
  {
    title: "Read, then practise",
    text: "Today has two doors. Continue reading opens the next section of your book in the author's own words, with questions as you go: one on what you have just read, a guess just before the book gives a result, problems in the steps of its worked examples. Start practice asks one question at a time: reviews that are due, then problems on what you have just read. From a concept on the map you can also argue with the apprentice or try a mission.",
    where: { to: "/today", label: "Today" },
  },
  {
    title: "Reviews come back just before you forget",
    text: "Margin estimates, for every concept, the chance you could still answer a question on it. When that chance drops, the concept is due and comes back in Practice as a fresh question. Each successful review pushes the next one further away.",
    where: { to: "/progress", label: "Progress" },
  },
  {
    title: "Measure what stuck",
    text: "Some questions are set aside and never used for practice. They make up the unseen tests, which you take once, some days after studying a chapter. Their score is the honest measure of what you learned.",
    where: { to: "/tests", label: "Unseen tests" },
  },
];

const SCREENS: { to: string; name: string; text: string }[] = [
  { to: "/today", name: "Today", text: "Continue reading, or start practice. What is waiting from your books and your cards, your streak and daily goal, your decks, the coming week and the practice calendar." },
  { to: "/", name: "Library", text: "Your books, the one you read last first, each with where you are and one main button. Add a book here; open one for its page: its chapters (prepare one, open one), its concept map, placement quiz, plan and mode." },
  { to: "/reader", name: "Reader", text: "The next section of the book you were reading, in the author's own words, with questions between its paragraphs." },
  { to: "/practice", name: "Practice", text: "One question at a time: concept problems and cards together. Pick decks, books, chapters or sections, or practise everything; a quick session is five questions or five minutes." },
  { to: "/stats", name: "Stats", text: "How your cards are doing (answers, retention, what comes due), your rewards, and the way to each book's Progress page and the unseen tests." },
  { to: "/progress", name: "Progress", text: "From Stats or a book: how much you have learned, what you are about to forget, and how well you judge your own answers. Unseen tests and the experiments are here too." },
  { to: "/map", name: "Map", text: "From a book's page: the concept map, every concept in the book, chapter by chapter, and what each one builds on." },
  { to: "/tests", name: "Unseen tests", text: "Tests on questions you have never practised. Taken once, score only." },
  { to: "/settings", name: "Settings", text: "The cog in the top bar: theme, notifications, time zone and your interests (for the missions)." },
  { to: "/settings/claude", name: "Claude", text: "In Settings. Your Claude plan or an API key, the key chats use and what they may spend a month, what preparing may spend, which model does which job, and usage so far." },
  { to: "/settings/studying", name: "Studying", text: "In Settings. When reviews come, what the confidence taps stand for, the apprentice, the placement quiz, how material is prepared, and the memory model." },
  { to: "/settings/practice", name: "Practice settings", text: "In Settings. New cards a day, how well you mean to remember cards, new versions of cards, rewards and the daily goal, and fitting the cards' memory model to your answers." },
  { to: "/settings/books", name: "Books", text: "In Settings. Start a book, or some of its chapters, over." },
  { to: "/settings/system", name: "System", text: "In Settings. Health checks, where the data is kept, the access token, and background jobs." },
];

export function HelpPage() {
  const loc = useLocation();
  const [reset, setReset] = useState(false);
  // Arriving from a popover (/help#due): bring that entry into view.
  useEffect(() => {
    const id = decodeURIComponent(loc.hash.slice(1));
    if (!id) return;
    document.getElementById(id)?.scrollIntoView({ block: "center" });
  }, [loc.hash]);
  const entries = Object.entries(GLOSSARY) as [string, GlossaryEntry][];
  return (
    <div className="page-narrow help-page" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>How Margin works</h1>
          <p className="muted">Margin teaches from your textbook: you read it with questions along the way, and practise what you read. It keeps track of what you know so that you do not have to.</p>
        </div>
      </div>

      <ol className="help-loop" data-testid="help-loop">
        {STEPS.map((s) => (
          <li key={s.title}>
            <h3>{s.title}</h3>
            <p>{s.text}</p>
            {s.where && (
              <p className="help-where">
                Where: <Link to={s.where.to}>{s.where.label}</Link>
              </p>
            )}
          </li>
        ))}
      </ol>

      <h2>The three ideas behind it</h2>
      <dl className="glossary">
        <div>
          <dt>Read the book, and answer as you go</dt>
          <dd>The author's own text explains an idea better than any summary of it. Answering a question on each part as you read, and guessing a result before the book gives it, turns reading into something you do.</dd>
        </div>
        <div>
          <dt>Recall beats rereading</dt>
          <dd>Pulling an idea out of memory strengthens it; looking at it again does not. So a review is always a question, and always a new one.</dd>
        </div>
        <div>
          <dt>Space it out</dt>
          <dd>A review does the most good just before you would forget. Margin times each one for you, so a few minutes a day is enough to keep a whole book.</dd>
        </div>
      </dl>

      <h2>What each screen is for</h2>
      <dl className="glossary">
        {SCREENS.map((s) => (
          <div key={s.to}>
            <dt>
              <Link to={s.to}>{s.name}</Link>
            </dt>
            <dd>{s.text}</dd>
          </div>
        ))}
      </dl>
      <p className="muted small" style={{ marginTop: 12 }}>
        Each screen introduces itself the first time you open it.{" "}
        {reset ? (
          "The introductions will show again."
        ) : (
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              resetIntros();
              setReset(true);
            }}
          >
            Show the introductions again
          </button>
        )}
      </p>

      <h2>Every term, in plain words</h2>
      <p className="muted">Words with a dotted underline anywhere in Margin can be hovered over or tapped for the same explanations.</p>
      {GLOSSARY_GROUPS.map((group) => (
        <section key={group}>
          <h3 style={{ marginTop: 22 }}>{group}</h3>
          <dl className="glossary" data-testid="glossary">
            {entries
              .filter(([, e]) => e.group === group)
              .map(([key, e]) => (
                <div key={key} id={key}>
                  <dt>{e.name}</dt>
                  <dd>{e.short}</dd>
                  {e.more && <dd className="glossary-more">{e.more}</dd>}
                </div>
              ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
