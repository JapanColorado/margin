// /concepts/:nodeId/practise — the practice problems of one concept, on demand, one at a time.
// Problems never attempted come first; once only seen ones are left, the page says so. Answers
// go in without a session id, like the quick questions (the server logs them under the day's
// ambient session).
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { ItemAnswer } from "../components/answer";
import { ErrorNote, Spinner } from "../components/controls";
import { ScreenIntro } from "../components/help";
import { plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import "../styles/learn.css";

export function PractisePage() {
  const nodeId = Number(useParams().nodeId);
  // A new concept is a new page: nothing carries over from the last one.
  return <PractiseConcept key={nodeId} nodeId={nodeId} />;
}

function PractiseConcept({ nodeId }: { nodeId: number }) {
  const node = useAsync(() => api.node(nodeId), [nodeId]);
  const problems = useAsync(() => api.variants(nodeId), [nodeId]);
  const chapterId = node.data?.node.chapter_id ?? null;
  const chapter = useAsync(() => (chapterId !== null ? api.chapter(chapterId) : Promise.resolve(null)), [chapterId]);
  const [at, setAt] = useState(0);

  if ((node.loading && !node.data) || (problems.loading && !problems.data)) return <Spinner label="Loading the problems…" />;
  if (node.error || !node.data) return <ErrorNote error={node.error ?? "Concept not found"} onRetry={node.reload} />;
  if (problems.error || !problems.data) return <ErrorNote error={problems.error} onRetry={problems.reload} />;

  const n = node.data.node;
  const list = problems.data;
  const ch = chapter.data ?? null;
  const back = `/chapters/${n.chapter_id}`;
  const current = list[at];
  const unseen = list.filter((p) => !p.seen).length;
  // The first problem that has been answered before: from here on, all the rest have too.
  const firstSeen = list.findIndex((p) => p.seen);

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={back}>{ch ? `${ch.number !== null ? `${ch.number}. ` : ""}${ch.title}` : "Chapter"}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Practise: {n.name}</h1>
          <p className="muted" data-testid="practise-count">
            {list.length === 0 ? "No problems yet." : `${plural(list.length, "problem")}, ${unseen === list.length ? "none answered before" : unseen === 0 ? "all answered before" : `${unseen} not answered before`}.`}
          </p>
        </div>
      </div>
      <ScreenIntro id="practise" title="Practising one concept">
        <p>Problems on this concept alone, one at a time, marked as soon as you answer. Problems you have not answered come first.</p>
        <p>Your reviews are planned for you in the daily session; this is extra practice whenever you want it.</p>
      </ScreenIntro>

      {list.length === 0 ? (
        <div className="empty" data-testid="practise-empty">
          This concept has no practice problems yet. They are written when its chapter is prepared.
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn" to={back}>
              Back to the chapter
            </Link>
          </div>
        </div>
      ) : !current ? (
        <div className="card" data-testid="practise-done">
          <h2>That was the last problem</h2>
          <p className="muted">{plural(list.length, "problem")} on {n.name.toLowerCase()} answered.</p>
          <div className="actions">
            <Link className="btn btn-primary btn-large" to={back}>
              Back to the chapter
            </Link>
          </div>
        </div>
      ) : (
        <>
          {at === firstSeen && (
            <div className="note note-info" data-testid="practise-seen-note">
              <span>
                {at === 0 ? "You have answered every one of these problems before." : `You have answered the ${list.length - at === 1 ? "last problem" : `remaining ${list.length - at}`} before.`} No new
                ones are left on this concept.
              </span>
            </div>
          )}
          <ItemAnswer
            key={current.item_id}
            item={current}
            context="practice"
            bookId={ch?.book_id ?? null}
            head={
              <>
                <span>
                  Problem {at + 1} of {list.length}
                </span>
                {current.seen && <span className="tag">seen before</span>}
              </>
            }
            nextLabel={at + 1 === list.length ? "Finish" : "Next problem"}
            onNext={() => {
              setAt(at + 1);
              window.scrollTo({ top: 0 });
            }}
          />
        </>
      )}
    </div>
  );
}
