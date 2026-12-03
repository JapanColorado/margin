// Practice: one question at a time, concept problems and cards in one queue (learner/practice.py):
// due work from either side first, the least likely to be recalled first; then problems on what
// was just read; then new cards within today's allowance. The page without a query is the
// overview: what to practise (Study Reader's picker, remembered on this device), the counts and
// the buttons that start a session. With a query (?deck=&book=&chapter=&tag=&node=, each
// repeatable, or ?all=1 for everything) a session starts straight away, as Today's doors and a
// deck's ▶ do. Each answer moves the scheduler, so the next question is asked for afresh. The
// overview also keeps the scope's questions for offline use (offline/OfflinePanel.tsx), and
// without a connection offers those instead; the offline page (/practice/offline) shows the
// same session with its own api installed (no rewards until the answers are synced).
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, PracticeCounts, PracticeNext, PracticeScope, PracticeScopes, RewardEvent, Rewards } from "../api";
import { ItemAnswer } from "../components/answer";
import { PracticeChatButton, usePracticeChat } from "../chat/PracticeChat";
import { ErrorNote, ReportButton, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { fmtClock, plural } from "../lib/format";
import { useAsync, useKey } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { unreachable, useOnline } from "../lib/online";
import { OfflineHome, OfflineKeep } from "../offline/OfflinePanel";
import { CardAnswer } from "../practice/CardAnswer";
import { Picker } from "../practice/Picker";
import { PlayerBar, useCelebrations } from "../practice/rewards";
import { isEmpty, Pick, picksOf, rememberedScope, rememberScope, scopeFromQuery, scopeKey, scopeOf, scopeQuery, tidy } from "../practice/scope";
import { ReasonTag, RepeatTag } from "../session/common";
import "../styles/learn.css";
import "../styles/session.css";
import "../styles/practice.css";

/** A quick session (Study Reader's): this many questions, or this long. */
export const QUICK_QUESTIONS = 5;
export const QUICK_MINUTES = 5;

/** The old "Practise this concept" address. */
export function PractiseRedirect() {
  return <Navigate replace to={`/practice?node=${useParams().nodeId}`} />;
}

export function PracticePage() {
  const [q] = useSearchParams();
  const from = (useLocation().state as { back?: string } | null)?.back;
  const scope = scopeFromQuery(q);
  const quick = q.get("quick");
  if (!scope && !q.has("all")) return <PracticeOverview />;
  return (
    <PracticeView
      key={q.toString()}
      scope={scope ?? {}}
      quick={quick === "questions" || quick === "time" ? quick : null}
      backTo={from === "/practice" ? "/practice" : "/today"}
      backLabel={from === "/practice" ? "Practice" : "Today"}
    />
  );
}

/** A session's address. */
export function practiceUrl(scope: PracticeScope, quick?: "questions" | "time"): string {
  const q = isEmpty(scope) ? "all=1" : scopeQuery(scope);
  return `/practice?${q}${quick ? `&quick=${quick}` : ""}`;
}

/** Everything waiting in a scope, both sides. */
export const waitingTotal = (c: PracticeCounts) => c.due + c.cards_due + c.practice + c.prove + c.cards_new;

// ---------- the overview ----------

function PracticeOverview() {
  const navigate = useNavigate();
  const [scope, setScope] = useState<PracticeScope>(rememberedScope);
  const scopes = useAsync(() => api.practiceScopes(), []);
  const rewards = useAsync(() => api.rewards().catch(() => null), []);
  const counts = useAsync(() => api.practiceNext(scope).then((r) => r.counts), [scopeKey(scope)]);
  const choose = (next: PracticeScope) => {
    rememberScope(next);
    setScope(next);
  };
  const pick = (picks: Pick[]) => choose(scopeOf(picks, scope));
  const online = useOnline();
  const wasOnline = useRef(online);
  useEffect(() => {
    // Back online: ask the server again (and the offline page gives way to the real one).
    if (online && !wasOnline.current) {
      counts.reload();
      scopes.reload();
      rewards.reload();
    }
    wasOnline.current = online;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online]);
  const c = counts.data;
  const total = c ? waitingTotal(c) : 0;
  const go = (quick?: "questions" | "time") => navigate(practiceUrl(scope, quick), { state: { back: "/practice" } });
  useKey(
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !c || !(total || c.extra)) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        go();
      } else if (e.key === "5" && total) {
        e.preventDefault();
        go("questions");
      }
    },
    [total, c?.extra, scopeKey(scope)],
  );

  // No connection, or no answer from the server: what is kept on the device is what there is.
  if (!online || (counts.error && unreachable(counts.error))) return <OfflineHome title="Practice" error={counts.error ?? "This device is offline."} onRetry={counts.reload} />;

  return (
    <div className="page-narrow practice" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>Practice</h1>
          <p className="muted" data-testid="practice-scope">
            {scopeLabel(scope, scopes.data)}
          </p>
        </div>
      </div>
      <ScreenIntro id="practice" title="One question at a time">
        <p>
          Problems on your books' <Term k="concept">concepts</Term> and your <Term k="card">cards</Term>, in one line: whatever is <Term k="due">due</Term> first, the least likely to be remembered first, then problems on what you have just read,
          then <Term k="new_card">new cards</Term>. Pick decks, books, chapters or sections below to practise only those.
        </p>
      </ScreenIntro>
      <section className="card practice-hero" data-testid="practice-hero">
        {counts.error ? (
          <ErrorNote error={counts.error} onRetry={counts.reload} />
        ) : !c ? (
          <Spinner />
        ) : (
          <>
            <div className="hero-counts">
              <div className="big-count">
                <span className={`big-n due-c${c.due + c.cards_due + c.practice + c.prove ? "" : " is-zero"}`} data-testid="hero-due">
                  {c.due + c.cards_due + c.practice + c.prove}
                </span>
                <span className="big-l">waiting</span>
              </div>
              <div className="big-count">
                <span className={`big-n new-c${c.cards_new ? "" : " is-zero"}`} data-testid="hero-new">
                  {c.cards_new}
                </span>
                <span className="big-l">new cards</span>
              </div>
            </div>
            <p className="muted small" data-testid="practice-counts">
              {countsLine(c)}
            </p>
            {total > 0 ? (
              <>
                <div className="hero-actions">
                  <button className="btn btn-primary btn-large" onClick={() => go()} data-testid="practice-start">
                    {c.answered_today ? "Keep going" : "Start practice"}
                  </button>
                  <button className="btn" onClick={() => go("questions")} title={`A short session: ${QUICK_QUESTIONS} questions`} data-testid="practice-quick">
                    Just {QUICK_QUESTIONS} questions
                  </button>
                  <button className="btn" onClick={() => go("time")} title={`A short session: as many questions as fit in ${QUICK_MINUTES} minutes`} data-testid="practice-minutes">
                    {QUICK_MINUTES} minutes
                  </button>
                </div>
                <p className="muted small keys-hint">Space to start, 5 for {QUICK_QUESTIONS} questions</p>
              </>
            ) : (
              <div className="hero-done" data-testid="practice-caught-up">
                <p>
                  All caught up in {isEmpty(scope) ? "everything" : "what you picked"}.{c.extra ? ` ${plural(c.extra, "more problem")} can be practised if you like.` : ""}
                </p>
                {c.extra > 0 && (
                  <button className="btn" onClick={() => go()} data-testid="practice-extra">
                    Practise more
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>
      {rewards.data && <PlayerBar r={rewards.data} />}
      {scopes.error ? <ErrorNote error={scopes.error} onRetry={scopes.reload} /> : !scopes.data ? <Spinner /> : <Picker scopes={scopes.data} picks={picksOf(scope)} onPick={pick} />}
      <OfflineKeep
        scope={scope}
        counts={c ?? null}
        onSynced={() => {
          counts.reload();
          rewards.reload();
        }}
      />
      {scope.nodes?.length ? (
        <p className="muted small" data-testid="practice-nodes">
          Also {plural(scope.nodes.length, "concept")} from the concept map.{" "}
          <button className="btn btn-small btn-ghost" onClick={() => choose(tidy({ ...scope, nodes: [] }))}>
            Leave out
          </button>
        </p>
      ) : null}
    </div>
  );
}

export function countsLine(c: PracticeCounts): string {
  const parts = [
    c.due ? `${plural(c.due, "concept")} due` : "",
    c.cards_due ? `${plural(c.cards_due, "card")} due` : "",
    c.practice ? `${c.practice} just read` : "",
    c.prove ? `${c.prove} to confirm` : "",
    c.cards_new ? plural(c.cards_new, "new card") : "",
  ].filter(Boolean);
  const today = c.answered_today ? ` ${plural(c.answered_today, "question")} answered today.` : "";
  return (parts.length ? `${parts.join(" · ")}.` : "Nothing waiting.") + today;
}

/** What a scope is called on screen. */
function scopeLabel(s: PracticeScope, scopes: PracticeScopes | null | undefined): string {
  if (isEmpty(s)) return "Every deck and book";
  const names: string[] = [];
  for (const d of s.decks ?? []) names.push(scopes?.decks.find((x) => x.id === d)?.name.replace(/::/g, " › ") ?? "a deck");
  for (const b of s.books ?? []) names.push(scopes?.books.find((x) => x.id === b)?.title ?? "a book");
  for (const c of s.chapters ?? []) {
    const ch = scopes?.books.flatMap((b) => b.chapters).find((x) => x.id === c);
    names.push(ch ? (ch.number !== null ? `Chapter ${ch.number}: ${ch.title}` : ch.title) : "a chapter");
  }
  for (const t of s.tags ?? []) names.push(t.split("::").pop()?.replace(/_/g, " ") ?? t);
  if (s.nodes?.length) names.push(plural(s.nodes.length, "concept"));
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
}

// ---------- a session ----------

interface Tally {
  answered: number;
  passed: number;
  xp: number;
  bestCombo: number;
}

/** The session itself; the offline page passes its book's scope with the offline api installed. */
export function PracticeView({
  scope,
  quick = null,
  backTo = "/today",
  backLabel = "Today",
}: {
  scope: PracticeScope;
  quick?: "questions" | "time" | null;
  backTo?: string;
  backLabel?: string;
}) {
  const offline = useOfflineMode();
  const [state, setState] = useState<PracticeNext | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tally, setTally] = useState<Tally>({ answered: 0, passed: 0, xp: 0, bestCombo: 0 });
  const [ended, setEnded] = useState<null | "stopped" | "quick">(null);
  const [shown, setShown] = useState(0); // up with every question shown: a card shown again draws its choices afresh
  const [player, setPlayer] = useState<Rewards | null>(null);
  const started = useRef(Date.now());
  const [endedAt, setEndedAt] = useState(0);
  const lastEvent = useRef<number | null>(null);
  const { celebrate, view: celebrations } = useCelebrations();
  const key = scopeKey(scope);
  const [now, setNow] = useState(Date.now());
  const deadline = quick === "time" ? started.current + QUICK_MINUTES * 60_000 : null;
  useEffect(() => {
    if (deadline === null || ended) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [deadline, ended]);

  // Where rewards stand when the session starts: later calls ask for the events since.
  useEffect(() => {
    if (offline) return;
    api.rewards().then(
      (r) => {
        lastEvent.current = r.last_event_id;
        setPlayer(r);
      },
      () => undefined,
    );
  }, [offline]);

  const earned = useCallback(
    async (finish?: { caught_up: boolean; quick: boolean }) => {
      if (offline || lastEvent.current === null) return;
      try {
        const r = finish ? await api.rewardsFinished(finish) : await api.rewards(lastEvent.current);
        const events: RewardEvent[] = r.events.filter((e) => e.id > (lastEvent.current ?? 0));
        lastEvent.current = Math.max(lastEvent.current ?? 0, r.last_event_id);
        setPlayer(r);
        if (!r.enabled) return;
        celebrate(events);
        const xp = events.reduce((n, e) => n + (e.kind === "xp" ? e.xp : 0), 0);
        setTally((t) => ({ ...t, xp: t.xp + xp, bestCombo: Math.max(t.bestCombo, r.combo, r.sitting?.best_combo ?? 0) }));
      } catch {
        /* rewards are a nicety: they never stop practice */
      }
    },
    [offline, celebrate],
  );

  const load = useCallback(() => {
    setError(null);
    api.practiceNext(scope).then(
      (r) => {
        setState(r);
        setShown((k) => k + 1);
        window.scrollTo({ top: 0 });
      },
      (e) => setError(e),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(load, [load]);

  const stop = (how: "stopped" | "quick") => {
    setEnded(how);
    setEndedAt(Date.now());
    if (how === "quick") void earned({ caught_up: false, quick: true });
    window.scrollTo({ top: 0 });
  };

  const moveOn = (passed: boolean) => {
    const answered = tally.answered + 1;
    setTally((t) => ({ ...t, answered: t.answered + 1, passed: t.passed + (passed ? 1 : 0) }));
    if ((quick === "questions" && answered >= QUICK_QUESTIONS) || (deadline !== null && Date.now() >= deadline)) stop("quick");
    else load();
  };

  const entry = state?.next ?? null;
  // The chat panel follows the question on screen, and knows once it has been answered here.
  const shownKey = entry ? `${entry.kind === "card" ? `c${entry.card.id}` : `i${entry.item.item_id}`}:${shown}` : null;
  const [answeredKey, setAnsweredKey] = useState<string | null>(null);
  usePracticeChat(ended ? null : entry, answeredKey !== null && answeredKey === shownKey, state?.book_id ?? null, offline);
  // The queue ran out after answers: everything due in the scope is done.
  const caughtUp = !!state && !entry && tally.answered > 0;
  const told = useRef(false);
  useEffect(() => {
    if (caughtUp && !told.current) {
      told.current = true;
      setEndedAt(Date.now());
      void earned({ caught_up: true, quick: quick !== null });
    }
  }, [caughtUp, earned, quick]);

  // The concept's name comes with its questions; kept once they have run out.
  const [nodeName, setNodeName] = useState<string | null>(null);
  const oneNode = scope.nodes?.length === 1 && !scope.decks?.length && !scope.books?.length && !scope.chapters?.length && !scope.tags?.length;
  const oneChapter = scope.chapters?.length === 1 && !scope.decks?.length && !scope.books?.length && !scope.nodes?.length && !scope.tags?.length;
  useEffect(() => {
    if (oneNode && entry?.kind === "item") setNodeName(entry.node_name);
  }, [oneNode, entry]);
  const what = oneNode ? ((entry?.kind === "item" ? entry.node_name : null) ?? nodeName ?? "this concept") : oneChapter ? "this chapter" : null;

  const c = state?.counts;
  const due = c ? c.due + c.cards_due : 0;
  const waiting = c ? [due ? `${due} due` : "", c.practice ? `${c.practice} to practise` : "", c.prove ? `${c.prove} to confirm` : "", c.cards_new ? plural(c.cards_new, "new card") : "", c.extra ? plural(c.extra, "more problem") : ""].filter(Boolean) : [];
  const left = deadline !== null ? Math.max(0, (deadline - now) / 1000) : null;
  const seconds = Math.round(((endedAt || Date.now()) - started.current) / 1000);
  const summary = <SummaryGrid tally={tally} seconds={seconds} rewards={!offline && !!player?.enabled} />;

  return (
    <div className="page-narrow practice" style={{ margin: "0 auto" }}>
      {celebrations}
      <div className="crumbs">
        <Link to={backTo}>{backLabel}</Link> / Session
      </div>
      <div className="page-head">
        <div>
          <h1>Practice{what ? <span className="muted"> · {what}</span> : null}</h1>
          {c && !ended && (
            <p className="muted" data-testid="practice-counts">
              {waiting.length ? `Waiting: ${waiting.join(", ")}.` : "Nothing else waiting."} {c.answered_today ? `${plural(c.answered_today, "question")} answered today.` : ""}
            </p>
          )}
        </div>
        {!ended && !caughtUp && tally.answered > 0 && (
          <button className="btn btn-small" onClick={() => stop("stopped")} data-testid="practice-end">
            End session
          </button>
        )}
      </div>
      {!ended && !caughtUp && (quick || (player?.enabled && player.combo >= 3)) && (
        <div className="session-bar-line">
          {quick && (
            <span className="session-quick" data-testid="session-quick">
              <span className="quick-track" aria-hidden="true">
                <i style={{ width: `${quick === "questions" ? (100 * tally.answered) / QUICK_QUESTIONS : left !== null ? 100 * (1 - left / (QUICK_MINUTES * 60)) : 0}%` }} />
              </span>
              <span>{quick === "questions" ? `${tally.answered} of ${QUICK_QUESTIONS}` : left ? `${fmtClock(left)} left` : "Time is up: finish this question"}</span>
            </span>
          )}
          {player?.enabled && player.combo >= 3 && (
            <span className="combo" title="Questions in a row without a long pause" data-testid="combo">
              {player.combo} in a row{player.multiplier > 1 ? ` · ×${player.multiplier} XP` : ""}
            </span>
          )}
        </div>
      )}
      {ended ? (
        <section className="card summary-card" data-testid="practice-summary">
          <h2>{ended === "quick" ? "Quick session done" : "Session summary"}</h2>
          {summary}
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn btn-primary" to={backTo}>
              Back to {backLabel}
            </Link>
            {c && (waitingTotal(c) > 0 || c.extra > 0) && (
              <button
                className="btn"
                onClick={() => {
                  setEnded(null);
                  load();
                }}
                data-testid="practice-more"
              >
                Keep going
              </button>
            )}
          </div>
        </section>
      ) : error ? (
        <ErrorNote error={error} onRetry={load} />
      ) : !state ? (
        <Spinner />
      ) : !entry ? (
        <div className="card" data-testid="practice-done">
          <h2 style={{ marginTop: 0 }}>{tally.answered ? "That is everything for now" : "Nothing to practise right now"}</h2>
          {tally.answered > 0 && summary}
          <p className="muted">
            {tally.answered ? `You answered ${plural(tally.answered, "question")}. ` : ""}
            {offline
              ? "Every question kept on this device has been answered. Your answers are synced as soon as the server can be reached."
              : what
              ? `No problem on ${what} is waiting.`
              : isEmpty(scope) || scope.decks?.length || scope.tags?.length
                ? "Nothing is due, no new card is left for today, and nothing you have read is waiting for practice."
                : "Nothing is due here, and nothing you have read is waiting for practice. Read on, and the problems on what you read come here."}
          </p>
          <div className="actions">
            <Link className="btn btn-primary" to={backTo}>
              Back to {backLabel}
            </Link>
          </div>
        </div>
      ) : entry.kind === "card" ? (
        <CardAnswer
          key={`${entry.card.id}:${shown}`}
          card={entry.card}
          head={
            <>
              <CardReason reason={entry.reason} />
              {!offline && <PracticeChatButton />}
            </>
          }
          onAnswered={() => {
            setAnsweredKey(shownKey);
            void earned();
          }}
          onDone={(d) => moveOn(d.passed)}
          onSkip={load}
        />
      ) : (
        <ItemAnswer
          key={`${entry.item.item_id}:${shown}`}
          item={entry.item}
          context={entry.context}
          bookId={entry.book_id ?? state.book_id}
          conceptName={entry.node_name}
          head={
            <>
              <ReasonTag reason={entry.reason} />
              {entry.repeat && <RepeatTag />}
              {/* A concept just read is named up front; a review is not, so the question is its only cue. */}
              {entry.reason === "new" && !oneNode && (
                <span className="muted small" data-testid="practice-concept">
                  {entry.node_name}
                </span>
              )}
              <span className="spacer" />
              {!offline && <PracticeChatButton />}
              {!offline && <ReportButton itemId={entry.item.item_id} onReported={load} />}
            </>
          }
          nextLabel="Next question"
          onAnswered={() => {
            setAnsweredKey(shownKey);
            void earned();
          }}
          onNext={(res) => moveOn(res.correct === true || (res.correct === null && (res.score ?? 0) >= 0.6))}
          onUnknown={load}
        />
      )}
    </div>
  );
}

function CardReason({ reason }: { reason: "due" | "new" | "ahead" }) {
  const r = { due: ["card due", "", "Its recall chance has fallen to your desired retention: reviewing it now does the most good."], new: ["new card", "accent", "A card you have not practised yet, within today's allowance of new cards."], ahead: ["again soon", "info", "A card you are still learning, due within the next few minutes. Nothing else is waiting, so it comes a little early."] }[reason];
  return (
    <span className="reason">
      <span className={`tag${r[1] ? ` tag-${r[1]}` : ""}`} data-testid="card-reason">
        {r[0]}
      </span>
      <Hint text={r[2]} label={`Why "${r[0]}"?`} />
    </span>
  );
}

/** Study Reader's summary: questions, the share recalled, time, XP and the longest run. */
function SummaryGrid({ tally, seconds, rewards }: { tally: Tally; seconds: number; rewards: boolean }) {
  return (
    <div className="summary-grid" data-testid="summary">
      <div>
        <b data-testid="summary-answered">{tally.answered}</b>
        <span>{tally.answered === 1 ? "question" : "questions"}</span>
      </div>
      <div>
        <b>{tally.answered ? Math.round((100 * tally.passed) / tally.answered) : 0}%</b>
        <span>recalled</span>
      </div>
      <div>
        <b>{fmtClock(seconds)}</b>
        <span>time</span>
      </div>
      {rewards && (
        <div>
          <b data-testid="summary-xp">+{tally.xp.toLocaleString()}</b>
          <span>XP</span>
        </div>
      )}
      {rewards && tally.bestCombo > 1 && (
        <div>
          <b>{tally.bestCombo}</b>
          <span>longest run</span>
        </div>
      )}
    </div>
  );
}
