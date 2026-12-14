// How Margin works: the whole loop on one page, then every term the interface uses.
// The term popovers link here (/help#<term key>).
import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { GLOSSARY, GLOSSARY_GROUPS, GlossaryEntry } from "../lib/glossary";
import "../styles/help.css";

const STEPS: { title: string; text: string; where?: { to: string; label: string } }[] = [
  {
    title: "Add a book",
    text: "Upload a PDF or EPUB, keep a web page, or pick a starter book. For a book you study, Margin maps its concepts: the ideas and methods it teaches, chapter by chapter, and which build on which.",
    where: { to: "/", label: "Library" },
  },
  {
    title: "Margin prepares ahead",
    text: "As you read, Margin writes the questions between the paragraphs and practice problems on each concept, a section or two ahead of you, within a daily budget. Every answer is worked out two independent ways, and a question is used only when both agree.",
    where: { to: "/", label: "Library" },
  },
  {
    title: "Say what you already know (optional)",
    text: "A short placement quiz finds the concepts you already have, so that reading starts where you are. A book's page offers it.",
    where: { to: "/", label: "Library" },
  },
  {
    title: "Read, then practise",
    text: "Today has two doors. Reading opens the next section in the author's own words, with questions as you go: on what you have just read, a guess before the book gives a result, the steps of its worked examples. It carries on from the chapter you read last; a chapter opens once the chapters it builds on in the map are read, and one read elsewhere can be marked read on the book's page. Practice asks one question at a time: reviews that are due, then problems on what you have just read.",
    where: { to: "/today", label: "Today" },
  },
  {
    title: "Reviews come back just before you forget",
    text: "Margin estimates, for every concept and card, the chance you could still answer it. When that chance drops, it is due and comes back in Practice, a concept as a new question. Each success pushes the next review further away.",
    where: { to: "/stats", label: "Stats" },
  },
  {
    title: "Measure what stuck",
    text: "Some questions are never used for practice. They make up the unseen tests, taken once, days after a chapter. Their score is the honest measure of what you learned.",
    where: { to: "/tests", label: "Unseen tests" },
  },
];

const SCREENS: { to: string; name: string; text: string }[] = [
  { to: "/today", name: "Today", text: "Continue reading or start practice; what waits from your books and decks, your streak and daily goal." },
  { to: "/", name: "Library", text: "Your books, the last one read first. Add a book here; open one for its page: chapters, concept map, placement quiz, plan, mode and read-aloud audio. A chapter's page has its summary (its concepts and where you stand) and its sections." },
  { to: "/reader", name: "Reader", text: "The next section of the book you were reading, with questions between its paragraphs, notes, chats and read aloud." },
  { to: "/practice", name: "Practice", text: "One question at a time, concept problems and cards together, from everything or from the decks, books, chapters or topics you pick. A quick session is five questions or five minutes." },
  { to: "/cards", name: "Cards", text: "Your cards and decks: browse and search them, add cards, make a deck or improve one with Claude, and migrate from Anki." },
  { to: "/stats", name: "Stats", text: "How your cards are doing, what comes due, your rewards, and the way to each book's progress and the unseen tests." },
  { to: "/progress", name: "Progress", text: "Per book: how much you have learned, what you are about to forget, and how well you judge your own answers." },
  { to: "/map", name: "Map", text: "Per book: the concept map, chapter by chapter, and what each concept builds on." },
  { to: "/tests", name: "Unseen tests", text: "Tests on questions you have never practised. Taken once; you see the score only." },
  { to: "/settings", name: "Settings", text: "The cog in the top bar. General: theme, notifications, the daily reminder, time zone and the setup guide." },
  { to: "/settings/claude", name: "Claude", text: "Your Claude plan or an API key, what chats and preparing may spend, which model does which job, and usage so far." },
  { to: "/settings/studying", name: "Studying", text: "When concepts come up for review, the confidence taps, the placement quiz, how material is prepared, and the concepts' memory model." },
  { to: "/settings/practice", name: "Practice settings", text: "New cards a day, how well cards should be remembered, new versions of cards, rewards, and the cards' memory model." },
  { to: "/settings/read-aloud", name: "Read aloud", text: "The voice, its speed, skip silence, and Google Colab, which renders the audio." },
  { to: "/settings/books", name: "Books", text: "Start a book, or some of its chapters, over; reset XP and achievements." },
  { to: "/settings/system", name: "System", text: "Health checks, where the data is kept, the access token, and background jobs." },
];

export function HelpPage() {
  const loc = useLocation();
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
          <p className="muted">Read your book with questions as you go, then practise what you read.</p>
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
          <dd>The author's text explains an idea better than any summary. Answering as you read, and guessing a result before the book gives it, turns reading into something you do.</dd>
        </div>
        <div>
          <dt>Recall beats rereading</dt>
          <dd>Pulling an idea out of memory strengthens it; looking at it again does not. So a review is always a question, and a new one.</dd>
        </div>
        <div>
          <dt>Space it out</dt>
          <dd>A review does the most good just before you would forget. Margin times each one, so a few minutes a day keeps a whole book.</dd>
        </div>
      </dl>

      <h2>What each screen is for</h2>
      <p className="muted" data-testid="help-menus">
        Right-click anything in a list (a book, a chapter, a deck, a card, a chat) for what you can do with it; on a phone, press and hold it. Double-click a book's title on its page to rename it.
      </p>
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

      <h2>Every term, in plain words</h2>
      <p className="muted">A dotted underline elsewhere in Margin opens the same explanation.</p>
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
