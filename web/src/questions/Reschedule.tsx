// Set due date and Forget, for one card (the editor) or a selection (the browser's bulk actions),
// worded as Study Reader words them. Both are logged on the server, so a card's replay keeps them.
import { useState } from "react";
import { ErrorNote, Modal } from "../components/controls";
import { plural } from "../lib/format";

/** "3" or "3-7" (or "3 to 7"): days from today; null if it can't be read. */
export function parseDays(text: string): [number, number] | null {
  const m = /^\s*(\d{1,5})\s*(?:(?:-|–|to)\s*(\d{1,5}))?\s*$/.exec(text);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] !== undefined ? Number(m[2]) : a;
  return a <= b ? [a, b] : null;
}

export function SetDueDialog({ count, onSet, onClose }: { count: number; onSet: (from: number, to: number) => Promise<unknown>; onClose: () => void }) {
  const [text, setText] = useState("0");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const days = parseDays(text);
  return (
    <Modal title={count === 1 ? "Set the due date" : `Set the due date of ${plural(count, "card")}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!days) return;
          setBusy(true);
          setError(null);
          try {
            await onSet(days[0], days[1]);
            onClose();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
        data-testid="set-due-dialog"
      >
        <label className="field">
          <span>Due in how many days? 0 is today, 1 tomorrow, and 3-7 spreads them over 3 to 7 days.</span>
          <input className={`input${days ? "" : " is-bad"}`} value={text} onChange={(e) => setText(e.target.value)} inputMode="numeric" autoFocus data-testid="set-due-days" />
        </label>
        <p className="muted small">New cards stay in the new queue. A card keeps what it has learned; only its next date moves.</p>
        {error !== null && <ErrorNote error={error} />}
        <div className="actions">
          <button className="btn btn-primary" type="submit" disabled={!days || busy} data-testid="set-due-ok">
            Set due date
          </button>
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ForgetDialog({ count, onForget, onClose }: { count: number; onForget: () => Promise<unknown>; onClose: () => void }) {
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Forget" onClose={onClose}>
      <p>{count === 1 ? "Make this card new again?" : `Make ${plural(count, "card")} new again?`} Their past attempts are kept.</p>
      {error !== null && <ErrorNote error={error} />}
      <div className="actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onForget();
              onClose();
            } catch (e) {
              setError(e);
            } finally {
              setBusy(false);
            }
          }}
          data-testid="forget-ok"
        >
          Make new again
        </button>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}
