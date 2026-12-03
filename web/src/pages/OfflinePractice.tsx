// Practice from the batch stored on this device. The same Practice page as online: the only
// difference is which Api it talks to (offline/api.ts, built from the batch).
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { setApiOverride } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { Term } from "../components/help";
import { errText } from "../lib/format";
import { OfflineMode } from "../lib/mode";
import { forgetSettings } from "../lib/settings";
import { createOfflineApi } from "../offline/api";
import { getBundle, OfflineRun, openRun, saveRun } from "../offline/store";
import { PracticeView } from "./Practice";
import "../styles/offline.css";

export function OfflinePracticePage() {
  const bookId = Number(useParams().id);
  const [run, setRun] = useState<OfflineRun | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  // Resume the run in progress on this device, or start one.
  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; one run only
    started.current = true;
    (async () => {
      const stored = await getBundle(bookId);
      if (!stored) {
        setMissing(true);
        return;
      }
      const r = await openRun(stored);
      // From here on, `api.x()` on this screen is answered from the batch.
      setApiOverride(
        createOfflineApi(stored, r, async () => {
          await saveRun(r);
        }),
      );
      forgetSettings();
      setRun(r);
    })().catch((e) => setError(errText(e)));
  }, [bookId]);
  // Leaving the page ends the run: what was answered waits to be synced.
  useEffect(
    () => () => {
      setApiOverride(null);
      forgetSettings();
    },
    [],
  );
  useEffect(
    () => () => {
      if (run && run.status === "active") {
        run.status = "done";
        run.ended_at = new Date().toISOString();
        void saveRun(run);
      }
    },
    [run],
  );

  if (error) {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        <ErrorNote error={error} />
      </div>
    );
  }
  if (missing) {
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        <div className="empty" data-testid="offline-none">
          No practice is stored on this device for this book.
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn" to="/today">
              Back to Today
            </Link>
          </div>
        </div>
      </div>
    );
  }
  if (!run) return <Spinner label="Opening the stored questions…" />;
  return (
    <OfflineMode.Provider value={true}>
      <div className="offline-banner" data-testid="offline-banner">
        <b>
          <Term k="offline">Offline practice.</Term>
        </b>{" "}
        Numbers, choices and drawings are checked on this device; written answers get their real grade when you sync.
      </div>
      <PracticeView scope={{ book_id: bookId }} />
    </OfflineMode.Provider>
  );
}
