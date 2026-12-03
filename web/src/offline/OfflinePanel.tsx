// Today's side of offline practice: download a batch of practice questions to the device, see
// what is stored, practise from it when there is no connection, and sync the answers once the
// server can be reached again.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { OfflineSyncResult, RubricMark, serverApi } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { Hint, Term } from "../components/help";
import { errText, fmtDate, fmtPct, plural } from "../lib/format";
import { allBundles, deleteRun, getBundle, leftIn, OfflineRun, removeBundle, runsOf, saveBundle, StoredBundle, toLog } from "./store";
import "../styles/offline.css";

/** How many questions a downloaded batch holds. */
export const BATCH_SIZE = 20;

interface Stored {
  bundle: StoredBundle | null;
  runs: OfflineRun[];
}

/** What this device holds for a book. `null` until read; `reload` after anything changes. */
function useStored(bookId: number): { stored: Stored | null; error: string | null; reload: () => Promise<void> } {
  const [stored, setStored] = useState<Stored | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [bundle, runs] = await Promise.all([getBundle(bookId), runsOf(bookId)]);
      setStored({ bundle: bundle ?? null, runs });
      setError(null);
    } catch (e) {
      setStored({ bundle: null, runs: [] });
      setError(errText(e));
    }
  }, [bookId]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { stored, error, reload };
}

const left = (s: Stored) => (s.bundle ? leftIn(s.bundle, s.runs) : 0);

/** "20 questions, downloaded Nov 23, 20:31; 12 left." */
function StoredLine({ stored }: { stored: Stored }) {
  const b = stored.bundle as StoredBundle;
  const n = b.bundle.batch.length;
  const k = left(stored);
  return (
    <p data-testid="offline-stored">
      <b>{plural(n, "practice question")} stored on this device</b>, downloaded {fmtDate(b.stored_at)}. {k < n ? (k > 0 ? `${k} of them ${k === 1 ? "is" : "are"} left.` : "All of them have been answered.") : ""}
    </p>
  );
}

// ---------------------------------------------------------------- online: the tile on Today

interface SyncRow {
  label: string;
  self: number | null;
  score: number | null;
  points: RubricMark[] | undefined;
  /** The grader could not be reached during the sync either; the learner's own score was recorded. */
  selfGraded: boolean;
  pending: boolean;
}
interface SyncedRun {
  started_at: string;
  duplicate: boolean;
  n: number;
  correct: number;
  graded: number;
  rows: SyncRow[];
  failed: string[];
}

async function sync(bookId: number, done: OfflineRun[]): Promise<SyncedRun[]> {
  const res: OfflineSyncResult = await serverApi.offlineSync(bookId, done.map(toLog));
  const out: SyncedRun[] = [];
  for (const r of res.sessions) {
    const s = done.find((x) => x.started_at === r.started_at);
    if (!s) continue;
    const rows: SyncRow[] = [];
    const failed: string[] = [];
    let graded = 0;
    let correct = 0;
    // The server answers one result per event, in the order they were sent.
    for (const [i, ev] of r.events.entries()) {
      if (!ev.ok) failed.push(`${ev.item_id ? `question ${ev.item_id}` : "an answer"}: ${ev.error ?? "refused"}`);
      if (ev.ok && typeof ev.correct === "boolean") {
        graded++;
        if (ev.correct) correct++;
      }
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
      rows.push({ label: note.label, self: note.self_score, score: ev.pending ? null : (ev.score ?? null), points: ev.points, selfGraded, pending: !!ev.pending });
    }
    out.push({ started_at: r.started_at, duplicate: r.duplicate, n: s.events.length, correct, graded, rows, failed });
    // Synced (or already there from an earlier attempt): the device's copy has done its job.
    await deleteRun(s.id);
  }
  return out;
}

/** Today's "Practise offline" tile. It opens the offline card in a dialog. */
export function OfflineTile({ bookId, onSynced }: { bookId: number; onSynced: () => void }) {
  const { stored, reload } = useStored(bookId);
  const [open, setOpen] = useState(false);
  if (!stored) return null;
  const n = left(stored);
  const toSync = stored.runs.filter((r) => r.events.length > 0).length;
  const close = () => {
    setOpen(false);
    void reload();
    onSynced();
  };
  return (
    <li>
      <button type="button" className="entry" onClick={() => setOpen(true)} data-testid="to-offline">
        <span className="entry-title">
          {n > 0 ? <span className="entry-count">{n}</span> : null}
          {toSync ? "Offline answers to sync" : stored.bundle ? "Stored offline" : "Practise offline"}
        </span>
        <span className="entry-text">
          {toSync ? "Send the answers you gave without a connection" : stored.bundle ? (n > 0 ? `${plural(n, "question")} kept on this device for when you have no connection` : "The stored questions are used up: refresh them") : `Keep ${BATCH_SIZE} practice questions on this device`}
        </span>
      </button>
      <Hint k="offline" />
      {open && (
        <Modal title="Offline practice" onClose={close} wide>
          <OfflineCard bookId={bookId} onSynced={onSynced} />
        </Modal>
      )}
    </li>
  );
}

export function OfflineCard({ bookId, onSynced }: { bookId: number; onSynced: () => void }) {
  const { stored, error: storeError, reload } = useStored(bookId);
  const [busy, setBusy] = useState<null | "download" | "sync" | "remove">(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SyncedRun[] | null>(null);

  if (!stored) return null;
  const toSync = stored.runs.filter((r) => r.events.length > 0);
  const bundle = stored.bundle;

  const act = async (what: "download" | "sync" | "remove", fn: () => Promise<void>) => {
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
    act("download", async () => {
      const b = await serverApi.offlineBundle(bookId, BATCH_SIZE);
      if (b.batch.length === 0) {
        // Nothing to keep: drop a used-up batch rather than store an empty one.
        await removeBundle(bookId);
        throw new Error("No practice question is waiting right now, so nothing was stored. Read on, and try again later.");
      }
      await saveBundle({ book_id: bookId, stored_at: new Date().toISOString(), bundle: b });
    });
  const remove = () => act("remove", () => removeBundle(bookId));
  const syncNow = () =>
    act("sync", async () => {
      setReport(await sync(bookId, toSync));
      onSynced();
    });

  return (
    <div className="card card-flat offline-card" data-testid="offline-card">
      <h3>
        <Term k="offline">Offline practice</Term>
      </h3>

      {toSync.length > 0 && (
        <div className="note note-info" data-testid="offline-to-sync">
          <span>
            <b>{plural(toSync.reduce((k, r) => k + r.events.length, 0), "offline answer")} to sync.</b> Syncing sends them to the server and grades the written ones.
          </span>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => void syncNow()} data-testid="offline-sync">
            {busy === "sync" ? "Syncing…" : "Sync now"}
          </button>
        </div>
      )}
      {busy === "sync" && <Spinner label="Sending the answers and grading the written ones…" />}
      {report && <SyncReport report={report} stale={!!bundle} busy={busy !== null} onRefresh={() => void download()} />}

      {!bundle ? (
        <>
          <p className="muted offline-facts">Keep the next {BATCH_SIZE} practice questions on this device, for when you have no connection.</p>
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="btn btn-wrap" disabled={busy !== null} onClick={() => void download()} data-testid="offline-download">
              {busy === "download" ? "Downloading…" : "Download practice for offline use"}
            </button>
          </div>
        </>
      ) : (
        <div className="offline-stored">
          <StoredLine stored={stored} />
          <div className="row">
            {left(stored) > 0 && (
              <Link className="btn btn-small" to={`/books/${bookId}/offline`} data-testid="offline-practise">
                Practise now
              </Link>
            )}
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
        When this device has no connection, Today offers the stored questions. Their answers are stored on the device in encoded form, so that numbers, choices and drawings can be checked without the server; written answers are graded when you
        sync. Reading, the apprentice and missions need the server.
      </p>
      {(error || storeError) && (
        <div className="field-error" role="alert" data-testid="offline-error">
          {error ?? storeError}
        </div>
      )}
    </div>
  );
}

function SyncReport({ report, stale, busy, onRefresh }: { report: SyncedRun[]; stale: boolean; busy: boolean; onRefresh: () => void }) {
  return (
    <div data-testid="sync-report">
      {report.map((s) => (
        <div className="sync-session" key={s.started_at} data-duplicate={s.duplicate}>
          <h4>Practice of {fmtDate(s.started_at)}</h4>
          {s.duplicate ? (
            <p className="muted" style={{ margin: 0 }}>
              These answers had already been synced, so nothing was sent twice.
            </p>
          ) : (
            <>
              <p style={{ margin: 0 }} data-testid="sync-summary">
                {plural(s.n, "answer")} sent. {s.graded > 0 ? `${s.correct} of ${s.graded} graded right (${fmtPct(s.correct / s.graded)}).` : ""}
              </p>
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
                      <tr key={i}>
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
        <span>Synced, and removed from this device.{stale ? " The questions still stored here were chosen before this sync, so they may no longer match what is due: refresh them." : ""}</span>
        {stale && (
          <button className="btn btn-small" disabled={busy} onClick={onRefresh} data-testid="sync-refresh">
            Refresh the stored questions
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- offline: Today without the server

/** Today without the server: every book with questions stored on this device. */
export function OfflineToday({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const [books, setBooks] = useState<{ bundle: StoredBundle; runs: OfflineRun[] }[] | null>(null);
  const [storeError, setStoreError] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      const bundles = await allBundles();
      setBooks(await Promise.all(bundles.map(async (b) => ({ bundle: b, runs: await runsOf(b.book_id) }))));
    })().catch((e) => {
      setBooks([]);
      setStoreError(errText(e));
    });
  }, []);
  if (!books) return <Spinner />;
  const waiting = books.reduce((k, b) => k + b.runs.reduce((j, r) => j + r.events.length, 0), 0);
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

      {books.filter((b) => leftIn(b.bundle, b.runs) > 0).length === 0 ? (
        <div className="card">
          <h2>Nothing is stored for offline use</h2>
          <p className="muted" style={{ marginBottom: 0 }} data-testid="offline-nothing">
            {books.length ? "Every question stored on this device has been answered. " : "No practice is stored on this device. "}
            When there is a connection again, “Practise offline” on Today stores the next {BATCH_SIZE} questions of a book.
          </p>
        </div>
      ) : (
        books
          .filter((b) => leftIn(b.bundle, b.runs) > 0)
          .map((b) => (
            <div className="card door" key={b.bundle.book_id} data-part="apply" data-testid="offline-book">
              <h2 style={{ marginTop: 0 }}>Practice stored on this device</h2>
              <StoredLine stored={{ bundle: b.bundle, runs: b.runs }} />
              <p className="muted small">Numbers, choices and drawings are checked on this device. Written answers get their grade when you sync. Nothing is lost if the app is closed.</p>
              <div className="actions">
                <Link className="btn btn-primary btn-large" to={`/books/${b.bundle.book_id}/offline`} data-testid="offline-start">
                  Start practice
                </Link>
              </div>
            </div>
          ))
      )}

      {waiting > 0 && (
        <div className="note note-info" data-testid="offline-waiting">
          <span>
            {plural(waiting, "offline answer")} {waiting === 1 ? "waits" : "wait"} on this device. Syncing is offered on Today as soon as the server can be reached.
          </span>
        </div>
      )}
      {storeError && <ErrorNote error={storeError} />}
    </div>
  );
}
