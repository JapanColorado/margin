// Offline practice on the screens that need the server: "Keep N questions for offline" for the
// scope picked in Practice (on Practice, and once on Today), what the device holds, the answers
// waiting to be synced with "Sync now" and the report of the last sync; and, without a
// connection, the page Today and Practice show instead, which opens the kept questions.
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, PracticeCounts, PracticeScope, serverApi } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { Hint, Term } from "../components/help";
import { errText, fmtDate, fmtPct, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { isEmpty, scopeKey, tidy } from "../practice/scope";
import { getBatch, leftIn, onChanged, queued, removeBatch, saveBatch, StoredBatch } from "./store";
import { lastReport, syncNow, SyncReport } from "./sync";
import "../styles/offline.css";

/** Where the images of kept cards are kept (public/sw.js answers /api/media/ from it offline). */
export const MEDIA_CACHE = "margin-media";
const BATCH_MIN = 20;
const BATCH_MAX = 300;

/** About how many questions a day's batch for a scope holds (learner/practice.py: batch): one
 * problem per concept due, two per concept just read or to confirm, the cards due and new. */
export function batchEstimate(c: PracticeCounts, scope: PracticeScope): number {
  const day = c.due + 2 * c.practice + 2 * c.prove + c.cards_due + c.cards_new;
  const narrowed = !!(scope.chapters?.length || scope.nodes?.length);
  return Math.min(day + (narrowed ? Math.min(c.extra, Math.max(BATCH_MIN - day, 0)) : 0), BATCH_MAX);
}

interface Held {
  batch: StoredBatch | null;
  /** Answers, ratings and scores waiting to be synced. */
  waiting: number;
  /** Of them, answers. */
  answers: number;
}

/** What this device holds; read again whenever it changes. */
export function useHeld(): { held: Held | null; error: string | null } {
  const [held, setHeld] = useState<Held | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(async () => {
    try {
      const [batch, events] = await Promise.all([getBatch(), queued()]);
      setHeld({ batch: batch ?? null, waiting: events.length, answers: events.filter((q) => q.event.kind === "item" || q.event.kind === "card").length });
      setError(null);
    } catch (e) {
      setHeld({ batch: null, waiting: 0, answers: 0 });
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    void read();
    return onChanged(() => void read());
  }, [read]);
  return { held, error };
}

/** Keep the batch's card images, for offline use. Best effort: a missing image shows as missing. */
async function keepMedia(urls: string[]): Promise<void> {
  if (!urls.length || typeof caches === "undefined") return;
  const cache = await caches.open(MEDIA_CACHE);
  await Promise.all(
    urls.map(async (u) => {
      try {
        if (await cache.match(u)) return;
        const r = await fetch(u, { credentials: "same-origin" });
        if (r.ok) await cache.put(u, r);
      } catch {
        /* the image will be missing offline */
      }
    }),
  );
}

/** "40 questions kept on this device, Dec 3, 10:12; 28 left." */
function KeptLine({ b }: { b: StoredBatch }) {
  const n = b.batch.batch.length;
  const k = leftIn(b).length;
  const cards = b.batch.batch.filter((e) => e.kind === "card").length;
  return (
    <p data-testid="offline-stored">
      <b>{plural(n, "question")} kept on this device</b>
      {cards > 0 && cards < n ? ` (${plural(n - cards, "problem")}, ${plural(cards, "card")})` : ""}, {fmtDate(b.stored_at)}
      {isEmpty(b.batch.scope as PracticeScope) ? "" : ", from what you had picked"}. {k < n ? (k > 0 ? `${k} of them ${k === 1 ? "is" : "are"} left.` : "All of them have been answered.") : ""}
    </p>
  );
}

/**
 * The control on Practice (for the scope picked there) and on Today (for the scope Practice
 * remembers). `compact` (Today): the heading and the buttons share a line (on a phone, the buttons
 * alone), and Keep is a plain button: Start practice and Continue reading are the page's main ones.
 */
export function OfflineKeep({ scope, counts, onSynced, compact }: { scope: PracticeScope; counts?: PracticeCounts | null; onSynced?: () => void; compact?: boolean }) {
  const { held, error: storeError } = useHeld();
  const own = useAsync(() => (counts === undefined ? api.practiceNext(scope).then((r) => r.counts) : Promise.resolve(null)), [scopeKey(scope), counts === undefined]);
  const c = counts ?? own.data ?? null;
  const [busy, setBusy] = useState<null | "download" | "sync" | "remove">(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SyncReport | null>(lastReport);
  // A sync finished (Sync now, or one that ran by itself): show its report, and the page reads its counts again.
  const synced = useRef(onSynced);
  synced.current = onSynced;
  const seen = useRef(report);
  useEffect(
    () =>
      onChanged(() => {
        const r = lastReport();
        if (r === seen.current) return;
        seen.current = r;
        setReport(r);
        synced.current?.();
      }),
    [],
  );

  if (!held) return null;
  const b = held.batch;
  const n = c ? batchEstimate(c, scope) : 0;
  const act = async (what: "download" | "sync" | "remove", fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const download = () =>
    act("download", async () => {
      const got = await serverApi.offlineBatch(tidy(scope));
      if (got.batch.length === 0) throw new Error("Nothing is waiting in what you picked, so nothing was kept.");
      await saveBatch(got);
      await keepMedia(got.media);
    });
  const sync = () =>
    act("sync", async () => {
      await syncNow(); // its report arrives through onChanged
    });

  return (
    <section className={`card card-flat offline-keep${compact ? " offline-keep-compact" : ""}`} data-testid="offline-keep">
      <h3>
        <Term k="offline">Offline practice</Term>
      </h3>
      {held.waiting > 0 && (
        <div className="note note-info" data-testid="offline-to-sync">
          <span>
            <b>{held.answers ? `${plural(held.answers, "offline answer")} to sync.` : "Offline ratings to sync."}</b> They are sent by themselves once the server can be reached; written answers are graded then.
          </span>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => void sync()} data-testid="offline-sync">
            {busy === "sync" ? "Syncing…" : "Sync now"}
          </button>
        </div>
      )}
      {busy === "sync" && <Spinner label="Sending the answers and grading the written ones…" />}
      {report && <SyncReportView report={report} />}
      {b && <KeptLine b={b} />}
      <div className="row offline-actions">
        {b && leftIn(b).length > 0 && (
          <Link className="btn btn-small" to="/practice/offline" data-testid="offline-practise">
            Practise offline
          </Link>
        )}
        {c && n > 0 ? (
          <button className={`btn btn-small${b || compact ? "" : " btn-primary"}`} disabled={busy !== null} onClick={() => void download()} data-testid="offline-download" title="Download the questions waiting in what you picked, so they can be answered without a connection">
            {busy === "download" ? "Keeping…" : b ? `Replace them with ${plural(n, "question")}` : `Keep ${plural(n, "question")} for offline`}
          </button>
        ) : c ? (
          <span className="muted small" data-testid="offline-nothing-waiting">
            Nothing is waiting in what you picked, so there is nothing to keep.
          </span>
        ) : null}
        {b && (
          <button className="btn btn-ghost btn-small" disabled={busy !== null} onClick={() => void act("remove", removeBatch)} data-testid="offline-remove">
            Remove
          </button>
        )}
        <Hint text="The questions waiting in what you picked in Practice (enough for a day), kept on this device with their answers in encoded form, so that numbers, choices and cards can be checked without a connection. Written answers are graded when you sync. Keeping them again replaces the ones kept before." label="About offline practice" />
      </div>
      {(error || storeError) && (
        <div className="field-error" role="alert" data-testid="offline-error">
          {error ?? storeError}
        </div>
      )}
    </section>
  );
}

function SyncReportView({ report: r }: { report: SyncReport }) {
  const fresh = r.answers - r.duplicates;
  return (
    <div className="sync-report" data-testid="sync-report">
      <p style={{ margin: 0 }} data-testid="sync-summary">
        Synced {fmtDate(r.at)}: {plural(fresh, "answer")}
        {r.duplicates ? ` (${r.duplicates} had been synced before, and were not counted twice)` : ""}. {r.graded > 0 ? `${r.right} of ${r.graded} right. ` : ""}
        {r.xp > 0 ? `+${r.xp.toLocaleString()} XP.` : ""}
      </p>
      {r.rows.length > 0 && (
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
            {r.rows.map((row, i) => (
              <tr key={i}>
                <td className="stack-head">{row.label}</td>
                <td className="num" data-label="Your provisional score">
                  {row.self === null ? "–" : fmtPct(row.self)}
                </td>
                <td className="num" data-label="The grader's score">
                  {row.score === null ? (row.selfGraded ? "unreachable: yours stands" : "not graded yet") : <b>{fmtPct(row.score)}</b>}
                </td>
                <td data-label="Key points">{row.met !== null && row.points ? `${row.met} of ${row.points} met` : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {r.failed.length > 0 && (
        <ul className="sync-failed" data-testid="sync-failed">
          {r.failed.map((f, i) => (
            <li key={i}>Could not be counted: {f}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Today or Practice without the server: the questions kept on this device. */
export function OfflineHome({ title, error, onRetry }: { title: string; error: unknown; onRetry: () => void }) {
  const { held, error: storeError } = useHeld();
  if (!held) return <Spinner />;
  const b = held.batch;
  const left = b ? leftIn(b).length : 0;
  return (
    <div className="page-narrow offline-home" style={{ margin: "0 auto" }} data-testid="offline-home">
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          <p className="muted">The server cannot be reached. {errText(error)}</p>
        </div>
        <div className="linkrow">
          <button className="btn btn-small" onClick={onRetry}>
            Try again
          </button>
        </div>
      </div>
      {b && left > 0 ? (
        <div className="card door" data-part="apply" data-testid="offline-kept">
          <h2>Practice kept on this device</h2>
          <KeptLine b={b} />
          <p className="muted small">Numbers, choices and cards are checked on this device. Written answers get their grade when you sync. Nothing is lost if the app is closed.</p>
          <div className="actions">
            <Link className="btn btn-primary btn-large" to="/practice/offline" data-testid="offline-start">
              Start practice
            </Link>
          </div>
        </div>
      ) : (
        <div className="card">
          <h2>Nothing is kept for offline practice</h2>
          <p className="muted" style={{ marginBottom: 0 }} data-testid="offline-nothing">
            {b ? "Every question kept on this device has been answered. " : "No practice is kept on this device. "}
            With a connection, Practice can keep the questions waiting in what you picked there for offline use.
          </p>
        </div>
      )}
      {held.answers > 0 && (
        <div className="note note-info" data-testid="offline-waiting">
          <span>
            {plural(held.answers, "offline answer")} {held.answers === 1 ? "waits" : "wait"} on this device. They are synced as soon as the server can be reached.
          </span>
        </div>
      )}
      {storeError && <ErrorNote error={storeError} />}
    </div>
  );
}
