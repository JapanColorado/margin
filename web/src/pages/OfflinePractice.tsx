// Practice from the questions kept on this device (/practice/offline). The same Practice page as
// online: the only difference is which Api it talks to (offline/api.ts, built from the batch).
// No sync runs while it is on screen; leaving it syncs, if the server can be reached.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { PracticeScope, setApiOverride } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { Term } from "../components/help";
import { errText } from "../lib/format";
import { OfflineMode } from "../lib/mode";
import { forgetSettings } from "../lib/settings";
import { createOfflineApi } from "../offline/api";
import { getBatch, StoredBatch } from "../offline/store";
import { pauseSync, syncNow } from "../offline/sync";
import { tidy } from "../practice/scope";
import { PracticeView } from "./Practice";
import "../styles/offline.css";

export function OfflinePracticePage() {
  const [stored, setStored] = useState<StoredBatch | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; one api only
    started.current = true;
    getBatch().then(
      (b) => {
        if (!b) {
          setMissing(true);
          return;
        }
        // From here on, `api.x()` on this screen is answered from the batch.
        setApiOverride(createOfflineApi(b));
        forgetSettings();
        setStored(b);
      },
      (e) => setError(errText(e)),
    );
  }, []);
  // Leaving the page: back to the server, and what was answered is sent if it can be.
  useEffect(() => {
    const resume = pauseSync();
    return () => {
      setApiOverride(null);
      forgetSettings();
      resume();
      if (navigator.onLine !== false) syncNow().catch(() => undefined);
    };
  }, []);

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
          No practice is kept on this device.
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn" to="/practice">
              Back to Practice
            </Link>
          </div>
        </div>
      </div>
    );
  }
  if (!stored) return <Spinner label="Opening the questions kept on this device…" />;
  const s = stored.batch.scope;
  const scope: PracticeScope = tidy({ decks: s.decks, books: s.books, chapters: s.chapters, tags: s.tags, nodes: s.nodes });
  return (
    <OfflineMode.Provider value={true}>
      <div className="offline-banner" data-testid="offline-banner">
        <b>
          <Term k="offline">Offline practice.</Term>
        </b>{" "}
        Numbers, choices and cards are checked on this device; written answers get their grade when you sync.
      </div>
      <PracticeView scope={scope} backTo="/practice" backLabel="Practice" />
    </OfflineMode.Provider>
  );
}
