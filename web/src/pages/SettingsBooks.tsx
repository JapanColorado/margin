// Settings, the Books tab (/settings/books): start a book, or some of its chapters, over. A reset
// forgets what Margin knows about you there (answers, memory, sessions, reading, placement,
// unseen-test results, head starts) and keeps every prepared question, reading and the concept
// map. It is previewed first (a dry run counts what would go) and confirmed by typing a word. Reset
// progress is in each book's right-click menu (a long press on a phone), with Open. Below the
// books, Reset XP and achievements (POST /api/rewards/reset), confirmed in a dialog: it starts the
// rewards over and changes no learning data.
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, Book, BookResetResult, ChapterSummary } from "../api";
import { useContextMenu } from "../components/ContextMenu";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { SettingsPage } from "../components/SettingsHead";
import { errText, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";

const chapterLabel = (c: Pick<ChapterSummary, "number" | "title">) => (c.number !== null ? `Chapter ${c.number}: ${c.title}` : c.title);

/** One line per kind of record a reset removes, in plain words. */
const REMOVED: [string, (n: number) => string][] = [
  ["concepts", (n) => `${plural(n, "concept")} back to not seen yet`],
  ["answers", (n) => plural(n, "answer")],
  ["sessions", (n) => plural(n, "session")],
  ["readings", (n) => `${plural(n, "section")} marked unread`],
  ["placement", (n) => plural(n, "placement quiz answer")],
  ["placement_checks", (n) => `${plural(n, "unseen test")} that came with a placement quiz`],
  ["unseen_tests", (n) => `${plural(n, "unseen test result")} (the tests stay, to be taken again)`],
  ["grade_checks", (n) => `${plural(n, "check")} you made on a marked answer`],
];
// Bookkeeping the lines above already cover.
const SILENT = new Set(["events"]);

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
      {books.loading && !books.data ? (
        <Spinner />
      ) : books.error || !books.data ? (
        <ErrorNote error={books.error} onRetry={books.reload} />
      ) : books.data.length === 0 ? (
        <div className="empty">
          No books yet. <Link to="/">Add one in the Library</Link>.
        </div>
      ) : (
        <>
          {books.data.map((b) => (
            <BookCard key={b.id} book={b} done={done?.bookId === b.id ? done.result : null} onReset={() => setResetting(b)} />
          ))}
        </>
      )}
      <RewardsReset />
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

/** One book: what is known about it, Reset progress (the tab's one action, so a button), the result of a reset just made, and a menu with Open and Reset progress. */
function BookCard({ book: b, done, onReset }: { book: Book; done: BookResetResult | null; onReset: () => void }) {
  const navigate = useNavigate();
  const menu = useContextMenu(
    () => [{ label: "Open", onSelect: () => navigate(`/books/${b.id}`) }, "-", { label: "Reset progress…", danger: true, onSelect: onReset, testid: "reset-open-menu" }],
    { title: b.title },
  );
  const chapters = b.chapters.filter((c) => !c.matter);
  const studied = chapters.filter((c) => c.study.total_seconds > 0 || c.study.completed_at).length;
  return (
    <div className="card book-reset" data-testid="book-reset" data-book={b.id} {...menu}>
      <div className="card-head">
        <div>
          <h2>{b.title}</h2>
          <div className="muted small">
            {plural(b.n_concepts_studied, "concept")} studied · {studied} of {plural(chapters.length, "chapter")} begun · placement quiz {b.diagnostic_bank.taken ? "taken" : "not taken"}
          </div>
        </div>
        <button className="btn btn-danger" onClick={onReset} data-testid="reset-open">
          Reset progress
        </button>
      </div>
      {done && (
        <div className="note note-ok" data-testid="reset-done">
          <span>
            {done.chapter_ids ? `Progress on ${plural(done.chapter_ids.length, "chapter")} reset` : "Progress on the whole book reset"}.{" "}
            {removedLines(done.removed).length ? `Forgotten: ${removedLines(done.removed).join("; ")}.` : "There was nothing to forget."}
          </span>
        </div>
      )}
    </div>
  );
}

/** XP, level and achievements so far, and Reset XP and achievements behind a confirmation. */
function RewardsReset() {
  const status = useAsync(() => api.rewards(), []);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      status.setData(await api.resetRewards());
      setOpen(false);
      setDone(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const r = status.data;
  const unlocked = r ? r.achievements.filter((a) => a.unlocked_at).length : 0;
  return (
    <div className="card" data-testid="rewards-reset">
      <div className="card-head">
        <div>
          <h2>XP and achievements</h2>
          <div className="muted small">
            {r ? `Level ${r.level} · ${r.xp} XP · ${plural(unlocked, "achievement")} · ${plural(r.streak, "day")} streak` : status.error ? "" : "…"}
          </div>
        </div>
        <button className="btn btn-danger" onClick={() => setOpen(true)} disabled={!r} data-testid="rewards-reset-open">
          Reset XP and achievements
        </button>
      </div>
      {status.error && <ErrorNote error={status.error} onRetry={status.reload} />}
      {done && (
        <div className="note note-ok" role="status" data-testid="rewards-reset-done">
          XP and achievements reset.
        </div>
      )}
      {open && (
        <Modal title="Reset XP and achievements?" onClose={() => setOpen(false)}>
          <p>XP, level, achievements, the streak and daily goals start over from now.</p>
          <p className="muted">Kept: every answer, card and schedule, and the practice calendar. This cannot be undone.</p>
          {error && (
            <div className="field-error" role="alert">
              {error}
            </div>
          )}
          <div className="actions">
            <button className="btn" onClick={() => setOpen(false)} disabled={busy} autoFocus>
              Cancel
            </button>
            <button className="btn btn-primary btn-danger-fill" onClick={() => void run()} disabled={busy} data-testid="rewards-reset-run">
              {busy ? "Resetting…" : "Reset"}
            </button>
          </div>
        </Modal>
      )}
    </div>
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
          <p className="muted small">Kept: every prepared question and reading, the concept map and your plan. This cannot be undone.</p>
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
