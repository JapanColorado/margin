// One question asked inside the reading: a question on what was just read, a prediction before
// the book gives its result, or one step of a problem the learner works. Built from the same
// pieces as the session's item card (ItemPrompt, AnswerInput, ChoiceList, GraphField,
// ConfidenceTap), but its result has the reader's shape: a note only for a foreseen mistake,
// the bare working, and nothing said about what the learner may have thought.
import { useRef, useState } from "react";
import { AnswerInput, ChoiceList, ConfidenceTap, ItemPrompt } from "../components/controls";
import { GraphField } from "../components/FigureView";
import { Markdown } from "../components/Markdown";
import { errText, fmtNum } from "../lib/format";
import { graphMarked } from "../lib/grading";
import { useKey } from "../lib/hooks";
import { api, type Confidence, type GraphAnswer, type ItemView, type ReaderAnswerResponse, type ReaderResult } from "../api";

export interface ReaderQuestionProps {
  item: ItemView;
  result: ReaderResult | null;
  /** The daily session's id; omitted when reading outside a session. */
  sessionId?: number;
  /** A prediction: once answered, the book's own answer follows in the text. */
  predict?: boolean;
  /** The working to show with the result in place of the item's own (a step's work_md). */
  working?: string | null;
  /** Enter and the 1/2/3 keys belong to this question: only one is open on the page at a time. */
  active?: boolean;
  onAnswered: (r: ReaderAnswerResponse) => void;
}

export function ReaderQuestion({ item, result, sessionId, predict, working, active = true, onAnswered }: ReaderQuestionProps) {
  const [text, setText] = useState("");
  const [choice, setChoice] = useState<number | null>(null);
  const [graph, setGraph] = useState<GraphAnswer | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nudge, setNudge] = useState(false);
  const shownAt = useRef(performance.now());
  const kind = item.kind;
  const answered = kind === "choice" ? choice !== null : kind === "graph" ? !!item.graph && graphMarked(item.graph, graph) : text.trim().length > 0;
  const open = result === null;

  const send = async (unknown: boolean) => {
    if (busy || !open) return;
    if (!unknown) {
      if (!answered) {
        setError(kind === "choice" ? "Pick an option first." : kind === "graph" ? "Mark your answer on the drawing first." : "Enter an answer first.");
        return;
      }
      if (confidence === null) {
        // Leave the field so 1/2/3 pick a confidence instead of typing digits.
        (document.activeElement as HTMLElement | null)?.blur();
        setNudge(true);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      const latency_ms = Math.round(performance.now() - shownAt.current);
      const body = unknown
        ? { unknown: true, latency_ms }
        : {
            ...(kind === "choice" ? { choice_index: choice as number } : kind === "graph" ? { graph: graph as GraphAnswer } : { text: text.trim() }),
            confidence: confidence as Confidence,
            latency_ms,
          };
      onAnswered(await api.readerAnswer(item.item_id, { ...(sessionId !== undefined ? { session_id: sessionId } : {}), ...body }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  useKey(
    (e) => {
      if (e.key === "Enter" && active && open) void send(false);
    },
    [active, open, text, choice, graph, confidence, busy],
  );

  return (
    <div className="reader-question" data-item-id={item.item_id} data-item-kind={kind} data-answered={open ? undefined : "1"}>
      <ItemPrompt item={item} showTitle={false} calculator={open} />
      <div className="reader-answer">
        {kind === "choice" ? (
          <ChoiceList options={item.options_md ?? []} value={open ? choice : result.choice_index} onChange={(c) => open && setChoice(c)} disabled={!open || busy} correctIndex={open ? null : result.correct_index} />
        ) : kind === "graph" ? (
          <GraphField
            item={item}
            value={graph}
            onChange={(g) => {
              setGraph(g);
              setError(null);
            }}
            disabled={!open || busy}
            reveal={open ? null : (result.graph ?? null)}
          />
        ) : !open ? null : kind === "free" ? (
          <textarea className="input" rows={4} value={text} disabled={busy} aria-label="Your answer" onChange={(e) => setText(e.target.value)} />
        ) : (
          <AnswerInput
            spec={item.answer}
            value={text}
            onChange={(v) => {
              setText(v);
              setError(null);
            }}
            onEnter={() => void send(false)}
            error={error}
            disabled={busy}
          />
        )}
        {open && kind !== "numeric" && error && <div className="field-error">{error}</div>}

        {open ? (
          <>
            <ConfidenceTap
              value={confidence}
              onChange={(c) => {
                setConfidence(c);
                setNudge(false);
              }}
              disabled={busy}
              hotkeys={active}
            />
            {nudge && <div className="field-hint">How sure are you? Press 1, 2 or 3, then Enter.</div>}
            <div className="actions">
              <button type="button" className="btn btn-primary" disabled={busy || !answered || confidence === null} onClick={() => void send(false)}>
                {busy ? "Checking…" : "Check"}
              </button>
              <button type="button" className="btn btn-ghost" disabled={busy} data-testid="reader-no-idea" onClick={() => void send(true)}>
                I have no idea
              </button>
            </div>
          </>
        ) : (
          <ReaderResultView item={item} result={result} predict={predict} working={working} />
        )}
      </div>
    </div>
  );
}

/** What came back: right or not, the answer against the exact one, a foreseen mistake's note, the working. */
export function ReaderResultView({ item, result, predict, working }: { item: ItemView; result: ReaderResult; predict?: boolean; working?: string | null }) {
  const steps = working ?? result.solution_md;
  return (
    <div className="reader-result" data-testid="reader-result">
      <div className={`result-line ${result.correct ? "is-right" : result.unknown ? "is-open" : "is-wrong"}`}>
        {result.unknown ? "No answer given" : result.correct ? "Right" : "Not right"}
        {item.kind === "numeric" && (
          <span className="muted">
            {result.unknown || result.value === null ? "" : `you answered ${fmtNum(result.value, 5)} · `}
            exact {fmtNum(result.exact, 5)}
          </span>
        )}
      </div>
      {result.note_md && (
        <div className="block reader-note" data-testid="reader-note">
          <div className="block-label">About this answer</div>
          <Markdown>{result.note_md}</Markdown>
        </div>
      )}
      {steps && (
        <div className="block" data-testid="reader-working">
          <div className="block-label">Working</div>
          <Markdown>{steps}</Markdown>
        </div>
      )}
      {predict && <p className="reader-follows">The book gives its own answer next.</p>}
    </div>
  );
}
