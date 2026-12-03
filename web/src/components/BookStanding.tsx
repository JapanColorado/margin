// A book's plan and its material, shown on the book's own page (the concept map, book view): the
// plan's finish date and pace with Edit plan, and preparing ahead (the job while it runs, Prepare
// now, the daily budget). Both used to sit under each book on Today; since 3 December 2026 Today has
// one line per book, and `usePrepare` is what that line shares with the card here. The figures come
// from GET /api/today, the book's own entry.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, TodayBook } from "../api";
import { errText, fmtDay, fmtUsd, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { Term } from "./help";
import { isActive, JobCard } from "./JobCard";
import { PlanForecastLine } from "./summary";
import "../styles/today.css";

/** Nothing new can be read until the next sections' questions are written. */
export const blockedOnPreparing = (b: TodayBook) => b.read === null && b.stock.read_needed > 0;

/**
 * The book's prepare job: watched while it runs (`watch` false leaves it alone), with `onSettled`
 * once it stops, since more is ready then; `prepare` is Prepare now. `running` is true from the
 * moment a job is known until it has stopped.
 */
export function usePrepare(b: TodayBook, onSettled: () => void, watch = true) {
  const [jobId, setJobId] = useState<number | null>(b.stock.job_id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const job = useAsync(() => (jobId !== null && watch ? api.job(jobId) : Promise.resolve(null)), [jobId, watch]);
  const running = jobId !== null && (job.data ? isActive(job.data) : job.loading || !!job.error);
  useInterval(() => job.reload(), 2000, watch && running);
  useEffect(() => {
    if (b.stock.job_id !== null) setJobId(b.stock.job_id);
  }, [b.stock.job_id]);
  const status = job.data?.status;
  useEffect(() => {
    if (status === "done" || status === "error" || status === "cancelled") onSettled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);
  const prepare = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await api.prepare(b.book_id);
      if (r.job_id === null) setNote("Nothing needs preparing right now.");
      else setJobId(r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return { job: job.data ?? null, reloadJob: job.reload, running, busy, error, note, prepare };
}

/** The plan, its finish date and its pace; Today and the book's page both had it, now the page. */
export function BookStanding({ bookId }: { bookId: number }) {
  const today = useAsync(() => api.today().catch(() => null), [bookId]);
  const b = today.data?.books.find((x) => x.book_id === bookId);
  // A book whose text is not prepared for reading yet has neither: the Library is where it starts.
  if (!b) return null;
  const needed = b.stock.review_needed + b.stock.study_needed + b.stock.read_needed;
  return (
    <div className="book-standing" data-testid="book-standing">
      <PlanLine book={b} />
      {(needed > 0 || b.stock.job_id !== null) && <MaterialCard key={b.book_id} book={b} onChanged={today.reload} />}
    </div>
  );
}

function PlanLine({ book: b }: { book: TodayBook }) {
  const p = b.plan;
  return (
    <div className="standing-row" data-testid="plan-card">
      <h3>
        <Term k="plan">Plan</Term>
      </h3>
      <div className="standing-body">
        <PlanForecastLine forecast={p.forecast} examDate={p.exam_date} />
        <p className="muted small" data-testid="plan-details">
          {plural(b.concepts.learned, "concept")} learned of {b.concepts.total} · {p.daily_minutes} min a day, {p.days_per_week} {p.days_per_week === 1 ? "day" : "days"} a week
          {p.exam_date ? ` · exam ${fmtDay(p.exam_date, false)}` : ""}.
        </p>
      </div>
      <Link className="btn btn-small" to={`/books/${b.book_id}/plan`}>
        {p.is_default ? "Set a plan" : "Edit plan"}
      </Link>
    </div>
  );
}

function stillNeeded(b: TodayBook): string {
  const parts: string[] = [];
  if (b.stock.study_needed > 0) parts.push(`${plural(b.stock.study_needed, "concept")} to study`);
  if (b.stock.review_needed > 0) parts.push(plural(b.stock.review_needed, "review question"));
  if (b.stock.read_needed > 0) parts.push(`the questions for your next sections (${plural(b.stock.read_needed, "concept")} to come)`);
  return parts.join(", ");
}

/** Preparing ahead: what is still needed, the job while it runs, Prepare now and the daily budget. */
function MaterialCard({ book: b, onChanged }: { book: TodayBook; onChanged: () => void }) {
  const prep = usePrepare(b, onChanged);
  const blocked = blockedOnPreparing(b);
  const n = b.stock.read_needed;
  const needed = b.stock.review_needed + b.stock.study_needed + b.stock.read_needed;
  return (
    <div className="standing-row" data-testid="material-card">
      <h3>Preparing ahead</h3>
      <div className="standing-body">
        {blocked ? (
          <p>
            {plural(n, "concept")} {n === 1 ? "is" : "are"} next, but {n === 1 ? "its" : "their"} questions are not <Term k="prepared">prepared</Term> yet: until they are, there is nothing new to read.
          </p>
        ) : needed > 0 ? (
          <p>Still needed: {stillNeeded(b)}.</p>
        ) : null}
        {prep.job && <JobCard job={prep.job} onChanged={prep.reloadJob} />}
        {prep.note && <div className="field-hint">{prep.note}</div>}
        {prep.error && <div className="field-error">{prep.error}</div>}
        <p className="muted small">
          {b.stock.auto ? "Preparing happens by itself as you read on, within a daily budget" : "Automatic preparing is switched off in the configuration"}
          {b.stock.spent_today_usd > 0 ? ` (${fmtUsd(b.stock.spent_today_usd)} used today)` : ""}. Prepare now starts straight away, ignoring the budget: it takes a few minutes and uses your Claude access.
        </p>
      </div>
      {!prep.running && needed > 0 && (
        <button className={`btn btn-small${blocked ? " btn-primary" : ""}`} disabled={prep.busy} onClick={() => void prep.prepare()} data-testid="prepare-now">
          Prepare now
        </button>
      )}
    </div>
  );
}
