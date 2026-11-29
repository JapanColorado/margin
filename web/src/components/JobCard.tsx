import { useState } from "react";
import { api, BuildStatus, Job, JobStatus } from "../api";
import { errText, fmtDate, fmtUntil, fmtUsd } from "../lib/format";
import { useNow } from "../lib/hooks";
import { Badge, Meter } from "./controls";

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
  chapter: "Chapter build",
  graph: "Knowledge graph",
  diagnostic_bank: "Diagnostic bank",
  structure: "Chapter detection",
  prepare: "Preparing material",
  profile: "Profile from chat export",
  cumulative_exam: "Cumulative exam",
  capstone: "Capstone",
};

export function BuildBadge({ status }: { status: BuildStatus }) {
  if (status === "none") return <span className="muted">–</span>;
  const tone = status === "ready" ? "ok" : status === "building" ? "info" : "bad";
  return <Badge tone={tone}>{status}</Badge>;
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
  return (
    <div className="job" data-job-status={job.status}>
      <div className="job-head">
        <div className="row">
          <b>{KIND_LABEL[job.kind] ?? job.kind}</b>
          {bookTitle && <span className="muted">· {bookTitle}</span>}
          <Badge tone={TONE[job.status]}>{job.status}</Badge>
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
      {isActive(job) && <Meter value={done} max={Math.max(total, 1)} tone="info" />}
      <div className="job-meta">
        <span>
          {stage}
          {total > 0 ? ` · ${done}/${total}` : ""}
        </span>
        {detail && <span>{detail}</span>}
        <span title="List-price equivalent of the model usage so far">{fmtUsd(job.cost_usd)}</span>
        <span>updated {fmtDate(job.updated_at)}</span>
      </div>
      {job.status === "paused" && (
        <div className="field-hint">
          Paused{job.resume_at ? ` for the usage limit — resumes ${fmtDate(job.resume_at)}${until ? ` (${until})` : ""}` : ""}. Finished work is kept;
          resuming picks up where it stopped.
        </div>
      )}
      {job.error && <div className="field-error">{job.error}</div>}
      {error && <div className="field-error">{error}</div>}
      {job.log_tail.length > 0 && (
        <details>
          <summary>Log</summary>
          <pre className="job-log">{job.log_tail.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}
