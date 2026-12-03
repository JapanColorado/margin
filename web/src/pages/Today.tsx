// Today: what is waiting in Practice across every book and deck, with Start practice and
// Continue reading; the streak, daily goal and XP (rewards.py, which Settings can switch off); then
// two doors for each book in progress (Read opens the next unit, Practice starts that book's
// questions and cards), its plan, the decks with a button that starts each straight away, the coming
// week's forecast and the practice calendar; offline practice once, for the scope Practice's picker
// remembers (offline/OfflinePanel.tsx), and without a connection the questions kept for it. A missed
// day is planned around; a streak freeze covers one by itself. Unseen tests and the placement quiz
// are on the book's page.
import { useEffect, useRef } from "react";
import { Link, Navigate } from "react-router-dom";
import { api, PracticeScopes, TodayBook, TodayView } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { lastBook, rememberBook } from "../lib/book";
import { errText, fmtDay, fmtMinutes, fmtUsd, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { unreachable, useOnline } from "../lib/online";
import { OfflineHome, OfflineKeep } from "../offline/OfflinePanel";
import { isEmpty, rememberedScope } from "../practice/scope";
import { PlanForecastLine } from "../components/summary";
import { PartIcon } from "../session/common";
import { useState } from "react";
import { countsLine, practiceUrl, waitingTotal } from "./Practice";
import { ForecastStrip, Heatmap, PlayerBar } from "../practice/rewards";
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
      {rewards.data?.enabled && <PlayerBar r={rewards.data} />}
      {t.books.length === 0 ? (
        !scopes.data?.decks.length && (
          <div className="empty" data-testid="today-empty">
            No book is ready to read yet. Add a textbook in the <Link to="/">Library</Link>, or pick one from its shelf of starters.
          </div>
        )
      ) : (
        t.books.map((b) => <BookDoors key={b.book_id} book={b} many={t.books.length > 1} onChanged={today.reload} />)
      )}
      {scopes.data && scopes.data.decks.length > 0 && <DeckList scopes={scopes.data} />}
      <TodayOffline t={t} onSynced={() => (today.reload(), rewards.reload())} />
      <ForecastStrip days={t.forecast} title="The coming week" />
      {rewards.data && (
        <div className="card card-flat" data-testid="calendar">
          <h3 className="due-title">
            Practice calendar
            <Hint text="Each square is a day, a column a week: the darker, the more questions answered. A day a streak freeze covered is outlined." />
          </h3>
          <Heatmap heat={rewards.data.heat} />
        </div>
      )}
    </div>
  );
}

/** What is waiting everywhere, Start practice, and the next section to read. */
/** Whether a section's title says its chapter already ("Chapter 1 Probability and Events"), or it has none. */
const namesChapter = (r: { chapter_number: number | null; unit_title: string }) => r.chapter_number === null || /^chapter\s*\d/i.test(r.unit_title);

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

/** Offline practice, once: for the scope Practice's picker remembers on this device. */
function TodayOffline({ t, onSynced }: { t: TodayView; onSynced: () => void }) {
  const [scope] = useState(rememberedScope);
  return <OfflineKeep scope={scope} counts={isEmpty(scope) ? t.practice : undefined} onSynced={onSynced} />;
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

function BookDoors({ book: b, many, onChanged }: { book: TodayBook; many: boolean; onChanged: () => void }) {
  const p = b.practice;
  const waiting = waitingTotal(p);
  const blocked = b.read === null && b.stock.read_needed > 0;
  const needed = b.stock.review_needed + b.stock.study_needed + b.stock.read_needed;
  return (
    <section className="today-book" data-book-id={b.book_id} aria-label={b.title}>
      {many && (
        <h2 className="today-book-title">
          <Link to={`/books/${b.book_id}/graph`} onClick={() => rememberBook(b.book_id)}>
            {b.title}
          </Link>
        </h2>
      )}
      <div className="doors">
        {blocked ? (
          <MaterialCard today={b} blocking onChanged={onChanged} />
        ) : (
          <div className="card door" data-part="concept" data-testid="door-read">
            <div className="door-head">
              <span className="door-icon">
                <PartIcon part="concept" />
              </span>
              <h3>Read</h3>
            </div>
            {b.read ? (
              <>
                <p className="door-what">
                  {namesChapter(b.read) ? "" : `Chapter ${b.read.chapter_number} · `}
                  {b.read.unit_title}
                </p>
                <p className="muted small door-detail">
                  About {fmtMinutes(b.read.est_minutes)}
                  {b.read.new_concepts.length ? ` · new: ${b.read.new_concepts.slice(0, 3).join(", ")}${b.read.new_concepts.length > 3 ? ", …" : ""}` : ""}
                </p>
                <Link className="btn btn-primary btn-large" to={`/read/${b.read.unit_id}`} onClick={() => rememberBook(b.book_id)} data-testid="continue-reading">
                  Continue reading
                </Link>
              </>
            ) : (
              <>
                <p className="muted door-detail">{b.concepts.total && b.concepts.learned >= b.concepts.total ? "You have read everything in your goal." : "Nothing new is ready to read: what comes next needs a concept you have not learned yet, or its chapter is not prepared."}</p>
                <Link className="btn btn-large" to={`/books/${b.book_id}/graph`}>
                  Open the map
                </Link>
              </>
            )}
          </div>
        )}
        <div className="card door" data-part="apply" data-testid="door-practice">
          <div className="door-head">
            <span className="door-icon">
              <PartIcon part="apply" />
            </span>
            <h3>
              <Term k="practice">Practice</Term>
            </h3>
          </div>
          <p className="door-what" data-testid="practice-waiting">
            {waiting ? `${waiting} waiting` : "Nothing waiting"}
          </p>
          <p className="muted small door-detail">
            {waiting
              ? [
                  p.due ? `${plural(p.due, "concept")} due for review` : "",
                  p.practice ? `${p.practice} just read` : "",
                  p.prove ? `${p.prove} to confirm` : "",
                  p.cards_due ? `${plural(p.cards_due, "card")} due` : "",
                  p.cards_new ? plural(p.cards_new, "new card") : "",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : p.answered_today
                ? `${plural(p.answered_today, "question")} answered today.`
                : "Read on, and the problems on what you read come here."}
          </p>
          <Link className={`btn btn-large${waiting ? " btn-primary" : ""}`} to={`/practice?book=${b.book_id}`} onClick={() => rememberBook(b.book_id)} data-testid="start-practice">
            Start practice
          </Link>
        </div>
      </div>
      <PlanLine book={b} />
      {!blocked && (needed > 0 || b.stock.job_id !== null) && <MaterialCard today={b} blocking={false} onChanged={onChanged} />}
    </section>
  );
}

function PlanLine({ book: b }: { book: TodayBook }) {
  const p = b.plan;
  return (
    <div className="card card-flat today-line" data-testid="plan-card">
      <div className="today-line-head">
        <h3>
          <Term k="plan">Plan</Term>
        </h3>
        <Link className="btn btn-small" to={`/books/${b.book_id}/plan`}>
          {p.is_default ? "Set a plan" : "Edit plan"}
        </Link>
      </div>
      <PlanForecastLine forecast={p.forecast} examDate={p.exam_date} />
      <p className="muted small" style={{ margin: "6px 0 0" }} data-testid="plan-details">
        {plural(b.concepts.learned, "concept")} learned of {b.concepts.total} · {p.daily_minutes} min a day, {p.days_per_week} {p.days_per_week === 1 ? "day" : "days"} a week
        {p.exam_date ? ` · exam ${fmtDay(p.exam_date, false)}` : ""}.
      </p>
    </div>
  );
}

function stillNeeded(t: TodayBook): string {
  const parts: string[] = [];
  if (t.stock.study_needed > 0) parts.push(`${plural(t.stock.study_needed, "concept")} to study`);
  if (t.stock.review_needed > 0) parts.push(`${plural(t.stock.review_needed, "review question")}`);
  if (t.stock.read_needed > 0) parts.push(`the questions for your next sections of the book (${plural(t.stock.read_needed, "concept")} to come)`);
  return parts.join(", ");
}

function MaterialCard({ today: t, blocking, onChanged }: { today: TodayBook; blocking: boolean; onChanged: () => void }) {
  const [jobId, setJobId] = useState<number | null>(t.stock.job_id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const job = useAsync(() => (jobId !== null ? api.job(jobId) : Promise.resolve(null)), [jobId]);
  const running = !!job.data && isActive(job.data);
  useInterval(() => job.reload(), 2000, running);
  useEffect(() => {
    if (t.stock.job_id !== null) setJobId(t.stock.job_id);
  }, [t.stock.job_id]);
  // When the job settles, Today has changed: more is ready to learn.
  const status = job.data?.status;
  useEffect(() => {
    if (status === "done" || status === "error" || status === "cancelled") onChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const prepare = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await api.prepare(t.book_id);
      if (r.job_id === null) setNote("Nothing needs preparing right now.");
      else setJobId(r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // Nothing new can be read until the next section's questions are written.
  const waiting = t.read === null && t.stock.read_needed > 0;
  const n = t.stock.read_needed;
  const needed = t.stock.review_needed + t.stock.study_needed + t.stock.read_needed;
  // In the Read door's place it is the book's main card; otherwise one of the small ones below.
  const Heading = blocking ? "h2" : "h3";
  return (
    <div className={`card${blocking ? "" : " card-flat"}`} data-testid="material-card">
      <Heading>{running ? "The next concepts are being prepared" : waiting ? "The next concepts have to be prepared first" : "Preparing ahead"}</Heading>
      {waiting ? (
        <p>
          {plural(n, "concept")} {n === 1 ? "is" : "are"} next, but {n === 1 ? "its" : "their"} questions are not <Term k="prepared">prepared</Term> yet.{" "}
          {blocking ? "Until they are, there is nothing new to read." : "Practice can go ahead meanwhile."}
        </p>
      ) : (
        <p className="muted">Questions for the next concepts and fresh review questions are prepared ahead of time, in the background.</p>
      )}
      {job.data && <JobCard job={job.data} onChanged={() => job.reload()} />}
      {note && <div className="field-hint">{note}</div>}
      {error && <div className="field-error">{error}</div>}
      {!running && (waiting || needed > 0) && (
        <div className="actions">
          <button className={`btn${blocking ? " btn-primary" : ""}`} disabled={busy} onClick={() => void prepare()}>
            Prepare now
          </button>
        </div>
      )}
        <p className="muted small" style={{ margin: "10px 0 0" }}>
          {t.stock.auto ? "Preparing normally happens by itself as you read on, within a daily budget" : "Automatic preparing is switched off in the configuration"}
          {t.stock.spent_today_usd > 0 ? ` (${fmtUsd(t.stock.spent_today_usd)} used today)` : ""}. “Prepare now” starts straight away, ignoring the budget. It takes a few minutes and uses your Claude access.
          {needed > 0 ? ` Still needed: ${stillNeeded(t)}.` : ""}
        </p>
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
