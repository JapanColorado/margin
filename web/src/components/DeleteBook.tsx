// Delete a book, behind a confirmation that says what goes with it: the book's page has it as a
// button at its foot, a Library row in its menu.
import { useState } from "react";
import { api, Book } from "../api";
import { errText } from "../lib/format";
import { useOfflineMode } from "../lib/mode";
import { ErrorNote, Modal } from "./controls";

/** `ask()` opens the confirmation; render `dialog`. `onDeleted` runs once the book is gone. */
export function useDeleteBook(b: Pick<Book, "id" | "title" | "mode">, onDeleted: () => void) {
  const offline = useOfflineMode();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteBook(b.id);
      setAsking(false);
      setBusy(false);
      onDeleted();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  const dialog = asking ? (
    <Modal title={`Delete “${b.title}”?`} onClose={() => !busy && setAsking(false)}>
      <p>
        {b.mode === "study"
          ? "This removes the book, its questions, the concept map, your notes and chats on it and all your study records for it. Its cards stay, without their book. It cannot be undone."
          : "This removes the book, with your notes and chats on it. Its cards stay, without their book. It cannot be undone."}
      </p>
      {error && <ErrorNote error={error} />}
      <div className="actions actions-end">
        <button className="btn" onClick={() => setAsking(false)}>
          Keep it
        </button>
        <button className="btn btn-danger" disabled={busy || offline} onClick={() => void remove()} data-testid="delete-confirm">
          Delete book
        </button>
      </div>
    </Modal>
  ) : null;
  return {
    ask: () => {
      setError(null);
      setAsking(true);
    },
    dialog,
  };
}
