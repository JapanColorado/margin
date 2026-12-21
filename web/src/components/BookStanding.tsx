// A Study book's plan and its material, two sections of the book's own page (pages/Book.tsx): the
// plan's finish date and pace with Edit plan, and preparing ahead (what is still needed, the job
// while it runs, Prepare now, the daily budget). Material is written just ahead of the reading
// (learner/ahead.py): the next sections' questions and their concepts' practice. A Read-only book
// has neither. `usePrepare` is what Today's line for a book shares with the section here. The
// figures are the book's entry in GET /api/today.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, TodayBook } from "../api";
import { errText, fmtDay, fmtUsd, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { isActive, JobCard } from "./JobCard";
import { PlanForecastLine } from "./summary";
import "../styles/today.css";

/** Nothing new can be read until the next chapter's text is prepared. */
export const blockedOnPreparing = (b: TodayBook) => b.mode === "study" && b.read === null && b.stock.text_needed + b.stock.units_needed > 0;

/** Everything still to be written for a Study book. */
export const stillToWrite = (b: TodayBook) => b.stock.review_needed + b.stock.units_needed + b.stock.pools_needed + b.stock.text_needed;

/**
 * The book's prepare job: watched while it runs (`watch` false leaves it alone), with `onSettled`
 * once it stops, since more is ready then; `prepare` is Prepare now. `running` is true from the
 * moment a job is known until it has stopped. Offline (a page as last seen) nothing is watched,
 * and `busy` stays true, so Prepare now is off.
 */
export function usePrepare(b: TodayBook, onSettled: () => void, watchIt = true) {
  const offline = useOfflineMode();
  const watch = watchIt && !offline;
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
      const r = await api.prepare(b.book_id, b.read?.unit_id);
      if (r.job_id === null) setNote("Nothing needs preparing right now.");
      else setJobId(r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return { job: job.data ?? null, reloadJob: job.reload, running, busy: busy || offline, offline, error, note, prepare };
}

/** The plan: its finish date and pace, with Edit plan (Set a plan while it is the default). */
export function PlanLine({ book: b }: { book: TodayBook }) {
  const p = b.plan;
  // The forecast names the exam when it can say whether the plan is in time for it.
  const examSaid = p.forecast.n_remaining > 0 && p.forecast.date !== null && p.forecast.on_track !== null;
  return (
    <div className="standing-row" data-testid="plan-card">
      <div className="standing-body">
        <PlanForecastLine forecast={p.forecast} examDate={p.exam_date} />
        <p className="muted small" data-testid="plan-details">
          {b.chapters.read} of {plural(b.chapters.total, "chapter")} read · {p.daily_minutes} min a day, {p.days_per_week} {p.days_per_week === 1 ? "day" : "days"} a week
          {p.exam_date && !examSaid ? ` · exam ${fmtDay(p.exam_date, false)}` : ""}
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
  if (b.stock.text_needed > 0) parts.push(b.stock.text_needed === 1 ? "the next chapter's text" : `the text of ${b.stock.text_needed} chapters`);
  if (b.stock.units_needed > 0) parts.push(`questions for ${plural(b.stock.units_needed, "section")}`);
  if (b.stock.pools_needed > 0) parts.push(`practice on ${plural(b.stock.pools_needed, "concept")}`);
  if (b.stock.review_needed > 0) parts.push(`reviews for ${plural(b.stock.review_needed, "concept")}`);
  return parts.join(" · ");
}

/** Preparing ahead: what is still needed, the job while it runs, Prepare now and the daily budget. */
export function MaterialCard({ book: b, onChanged }: { book: TodayBook; onChanged: () => void }) {
  const prep = usePrepare(b, onChanged);
  const blocked = blockedOnPreparing(b);
  const needed = stillToWrite(b);
  const offer = !prep.running && needed > 0;
  // A few facts in fragments: the switch when off, what was spent, and the button's cost.
  const facts = [
    !b.stock.auto ? "Automatic preparing is off" : null,
    b.stock.spent_today_usd > 0 ? `${fmtUsd(b.stock.spent_today_usd)} used today` : null,
    offer && b.stock.auto ? "Prepare now ignores the daily budget" : null,
  ].filter((x): x is string => x !== null);
  return (
    <div className="standing-row" data-testid="material-card">
      <div className="standing-body">
        {blocked ? (
          <p>Nothing new to read until the next chapter is prepared.</p>
        ) : needed > 0 ? (
          <p>Still to write: {stillNeeded(b)}</p>
        ) : (
          <p>Your next sections are ready.</p>
        )}
        {prep.job && <JobCard job={prep.job} onChanged={prep.reloadJob} />}
        {prep.note && <div className="field-hint">{prep.note}</div>}
        {prep.error && <div className="field-error">{prep.error}</div>}
        {facts.length > 0 && <p className="muted small">{facts.join(" · ")}</p>}
      </div>
      {offer && (
        <button className={`btn btn-small${blocked ? " btn-primary" : ""}`} disabled={prep.busy} onClick={() => void prep.prepare()} data-testid="prepare-now">
          Prepare now
        </button>
      )}
    </div>
  );
}
