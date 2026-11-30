// Apply it (the API's "mission"): a contrasting pair of situations that do not name the concept. For each,
// say which tool applies and apply it; then say when the idea would NOT apply. What kind of
// pair it was is only told once both situations are answered.
import { useEffect, useRef, useState } from "react";
import { api, ApiError, BoundaryResult, Confidence, LearnerDelta, Mission, MissionCase } from "../api";
import { FreeGradeView, LearnerNote } from "../components/answer";
import { useCalculatorSite } from "../calc/store";
import { CalculatorButton } from "../components/Calculator";
import { AnswerInput, Badge, ChoiceList, ConfidenceTap, Spinner } from "../components/controls";
import { Markdown } from "../components/Markdown";
import { errText, fmtNum } from "../lib/format";
import { useActiveTimer, useAsync } from "../lib/hooks";
import { BlockError, BlockHead, BlockProps, useBlockDone } from "./common";

const PAIR_WORDS: Record<NonNullable<Mission["pair_type"]>, string> = {
  same_surface: "These looked alike but needed different tools.",
  same_structure: "These looked different but needed the same tool.",
};

export function MissionBlock(props: BlockProps) {
  const { session, block } = props;
  const loaded = useAsync(() => api.mission(block.mission_id as number), [block.mission_id]);
  const [mission, setMission] = useState<Mission | null>(null);
  // The case whose result is on screen (after answering it, before moving on).
  const [showing, setShowing] = useState<number | null>(null);
  const [deltas, setDeltas] = useState<Record<number, LearnerDelta | null>>({});
  const [checked, setChecked] = useState(false);
  const blockTimer = useActiveTimer();
  // Time on each situation is credited by the server when it is answered; only the rest of
  // the block's time is reported when the block is marked done.
  const credited = useRef(0);
  const { done, busy: saving, error: saveError } = useBlockDone(props);

  useEffect(() => {
    if (loaded.data) setMission(loaded.data);
  }, [loaded.data]);

  const finish = () => void done(Math.max(0, blockTimer.read() - credited.current)).catch(() => undefined);

  if (loaded.loading && !mission) return <Spinner label="Loading the situations…" />;
  if (loaded.error || !mission) return <BlockError error={loaded.error} what="this exercise" onRetry={loaded.reload} onSkip={finish} busy={saving} />;
  const m = mission;
  const nextOpen = m.cases.findIndex((c) => c.result === null);
  const at = showing !== null ? showing : nextOpen;
  // The concept is named once both situations are answered (the server then says which it was).
  const head = <BlockHead detail={m.node_id !== null && block.node_name ? `${m.theme} · ${block.node_name}` : m.theme} />;

  if (at !== -1) {
    const c = m.cases[at];
    return (
      <>
        {head}
        <CaseCard
          key={c.item_id}
          mission={m}
          c={c}
          position={at + 1}
          sessionId={session.session_id}
          delta={deltas[c.item_id] ?? null}
          // Naming the concept after the first situation would give the second one away.
          nameConcept={m.cases.every((x) => x.result !== null)}
          onAnswered={(next, delta, seconds) => {
            credited.current += seconds;
            setMission(next);
            setDeltas((d) => ({ ...d, [c.item_id]: delta }));
            setShowing(at);
          }}
          onStale={loaded.reload}
          onNext={() => {
            setShowing(null);
            window.scrollTo({ top: 0 });
          }}
          nextLabel={m.cases.some((x) => x.result === null) ? "Next situation" : "On to the last question"}
        />
      </>
    );
  }

  const mustScore = !!m.boundary.result?.pending && !checked;
  return (
    <>
      {head}
      <div className="card" data-testid="mission-boundary">
        {m.pair_type && (
          <div className="note note-info" data-testid="pair-type">
            <span>{PAIR_WORDS[m.pair_type]}</span>
          </div>
        )}
        <ol className="case-recap">
          {m.cases.map((c, i) => (
            <li key={c.item_id}>
              <span className="muted">Situation {i + 1}:</span> {c.result ? m.tools[c.result.correct_tool_index ?? -1] ?? "–" : "–"}{" "}
              {c.result && <Badge tone={c.result.tool_correct && c.result.correct ? "ok" : "bad"}>{c.result.tool_correct && c.result.correct ? "credit" : c.result.tool_correct ? "right tool, wrong number" : "you picked a different tool"}</Badge>}
            </li>
          ))}
        </ol>
        <BoundaryForm
          mission={m}
          sessionId={session.session_id}
          onResult={(r) => setMission({ ...m, boundary: { ...m.boundary, result: r }, done: true })}
          onChecked={() => setChecked(true)}
          onStale={loaded.reload}
        />
        {m.boundary.result && (
          <>
            {saveError && <div className="field-error">{saveError}</div>}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={mustScore || saving} onClick={finish}>
                Continue
              </button>
              {mustScore && <span className="muted small">Score your answer first.</span>}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function CaseCard({
  mission,
  c,
  position,
  sessionId,
  delta,
  nameConcept,
  onAnswered,
  onStale,
  onNext,
  nextLabel,
}: {
  mission: Mission;
  c: MissionCase;
  position: number;
  sessionId: number;
  delta: LearnerDelta | null;
  nameConcept: boolean;
  onAnswered: (m: Mission, delta: LearnerDelta | null, seconds: number) => void;
  onStale: () => void;
  onNext: () => void;
  nextLabel: string;
}) {
  const [tool, setTool] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownAt = useRef(performance.now());
  const res = c.result;

  const submit = async () => {
    if (busy || res) return;
    if (tool === null) return setError("Choose which idea applies first.");
    if (!text.trim()) return setError("Enter your number.");
    if (confidence === null) return setError("How sure are you? Pick a confidence.");
    setBusy(true);
    setError(null);
    const latency = Math.round(performance.now() - shownAt.current);
    try {
      const r = await api.missionCase(mission.id, c.item_id, { session_id: sessionId, tool_index: tool, text: text.trim(), confidence, latency_ms: latency });
      onAnswered(r.mission, r.learner, latency / 1000);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) onStale(); // already answered: show what the server has
      else setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // The whole situation is the calculator's site: its givens are in both texts.
  const site = useRef<HTMLDivElement>(null);
  useCalculatorSite(site, "full", `${c.text_md}\n${c.question_md}`);

  return (
    <div className="card" data-testid="mission-case" data-case={position} ref={site}>
      <div className="item-head">
        <span>
          Situation {position} of {mission.cases.length}
        </span>
      </div>
      <div className="item-prompt">
        <Markdown>{c.text_md}</Markdown>
      </div>

      <div className="commit">
        <div className="block-label">1. Which idea applies here?</div>
        <ChoiceList options={mission.tools} value={res ? res.chosen_tool_index : tool} onChange={(i) => !res && setTool(i)} disabled={!!res || busy} correctIndex={res ? res.correct_tool_index : null} />

        <div className="block">
          <div className="block-label">2. Apply it</div>
          <div className="item-question" style={{ marginTop: 0, marginBottom: 12 }}>
            <Markdown>{c.question_md}</Markdown>
          </div>
          {!res && (
            <div className="calc-open-row" style={{ marginTop: 0, marginBottom: 8 }}>
              <CalculatorButton site={site} />
            </div>
          )}
          {!res && (
            <AnswerInput
              spec={c.answer}
              value={text}
              onChange={(v) => {
                setText(v);
                setError(null);
              }}
              onEnter={() => void submit()}
              disabled={busy}
            />
          )}
        </div>

        {!res ? (
          <>
            <ConfidenceTap value={confidence} onChange={setConfidence} disabled={busy} />
            {error && (
              <div className="field-error" role="alert">
                {error}
              </div>
            )}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={busy} onClick={() => void submit()}>
                {busy ? "Checking…" : "Commit"}
              </button>
              <span className="muted small">Credit needs the right idea and the right number.</span>
            </div>
          </>
        ) : (
          <div data-testid="mission-result">
            <div className={`result-line ${res.tool_correct ? "is-right" : "is-wrong"}`}>
              {res.tool_correct ? "Right idea" : "Wrong idea"}
              {!res.tool_correct && res.correct_tool_index !== null && <span className="muted">it was: {mission.tools[res.correct_tool_index]}</span>}
            </div>
            <div className={`result-line ${res.correct ? "is-right" : "is-wrong"}`} style={{ marginTop: 0 }}>
              {res.correct ? "Right number" : "Wrong number"}
              <span className="muted">
                you answered {fmtNum(res.value, 5)} · exact {fmtNum(res.exact, 5)}
              </span>
            </div>
            <div className="block" style={{ marginTop: 0 }}>
              <div className="block-label">Solution</div>
              <Markdown>{res.solution_md}</Markdown>
            </div>
            <LearnerNote delta={delta} anonymous={!nameConcept} />
            <div className="actions">
              <button className="btn btn-primary btn-large" onClick={onNext}>
                {nextLabel}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function BoundaryForm({ mission, sessionId, onResult, onChecked, onStale }: { mission: Mission; sessionId: number; onResult: (r: BoundaryResult) => void; onChecked: () => void; onStale: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const res = mission.boundary.result;

  const submit = async () => {
    if (busy || res || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      onResult(await api.missionBoundary(mission.id, { session_id: sessionId, text: text.trim() }));
    } catch (e) {
      // 403: the server does not yet have both situations (answered in another tab?): re-read.
      if (e instanceof ApiError && e.status === 403) onStale();
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="commit">
      <div className="block-label">3. When would this NOT apply?</div>
      <div className="item-question" style={{ marginTop: 0, marginBottom: 12 }}>
        <Markdown>{mission.boundary.question_md}</Markdown>
      </div>
      {!res ? (
        <>
          <textarea
            className="input"
            rows={5}
            value={text}
            disabled={busy}
            placeholder="It would not apply when…"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
            }}
          />
          {error && <div className="field-error">{error}</div>}
          <div className="actions">
            <button className="btn btn-primary btn-large" disabled={busy || !text.trim()} onClick={() => void submit()}>
              {busy ? "Grading…" : "Hand it in"}
            </button>
            {busy && <span className="muted small">A model is marking it against the key points.</span>}
          </div>
        </>
      ) : (
        <FreeGradeView grade={res} onChecked={onChecked} />
      )}
    </div>
  );
}
