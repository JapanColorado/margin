// The Today page's side of offline sessions: download the next sessions to the device, see what
// is stored, start or continue a session when there is no connection, and sync what was done
// once the server can be reached again.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { OfflineSyncResult, RubricMark, serverApi, SessionSummary } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { Hint, Term } from "../components/help";
import { scoreVsForecast } from "../components/summary";
import { errText, fmtDate, fmtPct, plural } from "../lib/format";
import { deleteSession, getBundle, OfflineSessionState, removeBundle, saveBundle, sessionsOf, StoredBundle, toLog } from "./store";
import "../styles/offline.css";

interface Stored {
  bundle: StoredBundle | null;
  sessions: OfflineSessionState[];
}

/** What this device holds for a book. `null` until read; `reload` after anything changes. */
function useStored(bookId: number): { stored: Stored | null; error: string | null; reload: () => Promise<void> } {
  const [stored, setStored] = useState<Stored | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [bundle, sessions] = await Promise.all([getBundle(bookId), sessionsOf(bookId)]);
      setStored({ bundle: bundle ?? null, sessions });
      setError(null);
    } catch (e) {
      setStored({ bundle: null, sessions: [] });
      setError(errText(e));
    }
  }, [bookId]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { stored, error, reload };
}

const unused = (b: StoredBundle | null) => (b ? Math.max(0, b.bundle.sessions.length - b.used) : 0);

/** "2 sessions, downloaded Nov 23, 20:31. The second is provisional…" */
function StoredLine({ bundle }: { bundle: StoredBundle }) {
  const n = bundle.bundle.sessions.length;
  const left = unused(bundle);
  const provisional = bundle.bundle.sessions.some((s, i) => s.provisional && i >= bundle.used);
  return (
    <p data-testid="offline-stored">
      <b>{plural(n, "session")} stored on this device</b>, downloaded {fmtDate(bundle.stored_at)}.{" "}
      {bundle.used > 0 ? (left > 0 ? `${bundle.used} of them ${bundle.used === 1 ? "has" : "have"} been used; ${left} ${left === 1 ? "is" : "are"} left. ` : "All of them have been used. ") : ""}
      {provisional ? <span className="muted">{n > 1 ? "The second is provisional: it was composed as if the first goes well." : "It is provisional: it was composed ahead of time."}</span> : null}
    </p>
  );
}

// ---------------------------------------------------------------- online: the card on Today

interface SyncRow {
  label: string;
  kind: string;
  self: number | null;
  score: number | null;
  points: RubricMark[] | undefined;
  /** The grader could not be reached during the sync either; the learner's own score was recorded. */
  selfGraded: boolean;
  pending: boolean;
}
interface SyncedSession {
  started_at: string;
  duplicate: boolean;
  summary: SessionSummary | null;
  rows: SyncRow[];
  failed: string[];
}

async function sync(bookId: number, done: OfflineSessionState[]): Promise<SyncedSession[]> {
  const res: OfflineSyncResult = await serverApi.offlineSync(bookId, done.map(toLog));
  const out: SyncedSession[] = [];
  for (const r of res.sessions) {
    const s = done.find((x) => x.started_at === r.started_at);
    if (!s) continue;
    const rows: SyncRow[] = [];
    const failed: string[] = [];
    // The server answers one result per event, in the order they were sent.
    for (const [i, ev] of r.events.entries()) {
      if (!ev.ok) failed.push(`${String(ev.type).replace(/_/g, " ")}${ev.item_id ? ` (item ${ev.item_id})` : ""}: ${ev.error ?? "refused"}`);
      const note = s.free[String(i)];
      if (!note) continue;
      let selfGraded = false;
      if (ev.ok && ev.pending && ev.attempt_id !== undefined && note.self_score !== null) {
        // Still no grader: the learner's own score is the grade, as it is online.
        selfGraded = await serverApi.spotCheck(ev.attempt_id, { agree: false, score: note.self_score }).then(
          () => true,
          () => false,
        );
      }
      rows.push({ label: note.label, kind: note.kind, self: note.self_score, score: ev.pending ? null : (ev.score ?? null), points: ev.points, selfGraded, pending: !!ev.pending });
    }
    out.push({ started_at: r.started_at, duplicate: r.duplicate, summary: r.summary ?? null, rows, failed });
    // Synced (or already there from an earlier attempt): the device's copy has done its job.
    await deleteSession(s.id);
  }
  return out;
}

/**
 * Today's "Take it offline" tile. It opens the offline card in a dialog: download, refresh,
 * remove, and how offline sessions work.
 */
export function OfflineTile({ bookId, onSynced }: { bookId: number; onSynced: () => void }) {
  const { stored, reload } = useStored(bookId);
  const [open, setOpen] = useState(false);
  if (!stored) return null;
  const n = unused(stored.bundle);
  const close = () => {
    setOpen(false);
    void reload();
    onSynced(); // the card on the page (sessions to sync) reads the device again
  };
  return (
    <li>
      <button type="button" className="entry" onClick={() => setOpen(true)} data-testid="to-offline">
        <span className="entry-title">
          {n > 0 ? <span className="entry-count">{n}</span> : null}
          {stored.bundle ? "Stored offline" : "Take it offline"}
        </span>
        <span className="entry-text">{stored.bundle ? (n > 0 ? `${plural(n, "session")} kept on this device for when you have no connection` : "The stored sessions are used up: refresh them") : "Keep the next two sessions on this device"}</span>
      </button>
      <Hint k="offline" />
      {open && (
        <Modal title="Offline sessions" onClose={close} wide>
          <OfflineCard bookId={bookId} onSynced={onSynced} />
        </Modal>
      )}
    </li>
  );
}

/** On Today itself only when something waits on this device: a session to sync, or one in progress. */
export function OfflineWaiting({ bookId, onSynced, tick }: { bookId: number; onSynced: () => void; /** Changes when the device's store may have changed. */ tick?: unknown }) {
  const { stored, reload } = useStored(bookId);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    void reload();
  }, [tick, reload]);
  const waiting = !!stored && stored.sessions.some((s) => s.status === "active" || s.status === "done");
  // Once shown it stays for this visit, so the report of a sync can be read.
  useEffect(() => {
    if (waiting) setShown(true);
  }, [waiting]);
  return shown ? <OfflineCard bookId={bookId} onSynced={onSynced} /> : null;
}

export function OfflineCard({ bookId, onSynced }: { bookId: number; onSynced: () => void }) {
  const { stored, error: storeError, reload } = useStored(bookId);
  const [busy, setBusy] = useState<null | "download" | "sync" | "remove">(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SyncedSession[] | null>(null);

  if (!stored) return null;
  const active = stored.sessions.find((s) => s.status === "active") ?? null;
  const done = stored.sessions.filter((s) => s.status === "done");
  const bundle = stored.bundle;

  const run = async (what: "download" | "sync" | "remove", fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      await reload();
      setBusy(null);
    }
  };
  const download = () =>
    run("download", async () => {
      const b = await serverApi.offlineBundle(bookId, 2);
      await saveBundle({ book_id: bookId, stored_at: new Date().toISOString(), bundle: b, used: 0 });
    });
  const remove = () => run("remove", () => removeBundle(bookId));
  const syncNow = () =>
    run("sync", async () => {
      setReport(await sync(bookId, done));
      onSynced();
    });

  return (
    <div className="card card-flat offline-card" data-testid="offline-card">
      <h3>
        <Term k="offline">Offline sessions</Term>
      </h3>

      {done.length > 0 && (
        <div className="note note-info" data-testid="offline-to-sync">
          <span>
            <b>{plural(done.length, "offline session")} to sync.</b> Syncing sends {done.length === 1 ? "its" : "their"} answers to the server and grades the written ones.
          </span>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => void syncNow()} data-testid="offline-sync">
            {busy === "sync" ? "Syncing…" : "Sync now"}
          </button>
        </div>
      )}
      {busy === "sync" && <Spinner label="Replaying the session on the server and grading the written answers…" />}
      {report && <SyncReport report={report} stale={!!bundle} busy={busy !== null} onRefresh={() => void download()} />}

      {active && (
        <div className="note" data-testid="offline-active">
          <span>
            An offline session is in progress on this device ({active.blocks.filter((b) => b.done).length} of {active.blocks.length} parts done).
          </span>
          <Link className="btn" to={`/books/${bookId}/offline`}>
            Continue the offline session
          </Link>
        </div>
      )}

      {!bundle ? (
        <>
          <p className="muted offline-facts">Keep the next two sessions on this device, for when you have no connection.</p>
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="btn btn-wrap" disabled={busy !== null} onClick={() => void download()} data-testid="offline-download">
              {busy === "download" ? "Downloading…" : "Make the next two sessions available offline"}
            </button>
          </div>
        </>
      ) : (
        <div className="offline-stored">
          <StoredLine bundle={bundle} />
          <div className="row">
            <button className="btn btn-small" disabled={busy !== null} onClick={() => void download()} data-testid="offline-refresh">
              {busy === "download" ? "Downloading…" : "Refresh"}
            </button>
            <button className="btn btn-ghost btn-small" disabled={busy !== null} onClick={() => void remove()} data-testid="offline-remove">
              Remove
            </button>
          </div>
        </div>
      )}
      <p className="muted small" style={{ margin: "10px 0 0" }}>
        When this device has no connection, Today offers to start a stored session. Its answers are stored on the device in encoded form, so that it can check numbers and choices without the server. Written answers and Spot the mistake need the
        server: written answers are graded when you sync, and Spot the mistake is left out.
      </p>
      {(error || storeError) && (
        <div className="field-error" role="alert" data-testid="offline-error">
          {error ?? storeError}
        </div>
      )}
    </div>
  );
}

function SyncReport({ report, stale, busy, onRefresh }: { report: SyncedSession[]; stale: boolean; busy: boolean; onRefresh: () => void }) {
  return (
    <div data-testid="sync-report">
      {report.map((s) => (
        <div className="sync-session" key={s.started_at} data-duplicate={s.duplicate}>
          <h4>Session of {fmtDate(s.started_at)}</h4>
          {s.duplicate ? (
            <p className="muted" style={{ margin: 0 }}>
              This session had already been synced, so nothing was sent twice.
            </p>
          ) : (
            <>
              {s.summary && (
                <p style={{ margin: 0 }} data-testid="sync-summary">
                  {s.summary.n_graded > 0 ? `${s.summary.n_correct} of ${s.summary.n_graded} graded questions right (${fmtPct(s.summary.score)}). ` : "No graded questions. "}
                  <span className="muted">{scoreVsForecast(s.summary.score, s.summary.forecast)}</span>
                </p>
              )}
              {s.rows.length > 0 && (
                <table className="sync-table stack" data-testid="sync-grades">
                  <thead>
                    <tr>
                      <th>Written answer</th>
                      <th className="num">Your score</th>
                      <th className="num">The grader's</th>
                      <th>Key points</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.rows.map((r, i) => (
                      <tr key={i} data-kind={r.kind}>
                        <td className="stack-head">{r.label}</td>
                        <td className="num" data-label="Your provisional score">
                          {r.self === null ? "–" : fmtPct(r.self)}
                        </td>
                        <td className="num" data-label="The grader's score">
                          {r.pending ? (r.selfGraded ? "unreachable: yours stands" : "not graded yet") : <b>{fmtPct(r.score)}</b>}
                        </td>
                        <td data-label="Key points">{r.points && !r.pending ? `${r.points.filter((p) => p.met).length} of ${r.points.length} met` : "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {s.failed.length > 0 && (
                <ul className="sync-failed" data-testid="sync-failed">
                  {s.failed.map((f, i) => (
                    <li key={i}>Could not be replayed: {f}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      ))}
      <div className="note" style={{ marginTop: 12 }} data-testid="sync-done">
        <span>
          Synced, and removed from this device.{stale ? " The sessions still stored here were composed before this sync, so they no longer match where you are: refresh them." : ""}
        </span>
        {stale && (
          <button className="btn btn-small" disabled={busy} onClick={onRefresh} data-testid="sync-refresh">
            Refresh the stored sessions
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- offline: Today without the server

export function OfflineToday({ bookId, error, onRetry }: { bookId: number; error: unknown; onRetry: () => void }) {
  const { stored, error: storeError } = useStored(bookId);
  if (!stored) return <Spinner />;
  const active = stored.sessions.find((s) => s.status === "active") ?? null;
  const done = stored.sessions.filter((s) => s.status === "done");
  const left = unused(stored.bundle);
  return (
    <div className="page-narrow today offline-today" style={{ margin: "0 auto" }} data-testid="offline-today">
      <div className="page-head">
        <div>
          <h1>Today</h1>
          <p className="muted">The server cannot be reached: {errText(error)}</p>
        </div>
        <div className="linkrow">
          <button className="btn btn-small" onClick={onRetry}>
            Try again
          </button>
        </div>
      </div>

      <div className="card session-card">
        {active ? (
          <>
            <h2>An offline session is in progress</h2>
            <p className="muted">
              {active.blocks.filter((b) => b.done).length} of {active.blocks.length} parts done. Everything so far is saved on this device.
            </p>
            <div className="actions">
              <Link className="btn btn-primary btn-large" to={`/books/${bookId}/offline`} data-testid="offline-start">
                Continue the offline session
              </Link>
            </div>
          </>
        ) : left > 0 && stored.bundle ? (
          <>
            <h2>A stored session can be done offline</h2>
            <StoredLine bundle={stored.bundle} />
            <p className="muted small">
              Numbers and choices are checked on this device (their answers are stored here in encoded form). Written answers get their grade when you sync. Nothing is lost if the app is closed.
            </p>
            <div className="actions">
              <Link className="btn btn-primary btn-large" to={`/books/${bookId}/offline`} data-testid="offline-start">
                Start the offline session
              </Link>
            </div>
          </>
        ) : (
          <>
            <h2>Nothing is stored for offline use</h2>
            <p className="muted" style={{ marginBottom: 0 }} data-testid="offline-nothing">
              {stored.bundle ? "Every session stored on this device has been used. " : "No session is stored on this device. "}
              When there is a connection again, “Make the next two sessions available offline” on this page stores the next two.
            </p>
          </>
        )}
      </div>

      {done.length > 0 && (
        <div className="note note-info" data-testid="offline-waiting">
          <span>
            {plural(done.length, "finished offline session")} {done.length === 1 ? "waits" : "wait"} on this device. Syncing is offered here as soon as the server can be reached.
          </span>
        </div>
      )}
      {storeError && <ErrorNote error={storeError} />}
    </div>
  );
}
