// The review, practice, concept, self-explanation and oral blocks of a daily session.
import { useEffect, useRef, useState } from "react";
import { api, ApiError, BlockItem, SelfExplainResult } from "../api";
import { FreeGradeView, ItemAnswer } from "../components/answer";
import { CONCEPT_STEPS, ConceptCore, ConceptPhase, StepsBar } from "../components/concept";
import { BookPassage, Citations, ErrorNote, ItemPrompt, ReportButton, Spinner } from "../components/controls";
import { Hint } from "../components/help";
import { Markdown } from "../components/Markdown";
import { speechSource } from "../components/transcript";
import { errText, fmtClock, fmtNum } from "../lib/format";
import { useActiveTimer, useAsync, useNow } from "../lib/hooks";
import { BlockError, BlockHead, BlockProps, ReasonTag, RepeatTag, useBlockDone } from "./common";

// ---------- recall and practice: one retrieval at a time ----------

export function RetrievalBlock(props: BlockProps) {
  const { block } = props;
  const items = block.items ?? [];
  const at = items.findIndex((i) => !i.done);
  const { done, error } = useBlockDone(props);
  const closing = useRef(false);

  // Every item is done but the block is not (or it never had items): close it.
  useEffect(() => {
    if (at === -1 && !closing.current) {
      closing.current = true;
      done(0).catch(() => (closing.current = false));
    }
  }, [at, done]);

  if (at === -1) return error ? <ErrorNote error={error} /> : <Spinner />;
  return <RetrievalItem key={items[at].item_id} {...props} entry={items[at]} position={at + 1} total={items.length} />;
}

function RetrievalItem({ session, block, index, onSession, entry, position, total }: BlockProps & { entry: BlockItem; position: number; total: number }) {
  const item = useAsync(() => api.item(entry.item_id), [entry.item_id]);
  const timer = useActiveTimer();
  const { done, busy } = useBlockDone({ session, index, onSession });
  const finish = () => done(timer.read(), entry.item_id);

  if (item.loading && !item.data) return <Spinner label="Loading the question…" />;
  if (item.error || !item.data) return <BlockError error={item.error} what="this question" onRetry={item.reload} onSkip={() => void finish().catch(() => undefined)} busy={busy} />;

  // A concept learned today may be named up front. For a review the name could give the
  // method away, so it appears only with the result.
  const isNew = entry.reason === "new";
  return (
    <ItemAnswer
      item={item.data}
      sessionId={session.session_id}
      context={isNew ? "practice" : "review"}
      bookId={session.book_id}
      head={
        <>
          <span>
            Question {position} of {total}
            {isNew ? ` · ${entry.node_name}` : ""}
          </span>
          <span className="row">
            <ReasonTag reason={entry.reason} />
            {entry.repeat && <RepeatTag />}
            <ReportButton itemId={entry.item_id} onReported={() => void finish().catch(() => undefined)} />
          </span>
        </>
      }
      conceptName={entry.node_name}
      nextLabel={position === total ? (block.type === "recall" ? "Finish reviews" : "Finish practice") : "Next question"}
      onNext={finish}
      // The server has already taken the concept's questions out of the session it returns.
      onUnknown={(r) => (r.daily_session ? onSession(r.daily_session) : void finish().catch(() => undefined))}
    />
  );
}

// ---------- a new concept: predict, see what happens, explain, learn ----------

export function ConceptBlock(props: BlockProps) {
  const { session, block } = props;
  const nodeId = block.node_id as number;
  const scenario = useAsync(() => (block.reading ? Promise.resolve(null) : api.scenario(nodeId)), [nodeId, block.reading]);
  const [phase, setPhase] = useState<ConceptPhase>("predict");
  const timer = useActiveTimer();
  const { done, busy, error } = useBlockDone(props);
  const finish = () => void done(timer.read()).catch(() => undefined);

  if (block.reading) return <ReadingConcept {...props} />;
  if (scenario.loading && !scenario.data) return <Spinner label="Loading the scenario…" />;
  if (scenario.error || !scenario.data) {
    // The scenario was retired after the session was composed: fall back to the book's own words.
    if (scenario.error instanceof ApiError && scenario.error.status === 404) return <ReadingConcept {...props} />;
    return <BlockError error={scenario.error} what="this concept" onRetry={scenario.reload} onSkip={finish} busy={busy} />;
  }
  const sc = scenario.data;
  return (
    <>
      <BlockHead
        // The concept's name can give the answer away, so it appears only once the prediction is in.
        detail={phase !== "predict" ? (block.node_name ?? null) : null}
        // The session bar carries the clock; the concept's own time is still measured.
        right={<ReportButton itemId={sc.item_id} onReported={finish} />}
      />
      <StepsBar steps={CONCEPT_STEPS} current={phase} />
      <ConceptCore key={sc.item_id} scenario={sc} sessionId={session.session_id} bookId={session.book_id} continueLabel="Continue" busy={busy} error={error} onPhase={setPhase} onContinue={finish} />
    </>
  );
}

/** A concept with no checked scenario: learned from the node's description and the book's pages. */
function ReadingConcept(props: BlockProps) {
  const { session, block } = props;
  const node = useAsync(() => api.node(block.node_id as number), [block.node_id]);
  const timer = useActiveTimer();
  const { done, busy, error } = useBlockDone(props);
  const finish = () => void done(timer.read()).catch(() => undefined);

  if (node.loading && !node.data) return <Spinner label="Loading the concept…" />;
  if (node.error || !node.data) return <BlockError error={node.error} what="this concept" onRetry={node.reload} onSkip={finish} busy={busy} />;
  const { node: n, citations } = node.data;
  const hasPractice = session.blocks.some((b) => b.type === "practice" && b.items?.some((i) => i.node_id === n.id));
  return (
    <>
      <BlockHead detail="from the book" />
      <div className="card" data-testid="reading-concept">
        <h2 className="item-title">{n.name}</h2>
        <p className="reading-desc">{n.description}</p>
        <div className="note note-info">
          <span>This concept has no checked simulation, so there is nothing to predict. Read the pages it comes from{hasPractice ? "; its practice questions follow later in this session." : "."}</span>
        </div>
        {citations.length > 0 ? <Citations citations={citations} bookId={session.book_id} /> : <p className="muted small">No passages are linked to this concept.</p>}
        {error && <div className="field-error">{error}</div>}
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy} onClick={finish}>
            I've read it
          </button>
        </div>
      </div>
    </>
  );
}

// ---------- self-explanation: the time-matched alternative to the apprentice ----------

export function SelfExplainBlock(props: BlockProps) {
  const { session, block } = props;
  const nodeId = block.node_id as number;
  // What is being explained: the scenario at its default values, what the learner predicted
  // then, what was true, and the tempting answer. Nothing here relies on memory.
  const context = useAsync(() => api.selfExplainContext(nodeId), [nodeId]);
  const [text, setText] = useState("");
  const [grade, setGrade] = useState<SelfExplainResult | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useActiveTimer();
  const { done, busy: saving, error: saveError } = useBlockDone(props);
  const writing = grade === null && !busy;
  useNow(writing);
  const finish = () => void done(timer.read()).catch(() => undefined);

  const submit = async () => {
    if (busy || grade || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setGrade(await api.selfExplain(nodeId, { session_id: session.session_id, text: text.trim(), seconds: Math.round(timer.read()) }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (context.loading && !context.data) return <Spinner label="Loading the scenario…" />;
  if (context.error || !context.data) return <BlockError error={context.error} what="this scenario" onRetry={context.reload} onSkip={finish} busy={saving} />;
  const cx = context.data;
  const unit = cx.unit ? ` ${cx.unit}` : "";
  const mustScore = !!grade?.pending && !checked;

  return (
    <>
      <BlockHead detail={grade ? (block.node_name ?? null) : null} />
      <div className="card" data-testid="self-explain">
        <p className="muted small" style={{ marginBottom: 12 }}>
          A scenario you have already predicted and seen run:
        </p>
        <ItemPrompt item={{ title: cx.title, setup_md: cx.setup_md, question_md: cx.question_md }} />
        <dl className="kv explain-facts" data-testid="explain-facts">
          <dt>You predicted</dt>
          <dd>
            {cx.your_prediction !== null ? (
              `${fmtNum(cx.your_prediction, 5)}${unit}`
            ) : (
              <span className="muted">
                not on record
                <Hint text="It was made at other slider values, or before this session was stored." label="Why is it not on record?" />
              </span>
            )}
          </dd>
          <dt>The true value</dt>
          <dd>
            <b>{fmtNum(cx.exact, 5)}</b>
            {unit}
          </dd>
          {cx.tempting && (
            <>
              <dt>The tempting answer</dt>
              <dd>
                {fmtNum(cx.tempting.value, 5)}
                {unit}
              </dd>
            </>
          )}
        </dl>
        <div className="commit">
          <div className="row row-between">
            <div className="block-label" style={{ margin: 0 }}>
              In your own words
            </div>
            <span className="countdown" aria-label="Time spent" data-testid="explain-timer">
              {fmtClock(timer.read())}
              <span className="muted small"> of about {Math.round(block.est_minutes)} min</span>
            </span>
          </div>
          <p style={{ marginTop: 8 }}>{cx.tempting ? `Why is ${fmtNum(cx.tempting.value, 5)} tempting, why is it wrong, and what is the right way to think about it?` : "Why does the true value come out as it does, and what is the right way to think about it?"}</p>
          <textarea
            className="input"
            rows={7}
            autoFocus
            value={text}
            disabled={!!grade || busy}
            placeholder="The tempting answer is … because … . It fails because … . The right way to see it is …"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
            }}
          />
          {error && <div className="field-error">{error}</div>}
          {!grade ? (
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={busy || !text.trim()} onClick={() => void submit()}>
                {busy ? "Grading…" : "Hand it in"}
              </button>
              <span className="muted small">{busy ? "A model is marking it against the key points." : "Take your time: this is the whole exercise."}</span>
            </div>
          ) : (
            <>
              {/* Why the tempting answer tempts is the first key point, so it is told only now. */}
              {cx.tempting?.why_md && (
                <div className="block" style={{ marginTop: 0 }}>
                  <div className="block-label">Why {fmtNum(cx.tempting.value, 5)} is tempting</div>
                  <div className="callout callout-misconception">
                    <Markdown>{cx.tempting.why_md}</Markdown>
                  </div>
                </div>
              )}
              <FreeGradeView grade={grade} passage={<BookPassage citations={grade.citations} bookId={session.book_id} />} onChecked={() => setChecked(true)} />
              {saveError && <div className="field-error">{saveError}</div>}
              <div className="actions">
                <button className="btn btn-primary btn-large" disabled={mustScore || saving} onClick={finish}>
                  Continue
                </button>
                {mustScore && <span className="muted small">Score your explanation first.</span>}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

// ---------- oral explanation ----------

/**
 * Explain aloud for about `item.free.seconds`: the browser transcribes, the learner may fix
 * what was misheard (or type instead), the examiner model grades against the rubric, and the
 * learner checks that grade.
 */
export function OralBlock(props: BlockProps) {
  const { session, block } = props;
  const item = useAsync(() => api.item(block.item_id as number), [block.item_id]);
  const timer = useActiveTimer();
  const { done, busy } = useBlockDone(props);
  const finish = () => done(timer.read());

  if (item.loading && !item.data) return <Spinner label="Loading the prompt…" />;
  if (item.error || !item.data) return <BlockError error={item.error} what="this prompt" onRetry={item.reload} onSkip={() => void finish().catch(() => undefined)} busy={busy} />;
  return (
    <ItemAnswer
      item={item.data}
      sessionId={session.session_id}
      context="review"
      bookId={session.book_id}
      head={
        <>
          {/* The session bar names the block; the concept is named only with the result. */}
          <span />
          <span className="row">
            <ReportButton itemId={item.data.item_id} onReported={() => void finish().catch(() => undefined)} />
          </span>
        </>
      }
      conceptName={block.node_name ?? null}
      nextLabel="Continue"
      onNext={finish}
      source={speechSource}
    />
  );
}
