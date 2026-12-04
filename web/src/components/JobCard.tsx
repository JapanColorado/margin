import { useState } from "react";
import { api, BuildStatus, ChapterSummary, Job } from "../api";
import { errText, fmtDate, fmtUntil, fmtUsd, plural } from "../lib/format";
import { useNow } from "../lib/hooks";
import { Badge, Meter } from "./controls";
import { MoreDetails } from "./help";
import "../styles/library.css";

export const isActive = (j: Job) => j.status === "queued" || j.status === "running" || j.status === "paused";

const KIND_LABEL: Record<Job["kind"], string> = {
  chapter: "Preparing a chapter",
  graph: "Concept map",
  diagnostic_bank: "Placement quiz",
  structure: "Finding the chapters",
  prepare: "Preparing material",
  more: "More practice",
  apprentice: "Writing an apprentice exchange",
  mission: "Writing a mission",
  cards_draft: "Writing cards with Claude",
  cards_import: "Bringing cards over from Anki",
  experiment: "Preparing the experiment's chapters",
  render: "Reading aloud on Colab",
  mark_read: "Marking chapters read",
};

/** "chapter 3, Truth Tables", or the title alone for a chapter without a number. */
export const chapterName = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `chapter ${c.number}, ${c.title}` : c.title);

/** What the job is doing, in a sentence. `chapters` (the book's) lets it name the chapter. */
function doing(job: Job, chapters?: ChapterSummary[]): string {
  switch (job.kind) {
    case "chapter": {
      const named = (chapters ?? []).filter((c) => job.chapter_ids.includes(c.id));
      if (job.chapter_ids.length === 1 && named.length === 1) return `Preparing ${chapterName(named[0])}`;
      return job.chapter_ids.length > 1 ? `Preparing ${plural(job.chapter_ids.length, "chapter")}` : "Preparing a chapter";
    }
    case "graph":
      return "Reading the book and mapping its concepts";
    case "diagnostic_bank":
      return "Writing and checking the placement quiz";
    case "structure":
      return "Working out where each chapter starts and ends";
    case "prepare":
      return "Writing and checking what your next sections need";
    case "more":
      return "Writing and checking more practice problems";
    case "apprentice":
      return "Writing and checking a worked solution for the apprentice";
    case "mission":
      return "Writing and checking a mission";
    case "cards_draft":
      return "Writing a draft of cards, and checking the calculation and choice cards";
    case "cards_import":
      return "Bringing decks, cards and their history over from Anki";
    case "render":
      return "Writing what each section says aloud, before Colab reads it";
    case "mark_read": {
      const named = (chapters ?? []).filter((c) => job.chapter_ids.includes(c.id));
      const what = job.chapter_ids.length === 1 && named.length === 1 ? chapterName(named[0]) : plural(job.chapter_ids.length, "chapter");
      return `Preparing the text of ${what}, then marking it read`;
    }
    default:
      return "Working";
  }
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
  [/^marking read/, "Preparing the text and marking it read"],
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

export function JobCard({ job, bookTitle, chapters, onChanged }: { job: Job; bookTitle?: string; chapters?: ChapterSummary[]; onChanged?: () => void }) {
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
  const { done, total } = job.progress;
  const named = (chapters ?? []).filter((c) => job.chapter_ids.includes(c.id));
  const until = fmtUntil(job.resume_at, now);
  const sentence =
    job.status === "running"
      ? `${doing(job, chapters)}. It carries on if you leave this page.`
      : job.status === "queued"
        ? `${doing(job, chapters)}. Waiting to start.`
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
          {job.kind === "chapter" && !isActive(job) && named.length > 0 && <span className="muted">· {named.map(chapterName).join("; ")}</span>}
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
      {job.status === "running" && stageText(job) && (
        <div className="job-stage small" data-testid="job-stage">
          Now: {stageText(job)}
        </div>
      )}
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
      {job.error && <div className="field-error">{job.error}</div>}
      <div className="job-meta">
        <span>updated {fmtDate(job.updated_at)}</span>
        <span>{fmtUsd(job.cost_usd)} list-price model usage</span>
      </div>
      {/* Up to 30 raw log lines: long, and only for working out what went wrong, so folded. */}
      {job.log_tail.length > 0 && (
        <MoreDetails label="Log">
          <pre className="job-log">{job.log_tail.join("\n")}</pre>
        </MoreDetails>
      )}
    </div>
  );
}
