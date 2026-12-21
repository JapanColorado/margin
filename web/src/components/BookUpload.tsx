// Adding a textbook of one's own: a drop zone and a file button (the Library and the guide).
import { ReactNode, useRef, useState } from "react";
import { api, Book } from "../api";
import { errText } from "../lib/format";
import { useOfflineMode } from "../lib/mode";

export function BookUpload({
  onUploaded,
  title = "Add a book",
  primary = true,
  hint = "Drop a PDF or EPUB here.",
  extra,
}: {
  onUploaded: (book: Book, jobId: number | null) => void;
  title?: string;
  primary?: boolean;
  hint?: string;
  /** Another way to add a book, shown beside the file button. */
  extra?: ReactNode;
}) {
  const offline = useOfflineMode();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const upload = async (file: File | undefined) => {
    if (!file || offline) return;
    if (!/\.(pdf|epub)$/i.test(file.name)) {
      setError("Only PDF and EPUB files are supported.");
      return;
    }
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = await api.uploadBook(file);
      setNote(
        res.job_id !== null
          ? `Added “${res.book.title}”. Finding its chapters, since the file does not mark them.`
          : `Added “${res.book.title}” with ${res.book.chapters.length} chapters.`,
      );
      onUploaded(res.book, res.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <div
      className={`dropzone${over ? " is-over" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void upload(e.dataTransfer.files[0]);
      }}
    >
      <div>
        <b>{title}</b>
        <div className="muted small">{hint}</div>
        {note && (
          <div className="small" style={{ marginTop: 6 }} role="status">
            {note}
          </div>
        )}
        {error && <div className="field-error">{error}</div>}
      </div>
      <div className="dropzone-actions">
        {extra}
        <input ref={input} type="file" accept=".pdf,.epub,application/pdf,application/epub+zip" hidden aria-label="Choose a PDF or EPUB file" onChange={(e) => void upload(e.target.files?.[0])} />
        <button className={primary ? "btn btn-primary" : "btn"} disabled={busy || offline} onClick={() => input.current?.click()}>
          {busy ? "Uploading…" : "Choose file"}
        </button>
      </div>
    </div>
  );
}
