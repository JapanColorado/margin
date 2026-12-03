// Today, the page opened every day, kept short (the owner's choice, 3 December 2026): what is waiting
// in Practice across every book and deck with Start practice and Continue reading; the streak, daily
// goal and XP (rewards.py, which Settings can switch off); one line per book in progress (the next
// section to read, or why there is none, what waits in Practice for it, and ▶ to practise it); the
// decks, each with its ▶; and offline practice once, for the scope Practice's picker remembers
// (offline/OfflinePanel.tsx). Without a connection: the questions kept for it. A book's plan and
// preparing ahead are on its own page (components/BookStanding.tsx, on the concept map); the coming
// week and the practice calendar on Stats; unseen tests and the placement quiz are reached from the
// book. A missed day is planned around; a streak freeze covers one by itself.
import { useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api, PracticeScopes, TodayBook, TodayRead, TodayView } from "../api";
import { blockedOnPreparing, usePrepare } from "../components/BookStanding";
import { ErrorNote, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { lastBook, rememberBook } from "../lib/book";
import { fmtDay } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { unreachable, useOnline } from "../lib/online";
import { OfflineHome, OfflineKeep } from "../offline/OfflinePanel";
import { isEmpty, rememberedScope } from "../practice/scope";
import { countsLine, practiceUrl, waitingTotal } from "./Practice";
import { PlayerBar } from "../practice/rewards";
import "../styles/learn.css";
import "../styles/today.css";
import "../styles/practice.css";

export function TodayPage() {
  const today = useAsync(() => api.today(), []);
  // Back online: ask the server again (and the offline panel gives way to the real page).
  const online = useOnline();
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) today.reload();
    wasOnline.current = online;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online]);

  const rewards = useAsync(() => api.rewards().catch(() => null), []);
  const scopes = useAsync(() => api.practiceScopes().catch(() => null), []);
  if (today.loading && !today.data) return <Spinner />;
  // No connection, or no answer from the server: what is stored on the device is what there is.
  if (!online || (today.error && unreachable(today.error))) return <OfflineHome title="Today" error={today.error ?? "This device is offline."} onRetry={today.reload} />;
  if (today.error || !today.data) return <ErrorNote error={today.error ?? "Not found"} onRetry={today.reload} />;
  const t = today.data;

  return (
    <div className="page-narrow today" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>Today</h1>
          <p className="muted">{fmtDay(t.day)}</p>
        </div>
      </div>
      <ScreenIntro id="today" title="Read, or practise">
        <p>
          <b>Read</b> opens the next section of your book, in the author's own words, with questions between its paragraphs. <b>Practice</b> asks one question at a time: whatever is <Term k="due">due</Term>, from your concepts and your{" "}
          <Term k="card">cards</Term>, then problems on what you have just read, then a few <Term k="new_card">new cards</Term>. Do either, both, or neither; a missed day is simply planned around.
        </p>
      </ScreenIntro>
      <TodayPractice t={t} />
      {rewards.data?.enabled && <PlayerBar r={rewards.data} compact />}
      {t.books.length > 0 ? (
        <BookList books={t.books} onChanged={today.reload} />
      ) : (
        !scopes.data?.decks.length && (
          <div className="empty" data-testid="today-empty">
            No book is ready to read yet. Add a textbook in the <Link to="/">Library</Link>, or pick one from its shelf of starters.
          </div>
        )
      )}
      {scopes.data && scopes.data.decks.length > 0 && <DeckList scopes={scopes.data} />}
      <TodayOffline t={t} onSynced={() => (today.reload(), rewards.reload())} />
    </div>
  );
}

/** Whether a section's title says its chapter already ("Chapter 1 Probability and Events"), or it has none. */
const namesChapter = (r: Pick<TodayRead, "chapter_number" | "unit_title">) => r.chapter_number === null || /^chapter\s*\d/i.test(r.unit_title);
/** A section, short: its title, after its chapter when the title does not say it ("6.1 …" does). */
const sectionName = (r: TodayRead) => (namesChapter(r) || /^\d/.test(r.unit_title) ? r.unit_title : `Chapter ${r.chapter_number} · ${r.unit_title}`);

/** What is waiting everywhere, Start practice, and the next section to read. */
function TodayPractice({ t }: { t: TodayView }) {
  const c = t.practice;
  const total = waitingTotal(c);
  const last = lastBook();
  const reading = t.books.find((b) => b.read && b.book_id === last) ?? t.books.find((b) => b.read);
  return (
    <section className="card practice-hero today-hero" data-testid="today-practice">
      <div className="hero-counts">
        <div className="big-count">
          <span className={`big-n due-c${c.due + c.cards_due + c.practice + c.prove ? "" : " is-zero"}`} data-testid="today-due">
            {c.due + c.cards_due + c.practice + c.prove}
          </span>
          <span className="big-l">waiting</span>
        </div>
        <div className="big-count">
          <span className={`big-n new-c${c.cards_new ? "" : " is-zero"}`} data-testid="today-new">
            {c.cards_new}
          </span>
          <span className="big-l">new cards</span>
        </div>
      </div>
      <p className="muted small" data-testid="today-counts">
        {countsLine(c)}
      </p>
      <div className="hero-actions">
        <Link className={`btn btn-large${total ? " btn-primary" : ""}`} to={practiceUrl({})} data-testid="today-start">
          Start practice
        </Link>
        {reading?.read && (
          <Link className={`btn btn-large${total ? "" : " btn-primary"}`} to={`/read/${reading.read.unit_id}`} onClick={() => rememberBook(reading.book_id)} data-testid="today-continue">
            Continue reading
          </Link>
        )}
      </div>
      {reading?.read && (
        <p className="muted small" style={{ margin: "8px 0 0" }}>
          Next to read: {t.books.length > 1 ? `${reading.title}, ` : ""}
          {namesChapter(reading.read) ? "" : `chapter ${reading.read.chapter_number}, `}
          {reading.read.unit_title}
        </p>
      )}
    </section>
  );
}

/** The books in progress, one line each, most recently used first. */
function BookList({ books, onChanged }: { books: TodayBook[]; onChanged: () => void }) {
  return (
    <div className="card card-flat book-list" data-testid="today-books">
      <div className="today-line-head">
        <h3>Books</h3>
      </div>
      {books.map((b) => (
        <BookRow key={b.book_id} book={b} onChanged={onChanged} />
      ))}
    </div>
  );
}

/**
 * One book: its title (to its page), the next section as a link that opens it, or why there is
 * none (being prepared, Prepare now, all read, nothing ready), what waits in Practice for it, and ▶.
 */
function BookRow({ book: b, onChanged }: { book: TodayBook; onChanged: () => void }) {
  const p = b.practice;
  const due = p.due + p.cards_due + p.practice + p.prove;
  const plain = b.mode === "read";
  const blocked = blockedOnPreparing(b);
  // Only a book with nothing to read waits on its job: Today is read again when it stops.
  const prep = usePrepare(b, onChanged, b.read === null && !plain);
  const allRead = b.plan.forecast.n_remaining === 0 || (b.concepts.total > 0 && b.concepts.learned >= b.concepts.total);
  const remember = () => rememberBook(b.book_id);
  return (
    <div className="book-row" data-book-id={b.book_id}>
      <Link className="book-row-title" to={`/books/${b.book_id}/graph`} onClick={remember} title={b.title}>
        {b.title}
      </Link>
      <span className="book-row-next" data-testid="book-next">
        {b.read ? (
          <>
            <span className="muted">Next: </span>
            <Link to={`/read/${b.read.unit_id}`} onClick={remember} data-testid="book-read">
              {sectionName(b.read)}
            </Link>
            {plain && (
              <span className="muted small" data-testid="book-read-only">
                {" "}
                · <Term k="read_only">read only</Term>
              </span>
            )}
          </>
        ) : plain ? (
          <span className="muted">Every section is read</span>
        ) : prep.running ? (
          <span className="muted" data-testid="book-preparing">
            Next: being <Term k="prepared">prepared</Term>…
          </span>
        ) : blocked ? (
          <>
            <span className="muted">
              Next: not <Term k="prepared">prepared</Term> yet{" "}
            </span>
            <button className="btn btn-small" disabled={prep.busy} onClick={() => void prep.prepare()} data-testid="book-prepare">
              Prepare now
            </button>
          </>
        ) : allRead ? (
          <span className="muted">Everything in your goal is read</span>
        ) : (
          <span className="muted">
            Nothing ready to read
            <Hint text="What comes next needs a concept you have not learned yet, or its chapter is not prepared. The book's map shows its chapters; any chapter prepared can be read from there." />
          </span>
        )}
        {prep.note && <span className="field-hint"> {prep.note}</span>}
        {prep.error && <span className="field-error"> {prep.error}</span>}
      </span>
      <span className="book-row-count" data-testid="book-waiting">
        {due + p.cards_new === 0 ? (
          <span className="muted">nothing waiting</span>
        ) : (
          <>
            <b className={`due-c${due ? "" : " is-zero"}`}>{due}</b> waiting
            {p.cards_new > 0 && (
              <>
                {" · "}
                <b className="new-c">{p.cards_new}</b> new
              </>
            )}
          </>
        )}
      </span>
      <Link className="btn btn-small btn-ghost deck-play" to={practiceUrl({ books: [b.book_id] })} onClick={remember} aria-label={`Practise ${b.title}`} data-testid="book-play">
        ▶
      </Link>
    </div>
  );
}

/** Offline practice, once: for the scope Practice's picker remembers on this device. */
function TodayOffline({ t, onSynced }: { t: TodayView; onSynced: () => void }) {
  const [scope] = useState(rememberedScope);
  return <OfflineKeep scope={scope} counts={isEmpty(scope) ? t.practice : undefined} onSynced={onSynced} compact />;
}

/** The decks, with what is waiting in each and a button that starts it straight away. */
function DeckList({ scopes }: { scopes: PracticeScopes }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const kids = (id: number | null) => scopes.decks.filter((d) => d.parent_id === id);
  const rows: { d: PracticeScopes["decks"][number]; depth: number }[] = [];
  const add = (id: number | null, depth: number) => {
    for (const d of kids(id)) {
      rows.push({ d, depth });
      if (open.has(d.id)) add(d.id, depth + 1);
    }
  };
  add(null, 0);
  return (
    <div className="card card-flat deck-list" data-testid="today-decks">
      <div className="today-line-head">
        <h3>
          <Term k="deck">Decks</Term>
        </h3>
        <Link className="btn btn-small" to="/practice">
          Pick what to practise
        </Link>
      </div>
      <div className="picker-head" aria-hidden="true">
        <span className="picker-name">Deck</span>
        <span className="picker-n">Due</span>
        <span className="picker-n">New</span>
        <span />
      </div>
      {rows.map(({ d, depth }) => {
        const has = kids(d.id).length > 0;
        return (
          <div className="deck-row" key={d.id} data-deck={d.id} style={{ paddingLeft: depth * 16 }}>
            {has ? (
              <button
                type="button"
                className="picker-twist"
                aria-expanded={open.has(d.id)}
                aria-label={open.has(d.id) ? `Close ${d.short}` : `Open ${d.short}`}
                onClick={() => {
                  const next = new Set(open);
                  if (next.has(d.id)) next.delete(d.id);
                  else next.add(d.id);
                  setOpen(next);
                }}
              >
                {open.has(d.id) ? "▾" : "▸"}
              </button>
            ) : (
              <span className="picker-twist-gap" />
            )}
            <span className="picker-name" title={d.name}>
              {d.short}
            </span>
            <span className={`picker-n picker-due${d.due ? "" : " is-zero"}`}>{d.due}</span>
            <span className={`picker-n picker-new${d.new ? "" : " is-zero"}`}>{d.new}</span>
            <Link className="btn btn-small btn-ghost deck-play" to={practiceUrl({ decks: [d.id] })} aria-label={`Practise ${d.name.replace(/::/g, " › ")}`} title="Practise this deck now" data-testid="deck-play">
              ▶
            </Link>
          </div>
        );
      })}
    </div>
  );
}

// ---------- /progress and /map without a book ----------

/** Sends the bare route to the last-used book, the only book, or a short list to pick from. */
export function BookRedirect({ to }: { to: "progress" | "graph" }) {
  const books = useAsync(() => api.books(), []);
  if (books.loading && !books.data) return <Spinner />;
  // Offline, the list of books cannot be had: go to the book last worked in (its Today page
  // knows what is stored on the device).
  if (books.error && unreachable(books.error) && lastBook() !== null) return <Navigate replace to={`/books/${lastBook()}/${to}`} />;
  if (books.error) return <ErrorNote error={books.error} onRetry={books.reload} />;
  const list = books.data ?? [];
  const last = lastBook();
  const target = list.find((b) => b.id === last) ?? (list.length === 1 ? list[0] : null);
  if (target) return <Navigate replace to={`/books/${target.id}/${to}`} />;
  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>{to === "progress" ? "Progress" : "Map"}</h1>
          <p className="muted">{list.length ? "Pick a book." : "There are no books yet."}</p>
        </div>
      </div>
      {list.length === 0 ? (
        <div className="empty">
          Add a textbook in the <Link to="/">Library</Link> first.
        </div>
      ) : (
        <div className="entries">
          {list.map((b) => (
            <Link key={b.id} to={`/books/${b.id}/${to}`} className="entry" data-pick-book={b.id}>
              <span className="entry-title">{b.title}</span>
              <span className="entry-text">
                {b.author ? `${b.author} · ` : ""}
                {b.graph.n_nodes} concepts
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- /reader: the Reader's entry in the navigation ----------

/** Opens the next section to read: in the book last worked in, else the first book with one. */
export function ReaderRedirect() {
  const today = useAsync(() => api.today(), []);
  if (today.loading && !today.data) return <Spinner />;
  if (today.error) return <ErrorNote error={today.error} onRetry={today.reload} />;
  const books = today.data?.books ?? [];
  const last = lastBook();
  const next = books.find((b) => b.read && b.book_id === last) ?? books.find((b) => b.read);
  if (next?.read) return <Navigate replace to={`/read/${next.read.unit_id}`} />;
  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>Reader</h1>
          <p className="muted">Nothing new is ready to read.</p>
        </div>
      </div>
      {books.length === 0 ? (
        <div className="empty" data-testid="reader-empty">
          Add a textbook in the <Link to="/">Library</Link> first, or pick one from its shelf of starters.
        </div>
      ) : (
        <>
          <p className="muted" data-testid="reader-empty">
            What comes next needs a concept you have not learned yet, or its chapter is not prepared. A book's map shows its chapters; any chapter prepared can be read from there.
          </p>
          <div className="entries">
            {books.map((b) => (
              <Link key={b.book_id} to={`/books/${b.book_id}/graph`} className="entry">
                <span className="entry-title">{b.title}</span>
                <span className="entry-text">
                  {b.concepts.learned} of {b.concepts.total} concepts learned
                </span>
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
