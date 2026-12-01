// A daily session run from the offline bundle. The same session page and blocks as online: the
// only difference is which Api they talk to (offline/api.ts, built from the bundle) and that
// the summary is the device's own, because the server's does not exist until the sync.
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { setApiOverride } from "../api";
import { ErrorNote, Spinner, Stat } from "../components/controls";
import { Term } from "../components/help";
import { errText, fmtPct, plural } from "../lib/format";
import { OfflineMode } from "../lib/mode";
import { forgetSettings } from "../lib/settings";
import { createOfflineApi, OFFLINE_DAILY_ID } from "../offline/api";
import { getBundle, OfflineSessionState, saveSession, sessionsOf, startSession } from "../offline/store";
import { SessionView } from "./Session";
import "../styles/learn.css";
import "../styles/session.css";
import "../styles/offline.css";

export function OfflineSessionPage() {
  const bookId = Number(useParams().id);
  const [state, setState] = useState<OfflineSessionState | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  // Resume the session in progress on this device, or start the next stored one.
  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; one session only
    started.current = true;
    (async () => {
      const existing = (await sessionsOf(bookId)).find((s) => s.status === "active") ?? null;
      const stored = existing ? null : await getBundle(bookId);
      const s = existing ?? (stored ? await startSession(stored) : null);
      if (!s) {
        setMissing(true);
        return;
      }
      // From here on, `api.x()` on this screen is answered from the bundle.
      setApiOverride(createOfflineApi(s, () => saveSession(s)));
      forgetSettings();
      setState(s);
    })().catch((e) => setError(errText(e)));
  }, [bookId]);
  useEffect(
    () => () => {
      setApiOverride(null);
      forgetSettings();
    },
    [],
  );

  if (error) {
    return (
      <div className="study" style={{ margin: "0 auto" }}>
        <ErrorNote error={error} />
      </div>
    );
  }
  if (missing) {
    return (
      <div className="study" style={{ margin: "0 auto" }}>
        <div className="empty" data-testid="offline-none">
          No session is stored on this device for this book, or every stored one has been used.
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn" to={`/books/${bookId}/today`}>
              Back to Today
            </Link>
          </div>
        </div>
      </div>
    );
  }
  if (!state) return <Spinner label="Opening the stored session…" />;

  return (
    <OfflineMode.Provider value={true}>
      <div className="offline-banner" data-testid="offline-banner">
        <b>
          <Term k="offline">Offline session.</Term>
        </b>{" "}
        Numbers and choices are checked on this device; written answers get their real grade when you sync.{state.provisional ? " This session was composed ahead of time, as if the one before it went well." : ""}
      </div>
      <SessionView dailyId={OFFLINE_DAILY_ID} summary={() => <OfflineSummary state={state} />} />
    </OfflineMode.Provider>
  );
}

/** What the device itself can say about a finished offline session. */
function OfflineSummary({ state }: { state: OfflineSessionState }) {
  const free = Object.values(state.free);
  const scored = free.filter((f) => f.self_score !== null).length;
  // The concepts of the sittings read (and of new-concept blocks, in bundles from before the Reader), as the server counts them.
  const concepts = state.blocks.reduce((k, b) => k + (b.done ? (b.type === "read" ? (b.node_ids?.length ?? 0) : b.type === "concept" ? 1 : 0) : 0), 0);
  const { graded, correct } = state.tally;
  return (
    <div className="card" data-testid="offline-summary">
      <h1>Session stored on this device</h1>
      <p className="muted">It has not reached the server yet. Nothing below counts until it is synced.</p>
      <div className="summary-score">
        <div className="score-big" data-testid="offline-score">
          {graded > 0 ? fmtPct(correct / graded) : "–"}
        </div>
        <div>
          <div>{graded > 0 ? `${correct} of ${plural(graded, "answer")} the device could check ${correct === 1 ? "was" : "were"} right.` : "Nothing the device could check."}</div>
          <div className="muted">
            {state.forecast !== null ? `You forecast ${fmtPct(state.forecast)}. ` : ""}
            {free.length > 0 ? `${plural(free.length, "written answer")} ${free.length === 1 ? "waits" : "wait"} for the grader${scored > 0 ? `; your own ${scored === 1 ? "score is" : "scores are"} provisional` : ""}.` : ""}
          </div>
        </div>
      </div>
      <div className="stats">
        <Stat label={concepts === 1 ? "new concept" : "new concepts"} value={concepts} />
        <Stat label="written answers" value={free.length} />
      </div>
      <p className="muted small">
        When the server can be reached again, the Today page offers to sync this session: its {plural(state.events.length, "step")} are replayed on the server with their original times, and
        written answers are marked then.
      </p>
      <div className="actions">
        <Link className="btn btn-primary btn-large" to={`/books/${state.book_id}/today`}>
          Back to Today
        </Link>
      </div>
    </div>
  );
}
