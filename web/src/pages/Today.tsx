// Today, for one book: what is due, what can be learned, the plan's forecast, and the way into
// the daily session and the small queues. No streaks and no nagging: a missed day is re-planned.
import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, DailySession, FrontierOption, Today } from "../api";
import { ErrorNote, Meter, Spinner, Stat } from "../components/controls";
import { CumulativeExam } from "../components/CumulativeExam";
import { isActive, JobCard } from "../components/JobCard";
import { lastBook, rememberBook } from "../lib/book";
import { errText, fmtDay, fmtMinutes, fmtPct, fmtUsd, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { unreachable, useOnline } from "../lib/online";
import { OfflineCard, OfflineToday } from "../offline/OfflinePanel";
import { PlanForecastLine, scoreVsForecast } from "../components/summary";
import { BLOCK_NAME } from "../session/common";
import "../styles/learn.css";
import "../styles/today.css";

export function TodayPage() {
  const bookId = Number(useParams().id);
  const today = useAsync(() => api.today(bookId), [bookId]);
  const book = useAsync(() => api.book(bookId), [bookId]);
  // The server refused to start a session (409): nothing is due and nothing new is ready.
  const [refused, setRefused] = useState<string | null>(null);
  useEffect(() => rememberBook(bookId), [bookId]);
  // Back online: ask the server again (and the offline panel gives way to the real page).
  const online = useOnline();
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) {
      today.reload();
      book.reload();
    }
    wasOnline.current = online;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online]);

  if (today.loading && !today.data) return <Spinner />;
  // No connection, or no answer from the server: what is stored on the device is what there is.
  if (!online || (today.error && unreachable(today.error))) return <OfflineToday bookId={bookId} error={today.error ?? "This device is offline."} onRetry={today.reload} />;
  if (today.error || !today.data) return <ErrorNote error={today.error ?? "Not found"} onRetry={today.reload} />;
  const t = today.data;
  const c = t.counts;
  const canStart = t.preview.blocks.some((b) => b.type !== "forecast" && b.type !== "close");
  const waiting = c.learnable === 0 && c.waiting_for_material > 0;

  return (
    <div className="page-narrow today" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / {book.data?.title ?? "…"}
      </div>
      <div className="page-head">
        <div>
          <h1>Today</h1>
          <p className="muted">{fmtDay(t.day)}</p>
        </div>
        <div className="linkrow">
          <Link className="btn btn-small" to={`/books/${bookId}/progress`}>
            Progress
          </Link>
          <Link className="btn btn-small" to={`/books/${bookId}/graph`}>
            Map
          </Link>
        </div>
      </div>

      {c.total === 0 ? (
        <div className="empty">
          This book has no knowledge map yet, so there is nothing to plan. Build the graph from the <Link to="/">Library</Link>.
        </div>
      ) : (
        <>
          <div className="stats" data-testid="today-counts">
            <Stat label="due for review" value={c.due} sub={c.prove > 0 ? `${c.prove} more to prove` : undefined} />
            <Stat label="ready to learn" value={c.learnable} sub={c.waiting_for_material > 0 ? `${c.waiting_for_material} waiting for material` : undefined} />
            <Stat label={`learned of ${c.total}`} value={c.learned} sub={<Meter value={c.learned} max={c.total} tone="info" />} />
            <Stat label={`mastered of ${c.total}`} value={c.mastered} sub={<Meter value={c.mastered} max={c.total} tone="ok" />} />
          </div>

          {t.session ? (
            <ContinueCard session={t.session} />
          ) : t.done_today ? (
            <DoneCard session={t.done_today} today={t} canStart={canStart} onRefused={setRefused} />
          ) : canStart ? (
            <StartCard today={t} onRefused={setRefused} />
          ) : !waiting ? (
            <div className="card">
              <h2>Nothing for today</h2>
              <p className="muted" style={{ margin: 0 }}>
                No review is due and nothing new is on your path. The next reviews are shown below.
              </p>
            </div>
          ) : null}

          {(waiting || refused !== null || t.stock.job_id !== null) && (
            <MaterialCard
              today={t}
              blocking={(waiting && !t.session && !canStart) || refused !== null}
              refused={refused}
              onChanged={() => {
                setRefused(null);
                today.reload();
              }}
            />
          )}

          <OfflineCard bookId={bookId} onSynced={today.reload} />
          <PlanCard today={t} />
          <EntryPoints today={t} />
          <details className="card card-flat more-card" data-testid="cumulative-card">
            <summary>Cumulative exam</summary>
            <CumulativeExam bookId={bookId} onReady={today.reload} />
          </details>
          <DueStrip days={t.due_forecast} />
        </>
      )}
    </div>
  );
}

function PlanCard({ today: t }: { today: Today }) {
  const p = t.plan;
  const whole = p.goal_chapter_ids.length === 0 && p.goal_node_ids.length === 0;
  const goal = whole ? "the whole book" : p.goal_chapter_ids.length ? plural(p.goal_chapter_ids.length, "chapter") : plural(p.goal_node_ids.length, "concept");
  return (
    <div className="card card-flat">
      <div className="card-head">
        <h3>Plan</h3>
        <Link className="btn btn-small" to={`/books/${t.book_id}/plan`}>
          {p.is_default ? "Set a plan" : "Edit plan"}
        </Link>
      </div>
      <PlanForecastLine forecast={p.forecast} examDate={p.exam_date} />
      <p className="muted small" style={{ margin: 0 }}>
        {p.is_default ? "Default plan" : "Goal"}: {goal} · {p.daily_minutes} min a day, {p.days_per_week} {p.days_per_week === 1 ? "day" : "days"} a week
        {p.exam_date ? ` · exam ${fmtDay(p.exam_date, false)}` : ""}. This week: {plural(t.week.sessions, "session")}, {fmtMinutes(t.week.minutes)}.
      </p>
    </div>
  );
}

// ---------- the session ----------

function ContinueCard({ session }: { session: DailySession }) {
  const nav = useNavigate();
  const done = session.blocks.filter((b) => b.done).length;
  return (
    <div className="card session-card">
      <div className="card-head">
        <div>
          <h2>Session in progress</h2>
          <div className="muted small">
            {done} of {session.blocks.length} parts done · {session.light ? "light day" : `${session.minutes} minutes`}
          </div>
        </div>
      </div>
      <Meter value={done} max={session.blocks.length} />
      <div className="actions">
        <button className="btn btn-primary btn-large" onClick={() => nav(`/sessions/${session.id}`)}>
          Continue session
        </button>
      </div>
    </div>
  );
}

function DoneCard({ session, today, canStart, onRefused }: { session: DailySession; today: Today; canStart: boolean; onRefused: (detail: string) => void }) {
  const s = session.summary;
  return (
    <div className="card session-card" data-testid="done-today">
      <h2>Today's session is done</h2>
      {s ? (
        <div className="summary-score">
          <div className="score-big">{s.score === null ? "–" : fmtPct(s.score)}</div>
          <div>
            <div>{s.n_graded > 0 ? `${s.n_correct} of ${s.n_graded} graded questions right.` : "No graded questions."}</div>
            <div className="muted">{scoreVsForecast(s.score, s.forecast)}</div>
            <div className="muted small">
              {plural(s.n_concepts, "new concept")} · {plural(s.n_retrievals, "retrieval")}
              {s.newly_mastered.length > 0 ? ` · ${s.newly_mastered.length} newly mastered` : ""}
            </div>
          </div>
        </div>
      ) : (
        <p className="muted">Score {fmtPct(session.actual)}.</p>
      )}
      <div className="actions">
        <Link className="btn" to={`/sessions/${session.id}`}>
          See the summary
        </Link>
      </div>
      {canStart && (
        <details className="more-today">
          <summary>Another session today</summary>
          <StartForm today={today} onRefused={onRefused} />
        </details>
      )}
    </div>
  );
}

function StartCard({ today, onRefused }: { today: Today; onRefused: (detail: string) => void }) {
  return (
    <div className="card session-card">
      <h2>Today's session</h2>
      <StartForm today={today} onRefused={onRefused} />
    </div>
  );
}

function StartForm({ today: t, onRefused }: { today: Today; onRefused: (detail: string) => void }) {
  const nav = useNavigate();
  const [minutes, setMinutes] = useState(String(t.plan.daily_minutes));
  const [light, setLight] = useState(false);
  const [prefer, setPrefer] = useState<number | null>(t.frontier[0]?.node_id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mins = Number(minutes);
  const minutesOk = light || (Number.isFinite(mins) && mins >= 3 && mins <= 240);

  // The outline is the server's preview of a session started with the options chosen here. The
  // page arrives with the preview for the defaults; when an option changes it is asked for
  // again, a moment after the last change.
  const [preview, setPreview] = useState(t.preview);
  useEffect(() => setPreview(t.preview), [t.preview]);
  const optsKey = `${light ? "light" : Math.round(mins)}|${light ? "" : (prefer ?? "")}`;
  const firstOpts = useRef(optsKey);
  useEffect(() => {
    if (firstOpts.current === optsKey || !minutesOk) return;
    firstOpts.current = "";
    let live = true;
    const id = window.setTimeout(() => {
      api.today(t.book_id, { ...(light ? { light: true } : { minutes: Math.round(mins) }), ...(!light && prefer !== null ? { prefer_node_id: prefer } : {}) }).then(
        (r) => live && setPreview(r.preview),
        () => undefined, // the outline simply stays as it was
      );
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optsKey]);
  const outline = preview.blocks.filter((b) => b.type !== "forecast" && b.type !== "close");

  const start = async () => {
    if (busy || !minutesOk) return;
    setBusy(true);
    setError(null);
    try {
      const d = await api.startDaily(t.book_id, {
        ...(light ? { light: true } : { minutes: Math.round(mins) }),
        ...(!light && prefer !== null && t.frontier.length > 1 ? { prefer_node_id: prefer } : {}),
      });
      nav(`/sessions/${d.id}`);
    } catch (e) {
      // 409: nothing is due and nothing new is ready. The material card explains and offers to prepare.
      if (e instanceof ApiError && e.status === 409) onRefused(errText(e));
      else setError(errText(e));
      setBusy(false);
    }
  };

  return (
    <>
      {!light && t.frontier.length > 1 && (
        <div className="block" style={{ marginTop: 8 }}>
          <div className="block-label">What to learn next</div>
          <div className="frontier" role="radiogroup" aria-label="What to learn next">
            {t.frontier.map((f, i) => (
              <FrontierCard key={f.node_id} option={f} suggested={i === 0} on={prefer === f.node_id} onPick={() => setPrefer(f.node_id)} />
            ))}
          </div>
        </div>
      )}

      {outline.length > 0 && (
        <div className="block">
          <div className="block-label">{light ? "Outline of a light day" : `Outline of a ${preview.minutes}-minute session`}</div>
          <ol className="outline" data-testid="outline" data-preview-minutes={preview.minutes}>
            {outline.map((b, i) => (
              <li key={i}>
                <span>
                  {BLOCK_NAME[b.type]}
                  {b.n_items ? <span className="muted"> · {plural(b.n_items, "question")}</span> : null}
                </span>
                <span className="muted">{fmtMinutes(b.est_minutes)}</span>
              </li>
            ))}
            <li className="outline-total">
              <span>In all, with the forecast and the close</span>
              <span>about {fmtMinutes(preview.est_minutes)}</span>
            </li>
          </ol>
        </div>
      )}

      <div className="start-row">
        <label className="field start-minutes">
          <span>Minutes</span>
          <input className="input" type="number" inputMode="numeric" min={3} max={240} value={light ? "" : minutes} placeholder={light ? "10" : ""} disabled={light || busy} onChange={(e) => setMinutes(e.target.value)} />
        </label>
        <label className="check-row">
          <input type="checkbox" checked={light} disabled={busy} onChange={(e) => setLight(e.target.checked)} />
          <span>
            Light day
            <span className="muted small"> · quick recall and a transfer mission, nothing new</span>
          </span>
        </label>
      </div>
      {!minutesOk && <div className="field-error">Between 3 and 240 minutes.</div>}
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={busy || !minutesOk} onClick={() => void start()}>
          Start session
        </button>
      </div>
    </>
  );
}

function FrontierCard({ option: f, suggested, on, onPick }: { option: FrontierOption; suggested: boolean; on: boolean; onPick: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} className={`frontier-card${on ? " is-on" : ""}`} onClick={onPick} data-node={f.node_id}>
      <span className="frontier-name">{f.name}</span>
      <span className="frontier-desc">{f.description}</span>
      <span className="frontier-meta">
        {f.chapter_number !== null ? `Ch. ${f.chapter_number} · ` : ""}
        {f.chapter_title} · about {fmtMinutes(f.minutes)}
        {suggested ? " · suggested" : ""}
      </span>
    </button>
  );
}

// ---------- material that has to be written first ----------

function MaterialCard({ today: t, blocking, refused, onChanged }: { today: Today; blocking: boolean; refused?: string | null; onChanged: () => void }) {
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
      if (r.job_id === null) setNote("Nothing needs writing right now.");
      else setJobId(r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const waiting = t.counts.learnable === 0 && t.counts.waiting_for_material > 0;
  return (
    <div className="card" data-testid="material-card">
      <h2>{waiting || refused ? "Material has to be written first" : "Upcoming material"}</h2>
      {refused && (
        <div className="note note-warn" role="alert" data-testid="start-refused">
          <span>A session could not be started. {refused}</span>
        </div>
      )}
      {waiting ? (
        <p>
          {plural(t.counts.waiting_for_material, "concept")} {t.counts.waiting_for_material === 1 ? "is" : "are"} next on your path, but {t.counts.waiting_for_material === 1 ? "its" : "their"} study material (scenarios, practice problems) has not been written
          and verified yet. {blocking ? "Until it is, there is nothing new to start." : "Reviews can go ahead meanwhile."}
        </p>
      ) : (
        <p className="muted">Fresh review problems and the next concepts' material are written ahead of time, in the background.</p>
      )}
      <p className="muted small">
        {t.stock.auto ? "This normally happens by itself after each session, within a daily budget" : "Automatic preparation is switched off in the configuration"}
        {t.stock.spent_today_usd > 0 ? ` (${fmtUsd(t.stock.spent_today_usd)} used today)` : ""}. “Prepare now” writes it straight away, ignoring the budget. It takes a few minutes and uses your Claude access.
      </p>
      {job.data && <JobCard job={job.data} onChanged={() => job.reload()} />}
      {note && <div className="field-hint">{note}</div>}
      {error && <div className="field-error">{error}</div>}
      {!running && (waiting || !!refused || t.stock.review_needed + t.stock.study_needed > 0) && (
        <div className="actions">
          <button className="btn btn-primary" disabled={busy} onClick={() => void prepare()}>
            Prepare now
          </button>
          {t.stock.review_needed + t.stock.study_needed > 0 && (
            <span className="muted small">
              Needed: {plural(t.stock.study_needed, "concept")} to study, {plural(t.stock.review_needed, "review problem")}.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- ways in ----------

function EntryPoints({ today: t }: { today: Today }) {
  const id = t.book_id;
  const entries: { to: string; title: string; text: string; count?: number }[] = [
    { to: `/books/${id}/micro`, title: "Micro-retrieval", text: t.micro.n > 0 ? `${plural(t.micro.n, "one-tap question")} on what is most at risk` : "Nothing at risk right now", count: t.micro.n },
    { to: `/books/${id}/presleep`, title: "Pre-sleep five", text: t.presleep.n > 0 ? `${plural(t.presleep.n, "question")} from today's hardest material` : "Fills up as you work today", count: t.presleep.n },
    { to: "/tests", title: "Sealed tests", text: t.sealed_available > 0 ? `${t.sealed_available} available to take` : "None available yet", count: t.sealed_available },
    { to: `/books/${id}/graph`, title: "Knowledge map", text: "Mastery and memory, concept by concept" },
    { to: `/books/${id}/progress`, title: "Progress", text: "Memory, calibration, the apprentice A/B" },
    { to: `/books/${id}/plan`, title: "Plan", text: "Goal, minutes a day, exam date" },
    { to: `/books/${id}/experiment`, title: "Self-experiment", text: "Matched pairs of chapters, Crucible against the textbook" },
  ];
  return (
    <div className="entries" data-testid="entries">
      {entries.map((e) => (
        <Link key={e.to} to={e.to} className="entry">
          <span className="entry-title">
            {e.title}
            {e.count ? <span className="entry-count">{e.count}</span> : null}
          </span>
          <span className="entry-text">{e.text}</span>
        </Link>
      ))}
    </div>
  );
}

function DueStrip({ days }: { days: { date: string; n_due: number }[] }) {
  if (!days.length) return null;
  const max = Math.max(1, ...days.map((d) => d.n_due));
  return (
    <div className="card card-flat">
      <h3>Reviews coming due</h3>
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
      <p className="muted small" style={{ margin: "8px 0 0" }}>
        Today's bar includes anything overdue. A day you skip is not lost: its reviews move to the next session.
      </p>
    </div>
  );
}

// ---------- /today and /progress without a book ----------

/** Sends the bare route to the last-used book, the only book, or a short list to pick from. */
export function BookRedirect({ to }: { to: "today" | "progress" }) {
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
          <h1>{to === "today" ? "Today" : "Progress"}</h1>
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
