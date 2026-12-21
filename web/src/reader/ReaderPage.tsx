// /read/:unitId — one sitting of the book read outside a daily session. Next, at its end, marks it
// read (and its concepts studied) and opens the chapter's next section; after the chapter's last
// section it says so, with the chapter Continue reading opens next (unit.next_chapter), the
// chapter's sections and More practice on what that one introduced.
// A section whose questions are being written is read as plain text, with an offer to
// show them once they are ready (nothing is replaced while it is being read).
//
// Without the server (the device offline, or the server unreachable), a section kept for offline
// reading is read the same way: OfflineReader answers the page's calls from the device
// (offline/readerApi.ts) for as long as the Reader stays on screen, going from kept section to
// kept section; chats, read-aloud and More practice are left out.
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ErrorNote, Spinner } from "../components/controls";
import { MorePractice } from "../components/MorePractice";
import { useAsync, useInterval } from "../lib/hooks";
import { OfflineMode, useOfflineMode } from "../lib/mode";
import { unreachable } from "../lib/online";
import { forgetSettings } from "../lib/settings";
import { api, setApiOverride, type ReaderUnit } from "../api";
import { SignedOutError } from "../api/auth";
import { ReaderChatButtons, ReaderTools } from "../chat/ReaderTools";
import { createOfflineReaderApi, isKeptUnit } from "../offline/readerApi";
import { pauseSync, syncNow } from "../offline/sync";
import { UnitView } from "./UnitView";
import { ReadAloud, ReadAloudButton } from "./ReadAloud";
import "../styles/offline.css";

export function ReaderPage() {
  const unitId = Number(useParams().unitId);
  // "check": the server cannot be reached; is this section kept on the device? Once the page reads
  // from the device it stays so until the Reader is left.
  const [mode, setMode] = useState<"server" | "check" | "offline">(() => (navigator.onLine === false ? "check" : "server"));
  const toOffline = useCallback(() => setMode("offline"), []);
  const toServer = useCallback(() => setMode("server"), []);
  const toCheck = useCallback(() => setMode("check"), []);
  if (mode === "offline") return <OfflineReader unitId={unitId} />;
  if (mode === "check") return <KeptCheck unitId={unitId} onKept={toOffline} onRetry={toServer} />;
  // A new unit is a new page: nothing carries over from the last one.
  return <ReaderUnitScreen key={unitId} unitId={unitId} onUnreachable={toCheck} />;
}

/** Without the server: read from the device if this section is kept there, else say it is not. */
function KeptCheck({ unitId, onKept, onRetry }: { unitId: number; onKept: () => void; onRetry: () => void }) {
  const [kept, setKept] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void isKeptUnit(unitId).then((k) => {
      if (!live) return;
      if (k) onKept();
      else setKept(false);
    });
    return () => {
      live = false;
    };
  }, [unitId, onKept]);
  if (kept === null) return <Spinner label="Opening the section kept on this device…" />;
  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="empty" data-testid="reader-not-kept">
        The server cannot be reached, and this section is not kept on this device.
        <div className="actions" style={{ justifyContent: "center" }}>
          <button className="btn" onClick={onRetry}>
            Try again
          </button>
          <Link className="btn" to="/today">
            Today
          </Link>
        </div>
      </div>
    </div>
  );
}

/** The Reader on the sections kept on this device. No sync runs while it is on screen; leaving it syncs, if the server can be reached. */
function OfflineReader({ unitId }: { unitId: number }) {
  const [ready, setReady] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; one api only
    started.current = true;
    void Promise.resolve().then(() => {
      setApiOverride(createOfflineReaderApi());
      forgetSettings();
      setReady(true);
    });
  }, []);
  useEffect(() => {
    const resume = pauseSync();
    return () => {
      setApiOverride(null);
      forgetSettings();
      resume();
      if (navigator.onLine !== false) syncNow().catch(() => undefined);
    };
  }, []);
  if (!ready) return <Spinner label="Opening the section kept on this device…" />;
  return (
    <OfflineMode.Provider value={true}>
      <div className="offline-banner" data-testid="offline-reader-banner">
        <b>Reading offline.</b> Your answers and notes are synced when the server can be reached.
      </div>
      <ReaderUnitScreen key={unitId} unitId={unitId} />
    </OfflineMode.Provider>
  );
}

function ReaderUnitScreen({ unitId, onUnreachable }: { unitId: number; onUnreachable?: () => void }) {
  const loaded = useAsync(() => api.readerUnit(unitId), [unitId]);
  const offline = useOfflineMode();
  const navigate = useNavigate();
  const lost = loaded.error && unreachable(loaded.error) && !(loaded.error instanceof SignedOutError);
  useEffect(() => {
    if (lost && !loaded.data) onUnreachable?.();
  }, [lost, loaded.data, onUnreachable]);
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
      {!offline && <ReadAloud unit={unit} />}
      <UnitView
        unit={unit}
        onUnit={setUnit}
        bookId={unit.book_id}
        tools={
          <div className="reader-tools" data-testid="reader-tools">
            <ReaderChatButtons />
            {!offline && <ReadAloudButton unit={unit} />}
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
          <h2>{unit.next_unit_id !== null || (offline && !unit.next_chapter) ? "Marked as read" : "End of the chapter"}</h2>
          {offline && unit.next_unit_id === null && !unit.next_chapter && (
            <p className="muted" data-testid="reader-kept-end">
              No more sections are kept on this device.
            </p>
          )}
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
          {!offline && !unit.plain && unit.concepts.length > 0 && <MorePractice start={() => api.moreForUnit(unit.id)} jobId={unit.more_job_id} nodeIds={unit.concepts.map((c) => c.node_id)} />}
        </div>
      )}
    </div>
  );
}

