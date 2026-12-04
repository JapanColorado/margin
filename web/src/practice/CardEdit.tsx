// A card's actions in Practice: Suspend, Flag, Edit (the Questions page's full editor, in a
// dialog) and Report error (the card leaves practice until it is marked fixed in Questions). All
// through the cards API.
import { useEffect, useRef, useState } from "react";
import { api, CardPatch, CardReportReason, PracticeCard } from "../api";
import { ErrorNote, Modal } from "../components/controls";
import { errText } from "../lib/format";
import { CardEditorDialog } from "../questions/CardEditor";
import { FLAG_COLORS, FLAG_NAMES } from "./CardAnswer";

const REASONS: [CardReportReason, string][] = [
  ["wrong_answer", "The answer is wrong"],
  ["unclear", "The question is unclear"],
  ["typo", "A typo or formatting"],
  ["other", "Something else"],
];

function ReportCard({ cardId, onReported }: { cardId: number; onReported: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<CardReportReason>("wrong_answer");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    setOpen(false);
    setNote("");
  }, [cardId]);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.reportCard(cardId, { reason, note: note.trim() || undefined });
      setOpen(false);
      onReported();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-ghost btn-small" onClick={() => setOpen(true)} data-testid="card-report">
        Report error
      </button>
      {open && (
        <Modal title="Report an error in this card" onClose={() => setOpen(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
            data-testid="card-report-dialog"
          >
            <p className="muted">The card leaves practice and is listed under Reported in Questions, where you can fix it and bring it back.</p>
            <label className="field">
              <span>What is wrong?</span>
              <select className="input" value={reason} onChange={(e) => setReason(e.target.value as CardReportReason)} data-testid="card-report-reason">
                {REASONS.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>A note for when you fix it (optional)</span>
              <textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} data-testid="card-report-note" />
            </label>
            {error !== null && <ErrorNote error={error} />}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={busy} data-testid="card-report-send">
                Report
              </button>
              <button className="btn" type="button" onClick={() => setOpen(false)}>
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

export function CardActions({ card, onChanged, answered }: { card: PracticeCard; onChanged: () => void; answered: boolean }) {
  const [flags, setFlags] = useState(false);
  const [editing, setEditing] = useState(false);
  const [flag, setFlag] = useState(card.flag);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = useRef(false);
  useEffect(() => setFlag(card.flag), [card.id, card.flag]);

  const patch = async (body: CardPatch) => {
    setBusy(true);
    setError(null);
    try {
      await api.editCard(card.id, body);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="card-actions">
      <button
        type="button"
        className="btn btn-ghost btn-small"
        disabled={busy}
        title="Leave this card out of practice from now on"
        onClick={async () => {
          if (await patch({ suspended: true })) onChanged();
        }}
        data-testid="card-suspend"
      >
        Suspend
      </button>
      <span className="flag-wrap">
        <button type="button" className={`btn btn-ghost btn-small${flags ? " is-on" : ""}`} aria-expanded={flags} disabled={busy} onClick={() => setFlags((f) => !f)} data-testid="card-flag">
          {flag ? <span className="flag-dot" style={{ background: FLAG_COLORS[flag] }} aria-hidden="true" /> : null}
          Flag
        </button>
        {flags && (
          <span className="flag-pick" role="group" aria-label="Flag colour" data-testid="flag-pick">
            {[1, 2, 3, 4, 5, 6, 7].map((n) => (
              <button
                key={n}
                type="button"
                className={`flag-btn${flag === n ? " is-on" : ""}`}
                style={{ background: FLAG_COLORS[n] }}
                aria-label={`${FLAG_NAMES[n]} flag`}
                aria-pressed={flag === n}
                onClick={async () => {
                  setFlags(false);
                  if (await patch({ flag: n })) setFlag(n);
                }}
              />
            ))}
            <button
              type="button"
              className="flag-btn flag-none"
              aria-label="No flag"
              onClick={async () => {
                setFlags(false);
                if (await patch({ flag: 0 })) setFlag(0);
              }}
            >
              ✕
            </button>
          </span>
        )}
      </span>
      <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => setEditing(true)} data-testid="card-edit">
        Edit
      </button>
      <ReportCard cardId={card.id} onReported={onChanged} />
      {error && <span className="field-error">{error}</span>}
      {editing && (
        <CardEditorDialog
          cardId={card.id}
          closeOnSave
          onChanged={() => (changed.current = true)}
          onDeleted={onChanged}
          onClose={() => {
            setEditing(false);
            // An answered card stays as it was answered; one not yet answered is shown again as edited.
            if (changed.current && !answered) onChanged();
            changed.current = false;
          }}
        />
      )}
    </span>
  );
}
