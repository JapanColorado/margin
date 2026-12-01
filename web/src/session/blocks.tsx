// The review, practice, self-explanation and oral blocks of a daily session.
import { useEffect, useRef, useState } from "react";
import { api, BlockItem, SelfExplainResult } from "../api";
import { FreeGradeView, ItemAnswer } from "../components/answer";
import { BookPassage, ErrorNote, ReportButton, Spinner } from "../components/controls";
import { Markdown } from "../components/Markdown";
import { speechSource } from "../components/transcript";
import { errText, fmtClock } from "../lib/format";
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

// ---------- self-explanation: the time-matched alternative to the apprentice ----------

/**
 * Explain a concept read earlier in the book, in your own words: a prompt, a text area, and
 * then the marking against the key points with the book's passage. Nothing to predict first,
 * and no model answer.
 */
export function SelfExplainBlock(props: BlockProps) {
  const { session, block } = props;
  const nodeId = block.node_id as number;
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
    if (busy || grade || !text.trim() || !context.data) return;
    setBusy(true);
    setError(null);
    try {
      setGrade(await api.selfExplain(nodeId, { session_id: session.session_id, text: text.trim(), seconds: Math.round(timer.read()), item_id: context.data.item_id }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (context.loading && !context.data) return <Spinner label="Loading the prompt…" />;
  if (context.error || !context.data) return <BlockError error={context.error} what="this prompt" onRetry={context.reload} onSkip={finish} busy={saving} />;
  const cx = context.data;
  const mustScore = !!grade?.pending && !checked;

  return (
    <>
      <BlockHead detail={cx.node_name} />
      <div className="card" data-testid="self-explain">
        <div className="row row-between">
          <div className="block-label" style={{ margin: 0 }}>
            In your own words
          </div>
          <span className="countdown" aria-label="Time spent" data-testid="explain-timer">
            {fmtClock(timer.read())}
            <span className="muted small"> · about {Math.max(1, Math.round(cx.seconds / 60))} minutes</span>
          </span>
        </div>
        <div className="item-question" data-testid="explain-prompt">
          <Markdown>{cx.prompt_md}</Markdown>
        </div>
        <div className="commit">
          <textarea
            className="input"
            rows={7}
            autoFocus
            value={text}
            disabled={!!grade || busy}
            aria-label="Your explanation"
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
              <span className="muted small">{busy ? "A model is marking it against the key points." : "Write it from memory; the book's passage comes after."}</span>
            </div>
          ) : (
            <>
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
