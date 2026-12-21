// Keeping a book's next sections for offline reading (on the book's page), and the kept books'
// rows on the page Today and Practice show without the server.
//
// Keeping: whatever was done offline is synced first (so the download knows it), then the prepare
// job writes the stops of the next N sections (outside the daily budget, as Prepare now does), then
// they are downloaded with their pictures, and the book's and those chapters' pages are stored as
// last seen (offline/views.ts), so they open offline too.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError, serverApi, type Job } from "../api";
import { fmtDate, errText, plural } from "../lib/format";
import { useOnline } from "../lib/online";
import { dropMedia, keepMedia } from "./media";
import { allKept, getKept, KeptReading, keptMedia, leftToRead, nextKept, removeKept, saveKept } from "./reading";
import { onChanged } from "./store";
import { syncNow } from "./sync";
import { storeViews } from "./views";
import "../styles/offline.css";

export const KEEP_SIZES = [3, 5, 10, 20] as const;
const DONE: Job["status"][] = ["done", "error", "paused", "cancelled"];

/** Keep the book's next n sections (replacing what was kept of it). `progress` hears what is happening. */
export async function keepBook(bookId: number, n: number, progress: (line: string) => void = () => {}): Promise<KeptReading> {
  progress("Syncing what was done offline…");
  await syncNow().catch((e) => {
    if (e instanceof ApiError && e.status === 0) throw e;
  });
  progress("Writing the questions of the next sections…");
  const { job_id } = await serverApi.prepareOffline(bookId, n);
  if (job_id !== null) {
    for (;;) {
      const job = await serverApi.job(job_id);
      if (DONE.includes(job.status)) break;
      progress(job.progress.total ? `Writing the questions of the next sections: ${job.progress.stage} (${job.progress.done} of ${job.progress.total})…` : "Writing the questions of the next sections…");
      await new Promise((r) => window.setTimeout(r, 1500));
    }
  }
  progress("Downloading…");
  const got = await serverApi.readerOfflineBatch(bookId, n);
  if (got.kept === 0) throw new Error("No section could be kept: the next one's questions are not written yet. Try again later.");
  const old = await getKept(bookId);
  const kept = await saveKept(got);
  await keepMedia(got.media);
  if (old) await dropMedia(old.media, [...got.media, ...(await keptMedia(bookId))]);
  await storeViews(bookId, [...new Set(got.units.map((u) => u.view.chapter_id))]).catch(() => undefined);
  return kept;
}

/** Remove what is kept of a book, and the pictures no other keep needs. */
export async function forgetBook(bookId: number): Promise<void> {
  const old = await getKept(bookId);
  await removeKept(bookId);
  if (old) await dropMedia(old.media, await keptMedia(bookId));
}

/** What this device keeps for offline reading; read again whenever it changes. */
export function useKept(): KeptReading[] | null {
  const [kept, setKept] = useState<KeptReading[] | null>(null);
  const read = useCallback(() => {
    allKept().then(setKept, () => setKept([]));
  }, []);
  useEffect(() => {
    read();
    return onChanged(read);
  }, [read]);
  return kept;
}

/** "5 sections kept on this device · Dec 3, 10:12 · 3 left to read". */
function KeptLine({ r }: { r: KeptReading }) {
  const left = leftToRead(r);
  return (
    <p data-testid="reading-kept">
      <b>{plural(r.units.length, "section")} kept on this device</b> · {fmtDate(r.stored_at)}
      {left < r.units.length ? (left > 0 ? ` · ${left} left to read` : " · all read") : ""}
      {r.kept < r.asked ? ` · the next ${r.asked - r.kept === 1 ? "one has" : "ones have"} no questions written yet` : ""}
    </p>
  );
}

/** The book page's control: keep the next N sections, read them, remove them. */
export function KeepReading({ bookId }: { bookId: number }) {
  const all = useKept();
  const online = useOnline();
  const [n, setN] = useState<number>(5);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const r = all?.find((x) => x.book_id === bookId) ?? null;
  // The picker starts at what was kept last time.
  const asked = r?.asked;
  useEffect(() => {
    if (asked && (KEEP_SIZES as readonly number[]).includes(asked)) setN(asked);
  }, [asked]);
  if (!all) return null;
  const next = r ? nextKept(r) : undefined;
  const keep = async () => {
    if (busy) return;
    setError(null);
    setBusy("Keeping…");
    try {
      await keepBook(bookId, n, setBusy);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="offline-keep" data-testid="keep-reading">
      {r && <KeptLine r={r} />}
      {busy && (
        <p className="muted small" role="status" data-testid="keep-reading-progress">
          {busy}
        </p>
      )}
      <div className="row offline-actions">
        {next && (
          <Link className="btn btn-small" to={`/read/${next.view.id}`} data-testid="keep-reading-read">
            Read
          </Link>
        )}
        <label className="row" style={{ gap: 6 }}>
          <span className="muted small">Sections</span>
          <select className="input offline-keep-n" value={n} onChange={(e) => setN(Number(e.target.value))} disabled={!!busy || !online} aria-label="How many sections to keep" data-testid="keep-reading-n">
            {KEEP_SIZES.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        <button className="btn btn-small" disabled={!!busy || !online} onClick={() => void keep()} data-testid="keep-reading-keep" title="Write the next sections' questions if needed, and download them to read without a connection">
          {r ? `Keep the next ${n} instead` : `Keep the next ${n} for offline`}
        </button>
        {r && (
          <button className="btn btn-ghost btn-small" disabled={!!busy} onClick={() => void forgetBook(bookId).catch((e) => setError(errText(e)))} data-testid="keep-reading-remove">
            Remove
          </button>
        )}
      </div>
      {error && (
        <div className="field-error" role="alert" data-testid="keep-reading-error">
          {error}
        </div>
      )}
    </div>
  );
}

/** Without the server: a row per kept book, to go on reading it. */
export function KeptReadingRows() {
  const all = useKept();
  if (!all || all.length === 0) return null;
  return (
    <div className="card door" data-part="read" data-testid="offline-reading">
      <h2>Offline reading</h2>
      {all.map((r) => {
        const next = nextKept(r);
        return (
          <div key={r.book_id} className="offline-reading-row" data-testid="offline-reading-book">
            <div>
              <b>{r.book_title}</b>
              <KeptLine r={r} />
            </div>
            {next ? (
              <Link className="btn btn-primary" to={`/read/${next.view.id}`} data-testid="offline-reading-continue">
                Continue reading
              </Link>
            ) : (
              <span className="muted small">All read</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
