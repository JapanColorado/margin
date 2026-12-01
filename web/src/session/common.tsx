// Pieces every block of a daily session shares.
import { ReactNode, useCallback, useState } from "react";
import { useNow } from "../lib/hooks";
import { api, Block, BlockReason, BlockType, DailySession } from "../api";
import { Hint } from "../components/help";
import { errText, fmtClock } from "../lib/format";
import { GLOSSARY, TermKey } from "../lib/glossary";

export interface BlockProps {
  session: DailySession;
  block: Block;
  index: number;
  /** Hand the session the server returned back to the page; it moves on from there. */
  onSession: (s: DailySession) => void;
}

/** Short names for the progress strip. Block titles are not used there: they name the concept. */
export const BLOCK_LABEL: Record<BlockType, string> = {
  forecast: "Forecast",
  recall: "Review",
  read: "Read",
  apprentice: "Mistake",
  self_explain: "Explain",
  practice: "Practice",
  mission: "Apply",
  oral: "Aloud",
  close: "Wrap up",
};

export const BLOCK_NAME: Record<BlockType, string> = {
  forecast: "Score forecast",
  recall: "Review",
  read: "Read the book",
  apprentice: "Spot the mistake",
  self_explain: "Explain it yourself",
  practice: "Practice",
  mission: "Apply it",
  oral: "Explain aloud",
  close: "Wrap up",
};

/** The colour family of each kind of block (the --part-* tokens in styles.css). */
export type Part = "review" | "concept" | "mistake" | "apply" | "aloud" | "plain";
export const BLOCK_PART: Record<BlockType, Part> = {
  forecast: "plain",
  recall: "review",
  read: "concept",
  apprentice: "mistake",
  self_explain: "concept",
  practice: "apply",
  mission: "apply",
  oral: "aloud",
  close: "plain",
};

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

/**
 * Why each kind of block is in a session, one sentence, behind the "?" beside its name in the
 * session bar. Most are glossary words; practice has no entry of its own.
 */
const BLOCK_WHY: Record<BlockType, TermKey | string | null> = {
  forecast: "score_forecast",
  recall: "review",
  read: "read_book",
  apprentice: "spot_mistake",
  self_explain: "explain",
  practice: "Fresh questions on what you learned today, so it holds until its first review.",
  mission: "apply",
  oral: "explain_aloud",
  close: null,
};

/** The "?" that says why the learner is doing this part of the session. */
export function BlockWhy({ type }: { type: BlockType }) {
  const why = BLOCK_WHY[type];
  if (!why) return null;
  const label = `Why ${BLOCK_NAME[type].toLowerCase()}?`;
  return why in GLOSSARY ? <Hint k={why as TermKey} label={label} /> : <Hint text={why} label={label} />;
}

const REASON: Record<BlockReason, { label: string; tone: "" | "warn" | "info" | "accent"; why: string }> = {
  due: { label: "due", tone: "", why: "Your recall chance on this concept has dropped to the point where a review does the most good." },
  shaky: { label: "shaky", tone: "warn", why: "You missed this recently, so it comes back sooner." },
  overconfident: { label: "overconfident", tone: "warn", why: "You have been more sure of this concept than your results support, so it comes up sooner." },
  prove: { label: "confirm", tone: "info", why: "The placement quiz could not tell whether you know this one. Two questions settle it." },
  new: { label: "new", tone: "accent", why: "Practice on a concept you learned today." },
  contrast: { label: "contrast", tone: "info", why: "Easily confused with what you just learned, so it is set beside it." },
  "not due": { label: "extra", tone: "", why: "Not due yet: there was time left in the session." },
};

/** Why a question is in the session: a tag, and a "?" that explains it. */
export function ReasonTag({ reason }: { reason: BlockReason }) {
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

/**
 * The line above a block's card. The session bar already names the block, so this carries only
 * what is specific to it: a detail (turns left, the mission's theme) and the block's own tools.
 */
export function BlockHead({ detail, right }: { detail?: ReactNode; right?: ReactNode }) {
  if (!detail && !right) return null;
  return (
    <div className="block-head">
      <div className="muted block-detail">{detail}</div>
      {right && <div className="row">{right}</div>}
    </div>
  );
}

/** A running clock of active time, with a "?" that says what it counts (the session bar). */
export function ElapsedClock({ read, explain }: { read: () => number; explain: string }) {
  useNow(true);
  return (
    <span className="elapsed">
      <span className="countdown small" aria-label="Active time">
        {fmtClock(read())}
      </span>
      <Hint text={explain} label="What does this clock count?" />
    </span>
  );
}

/** Marks a block (or one of its items) done and passes the updated session up. */
export function useBlockDone({ session, index, onSession }: Pick<BlockProps, "session" | "index" | "onSession">) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = useCallback(
    async (seconds: number, itemId?: number) => {
      setBusy(true);
      setError(null);
      try {
        const body = { seconds: Math.max(0, Math.round(seconds)), ...(itemId !== undefined ? { item_id: itemId } : {}) };
        onSession(await api.blockDone(session.id, index, body));
      } catch (e) {
        setError(errText(e));
        setBusy(false);
        throw e;
      }
    },
    [session.id, index, onSession],
  );
  return { done, busy, error };
}

/** Shown when a block's material cannot be loaded: retry, or leave the block out. */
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
          Skip this part
        </button>
      </div>
    </div>
  );
}
