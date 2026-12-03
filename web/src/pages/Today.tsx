// Today: two doors for each book in progress. Read opens the next unit of the book; Practice
// starts the queue of questions waiting (due reviews, then problems on what was just read). Below
// them, the plan's finish date and the reviews coming due this week. No streaks and no nagging: a
// missed day is simply planned around. Unseen tests and the placement quiz are on the book's page.
import { useEffect, useRef } from "react";
import { Link, Navigate } from "react-router-dom";
import { api, TodayBook } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { lastBook, rememberBook } from "../lib/book";
import { errText, fmtDay, fmtMinutes, fmtUsd, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { unreachable, useOnline } from "../lib/online";
import { OfflineTile, OfflineToday } from "../offline/OfflinePanel";
import { PlanForecastLine } from "../components/summary";
import { PartIcon } from "../session/common";
import { useState } from "react";
import "../styles/learn.css";
import "../styles/today.css";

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

  if (today.loading && !today.data) return <Spinner />;
  // No connection, or no answer from the server: what is stored on the device is what there is.
  if (!online || (today.error && unreachable(today.error))) return <OfflineToday error={today.error ?? "This device is offline."} onRetry={today.reload} />;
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
          <b>Read</b> opens the next section of your book, in the author's own words, with questions between its paragraphs. <b>Practice</b> asks one question at a time: <Term k="review">reviews</Term> that are <Term k="due">due</Term>, then
          problems on what you have just read. Do either, both, or neither; a missed day is simply planned around.
        </p>
      </ScreenIntro>
      {t.books.length === 0 ? (
        <div className="empty" data-testid="today-empty">
          No book is ready to read yet. Add a textbook in the <Link to="/">Library</Link>, or pick one from its shelf of starters.
        </div>
      ) : (
        t.books.map((b) => <BookDoors key={b.book_id} book={b} many={t.books.length > 1} onChanged={today.reload} />)
      )}
    </div>
  );
}

function BookDoors({ book: b, many, onChanged }: { book: TodayBook; many: boolean; onChanged: () => void }) {
  const p = b.practice;
  const waiting = p.due + p.practice + p.prove;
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
                  {b.read.chapter_number !== null ? `Chapter ${b.read.chapter_number} · ` : ""}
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
            {waiting ? plural(waiting, "concept") + " waiting" : "Nothing waiting"}
          </p>
          <p className="muted small door-detail">
            {waiting
              ? [p.due ? `${p.due} due for review` : "", p.practice ? `${p.practice} just read` : "", p.prove ? `${p.prove} to confirm` : ""].filter(Boolean).join(" · ")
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
      <DueStrip days={b.due_forecast} />
      {!blocked && (needed > 0 || b.stock.job_id !== null) && <MaterialCard today={b} blocking={false} onChanged={onChanged} />}
      <ul className="entries today-more">
        <OfflineTile bookId={b.book_id} onSynced={onChanged} />
      </ul>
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

function DueStrip({ days }: { days: { date: string; n_due: number }[] }) {
  if (!days.length) return null;
  const max = Math.max(1, ...days.map((d) => d.n_due));
  return (
    <div className="card card-flat">
      <h3 className="due-title">
        Reviews coming due
        <Hint text="Today's bar includes anything overdue. A day you skip is not lost: its reviews wait in Practice." />
      </h3>
      <div className="due-strip" role="img" aria-label={`Reviews due over the next ${days.length} days: ${days.map((d) => d.n_due).join(", ")}`}>
        {days.map((d, i) => (
          <div className="due-day" key={d.date}>
            <span className="due-n">{d.n_due}</span>
            <span className="due-bar">
              <i style={{ height: `${(d.n_due / max) * 100}%` }} />
            </span>
            <span className="due-label">{i === 0 ? "today" : new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" })}</span>
          </div>
        ))}
      </div>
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
