// Pieces every block of a daily session shares.
import { ReactNode, useCallback, useState } from "react";
import { api, Block, BlockReason, BlockType, DailySession } from "../api";
import { errText } from "../lib/format";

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
  recall: "Recall",
  concept: "Concept",
  apprentice: "Apprentice",
  self_explain: "Explain",
  practice: "Practice",
  mission: "Mission",
  oral: "Oral",
  close: "Close",
};

export const BLOCK_NAME: Record<BlockType, string> = {
  forecast: "Forecast",
  recall: "Warm recall",
  concept: "New concept",
  apprentice: "Flawed Apprentice",
  self_explain: "Explain it yourself",
  practice: "Practice",
  mission: "Transfer mission",
  oral: "Explain aloud",
  close: "Close",
};

const REASON: Record<BlockReason, { label: string; tone: "" | "warn" | "info" | "accent"; title: string }> = {
  due: { label: "due", tone: "", title: "Its predicted recall has fallen to the review threshold." },
  shaky: { label: "shaky", tone: "warn", title: "You have missed this recently." },
  overconfident: { label: "overconfident", tone: "warn", title: "Your confidence on this concept has run ahead of your results, so it comes up sooner." },
  prove: { label: "prove it", tone: "info", title: "The diagnostic left this one borderline: two problems settle it." },
  new: { label: "new", tone: "accent", title: "Practice on a concept you learned today." },
  contrast: { label: "contrast", tone: "info", title: "Easily confused with what you just learned, so it is set beside it." },
  "not due": { label: "extra", tone: "", title: "Not due yet: there was time left in the session." },
};

/** Why an item is in the session. */
export function ReasonTag({ reason }: { reason: BlockReason }) {
  const r = REASON[reason] ?? { label: reason, tone: "", title: "" };
  return (
    <span className={`tag${r.tone ? ` tag-${r.tone}` : ""}`} title={r.title} data-testid="reason-tag">
      {r.label}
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
