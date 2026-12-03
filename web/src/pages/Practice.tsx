// Practice: one question at a time, from the queue the server keeps (learner/queue.py): due
// reviews, then problems on what was just read, then the placement quiz's "prove it" pairs, and
// with a chapter or concept chosen, the rest of its problems. Scoped by the query: ?book=, and
// optionally &chapter= or &node= (a concept alone is enough). Each answer moves the learner
// model, so the next question is asked for afresh.
import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useParams, useSearchParams } from "react-router-dom";
import { api, PracticeNext, PracticeScope } from "../api";
import { ItemAnswer } from "../components/answer";
import { ErrorNote, ReportButton, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { plural } from "../lib/format";
import { useOfflineMode } from "../lib/mode";
import { ReasonTag, RepeatTag } from "../session/common";
import "../styles/learn.css";
import "../styles/session.css";

const num = (v: string | null) => (v !== null && /^\d+$/.test(v) ? Number(v) : undefined);

/** The old "Practise this concept" address. */
export function PractiseRedirect() {
  return <Navigate replace to={`/practice?node=${useParams().nodeId}`} />;
}

export function PracticePage() {
  const [q] = useSearchParams();
  const scope: PracticeScope = { book_id: num(q.get("book")), chapter_id: num(q.get("chapter")), node_id: num(q.get("node")) };
  if (scope.book_id === undefined && scope.chapter_id === undefined && scope.node_id === undefined) return <Navigate replace to="/today" />;
  return <PracticeView key={q.toString()} scope={scope} />;
}

/** The page itself; the offline page passes the same scope with the offline api installed. */
export function PracticeView({ scope, backTo = "/today" }: { scope: PracticeScope; backTo?: string }) {
  const offline = useOfflineMode();
  const [state, setState] = useState<PracticeNext | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [n, setN] = useState(0); // answered on this page
  const load = useCallback(() => {
    setError(null);
    api.practiceNext(scope).then(
      (r) => {
        setState(r);
        window.scrollTo({ top: 0 });
      },
      (e) => setError(e),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.book_id, scope.chapter_id, scope.node_id]);
  useEffect(load, [load]);

  const entry = state?.next ?? null;
  const c = state?.counts;
  // The concept's name comes with its questions; kept once they have run out.
  const [nodeName, setNodeName] = useState<string | null>(null);
  useEffect(() => {
    if (scope.node_id !== undefined && entry) setNodeName(entry.node_name);
  }, [scope.node_id, entry]);
  const what = scope.node_id !== undefined ? (entry?.node_name ?? nodeName ?? "this concept") : scope.chapter_id !== undefined ? "this chapter" : null;
  const waiting = c ? [c.due ? `${c.due} due` : "", c.practice ? `${c.practice} to practise` : "", c.prove ? `${c.prove} to confirm` : "", c.extra ? `${plural(c.extra, "more problem")}` : ""].filter(Boolean) : [];

  return (
    <div className="page-narrow practice" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to={backTo}>Today</Link> / Practice
      </div>
      <div className="page-head">
        <div>
          <h1>Practice{what ? <span className="muted"> · {what}</span> : null}</h1>
          {c && (
            <p className="muted" data-testid="practice-counts">
              {waiting.length ? `Waiting: ${waiting.join(", ")}.` : "Nothing else waiting."} {c.answered_today ? `${plural(c.answered_today, "question")} answered today.` : ""}
            </p>
          )}
        </div>
      </div>
      <ScreenIntro id="practice" title="One question at a time">
        <p>
          <Term k="review">Reviews</Term> that are due come first, then problems on what you have just read. Say how sure you are before you check: that is what your <Term k="confidence">confidence</Term> record is built from. Stop whenever you like;
          what is left waits for next time.
        </p>
      </ScreenIntro>
      {error ? (
        <ErrorNote error={error} onRetry={load} />
      ) : !state ? (
        <Spinner />
      ) : !entry ? (
        <div className="card" data-testid="practice-done">
          <h2 style={{ marginTop: 0 }}>{n ? "That is everything for now" : "Nothing to practise right now"}</h2>
          <p className="muted">
            {n ? `You answered ${plural(n, "question")}. ` : ""}
            {what
              ? `No problem on ${what} is waiting.`
              : "Nothing is due, and nothing you have read is waiting for practice. Read on, and the problems on what you read come here."}
          </p>
          <div className="actions">
            <Link className="btn btn-primary" to={backTo}>
              Back to Today
            </Link>
          </div>
        </div>
      ) : (
        <ItemAnswer
          key={entry.item.item_id}
          item={entry.item}
          context={entry.context}
          bookId={state.book_id}
          conceptName={entry.node_name}
          head={
            <>
              <ReasonTag reason={entry.reason} />
              {entry.repeat && <RepeatTag />}
              {/* A concept just read is named up front; a review is not, so the question is its only cue. */}
              {entry.reason === "new" && scope.node_id === undefined && (
                <span className="muted small" data-testid="practice-concept">
                  {entry.node_name}
                </span>
              )}
              <span className="spacer" />
              {!offline && <ReportButton itemId={entry.item.item_id} onReported={load} />}
            </>
          }
          nextLabel="Next question"
          onNext={() => {
            setN((k) => k + 1);
            load();
          }}
          onUnknown={load}
        />
      )}
    </div>
  );
}
