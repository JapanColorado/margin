// /read/:unitId — one sitting of the book read outside a daily session. Next, at its end, marks it
// read (and its concepts studied) and opens the chapter's next section; after the chapter's last
// section it says so, with the chapter Continue reading opens next (unit.next_chapter), the
// chapter's sections and More practice on what that one introduced.
// A section whose questions are being written is read as plain text, with an offer to
// show them once they are ready (nothing is replaced while it is being read).
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ErrorNote, Spinner } from "../components/controls";
import { MorePractice } from "../components/MorePractice";
import { useAsync, useInterval } from "../lib/hooks";
import { api, type ReaderUnit } from "../api";
import { ReaderChatButtons, ReaderTools } from "../chat/ReaderTools";
import { UnitView } from "./UnitView";
import { ReadAloud, ReadAloudButton } from "./ReadAloud";

export function ReaderPage() {
  const unitId = Number(useParams().unitId);
  // A new unit is a new page: nothing carries over from the last one.
  return <ReaderUnitScreen key={unitId} unitId={unitId} />;
}

function ReaderUnitScreen({ unitId }: { unitId: number }) {
  const loaded = useAsync(() => api.readerUnit(unitId), [unitId]);
  const navigate = useNavigate();
  const [unit, setUnit] = useState<ReaderUnit | null>(null);
  const [finished, setFinished] = useState(false);
  // Its questions became ready while it was open: offered, not forced on the page.
  const [ready, setReady] = useState<ReaderUnit | null>(null);
  useEffect(() => {
    if (loaded.data) setUnit(loaded.data);
  }, [loaded.data]);
  useInterval(
    () => {
      void api
        .readerUnit(unitId)
        .then((u) => (u.status === "ready" ? setReady(u) : !u.writing && setUnit((cur) => (cur ? { ...cur, writing: false } : cur))))
        .catch(() => {});
    },
    5000,
    !!unit?.writing && !ready && !finished,
  );
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [unitId]);

  if (!unit) return loaded.error ? <ErrorNote error={loaded.error} onRetry={loaded.reload} /> : <Spinner label="Loading the book's text…" />;
  return (
    <div className="page-narrow reader-page-wrap" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${unit.book_id}`}>{unit.book_title}</Link> / <Link to={`/chapters/${unit.chapter_id}`}>{unit.chapter_title}</Link>
      </div>
      {ready && (
        <div className="note note-info" role="status" data-testid="reader-questions-ready">
          <span>Questions ready.</span>
          <button
            className="btn btn-small"
            onClick={() => {
              setUnit(ready);
              setReady(null);
            }}
          >
            Show them
          </button>
        </div>
      )}
      <ReaderTools unit={unit} />
      <ReadAloud unit={unit} />
      <UnitView
        unit={unit}
        onUnit={setUnit}
        bookId={unit.book_id}
        tools={
          <div className="reader-tools" data-testid="reader-tools">
            <ReaderChatButtons />
            <ReadAloudButton unit={unit} />
          </div>
        }
        finished={finished}
        finishLabel="Next"
        onFinish={async (seconds) => {
          const done = await api.readerDone(unit.id, seconds);
          if (done.next_unit_id !== null) {
            navigate(`/read/${done.next_unit_id}`);
            return;
          }
          setUnit(done);
          setFinished(true);
        }}
      />
      {finished && (
        <div className="reader-next" data-testid="reader-next" role="status">
          <h2>{unit.next_unit_id !== null ? "Marked as read" : "End of the chapter"}</h2>
          {unit.next_unit_id === null && unit.next_chapter && (
            <p className="muted" data-testid="reader-next-chapter">
              Next: {unit.next_chapter.title}
            </p>
          )}
          <div className="actions">
            {unit.next_unit_id !== null && (
              <Link className="btn btn-primary btn-large" to={`/read/${unit.next_unit_id}`}>
                Next section
              </Link>
            )}
            {unit.next_unit_id === null && unit.next_chapter && (
              <Link
                className="btn btn-primary btn-large"
                to={unit.next_chapter.unit_id !== null ? `/read/${unit.next_chapter.unit_id}` : `/chapters/${unit.next_chapter.chapter_id}`}
              >
                Next chapter
              </Link>
            )}
            <Link className="btn" to={`/chapters/${unit.chapter_id}`}>
              The chapter
            </Link>
          </div>
          {!unit.plain && unit.concepts.length > 0 && <MorePractice start={() => api.moreForUnit(unit.id)} jobId={unit.more_job_id} nodeIds={unit.concepts.map((c) => c.node_id)} />}
        </div>
      )}
    </div>
  );
}

