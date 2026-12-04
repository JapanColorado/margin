// A web book's own controls, on its page (ReadOnlyBook, or the map's Options for one switched to
// Study): where it came from, and Fetch a fresh copy, which reads the page again in place. The book
// keeps its id, chats, notes, cards and reading position; the report says what came and which
// passages and notes could not be found in the new text (they stay in their chat or note,
// highlighted nowhere). Nothing for a book made from a file.
import { useState } from "react";
import { api, Book, RefetchReport } from "../api";
import { errText, plural } from "../lib/format";
import { ErrorNote, Modal } from "./controls";
import { Term } from "./help";
import "../styles/readaloud.css";

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

export function WebBookControls({ book, onChanged, compact = false }: { book: Book; onChanged: (book: Book) => void; compact?: boolean }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<RefetchReport | null>(null);
  if (book.format !== "web" || !book.source_url) return null;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.refetchBook(book.id);
      setReport(r.report);
      onChanged(r.book);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (busy) return;
    setAsking(false);
    setReport(null);
    setError(null);
  };
  return (
    <div className={compact ? "web-book-controls is-compact" : "card card-flat web-book-controls"} data-testid="web-book-controls">
      <div>
        {!compact && (
          <div className="stat-label">
            <Term k="web_book">Web page</Term>
          </div>
        )}
        <p className="small" style={{ margin: 0 }}>
          From{" "}
          <a href={book.source_url} target="_blank" rel="noreferrer noopener" data-testid="web-book-source">
            {host(book.source_url)}
          </a>
          , kept as it was when fetched.
        </p>
      </div>
      <button className="btn btn-small" onClick={() => setAsking(true)} data-testid="refetch">
        Fetch a fresh copy
      </button>
      {asking && (
        <Modal title="Fetch a fresh copy" onClose={close}>
          {report ? (
            <RefetchReportView report={report} />
          ) : (
            <p>
              The page is read again from {host(book.source_url)} and its text replaces the copy kept here. Your chats, notes, cards and reading position stay: each passage a chat
              asked about and each note is found again in the new text by the words it quotes. One whose words are no longer on the page stays in its chat or note, highlighted
              nowhere.
            </p>
          )}
          {error && <ErrorNote error={error} />}
          <div className="actions">
            {report ? (
              <button className="btn btn-primary" onClick={close} data-testid="refetch-done">
                Done
              </button>
            ) : (
              <>
                <button className="btn btn-primary" disabled={busy} onClick={() => void go()} data-testid="refetch-confirm">
                  {busy ? "Fetching the page…" : "Fetch a fresh copy"}
                </button>
                <button className="btn" disabled={busy} onClick={close}>
                  Cancel
                </button>
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

function RefetchReportView({ report }: { report: RefetchReport }) {
  const passages = report.unplaced.filter((u) => u.table === "passages").length;
  const notes = report.unplaced.length - passages;
  return (
    <div data-testid="refetch-report">
      <p>
        Fetched again: {plural(report.chapters, "chapter")}, {plural(report.units, "section")}
        {report.images ? `, ${plural(report.images, "image")}` : ""}.
        {report.kept_units > 0 && ` ${plural(report.kept_units, "section")} kept with your reading marks${report.changed_units ? `, ${report.changed_units} of them changed` : ""}.`}
      </p>
      <p>
        {report.placed > 0 ? `${plural(report.placed, "passage or note", "passages and notes")} found again in the new text.` : "Nothing marked in it needed finding again."}
      </p>
      {report.unplaced.length > 0 && (
        <>
          <p data-testid="refetch-unplaced">
            Not found in the new text: {[passages ? plural(passages, "passage") + " asked about in a chat" : "", notes ? plural(notes, "note") : ""].filter(Boolean).join(" and ")}. They stay in
            their chat or note, highlighted nowhere:
          </p>
          <ul className="small">
            {report.unplaced.map((u) => (
              <li key={`${u.table}-${u.id}`}>“{u.quote.length > 140 ? `${u.quote.slice(0, 139)}…` : u.quote}”</li>
            ))}
          </ul>
        </>
      )}
      {report.dropped_chapters.length > 0 && <p className="small">No longer on the page: {report.dropped_chapters.join(", ")}. Their chats moved to the nearest chapter.</p>}
    </div>
  );
}
