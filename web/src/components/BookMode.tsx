// A book's mode (learner/ahead.py on the server): Study (concept map, questions between the
// paragraphs, practice written a section or two ahead of the reading) or Read only (the Reader,
// notes, chats and cards; units shown without stops; nothing written by a model but page text).
// `ModeBadge` is shown on the book's page (the Library's rows have a plain badge, since a tap there
// opens the book); `ModeSwitch` is the control in the page's header.
import { useState } from "react";
import { api, Book, BookMode } from "../api";
import { errText } from "../lib/format";
import { useOfflineMode } from "../lib/mode";
import { Badge, ErrorNote, Modal } from "./controls";
import "../styles/library.css";

export const MODE_NAME: Record<BookMode, string> = { study: "Study", read: "Read only" };

/** The mode as a small badge (a book's page). */
export function ModeBadge({ mode }: { mode: BookMode }) {
  return (
    <span data-testid="book-mode" data-mode={mode}>
      <Badge tone={mode === "study" ? "accent" : "neutral"}>{MODE_NAME[mode]}</Badge>
    </span>
  );
}

/** Switch a book between Study and Read only, after saying what changes. */
export function ModeSwitch({ book, onChanged }: { book: Book; onChanged: (book: Book, jobId: number | null) => void }) {
  const offline = useOfflineMode();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const to: BookMode = book.mode === "study" ? "read" : "study";
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.setBookMode(book.id, to);
      setAsking(false);
      onChanged(r.book, r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="btn btn-small" disabled={offline} onClick={() => setAsking(true)} data-testid="mode-switch">
        {to === "study" ? "Switch to Study" : "Switch to Read only"}
      </button>
      {asking && (
        <Modal title={to === "study" ? "Study this book" : "Only read this book"} onClose={() => setAsking(false)}>
          {to === "study" ? (
            <p>
              Margin starts writing questions between its paragraphs and practice on its concepts, from the section you are reading, within the daily budget. Notes, chats and
              cards stay as they are.
            </p>
          ) : (
            <p>
              Its text alone, with your notes, chats and cards: no concept map, questions or practice, and nothing more is written for it. What was written is kept, and comes back
              if you switch to Study.
            </p>
          )}
          {error && <ErrorNote error={error} />}
          <div className="actions">
            <button className="btn btn-primary" disabled={busy || offline} onClick={() => void go()} data-testid="mode-confirm">
              {to === "study" ? "Switch to Study" : "Switch to Read only"}
            </button>
            <button className="btn" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
