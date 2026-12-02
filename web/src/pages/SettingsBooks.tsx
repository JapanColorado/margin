// Settings, the Books tab (/settings/books): start a book, or some of its chapters, over. A reset
// forgets what Crucible knows about you there (answers, memory, sessions, reading, placement,
// unseen-test results, head starts) and keeps every prepared question, reading and the concept
// map. It is previewed first (a dry run counts what would go) and confirmed by typing a word.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, Book, BookResetResult, ChapterSummary } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { SettingsPage } from "../components/SettingsHead";
import { errText, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";

const chapterLabel = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `Chapter ${c.number}: ${c.title}` : c.title);

/** One line per kind of record a reset removes, in plain words. */
const REMOVED: [string, (n: number) => string][] = [
  ["concepts", (n) => `${plural(n, "concept")} back to not seen yet`],
  ["answers", (n) => plural(n, "answer")],
  ["sessions", (n) => plural(n, "session")],
  ["sessions_ended", (n) => `${plural(n, "session")} in progress set aside (it holds answers on other chapters, which stay)`],
  ["readings", (n) => `${plural(n, "sitting")} of reading marked unread`],
  ["placement", (n) => plural(n, "placement quiz answer")],
  ["placement_checks", (n) => `${plural(n, "check")} that came with a placement quiz`],
  ["unseen_tests", (n) => `${plural(n, "unseen test result")} (the tests stay, to be taken again)`],
  ["head_starts", (n) => `${plural(n, "head start")} from your profile`],
  ["grade_checks", (n) => `${plural(n, "check")} you made on a marked answer`],
  ["apprentice_turns", (n) => `${plural(n, "reply", "replies")} to the apprentice`],
  ["apprentice_episodes", (n) => `${plural(n, "apprentice solution")} offered again`],
  ["missions", (n) => `${plural(n, "mission")} offered again`],
  ["capstone_submissions", (n) => plural(n, "capstone submission")],
];
// Bookkeeping the lines above already cover.
const SILENT = new Set(["events", "ab_exposures"]);

export function removedLines(removed: Record<string, number>): string[] {
  const known = new Set(REMOVED.map(([k]) => k));
  const out = REMOVED.filter(([k]) => (removed[k] ?? 0) > 0).map(([k, say]) => say(removed[k]));
  for (const [k, n] of Object.entries(removed)) if (!known.has(k) && !SILENT.has(k) && n > 0) out.push(`${n} ${k.replace(/_/g, " ")}`);
  return out;
}

export function SettingsBooksPage() {
  const books = useAsync(() => api.books(), []);
  const [resetting, setResetting] = useState<Book | null>(null);
  const [done, setDone] = useState<{ bookId: number; result: BookResetResult } | null>(null);
  return (
    <SettingsPage>
      <ScreenIntro id="settings-books" title="Your books">
        <p>Start a book over, or just some of its chapters: Crucible forgets your answers and what it concluded from them there, and keeps all the prepared material.</p>
        <p>To add or remove a book, go to the <Link to="/">Library</Link>.</p>
      </ScreenIntro>
      {books.loading && !books.data ? (
        <Spinner />
      ) : books.error || !books.data ? (
        <ErrorNote error={books.error} onRetry={books.reload} />
      ) : books.data.length === 0 ? (
        <div className="empty">
          No books yet. <Link to="/">Add one in the Library</Link>.
        </div>
      ) : (
        books.data.map((b) => {
          const chapters = b.chapters.filter((c) => !c.matter);
          const studied = chapters.filter((c) => c.study.total_seconds > 0 || c.study.completed_at).length;
          return (
            <div className="card book-reset" key={b.id} data-testid="book-reset" data-book={b.id}>
              <div className="card-head">
                <div>
                  <h2>{b.title}</h2>
                  <div className="muted small">
                    {plural(b.n_concepts_studied, "concept")} studied · {studied} of {plural(chapters.length, "chapter")} begun · placement quiz {b.diagnostic_bank.taken ? "taken" : "not taken"}
                  </div>
                </div>
                <button className="btn btn-danger" onClick={() => setResetting(b)} data-testid="reset-open">
                  Reset progress
                </button>
              </div>
              {done?.bookId === b.id && (
                <div className="note note-ok" data-testid="reset-done">
                  <span>
                    {done.result.chapter_ids ? `Progress on ${plural(done.result.chapter_ids.length, "chapter")} reset` : "Progress on the whole book reset"}.{" "}
                    {removedLines(done.result.removed).length ? `Forgotten: ${removedLines(done.result.removed).join("; ")}.` : "There was nothing to forget."}
                  </span>
                </div>
              )}
            </div>
          );
        })
      )}
      {resetting && (
        <ResetDialog
          book={resetting}
          onClose={() => setResetting(null)}
          onDone={(result) => {
            setDone({ bookId: resetting.id, result });
            setResetting(null);
            books.reload();
          }}
        />
      )}
    </SettingsPage>
  );
}

const CONFIRM_WORD = "reset";

function ResetDialog({ book, onClose, onDone }: { book: Book; onClose: () => void; onDone: (r: BookResetResult) => void }) {
  const chapters = book.chapters.filter((c) => !c.matter);
  const [scope, setScope] = useState<"book" | "chapters">("book");
  const [picked, setPicked] = useState<number[]>([]);
  const [preview, setPreview] = useState<BookResetResult | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chapterIds = scope === "book" ? null : picked;
  const key = JSON.stringify(chapterIds);

  // The dry run: what this choice would forget, counted by the server.
  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    if (chapterIds && !chapterIds.length) return;
    let live = true;
    api.resetBook(book.id, { chapter_ids: chapterIds, dry_run: true }).then(
      (r) => live && setPreview(r),
      (e) => live && setPreviewError(e),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id, key]);

  const lines = preview ? removedLines(preview.removed) : [];
  const ready = !!preview && lines.length > 0 && typed.trim().toLowerCase() === CONFIRM_WORD && !busy;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await api.resetBook(book.id, { chapter_ids: chapterIds }));
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  const toggle = (id: number) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <Modal title={`Reset progress: ${book.title}`} onClose={onClose}>
      <div data-testid="reset-dialog">
        <fieldset className="reset-scope">
          <legend className="block-label">What to start over</legend>
          <label className="check-row">
            <input type="radio" name="reset-scope" checked={scope === "book"} onChange={() => setScope("book")} data-testid="reset-scope-book" />
            <span>The whole book</span>
          </label>
          <label className="check-row">
            <input type="radio" name="reset-scope" checked={scope === "chapters"} onChange={() => setScope("chapters")} data-testid="reset-scope-chapters" />
            <span>Some chapters</span>
          </label>
        </fieldset>
        {scope === "chapters" && (
          <ul className="reset-chapters" data-testid="reset-chapters">
            {chapters.map((c) => (
              <li key={c.id}>
                <label className="check-row">
                  <input type="checkbox" checked={picked.includes(c.id)} onChange={() => toggle(c.id)} />
                  <span>
                    {chapterLabel(c)}
                    {(c.study.total_seconds > 0 || c.study.completed_at) && <span className="muted small"> · begun</span>}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}

        <div className="block reset-preview" data-testid="reset-preview">
          <div className="block-label">This forgets</div>
          {chapterIds && !chapterIds.length ? (
            <p className="muted small">Choose at least one chapter.</p>
          ) : previewError ? (
            <ErrorNote error={previewError} />
          ) : !preview ? (
            <Spinner label="Counting…" />
          ) : lines.length === 0 ? (
            <p className="muted">There is no progress to forget here.</p>
          ) : (
            <ul className="subtle-list">
              {lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
          <p className="muted small">
            Kept: every prepared question and reading, the <Term k="map" />, your plan, and what your profile says about you. Your <Term k="recall">recall chances</Term> on other {scope === "book" ? "books" : "chapters"} are untouched. This cannot be undone.
          </p>
        </div>

        <label className="field">
          <span>
            Type <b className="mono">{CONFIRM_WORD}</b> to confirm
          </span>
          <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} aria-label={`Type ${CONFIRM_WORD} to confirm`} data-testid="reset-confirm" />
        </label>
        {error && (
          <div className="field-error" role="alert">
            {error}
          </div>
        )}
        <div className="actions">
          <button className="btn btn-primary btn-danger-fill" disabled={!ready} onClick={() => void run()} data-testid="reset-run">
            {busy ? "Resetting…" : scope === "book" ? "Reset the whole book" : `Reset ${plural(picked.length, "chapter")}`}
          </button>
          <button className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}
