// Today, for one book: the daily session first (start, continue or done), the two numbers behind
// it, the small things done routinely, and below them the plan, offline sessions, the cumulative
// exam and the reviews coming due. No streaks and no nagging: a missed day is re-planned.
import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, BlockType, DailySession, FrontierOption, Today } from "../api";
import { ErrorNote, Meter, Modal, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { lastBook, rememberBook } from "../lib/book";
import { errText, fmtDay, fmtMinutes, fmtPct, fmtUsd, plural } from "../lib/format";
import { GLOSSARY, type TermKey } from "../lib/glossary";
import { useAsync, useInterval } from "../lib/hooks";
import { unreachable, useOnline } from "../lib/online";
import { OfflineTile, OfflineWaiting, OfflineToday } from "../offline/OfflinePanel";
import { PlanForecastLine, scoreVsForecast } from "../components/summary";
import { BLOCK_NAME, BLOCK_PART, PartIcon } from "../session/common";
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
  // The material card takes the session card's place when nothing can start without it.
  const blocking = (waiting && !t.session && !canStart) || refused !== null;
  // In the session card's place when nothing can start; otherwise a tile lower down offers it.
  const material = blocking && (
    <MaterialCard
      today={t}
      blocking={blocking}
      refused={refused}
      onChanged={() => {
        setRefused(null);
        today.reload();
      }}
    />
  );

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
      </div>
      <ScreenIntro id="today" title="This is your daily page">
        <p>
          Start today's <Term k="session">session</Term> below. It mixes <Term k="review">reviews</Term> of what you learned earlier, each timed for just before you would forget it, with one or two new <Term k="concept">concepts</Term>. A
          light session is a ten-minute one for a busy day; a missed day is simply planned around.
        </p>
        <p>
          <Term k="quick_questions">Quick questions</Term> and the <Term k="bedtime_five">bedtime five</Term> are optional extras for spare moments.
        </p>
      </ScreenIntro>

      {c.total === 0 ? (
        <div className="empty">
          This book has no concepts yet, so there is nothing to plan. In the <Link to="/">Library</Link>, press Map its concepts on the book, or prepare a chapter.
        </div>
      ) : (
        <>
          {t.session ? (
            <ContinueCard session={t.session} />
          ) : t.done_today ? (
            <DoneCard session={t.done_today} today={t} canStart={canStart} onRefused={setRefused} />
          ) : canStart ? (
            <StartCard today={t} onRefused={setRefused} />
          ) : !waiting ? (
            <div className="card session-card">
              <h2>Nothing for today</h2>
              <p className="muted" style={{ margin: 0 }}>
                No review is due and nothing new is ready. The next reviews are shown below.
              </p>
            </div>
          ) : null}
          {material}

          <OfflineWaiting bookId={bookId} onSynced={today.reload} tick={t} />
          <Glance today={t} />
          <hr className="today-rule" />
          <AlsoToday today={t} prepare={!blocking} onChanged={today.reload} />

          <div className="today-pair">
            <PlanCard today={t} />
            <DueStrip days={t.due_forecast} />
          </div>

        </>
      )}
    </div>
  );
}

// ---------- the two numbers behind the session, and how far along the book is ----------

function Glance({ today: t }: { today: Today }) {
  const c = t.counts;
  const learnedPct = c.total > 0 ? (c.learned / c.total) * 100 : 0;
  const masteredPct = c.total > 0 ? (c.mastered / c.total) * 100 : 0;
  return (
    <div className="glance" data-testid="today-counts">
      <div className="glance-nums">
        <div className="glance-num">
          <b>{c.due}</b>
          <span>
            {c.due === 1 ? "review" : "reviews"} <Term k="due">due</Term>
          </span>
          {c.prove > 0 && (
            <span className="muted small">
              plus {c.prove} <Term k="shaky">shaky</Term> to confirm
            </span>
          )}
        </div>
        <div className="glance-num">
          <b>{c.learnable}</b>
          <span>
            new {c.learnable === 1 ? "concept" : "concepts"} <Term k="ready">ready to learn</Term>
          </span>
          {c.waiting_for_material > 0 && <span className="muted small">{c.waiting_for_material} more being prepared</span>}
        </div>
      </div>
      <div className="glance-progress">
        <div className="glance-bar" role="img" aria-label={`${c.learned} of ${c.total} concepts learned, ${c.mastered} mastered`}>
          <i className="glance-learned" style={{ width: `${learnedPct}%` }} />
          <i className="glance-mastered" style={{ width: `${masteredPct}%` }} />
        </div>
        <span className="small">
          {c.learned} of {c.total} concepts <Term k="learned">learned</Term>, {c.mastered} <Term k="mastered">mastered</Term>
        </span>
      </div>
    </div>
  );
}

// ---------- the small things done routinely ----------

function AlsoToday({ today: t, prepare, onChanged }: { today: Today; /** Offer "Prepare now" here (it is the page's main card when nothing else can start). */ prepare: boolean; onChanged: () => void }) {
  const id = t.book_id;
  const rows: { to: string; title: string; term: TermKey; text: string; count: number }[] = [
    { to: `/books/${id}/micro`, title: "Quick questions", term: "quick_questions", text: t.micro.n > 0 ? `${plural(t.micro.n, "one-tap question")} on what you are closest to forgetting` : "Nothing close to forgotten right now", count: t.micro.n },
    { to: `/books/${id}/presleep`, title: "Bedtime five", term: "bedtime_five", text: t.presleep.n > 0 ? `${plural(t.presleep.n, "question")} from today's hardest material` : "Fills up as you work today", count: t.presleep.n },
    { to: "/tests", title: "Unseen tests", term: "unseen_test", text: t.sealed_available > 0 ? `${t.sealed_available} available to take` : "None to take right now", count: t.sealed_available },
  ];
  return (
    <section className="also" aria-label="Also today">
      <ul className="also-list" data-testid="entries">
        {rows.map((e) => (
          <li key={e.to}>
            <Link to={e.to} className="entry">
              <span className="entry-title">
                {e.count ? <span className="entry-count">{e.count}</span> : null}
                {e.title}
              </span>
              <span className="entry-text">{e.text}</span>
            </Link>
            <Hint k={e.term} />
          </li>
        ))}
        <OfflineTile bookId={id} onSynced={onChanged} />
        {prepare && <PrepareTile today={t} onChanged={onChanged} />}
        <CumulativeTile />
      </ul>
    </section>
  );
}

/** Writing material ahead of time: what is still needed, and the button that starts it now. */
function PrepareTile({ today: t, onChanged }: { today: Today; onChanged: () => void }) {
  const [jobId, setJobId] = useState<number | null>(t.stock.job_id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [ask, setAsk] = useState(false); // nothing is started without a yes
  const job = useAsync(() => (jobId !== null ? api.job(jobId) : Promise.resolve(null)), [jobId]);
  const running = !!job.data && isActive(job.data);
  useInterval(() => job.reload(), 2000, running);
  useEffect(() => {
    if (t.stock.job_id !== null) setJobId(t.stock.job_id);
  }, [t.stock.job_id]);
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
  const n = t.counts.waiting_for_material;
  const needed = t.stock.review_needed + t.stock.study_needed + t.stock.read_needed;
  return (
    <li>
      <button type="button" className="entry" disabled={busy || (!running && !(needed > 0 || n > 0))} onClick={() => setAsk(true)} data-testid="material-card">
        <span className="entry-title">{running ? "Preparing now" : "Prepare now"}</span>
        <span className="entry-text">
          {error
            ? error
            : running
              ? "The next concepts are being prepared in the background. Tap to see how far it is."
              : status === "error"
                ? "Preparing stopped with an error. Tap to start it again."
                : note
                  ? note
                  : needed > 0
                    ? `Write what is still needed: ${stillNeeded(t)}.`
                    : n > 0
                      ? `Write the questions for the next ${plural(n, "concept")}.`
                      : "Nothing needs preparing right now."}
        </span>
      </button>
      {ask && (
        <Modal title={running ? "Preparing now" : "Prepare now?"} onClose={() => setAsk(false)}>
          {running && job.data ? (
            <JobCard job={job.data} onChanged={() => job.reload()} />
          ) : (
            <div data-testid="prepare-confirm">
              <p style={{ marginTop: 0 }}>
                {needed > 0
                  ? `This writes and checks what is still needed: ${stillNeeded(t)}.`
                  : `This writes and checks the questions for the next ${plural(n, "concept")}.`}
              </p>
              <p className="muted">
                It starts straight away and ignores the daily budget{t.stock.spent_today_usd > 0 ? ` (${fmtUsd(t.stock.spent_today_usd)} used today)` : ""}. It takes a few minutes, uses your Claude access, and runs in the background.{" "}
                {t.stock.auto ? "Left alone, preparing happens by itself after each session, within the budget." : "Automatic preparing is switched off in the configuration."}
              </p>
              <div className="actions actions-end">
                <button className="btn" onClick={() => setAsk(false)}>
                  Not now
                </button>
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => {
                    setAsk(false);
                    void prepare();
                  }}
                  data-testid="prepare-go"
                >
                  Prepare now
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}
      <Hint
        text={`${t.stock.auto ? "Preparing normally happens by itself after each session, within a daily budget" : "Automatic preparing is switched off in the configuration"}${t.stock.spent_today_usd > 0 ? ` (${fmtUsd(t.stock.spent_today_usd)} used today)` : ""}. Prepare now starts straight away, ignoring the budget. It takes a few minutes and uses your Claude access.`}
        label="About preparing ahead"
      />
    </li>
  );
}

/** The way to the Tests page, where a cumulative exam is written (and how long it is, chosen). */
function CumulativeTile() {
  return (
    <li>
      <Link to="/tests#cumulative" className="entry" data-testid="cumulative-tile">
        <span className="entry-title">Cumulative exam</span>
        <span className="entry-text">Write an unseen test across everything you have studied so far</span>
      </Link>
      <Hint k="cumulative_exam" />
    </li>
  );
}

// ---------- below the fold: one line each ----------

function PlanCard({ today: t }: { today: Today }) {
  const p = t.plan;
  const whole = p.goal_chapter_ids.length === 0 && p.goal_node_ids.length === 0;
  const goal = whole ? "the whole book" : p.goal_chapter_ids.length ? plural(p.goal_chapter_ids.length, "chapter") : plural(p.goal_node_ids.length, "concept");
  return (
    <div className="card card-flat today-line" data-testid="plan-card">
      <div className="today-line-head">
        <h3>
          <Term k="plan">Plan</Term>
        </h3>
        <Link className="btn btn-small" to={`/books/${t.book_id}/plan`}>
          {p.is_default ? "Set a plan" : "Edit plan"}
        </Link>
      </div>
      <PlanForecastLine forecast={p.forecast} examDate={p.exam_date} />
        <p className="muted small" style={{ margin: "6px 0 0" }} data-testid="plan-details">
          {p.is_default ? "Default plan" : "Goal"}: {goal} · {p.daily_minutes} min a day, {p.days_per_week} {p.days_per_week === 1 ? "day" : "days"} a week
          {p.exam_date ? ` · exam ${fmtDay(p.exam_date, false)}` : ""}. This week: {plural(t.week.sessions, "session")}, {fmtMinutes(t.week.minutes)}.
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
        <Hint text="Today's bar includes anything overdue. A day you skip is not lost: its reviews move to the next session." />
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

// ---------- the session ----------

function ContinueCard({ session }: { session: DailySession }) {
  const nav = useNavigate();
  const done = session.blocks.filter((b) => b.done).length;
  return (
    <div className="card session-card">
      <h2>Session in progress</h2>
      <div className="muted small">
        {done} of {session.blocks.length} parts done · {session.light ? "light session" : `${session.minutes} minutes`}
      </div>
      <div style={{ marginTop: 10 }}>
        <Meter value={done} max={session.blocks.length} />
      </div>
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
              {plural(s.n_concepts, "new concept")} · {plural(s.n_retrievals, "review")}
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
        {canStart && <AnotherSession today={today} onRefused={onRefused} />}
      </div>
    </div>
  );
}

/** After today's session: a quiet way to do one more, with the suggested concept. */
function AnotherSession({ today: t, onRefused }: { today: Today; onRefused: (detail: string) => void }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      nav(`/sessions/${(await api.startDaily(t.book_id, {})).id}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) onRefused(errText(e));
      else setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <>
      <button className="btn btn-ghost" disabled={busy} onClick={() => void start()} data-testid="another-session">
        Another session today
      </button>
      {error && (
        <span className="field-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

function StartCard({ today, onRefused }: { today: Today; onRefused: (detail: string) => void }) {
  return (
    <div className="card session-card">
      <StartForm today={today} onRefused={onRefused} />
    </div>
  );
}

/** The glossary word behind each kind of block, where there is one. */
const BLOCK_TERM: Partial<Record<BlockType, TermKey>> = {
  forecast: "score_forecast",
  recall: "review",
  read: "read_book",
  apprentice: "spot_mistake",
  self_explain: "explain",
  mission: "apply",
  oral: "explain_aloud",
};

function StartForm({ today: t, onRefused }: { today: Today; onRefused: (detail: string) => void }) {
  const nav = useNavigate();
  const [prefer, setPrefer] = useState<number | null>(t.frontier[0]?.node_id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The outline is the server's preview of a session started with the concept chosen here. The
  // page arrives with the preview for the suggested one; when another is picked it is asked for
  // again, a moment after the last change. The length is the plan's minutes a day.
  const [preview, setPreview] = useState(t.preview);
  useEffect(() => setPreview(t.preview), [t.preview]);
  const optsKey = String(prefer ?? "");
  const firstOpts = useRef(optsKey);
  useEffect(() => {
    if (firstOpts.current === optsKey) return;
    firstOpts.current = "";
    let live = true;
    const id = window.setTimeout(() => {
      api.today(t.book_id, prefer !== null ? { prefer_node_id: prefer } : {}).then(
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

  const start = async (light: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const d = await api.startDaily(t.book_id, light ? { light: true } : prefer !== null && t.frontier.length > 1 ? { prefer_node_id: prefer } : {});
      nav(`/sessions/${d.id}`);
    } catch (e) {
      // 409: nothing is due and nothing new is ready. The material card explains and offers to prepare.
      if (e instanceof ApiError && e.status === 409) onRefused(errText(e));
      else setError(errText(e));
      setBusy(false);
    }
  };

  // Read top to bottom: what to read, what the session holds, then the two ways to start it. The
  // total (forecast and wrap-up included) sits beside the title.
  return (
    <>
      <div className="session-head">
        <h2>Today's session</h2>
        <span className="session-total" data-testid="session-total">
          about {fmtMinutes(preview.est_minutes)}
        </span>
      </div>

      {t.frontier.length > 1 && (
        <div className="start-part">
          <div className="block-label">What to read next</div>
          <div className="frontier" role="radiogroup" aria-label="What to read next">
            {t.frontier.map((f, i) => (
              <FrontierCard key={f.node_id} option={f} suggested={i === 0} on={prefer === f.node_id} onPick={() => setPrefer(f.node_id)} />
            ))}
          </div>
        </div>
      )}

      {outline.length > 0 && (
        <div className="start-part">
          <div className="block-label">In this session</div>
          <ol className="outline" data-testid="outline" data-preview-minutes={preview.minutes}>
            {outline.map((b, i) => {
              const term = BLOCK_TERM[b.type];
              const part = BLOCK_PART[b.type];
              return (
                <li key={i} data-part={part}>
                  <span className="outline-icon">
                    <PartIcon part={part} />
                  </span>
                  <span className="outline-name">
                    {term ? <Term k={term}>{BLOCK_NAME[b.type]}</Term> : BLOCK_NAME[b.type]}
                    {b.n_items ? <span className="muted"> · {plural(b.n_items, "question")}</span> : null}
                  </span>
                  <span className="outline-min">{fmtMinutes(b.est_minutes)}</span>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
      {/* Start first in reading order; on a wide screen the row is reversed, so it ends the line. */}
      <div className="start-row">
        <button className="btn btn-primary btn-large" disabled={busy} onClick={() => void start(false)} data-testid="start-session">
          Start session
        </button>
        <button className="btn btn-large btn-light" title={GLOSSARY.light_day.short} disabled={busy} onClick={() => void start(true)} data-testid="start-light">
          Light session
        </button>
      </div>
    </>
  );
}

function FrontierCard({ option: f, suggested, on, onPick }: { option: FrontierOption; suggested: boolean; on: boolean; onPick: () => void }) {
  const chapter = [f.chapter_number !== null ? `Ch. ${f.chapter_number}` : "", f.chapter_title].filter(Boolean).join(" · ");
  // What will be read is the section of the book; the concept is what it introduces, said only
  // when the section's title does not already say it ("6.1 Conditional probability").
  const intro = f.unit_title && !f.unit_title.toLowerCase().includes(f.name.toLowerCase()) ? f.name : null;
  return (
    <button type="button" role="radio" aria-checked={on} className={`frontier-card${on ? " is-on" : ""}`} onClick={onPick} data-node={f.node_id}>
      <span className="frontier-top">
        <span className="frontier-chapter" title={chapter}>
          {chapter}
        </span>
        <span className="frontier-radio" aria-hidden="true" />
      </span>
      <span className="frontier-name">{f.unit_title ?? f.name}</span>
      {intro && <span className="frontier-desc">Introduces {intro.toLowerCase()}</span>}
      <span className="frontier-foot">
        <span>{fmtMinutes(f.minutes)} of reading</span>
        {suggested && <span className="tag tag-accent">Suggested</span>}
      </span>
    </button>
  );
}

// ---------- material that has to be prepared first ----------

/** "2 concepts to study, 5 review questions, the questions for your next sections (3 concepts)": only what is needed. */
function stillNeeded(t: Today): string {
  const parts: string[] = [];
  if (t.stock.study_needed > 0) parts.push(`${plural(t.stock.study_needed, "concept")} to study`);
  if (t.stock.review_needed > 0) parts.push(`${plural(t.stock.review_needed, "review question")}`);
  if (t.stock.read_needed > 0) parts.push(`the questions for your next sections of the book (${plural(t.stock.read_needed, "concept")} to come)`);
  return parts.join(", ");
}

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
      if (r.job_id === null) setNote("Nothing needs preparing right now.");
      else setJobId(r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const waiting = t.counts.learnable === 0 && t.counts.waiting_for_material > 0;
  const n = t.counts.waiting_for_material;
  const needed = t.stock.review_needed + t.stock.study_needed + t.stock.read_needed;
  // In the session card's place it is the page's main card; below the fold, one of the small ones.
  const Heading = blocking ? "h2" : "h3";
  return (
    <div className={`card${blocking ? "" : " card-flat"}`} data-testid="material-card">
      <Heading>{running ? "The next concepts are being prepared" : waiting || refused ? "The next concepts have to be prepared first" : "Preparing ahead"}</Heading>
      {refused && (
        <div className="note note-warn" role="alert" data-testid="start-refused">
          <span>A session could not be started. {refused}</span>
        </div>
      )}
      {waiting ? (
        <p>
          {plural(n, "concept")} {n === 1 ? "is" : "are"} next, but {n === 1 ? "its" : "their"} questions are not <Term k="prepared">prepared</Term> yet.{" "}
          {blocking ? "Until they are, there is nothing new to start." : "Reviews can go ahead meanwhile."}
        </p>
      ) : (
        <p className="muted">Questions for the next concepts and fresh review questions are prepared ahead of time, in the background.</p>
      )}
      {job.data && <JobCard job={job.data} onChanged={() => job.reload()} />}
      {note && <div className="field-hint">{note}</div>}
      {error && <div className="field-error">{error}</div>}
      {!running && (waiting || !!refused || needed > 0) && (
        <div className="actions">
          <button className={`btn${blocking ? " btn-primary" : ""}`} disabled={busy} onClick={() => void prepare()}>
            Prepare now
          </button>
        </div>
      )}
        <p className="muted small" style={{ margin: "10px 0 0" }}>
          {t.stock.auto ? "Preparing normally happens by itself after each session, within a daily budget" : "Automatic preparing is switched off in the configuration"}
          {t.stock.spent_today_usd > 0 ? ` (${fmtUsd(t.stock.spent_today_usd)} used today)` : ""}. “Prepare now” starts straight away, ignoring the budget. It takes a few minutes and uses your Claude access.
          {needed > 0 ? ` Still needed: ${stillNeeded(t)}.` : ""}
        </p>
    </div>
  );
}

// ---------- /today and /progress without a book ----------

/** Sends the bare route to the last-used book, the only book, or a short list to pick from. */
export function BookRedirect({ to }: { to: "today" | "progress" | "graph" }) {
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
          <h1>{to === "today" ? "Today" : to === "progress" ? "Progress" : "Map"}</h1>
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
