import { useState } from "react";
import { api, BuildStatus, Job, JobStatus } from "../api";
import { errText, fmtDate, fmtUntil, fmtUsd, plural } from "../lib/format";
import { useNow } from "../lib/hooks";
import { Badge, Meter } from "./controls";
import { MoreDetails } from "./help";
import "../styles/library.css";

export const isActive = (j: Job) => j.status === "queued" || j.status === "running" || j.status === "paused";

const TONE: Record<JobStatus, "neutral" | "ok" | "warn" | "bad" | "info"> = {
  queued: "neutral",
  running: "info",
  paused: "warn",
  done: "ok",
  error: "bad",
  cancelled: "neutral",
};

const KIND_LABEL: Record<Job["kind"], string> = {
  chapter: "Preparing a chapter",
  graph: "Concept map",
  diagnostic_bank: "Placement quiz",
  structure: "Finding the chapters",
  prepare: "Preparing material",
  profile: "Profile from chat export",
  cumulative_exam: "Cumulative exam",
  capstone: "Chapter project",
};

/** What the job is doing, in a sentence. */
function doing(job: Job): string {
  switch (job.kind) {
    case "chapter":
      return job.chapter_ids.length > 1 ? `Writing and checking the questions for ${plural(job.chapter_ids.length, "chapter")}` : "Writing and checking the chapter’s questions";
    case "graph":
      return "Reading the book and mapping its concepts";
    case "diagnostic_bank":
      return "Writing and checking the placement quiz";
    case "structure":
      return "Working out where each chapter starts and ends";
    case "prepare":
      return "Writing and checking the next concepts for study";
    case "profile":
      return "Reading your chat export for your interests and background";
    case "cumulative_exam":
      return "Writing an exam over everything you have studied";
    case "capstone":
      return "Writing a project for this chapter";
    default:
      return "Working";
  }
}

export function BuildBadge({ status }: { status: BuildStatus }) {
  if (status === "none") return <span className="muted">–</span>;
  const tone = status === "ready" ? "ok" : status === "building" ? "info" : "bad";
  const name = status === "ready" ? "ready" : status === "building" ? "being prepared" : "failed";
  return <Badge tone={tone}>{name}</Badge>;
}

export function JobCard({ job, bookTitle, onChanged }: { job: Job; bookTitle?: string; onChanged?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(job.status === "paused" && !!job.resume_at, 30_000);
  const act = async (fn: () => Promise<Job>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const { stage, done, total, detail } = job.progress;
  const until = fmtUntil(job.resume_at, now);
  const sentence =
    job.status === "running"
      ? `${doing(job)}. It carries on if you leave this page.`
      : job.status === "queued"
        ? `${doing(job)}. Waiting to start.`
        : job.status === "paused"
          ? job.resume_at
            ? `Paused for the usage limit. It resumes ${fmtDate(job.resume_at)}${until ? ` (${until})` : ""}, and nothing done so far is lost.`
            : "Paused. Resuming picks up where it stopped."
          : job.status === "error"
            ? "Stopped by an error. Resuming tries again from where it stopped; finished work is kept."
            : job.status === "cancelled"
              ? "Cancelled. Resuming picks up where it stopped."
              : "Finished.";
  return (
    <div className="job" data-job-status={job.status}>
      <div className="job-head">
        <div className="row">
          <b>{KIND_LABEL[job.kind] ?? job.kind}</b>
          {bookTitle && <span className="muted">· {bookTitle}</span>}
        </div>
        <div className="row">
          {isActive(job) && (
            <button className="btn btn-small" disabled={busy} onClick={() => act(() => api.cancelJob(job.id))}>
              Cancel
            </button>
          )}
          {(job.status === "paused" || job.status === "error" || job.status === "cancelled") && (
            <button className="btn btn-small" disabled={busy} onClick={() => act(() => api.resumeJob(job.id))}>
              Resume
            </button>
          )}
        </div>
      </div>
      <div className={job.status === "error" ? "job-say is-bad" : "job-say"}>{sentence}</div>
      {isActive(job) && (
        <div className="job-progress">
          <Meter value={done} max={Math.max(total, 1)} tone="info" />
          {total > 0 && (
            <span className="muted small">
              {done} of {total} done
            </span>
          )}
        </div>
      )}
      {error && <div className="field-error">{error}</div>}
      <MoreDetails label="Details">
        <div className="job-meta">
          <Badge tone={TONE[job.status]}>{job.status}</Badge>
          <span>
            {stage}
            {total > 0 ? ` · ${done}/${total}` : ""}
          </span>
          {detail && <span>{detail}</span>}
          <span>{fmtUsd(job.cost_usd)} list-price model usage</span>
          <span>updated {fmtDate(job.updated_at)}</span>
        </div>
        {job.error && <div className="field-error">{job.error}</div>}
        {job.log_tail.length > 0 && <pre className="job-log">{job.log_tail.join("\n")}</pre>}
      </MoreDetails>
    </div>
  );
}
