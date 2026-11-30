// Spot the mistake (the API's "apprentice"): a fellow "student" works a checked problem in
// numbered steps. The solution may contain planted errors of understanding, or none. The learner
// points at a step and argues; a separate checker decides whether the argument holds. Nothing
// about the errors arrives before the exchange is over.
import { useEffect, useState } from "react";
import { api, ApiError, ApprenticeEpisode, ApprenticeTurn, ApprenticeTurnResult, ApprenticeVerdict, Confidence, LearnerDelta } from "../api";
import { LearnerNote } from "../components/answer";
import { ConfidenceTap, ItemPrompt, Spinner } from "../components/controls";
import { Hint } from "../components/help";
import { Markdown } from "../components/Markdown";
import { errText, fmtNum, fmtPct, plural } from "../lib/format";
import { useActiveTimer, useAsync } from "../lib/hooks";
import { BlockError, BlockHead, BlockProps, useBlockDone } from "./common";

const VERDICT: Record<ApprenticeVerdict, { tone: "ok" | "warn" | "bad"; text: string }> = {
  convinced: { tone: "ok", text: "Your argument holds. The student gives up that step. There is more to find." },
  convinced_all: { tone: "ok", text: "Your argument holds. Every planted error has now been found." },
  not_convinced: { tone: "warn", text: "Right step, but the argument does not show why it is wrong. The student pushes back." },
  wrong_step: { tone: "warn", text: "That step is sound. The student defends it." },
  missed: { tone: "bad", text: "There was an error in this solution, and accepting it ends the exchange." },
  false_alarm: { tone: "bad", text: "This solution has no error: the step you attacked is correct." },
  agreed_clean: { tone: "ok", text: "The solution was correct, and you accepted it." },
};

export function ApprenticeBlock(props: BlockProps) {
  const { session, block } = props;
  const loaded = useAsync(() => api.apprentice(block.episode_id as number), [block.episode_id]);
  const [episode, setEpisode] = useState<ApprenticeEpisode | null>(null);
  const [flagged, setFlagged] = useState<number[]>([]);
  const [argument, setArgument] = useState("");
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryable, setRetryable] = useState<null | "flag" | "accept">(null);
  const [conceded, setConceded] = useState<number[] | null>(null);
  const [learner, setLearner] = useState<LearnerDelta | null>(null);
  const turnTimer = useActiveTimer();
  const { done, busy: saving, error: saveError } = useBlockDone(props);

  useEffect(() => {
    if (loaded.data) setEpisode(loaded.data);
  }, [loaded.data]);

  if (loaded.loading && !episode) return <Spinner label="Loading the worked solution…" />;
  if (loaded.error || !episode) return <BlockError error={loaded.error} what="this exchange" onRetry={loaded.reload} onSkip={() => void done(turnTimer.read()).catch(() => undefined)} busy={saving} />;
  const ep = episode;

  // Which steps the apprentice has given up: the latest turn response says so, and on a resume
  // the episode itself does.
  const concededSteps = conceded ?? ep.convinced_steps ?? [];

  const send = async (noBug: boolean) => {
    if (busy) return;
    if (confidence === null) {
      setError("How sure are you? Pick a confidence first.");
      return;
    }
    setBusy(true);
    setError(null);
    setRetryable(null);
    try {
      const r: ApprenticeTurnResult = await api.apprenticeTurn(ep.id, {
        session_id: session.session_id,
        flagged_steps: noBug ? [] : flagged,
        no_bug: noBug,
        argument: noBug ? "" : argument.trim(),
        confidence,
        seconds: Math.round(turnTimer.read()),
      });
      turnTimer.reset();
      setEpisode({ ...ep, turns: [...ep.turns, r.turn], convinced_steps: r.convinced_steps, turns_left: r.turns_left, done: r.done, score: r.score, reveal: r.reveal });
      setConceded(r.convinced_steps);
      if (r.learner) setLearner(r.learner);
      setFlagged([]);
      setArgument("");
      setConfidence(null);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 409) {
        // The exchange ended elsewhere (another tab, or a retry that had in fact landed).
        loaded.reload();
      } else if (status === 503) {
        setRetryable(noBug ? "accept" : "flag");
        setError(`${errText(e)} Nothing was lost: what you wrote is still here.`);
      } else {
        setError(errText(e));
      }
    } finally {
      setBusy(false);
    }
  };

  const toggle = (n: number) => setFlagged((f) => (f.includes(n) ? f.filter((x) => x !== n) : [...f, n].sort((a, b) => a - b)));
  const words = argument.trim().split(/\s+/).filter(Boolean).length;

  return (
    <>
      {/* The concept's name would point at the planted error, so it is shown only afterwards. */}
      <BlockHead detail={ep.done ? `exchange over${block.node_name ? ` · ${block.node_name}` : ""}` : `${plural(ep.turns_left, "turn")} left`} />
      <div className="card apprentice" data-testid="apprentice" data-done={ep.done}>
        <ItemPrompt item={ep} />
        <p className="muted small apprentice-brief">
          A student worked this problem. It may contain mistakes, or none. {ep.done ? "" : "Tap the step you think is wrong and say why, or accept the solution if it is sound."}
        </p>

        <div className="thread">
          <div className="bubble bubble-them">
            <div className="bubble-who">
              The student{ep.persona ? <span className="muted"> · {ep.persona}</span> : null}
            </div>
            <ol className="steps-list">
              {ep.steps.map((s) => {
                const on = flagged.includes(s.n);
                const gone = concededSteps.includes(s.n);
                return (
                  <li key={s.n}>
                    <button type="button" className={`step${on ? " is-flagged" : ""}${gone ? " is-conceded" : ""}`} aria-pressed={on} disabled={ep.done || busy || gone} onClick={() => toggle(s.n)} data-step={s.n}>
                      <span className="step-n">{s.n}</span>
                      <Markdown inline>{s.text_md}</Markdown>
                      {on && <span className="tag tag-accent">flagged</span>}
                      {gone && <span className="tag">given up</span>}
                    </button>
                  </li>
                );
              })}
            </ol>
            {ep.claimed !== null && (
              <div className="claimed">
                My answer: <b>{fmtNum(ep.claimed, 5)}</b>
                {ep.answer?.unit ? ` ${ep.answer.unit}` : ""}
              </div>
            )}
          </div>

          {ep.turns.map((t) => (
            <TurnView key={t.turn} turn={t} />
          ))}
        </div>

        {!ep.done ? (
          <div className="commit composer">
            <div className="block-label">Your turn</div>
            <p className="composer-flagged" data-testid="flagged">
              {flagged.length ? `Flagged: ${flagged.map((n) => `step ${n}`).join(", ")}.` : "No step flagged yet. Tap a step above to point at it."}
            </p>
            <textarea
              className="input"
              rows={4}
              value={argument}
              disabled={busy}
              placeholder="Why is that step wrong? A counterexample is the strongest argument."
              onChange={(e) => {
                setArgument(e.target.value);
                setError(null);
              }}
            />
            <div className="field-hint">At least four words: the student only changes its mind for a reason.{words > 0 && words < 4 ? ` (${words} so far)` : ""}</div>
            <ConfidenceTap value={confidence} onChange={setConfidence} disabled={busy} />
            {error && (
              <div className="field-error" role="alert" data-testid="apprentice-error">
                {error}
              </div>
            )}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={busy} onClick={() => void send(false)}>
                {busy ? "The checker is reading…" : retryable === "flag" ? "Try again" : "Send argument"}
              </button>
              <button className="btn btn-large" disabled={busy} onClick={() => void send(true)}>
                {retryable === "accept" ? "Try again: this solution is correct" : "This solution is correct"}
              </button>
            </div>
          </div>
        ) : (
          <Reveal episode={ep} learner={learner} busy={saving} error={saveError} onContinue={() => void done(turnTimer.read()).catch(() => undefined)} />
        )}
      </div>
    </>
  );
}

function TurnView({ turn }: { turn: ApprenticeTurn }) {
  const v = VERDICT[turn.verdict] ?? { tone: "warn" as const, text: turn.verdict };
  return (
    <>
      <div className="bubble bubble-me" data-turn={turn.turn}>
        <div className="bubble-who">You</div>
        {turn.no_bug ? (
          <p>I think this solution is correct.</p>
        ) : (
          <>
            <div className="muted small">{turn.flagged_steps.length ? `About ${turn.flagged_steps.map((n) => `step ${n}`).join(", ")}:` : ""}</div>
            <p className="bubble-text">{turn.argument}</p>
          </>
        )}
      </div>
      <div className={`turn-verdict turn-${v.tone}`} data-testid="turn-verdict" data-verdict={turn.verdict}>
        {v.text}
      </div>
      {turn.reply_md && (
        <div className="bubble bubble-them">
          <div className="bubble-who">The student</div>
          <Markdown>{turn.reply_md}</Markdown>
        </div>
      )}
    </>
  );
}

function Reveal({ episode: ep, learner, busy, error, onContinue }: { episode: ApprenticeEpisode; learner: LearnerDelta | null; busy: boolean; error: string | null; onContinue: () => void }) {
  const r = ep.reveal;
  return (
    <div className="commit" data-testid="apprentice-reveal">
      <div className="block-label">What was in this solution</div>
      {r && (
        <>
          <p className="reveal-lead">
            {r.clean ? "Nothing. This solution was correct from start to finish." : `${plural(r.bugs.length, "planted error")} of understanding.`}{" "}
            {ep.score !== null && (
              <span className="muted">
                Your score: <b>{fmtPct(ep.score)}</b>
                <Hint text={r.clean ? "Full credit for accepting a correct solution; half if you first attacked a step that was fine." : "The share of the planted errors the student gave up."} label="How is this scored?" />
              </span>
            )}
          </p>
          {r.bugs.map((b) => (
            <div className="callout bug" key={b.step}>
              <div className="bug-step">Step {b.step}</div>
              <dl>
                <dt>The misconception</dt>
                <dd>
                  <Markdown>{b.misconception_md}</Markdown>
                </dd>
                <dt>Why it is wrong</dt>
                <dd>
                  <Markdown>{b.why_wrong_md}</Markdown>
                </dd>
                <dt>A counterexample</dt>
                <dd>
                  <Markdown>{b.counterexample_md}</Markdown>
                </dd>
              </dl>
            </div>
          ))}
          <div className="block">
            <div className="block-label">The correct solution</div>
            <Markdown>{r.correct_solution_md}</Markdown>
          </div>
          <p className="muted small" style={{ marginTop: 10 }}>
            Exact answer <b>{fmtNum(r.exact, 5)}</b>
            {r.claimed !== null && (
              <>
                {" "}
                · the student claimed <b>{fmtNum(r.claimed, 5)}</b>
              </>
            )}
          </p>
        </>
      )}
      <LearnerNote delta={learner} />
      {error && <div className="field-error">{error}</div>}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={busy} onClick={onContinue}>
          Continue
        </button>
      </div>
    </div>
  );
}
