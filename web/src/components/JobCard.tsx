import { useState } from "react";
import { api, BuildStatus, ChapterSummary, Job } from "../api";
import { errText, fmtDate, fmtUntil, fmtUsd, plural } from "../lib/format";
import { useNow } from "../lib/hooks";
import { useContextMenu } from "./ContextMenu";
import { Badge, Meter } from "./controls";
import "../styles/library.css";

export const isActive = (j: Job) => j.status === "queued" || j.status === "running" || j.status === "paused";

const KIND_LABEL: Record<Job["kind"], string> = {
  chapter: "Preparing a chapter",
  graph: "Mapping the concepts",
  diagnostic_bank: "Writing the placement quiz",
  structure: "Finding the chapters",
  prepare: "Preparing material",
  more: "Writing more practice",
  apprentice: "Writing an apprentice exchange",
  mission: "Writing a mission",
  cards_draft: "Writing cards with Claude",
  cards_import: "Bringing cards over from Anki",
  experiment: "Preparing the experiment's chapters",
  render: "Rendering on Colab",
  mark_read: "Marking chapters read",
};

/** "chapter 3, Truth Tables", or the title alone for a chapter without a number. */
export const chapterName = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `chapter ${c.number}, ${c.title}` : c.title);

/** The job's name; a chapter job names its chapter when `chapters` (the book's) are given. */
function jobLabel(job: Job, chapters?: ChapterSummary[]): string {
  if (job.kind === "chapter") {
    const named = (chapters ?? []).filter((c) => job.chapter_ids.includes(c.id));
    if (job.chapter_ids.length === 1 && named.length === 1) return `Preparing ${chapterName(named[0])}`;
    if (job.chapter_ids.length > 1) return `Preparing ${plural(job.chapter_ids.length, "chapter")}`;
  }
  // Chapters marked read before they had sections: their text is prepared, then marked.
  if (job.kind === "mark_read") {
    const named = (chapters ?? []).filter((c) => job.chapter_ids.includes(c.id));
    if (job.chapter_ids.length === 1 && named.length === 1) return `Marking ${named[0].number !== null ? `chapter ${named[0].number}` : `“${named[0].title}”`} read`;
    if (job.chapter_ids.length > 1) return `Marking ${plural(job.chapter_ids.length, "chapter")} read`;
  }
  return KIND_LABEL[job.kind] ?? job.kind;
}

/** The server's stage names, in plain words. The part after a colon names a chapter. */
const STAGE_WORDS: [RegExp, string][] = [
  [/^transcrib/, "Reading the pages"],
  [/^extracting (concepts|knowledge components)/, "Finding the concepts"],
  [/^building study material/, "Writing and checking the study questions"],
  [/^study material/, "Writing and checking study material"],
  [/^sealed test/, "Writing the unseen tests"],
  [/^writing placement/, "Writing the placement questions"],
  [/^linking chapters/, "Linking the chapters"],
  [/^finding chapters/, "Finding the chapters"],
  [/^narrating/, "Writing what each section says aloud"],
  [/^fresh review material/, "Writing fresh review questions"],
  [/^laying out the reading/, "Writing the questions between the paragraphs"],
  [/^practice for the next concepts/, "Writing and checking practice problems"],
  [/^review problems for the next concepts/, "Writing and checking review problems"],
  [/^exercises as practice/, "Turning the chapter's exercises into practice"],
  [/^apprentice episode/, "Writing and checking the apprentice's worked solution"],
  [/^transfer mission/, "Writing and checking the mission"],
  [/^writing cards/, "Writing the cards"],
  [/^checking calculation/, "Checking the calculation and choice cards"],
  [/^bringing cards over/, "Bringing the cards over"],
  [/^marking read/, "Preparing the text, then marking it read"],
];

/** The current stage in plain words, or null when there is nothing useful to say. */
export function stageText(job: Job): string | null {
  const stage = (job.progress.stage || "").trim();
  if (!stage || stage === "queued" || stage === "done") return null;
  const hit = STAGE_WORDS.find(([re]) => re.test(stage.toLowerCase()));
  if (!hit) return null;
  const at = stage.indexOf(":");
  // With one chapter the headline already names it.
  const where = at > 0 && job.chapter_ids.length !== 1 ? `: ${stage.slice(at + 1).trim()}` : "";
  return hit[1] + where;
}

export function BuildBadge({ status }: { status: BuildStatus }) {
  if (status === "none") return <span className="muted">–</span>;
  const tone = status === "ready" ? "ok" : status === "building" ? "info" : "bad";
  const name = status === "ready" ? "ready" : status === "building" ? "being prepared" : "failed";
  return <Badge tone={tone}>{name}</Badge>;
}

/**
 * A background job: its name, state, stage and progress. Its menu (right-click, or a long press)
 * has Stop, Resume and the log; Resume is also a button where it is what the job waits for (a
 * failure, or a pause with no time to resume at).
 */
export function JobCard({ job, bookTitle, chapters, onChanged }: { job: Job; bookTitle?: string; chapters?: ChapterSummary[]; onChanged?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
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
  const { done, total } = job.progress;
  const until = fmtUntil(job.resume_at, now);
  // The state in a few words; a running job's stage and meter say the rest.
  const state =
    job.status === "queued"
      ? "Waiting to start"
      : job.status === "paused"
        ? job.resume_at
          ? `Paused for the usage limit · resumes ${fmtDate(job.resume_at)}${until ? ` (${until})` : ""}`
          : "Paused"
        : job.status === "error"
          ? (job.error ?? "Stopped by an error")
          : job.status === "cancelled"
            ? "Cancelled"
            : job.status === "done"
              ? "Finished"
              : null;
  const label = jobLabel(job, chapters);
  // The stage, unless it only repeats the job's name ("Finding the chapters").
  const stageNow = job.status === "running" ? stageText(job) : null;
  const stage = stageNow && stageNow.toLowerCase() !== label.toLowerCase() ? stageNow : null;
  const resumable = job.status === "paused" || job.status === "error" || job.status === "cancelled";
  // Up to 30 raw log lines: long, and only for working out what went wrong, so shown on request.
  const hasLog = job.log_tail.length > 0;
  const menu = useContextMenu(
    () => [
      isActive(job) && { label: "Stop", disabled: busy, onSelect: () => void act(() => api.cancelJob(job.id)), testid: "job-stop" },
      resumable && { label: "Resume", disabled: busy, onSelect: () => void act(() => api.resumeJob(job.id)), testid: "job-resume" },
      hasLog && "-",
      hasLog && { label: showLog ? "Hide the log" : "Show the log", onSelect: () => setShowLog((x) => !x), testid: "job-log-toggle" },
    ],
    { title: label },
  );
  return (
    <div className="job" data-job-status={job.status} {...menu}>
      <div className="job-head">
        <div className="job-title">
          <b>{label}</b>
          {bookTitle && <span className="muted"> · {bookTitle}</span>}
        </div>
        {(job.status === "error" || (job.status === "paused" && !job.resume_at)) && (
          <div className="row job-actions">
            <button className="btn btn-small" disabled={busy} onClick={() => act(() => api.resumeJob(job.id))} data-testid="job-resume-button">
              Resume
            </button>
          </div>
        )}
      </div>
      {state && <div className={job.status === "error" ? "job-say is-bad" : "job-say"}>{state}</div>}
      {stage && (
        <div className="job-stage small" data-testid="job-stage">
          Now: {stage}
        </div>
      )}
      {isActive(job) && (
        <div className="job-progress">
          <Meter value={done} max={Math.max(total, 1)} tone="info" />
          {total > 0 && (
            <span className="muted small">
              {done} of {total}
            </span>
          )}
        </div>
      )}
      {error && <div className="field-error">{error}</div>}
      {job.error && job.status !== "error" && <div className="field-error">{job.error}</div>}
      <div className="job-meta">
        <span>updated {fmtDate(job.updated_at)}</span>
        <span>{fmtUsd(job.cost_usd)} at list price</span>
      </div>
      {hasLog && showLog && (
        <pre className="job-log" data-testid="job-log">
          {job.log_tail.join("\n")}
        </pre>
      )}
    </div>
  );
}
