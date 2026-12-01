// The daily session: walks DailySession.blocks in order, resuming at the first block that is
// not done. Built for a phone first.
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, ApiError, Block, DailySession, SessionSummary } from "../api";
import { ElapsedClock } from "../components/concept";
import { ErrorNote, PercentInput, Spinner, Stat, UnknownUndoNote } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { PlanForecastLine, scoreVsForecast } from "../components/summary";
import { rememberBook } from "../lib/book";
import { errText, fmtDay, fmtPct, plural } from "../lib/format";
import { useActiveTimer, useAsync, useKey } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { ApprenticeBlock } from "../session/Apprentice";
import { ConceptBlock, OralBlock, RetrievalBlock, SelfExplainBlock } from "../session/blocks";
import { BLOCK_LABEL, BLOCK_NAME, BLOCK_PART, BlockProps, BlockWhy, PartIcon, useBlockDone } from "../session/common";
import { MissionBlock } from "../session/Mission";
import { ReadBlock } from "../reader/ReadBlock";
import "../styles/learn.css";
import "../styles/session.css";

/**
 * Active seconds in this session, across page loads: the session can be left and resumed, and
 * `endDaily.active_seconds` should cover all of it.
 */
function useSessionClock(dailyId: number) {
  const key = `crucible.session.${dailyId}.active`;
  const { read: readVisit } = useActiveTimer();
  const base = useRef<number | null>(null);
  if (base.current === null) {
    let stored = 0;
    try {
      stored = Number(localStorage.getItem(key)) || 0;
    } catch {
      /* no storage: count this visit only */
    }
    base.current = stored;
  }
  const read = useCallback(() => (base.current ?? 0) + readVisit(), [readVisit]);
  useEffect(() => {
    const save = () => {
      try {
        localStorage.setItem(key, String(Math.round(read())));
      } catch {
        /* ignore */
      }
    };
    const id = window.setInterval(save, 5000);
    window.addEventListener("pagehide", save);
    return () => {
      save();
      window.clearInterval(id);
      window.removeEventListener("pagehide", save);
    };
  }, [key, read]);
  const clear = useCallback(() => {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }, [key]);
  return { read, clear };
}

export function SessionPage() {
  return <SessionView dailyId={Number(useParams().dailyId)} />;
}

/**
 * The session itself. `dailyId` is the server's id, or the stand-in id of a session run from
 * an offline bundle (pages/OfflineSession.tsx), which then also supplies its own summary: the
 * server's summary does not exist until that session has been synced.
 */
export function SessionView({ dailyId, summary }: { dailyId: number; summary?: (s: DailySession) => ReactNode }) {
  const loaded = useAsync(() => api.dailySession(dailyId), [dailyId]);
  const [session, setSession] = useState<DailySession | null>(null);
  const [ending, setEnding] = useState(false);
  const clock = useSessionClock(dailyId);

  useEffect(() => {
    if (loaded.data) {
      setSession(loaded.data);
      rememberBook(loaded.data.book_id);
    }
  }, [loaded.data]);

  const current = session ? currentIndex(session, ending) : -1;
  const currentItem = session && current >= 0 ? (session.blocks[current].items?.find((i) => !i.done)?.item_id ?? 0) : 0;
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [current, currentItem]);

  if (loaded.loading && !session) return <Spinner label="Loading the session…" />;
  if (loaded.error || !session) {
    const missing = loaded.error instanceof ApiError && loaded.error.status === 404;
    return (
      <div className="study" style={{ margin: "0 auto" }}>
        {missing ? (
          <div className="empty">
            This session does not exist any more.
            <div className="actions" style={{ justifyContent: "center" }}>
              <Link className="btn" to="/today">
                Back to Today
              </Link>
            </div>
          </div>
        ) : (
          <ErrorNote error={loaded.error} onRetry={loaded.reload} />
        )}
      </div>
    );
  }

  if (session.status === "done" || session.summary) {
    return (
      <div className="study session" style={{ margin: "0 auto" }}>
        {summary ? summary(session) : <SummaryView session={session} />}
      </div>
    );
  }
  if (session.status === "abandoned") {
    return (
      <div className="study" style={{ margin: "0 auto" }}>
        <div className="empty">
          This session was left unfinished and has been closed. Nothing is lost: what was due is re-planned.
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn btn-primary" to={`/books/${session.book_id}/today`}>
              Back to Today
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const block = session.blocks[current];
  const props: BlockProps = { session, block, index: current, onSession: setSession };
  const unfinished = session.blocks.filter((b) => !b.done && b.type !== "close").length;

  return (
    <div className="study session" data-part={BLOCK_PART[block?.type ?? "close"]} style={{ margin: "0 auto" }}>
      <SessionBar session={session} current={current} read={clock.read} ending={ending} onEnd={() => setEnding(true)} />
      <SessionIntro />
      {/* The session that comes back has the concept's questions again, so the page returns to them. */}
      <UnknownUndoNote onUndone={(r) => r.daily_session && setSession(r.daily_session)} />
      {block === undefined || block.type === "close" ? (
        <CloseBlock
          session={session}
          unfinished={unfinished}
          readSeconds={clock.read}
          onBack={ending && unfinished > 0 ? () => setEnding(false) : null}
          onEnded={(s) => {
            clock.clear();
            setSession(s);
          }}
        />
      ) : block.type === "forecast" ? (
        <ForecastBlock key={current} {...props} />
      ) : block.type === "recall" || block.type === "practice" ? (
        <RetrievalBlock key={current} {...props} />
      ) : block.type === "read" ? (
        <ReadBlock key={current} {...props} />
      ) : block.type === "concept" ? (
        <ConceptBlock key={current} {...props} />
      ) : block.type === "apprentice" ? (
        <ApprenticeBlock key={current} {...props} />
      ) : block.type === "self_explain" ? (
        <SelfExplainBlock key={current} {...props} />
      ) : block.type === "mission" ? (
        <MissionBlock key={current} {...props} />
      ) : block.type === "oral" ? (
        <OralBlock key={current} {...props} />
      ) : (
        <UnknownBlock key={current} {...props} />
      )}
    </div>
  );
}

/** The first block that is not done; the close block when the learner chose to end early. */
function currentIndex(s: DailySession, ending: boolean): number {
  const close = s.blocks.findIndex((b) => b.type === "close");
  if (ending) return close;
  const next = s.blocks.findIndex((b) => !b.done);
  return next === -1 ? close : next;
}

// ---------- the first time: how a session works ----------

function SessionIntro() {
  return (
    <ScreenIntro id="session" title="How a session works" help="session">
      <p>A session is a few short parts, taken in order. The bar above shows where you are; the "?" beside a part's name says why it is there.</p>
      <p>
        Each answer is marked as soon as you give it, and you say how <Term k="confidence">sure</Term> you are. You can leave at any time and come back to where you
        stopped.
      </p>
    </ScreenIntro>
  );
}

// ---------- the slim progress strip ----------

function SessionBar({ session, current, read, ending, onEnd }: { session: DailySession; current: number; read: () => number; ending: boolean; onEnd: () => void }) {
  const block = session.blocks[current];
  const share = (b: Block) => (b.done ? 1 : b.items?.length ? b.items.filter((i) => i.done).length / b.items.length : 0);
  return (
    <div className="session-bar">
      <div className="session-bar-top">
        <div className="session-where">
          <span className="session-name">
            <PartIcon part={BLOCK_PART[block?.type ?? "close"]} />
            <b>{block ? BLOCK_NAME[block.type] : BLOCK_NAME.close}</b>
            {block && <BlockWhy type={block.type} />}
          </span>
          <span className="muted session-count">
            part {Math.min(current + 1, session.blocks.length)} of {session.blocks.length}
          </span>
        </div>
        <div className="row session-tools">
          <ElapsedClock read={read} explain="Your active time in this session. It pauses while the tab is hidden, and carries on if you leave and come back." />
          <Link className="btn btn-ghost btn-small" to={`/books/${session.book_id}/today`}>
            Leave
          </Link>
          {!ending && block && block.type !== "close" && (
            <button className="btn btn-ghost btn-small" onClick={onEnd}>
              <span>
                End<span className="wide-only"> session</span>
              </span>
            </button>
          )}
        </div>
      </div>
      <ol className="strip" aria-label="Progress through the session">
        {session.blocks.map((b, i) => (
          <li key={i} className={b.done ? "is-done" : i === current ? "is-current" : ""} data-part={BLOCK_PART[b.type]} aria-current={i === current ? "step" : undefined} aria-label={BLOCK_NAME[b.type]}>
            <span className="strip-track">
              <span className="strip-fill" style={{ width: `${share(b) * 100}%` }} />
            </span>
            <span className="strip-label">{BLOCK_LABEL[b.type]}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

// ---------- forecast ----------

function ForecastBlock(props: BlockProps) {
  const { session, onSession } = props;
  const [value, setValue] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const graded = session.blocks.reduce((n, b) => n + (b.items?.length ?? (b.type === "mission" ? 2 : b.type === "apprentice" || b.type === "oral" ? 1 : 0)), 0);

  const submit = async () => {
    if (busy || value === null) return;
    setBusy(true);
    setError(null);
    try {
      onSession(await api.dailyForecast(session.id, { score: value / 100 }));
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  useKey((e) => e.key === "Enter" && void submit(), [value, busy]);

  return (
    <div className="card" data-testid="forecast-block">
      <h2 className="item-title">Before you start</h2>
      <div className="item-question" style={{ marginTop: 0 }}>
        <p style={{ margin: 0, fontWeight: 500 }}>What share of today's questions do you expect to get right?</p>
      </div>
      <p className="muted small" style={{ marginTop: 10 }}>
        About {graded} marked questions in {session.minutes} minutes. Your guess is shown beside your score at the end.
      </p>
      <div className="commit">
        <PercentInput value={value} onChange={setValue} onEnter={() => void submit()} disabled={busy} label="Forecast of today's score" autoFocus />
        {error && <div className="field-error">{error}</div>}
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy || value === null} onClick={() => void submit()}>
            Lock in forecast
          </button>
        </div>
      </div>
    </div>
  );
}

/** A block type this build does not know (a newer server): it can only be passed over. */
function UnknownBlock(props: BlockProps) {
  const { done, busy, error } = useBlockDone(props);
  return (
    <div className="card">
      <h2>{props.block.title}</h2>
      <p className="muted">This part of the session needs a newer version of the app.</p>
      {error && <div className="field-error">{error}</div>}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={() => void done(0).catch(() => undefined)}>
          Skip it
        </button>
      </div>
    </div>
  );
}

// ---------- close ----------

function CloseBlock({ session, unfinished, readSeconds, onBack, onEnded }: { session: DailySession; unfinished: number; readSeconds: () => number; onBack: (() => void) | null; onEnded: (s: DailySession) => void }) {
  const [rating, setRating] = useState<1 | 2 | 3 | 4 | 5 | null>(null);
  const [tomorrow, setTomorrow] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An offline session's log carries the rating only: no place for the forecast of tomorrow
  // or for a note, so they are not asked for.
  const offline = useOfflineMode();

  const end = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onEnded(
        await api.endDaily(session.id, {
          active_seconds: Math.round(readSeconds()),
          ...(rating !== null ? { want_to_return: rating } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
          ...(tomorrow !== null ? { tomorrow_forecast: tomorrow / 100 } : {}),
        }),
      );
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  return (
    <div className="card" data-testid="close-block">
      <h2 className="item-title">Wrap up</h2>
      {unfinished > 0 && (
        <div className="note">
          <span>
            {plural(unfinished, "part")} of today's session {unfinished === 1 ? "is" : "are"} not finished. Ending now is fine: what was due is planned again.
          </span>
          {onBack && (
            <button className="btn btn-small" onClick={onBack}>
              Back to the session
            </button>
          )}
        </div>
      )}
      <div className="block" style={{ marginTop: 0 }}>
        <div className="block-label">How much do you want to come back tomorrow?</div>
        <div className="rating" role="radiogroup" aria-label="How much do you want to come back tomorrow?">
          {([1, 2, 3, 4, 5] as const).map((r) => (
            <button key={r} type="button" role="radio" aria-checked={rating === r} className={rating === r ? "is-on" : ""} onClick={() => setRating(r)}>
              {r}
            </button>
          ))}
        </div>
        <div className="rating-scale">
          <span>not at all</span>
          <span>very much</span>
        </div>
      </div>
      {!offline && (
        <>
          <div className="block">
            <div className="block-label">Tomorrow's reviews (optional)</div>
            <p className="muted small" style={{ marginBottom: 8 }}>
              What share of tomorrow's reviews do you expect to get right?
            </p>
            <PercentInput value={tomorrow} onChange={setTomorrow} label="Forecast of tomorrow's recall" disabled={busy} />
          </div>
          <div className="block">
            <div className="block-label">A note about this session (optional)</div>
            <textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note about this session" />
          </div>
        </>
      )}
      {error && <div className="field-error">{error}</div>}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={busy} onClick={() => void end()}>
          End session
        </button>
        <span className="muted small">{offline ? "The session is kept on this device until you sync." : "An honest answer helps: it is one of the things Crucible measures."}</span>
      </div>
    </div>
  );
}

// ---------- summary ----------

export function SummaryView({ session }: { session: DailySession }) {
  const s: SessionSummary | null = session.summary;
  if (!s) {
    return (
      <div className="card">
        <h1>Session finished</h1>
        <div className="actions">
          <Link className="btn btn-primary" to={`/books/${session.book_id}/today`}>
            Back to Today
          </Link>
        </div>
      </div>
    );
  }
  return (
    <div className="card" data-testid="session-summary">
      <h1>Session finished</h1>
      <p className="muted">{fmtDay(session.day)}</p>

      <div className="summary-score">
        <div className="score-big" data-testid="session-score">
          {s.score === null ? "–" : fmtPct(s.score)}
        </div>
        <div>
          <div>{s.n_graded > 0 ? `${s.n_correct} of ${s.n_graded} graded questions right.` : "No graded questions."}</div>
          <div className="muted">{scoreVsForecast(s.score, s.forecast)}</div>
        </div>
      </div>

      <div className="stats">
        <Stat label={s.n_retrievals === 1 ? "review" : "reviews"} value={s.n_retrievals} />
        <Stat label={s.n_concepts === 1 ? "new concept" : "new concepts"} value={s.n_concepts} />
        {/* Stat takes a plain label; this one carries the word's explanation. */}
        <div className="stat">
          <div className="stat-value">{s.newly_mastered.length}</div>
          <div className="stat-label">
            newly <Term k="mastered" />
          </div>
        </div>
        <Stat label="due tomorrow" value={s.due_tomorrow} />
      </div>

      {s.newly_mastered.length > 0 && (
        <div className="block">
          <div className="block-label">Newly mastered</div>
          <p style={{ margin: 0 }}>{s.newly_mastered.join(" · ")}</p>
        </div>
      )}
      {s.missed.length > 0 && (
        <div className="block">
          <div className="block-label">Missed today</div>
          <p style={{ margin: 0 }}>{s.missed.join(" · ")}</p>
          <p className="muted small" style={{ margin: "4px 0 0" }}>
            These come back sooner, in a different form.
          </p>
        </div>
      )}
      <div className="block">
        <div className="block-label">Your plan</div>
        <PlanForecastLine forecast={s.plan} examDate={null} />
      </div>
      {s.presleep > 0 && (
        <div className="note note-info" style={{ marginTop: 16 }}>
          <span>
            Tonight: the <Term k="bedtime_five" />. {plural(s.presleep, "question")} from today's hardest material, for a last look before sleep.
          </span>
          <Link className="btn btn-small" to={`/books/${session.book_id}/presleep`}>
            Open
          </Link>
        </div>
      )}
      <div className="actions">
        <Link className="btn btn-primary btn-large" to={`/books/${session.book_id}/today`}>
          Back to Today
        </Link>
        <Link className="btn" to={`/books/${session.book_id}/progress`}>
          Progress
        </Link>
      </div>
    </div>
  );
}
