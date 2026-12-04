// Open web page… on the Library: an address typed or pasted, fetched by the server into a web book
// (Read only), then its page opened. LessWrong, the Alignment Forum and the EA Forum come through
// their own interface (a post with its best comments, a whole sequence, a wiki page); other sites
// as the article found in the page.
import { FormEvent, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { errText } from "../lib/format";
import { Modal } from "./controls";
import { Term } from "./help";

export function OpenWebPage({ onOpened }: { onOpened?: () => void }) {
  const [asking, setAsking] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();
  const open = async (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.openWebPage(url.trim());
      onOpened?.();
      setAsking(false);
      navigate(`/books/${r.book.id}/graph`);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="btn" onClick={() => setAsking(true)} data-testid="open-web-page">
        Open web page…
      </button>
      {asking && (
        <Modal title="Open a web page" onClose={() => !busy && setAsking(false)}>
          <form onSubmit={(e) => void open(e)} data-testid="web-page-form">
            <p className="muted small" style={{ marginTop: 0 }}>
              The page is kept as a <Term k="web_book">web page</Term> in your library, to read in the Reader with notes, chats and cards. A LessWrong, Alignment Forum or EA
              Forum post comes with its best comments; a sequence comes whole, a post to a chapter.
            </p>
            <label className="field">
              <span>Address</span>
              <input
                className="input"
                type="text"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                placeholder="https://www.lesswrong.com/posts/…"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                disabled={busy}
                data-testid="web-page-url"
              />
            </label>
            {error && (
              <div className="field-error" role="alert" data-testid="web-page-error">
                {error}
              </div>
            )}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={busy || !url.trim()} data-testid="web-page-open">
                {busy ? "Fetching the page…" : "Open"}
              </button>
              <button className="btn" type="button" disabled={busy} onClick={() => setAsking(false)}>
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
