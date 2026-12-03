// Pieces shared by Practice, the apprentice and the mission: why a question is here, the line
// above a card, and the colour family of each kind of activity.
import { ReactNode } from "react";
import { PracticeReason } from "../api";
import { Hint } from "../components/help";
import { errText } from "../lib/format";

/** The colour family of each kind of activity (the --part-* tokens in styles.css). */
export type Part = "review" | "concept" | "mistake" | "apply" | "aloud" | "plain";

const PART_PATH: Record<Part, string> = {
  review: "M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5",
  concept: "M12 3v3M12 18v3M3 12h3M18 12h3M12 8l1.4 2.6L16 12l-2.6 1.4L12 16l-1.4-2.6L8 12l2.6-1.4z",
  mistake: "M6 6l12 12M18 6L6 18",
  apply: "M4 20l5-1 10-10-4-4L5 15z",
  aloud: "M12 4v9M8.5 8v5a3.5 3.5 0 0 0 7 0V8a3.5 3.5 0 0 0-7 0zM5.5 12.5a6.5 6.5 0 0 0 13 0M12 19v2",
  plain: "M5 12.5l4.5 4.5L19 7.5",
};

/** The small picture that goes with a part's colour, so colour is never the only cue. */
export function PartIcon({ part }: { part: Part }) {
  return (
    <svg className="part-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PART_PATH[part]} />
    </svg>
  );
}

const REASON: Record<PracticeReason, { label: string; tone: "" | "warn" | "info" | "accent"; why: string }> = {
  due: { label: "due", tone: "", why: "Your recall chance on this concept has dropped to the point where a review does the most good." },
  shaky: { label: "shaky", tone: "warn", why: "You missed this recently, so it comes back sooner." },
  overconfident: { label: "overconfident", tone: "warn", why: "You have been more sure of this concept than your results support, so it comes up sooner." },
  borderline: { label: "confirm", tone: "info", why: "The placement quiz could not tell whether you know this one. Two questions settle it." },
  new: { label: "new", tone: "accent", why: "Practice on a concept you have just read about, so it holds until its first review." },
  extra: { label: "extra", tone: "", why: "Nothing else is waiting here, so this is more practice on what you chose." },
};

/** Why a question is in Practice: a tag, and a "?" that explains it. */
export function ReasonTag({ reason }: { reason: PracticeReason }) {
  const r = REASON[reason] ?? { label: reason, tone: "", why: "" };
  return (
    <span className="reason">
      <span className={`tag${r.tone ? ` tag-${r.tone}` : ""}`} data-testid="reason-tag">
        {r.label}
      </span>
      {r.why && <Hint text={r.why} label={`Why "${r.label}"?`} />}
    </span>
  );
}

/** A question shown again because no unseen version was left. */
export function RepeatTag() {
  return (
    <span className="reason">
      <span className="tag">seen before</span>
      <Hint text="No new version of this question was left, so this is one you have seen." label="Why seen before?" />
    </span>
  );
}

/** The line above a card: a detail (turns left, the mission's theme) and the card's own tools. */
export function BlockHead({ detail, right }: { detail?: ReactNode; right?: ReactNode }) {
  if (!detail && !right) return null;
  return (
    <div className="block-head">
      <div className="muted block-detail">{detail}</div>
      {right && <div className="row">{right}</div>}
    </div>
  );
}

/** Shown when the material cannot be loaded: retry, or leave it. */
export function BlockError({ error, onRetry, onSkip, busy, what }: { error: unknown; onRetry: () => void; onSkip: () => void; busy: boolean; what: string }) {
  return (
    <div className="card">
      <h2>Could not load {what}</h2>
      <p className="muted">{errText(error)}</p>
      <div className="actions">
        <button className="btn" onClick={onRetry}>
          Retry
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={onSkip}>
          Leave it
        </button>
      </div>
    </div>
  );
}
