// Starter textbooks: open textbooks whose concept map, simulations and practice questions come ready-made, so
// they can be studied at once. One card per book, always with its licence and the credit line
// the licence asks for. Used by the guide (/welcome) and the Library.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, Starter, StarterBuilt, StarterImport } from "../api";
import { plural } from "../lib/format";
import { Badge, ErrorNote, Spinner } from "./controls";
import "../styles/welcome.css";

/** "chapters 1–2 and 5", or the titles when a chapter has no number. */
export function chapterList(chs: StarterBuilt["ready_chapters"]): string {
  if (chs.length === 0) return "no chapters";
  if (chs.some((c) => c.number === null)) return chs.map((c) => `“${c.title}”`).join(", ");
  const nums = chs.map((c) => c.number as number).sort((a, b) => a - b);
  const runs: string[] = [];
  let lo = nums[0];
  let prev = nums[0];
  for (const n of [...nums.slice(1), Infinity]) {
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    runs.push(lo === prev ? String(lo) : `${lo}–${prev}`);
    lo = prev = n;
  }
  const words = runs.length === 1 ? runs[0] : `${runs.slice(0, -1).join(", ")} and ${runs[runs.length - 1]}`;
  return `${nums.length === 1 ? "chapter" : "chapters"} ${words}`;
}

/** What comes prebuilt, in plain words: what can be studied now, and how much is mapped. */
export function builtLine(b: StarterBuilt): string {
  const n = b.ready_chapters.length;
  const ready = n ? `${capitalise(chapterList(b.ready_chapters))} ${n === 1 ? "is" : "are"} ready to study` : "No chapter is ready to study yet";
  const mapped = b.n_chapters_mapped === b.n_chapters ? `${plural(b.n_concepts, "concept")} mapped` : `${plural(b.n_concepts, "concept")} mapped in ${b.n_chapters_mapped} of ${b.n_chapters} chapters`;
  return `${ready}; ${mapped}.${b.has_diagnostic ? " Includes a placement quiz." : ""}`;
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function StarterShelf({
  starters,
  onImported,
  chosenBookId,
  onChoose,
}: {
  starters: Starter[];
  onImported?: (res: StarterImport, starter: Starter) => void;
  /** The guide: the book chosen there, and choosing a starter that is already in the library. */
  chosenBookId?: number | null;
  onChoose?: (bookId: number) => void;
}) {
  if (starters.length === 0) return <div className="empty">No starter textbooks are available on this server.</div>;
  return (
    <ul className="starters" data-testid="starter-shelf">
      {starters.map((s) => (
        <li key={s.slug}>
          <StarterCard starter={s} onImported={onImported} chosenBookId={chosenBookId ?? null} onChoose={onChoose} />
        </li>
      ))}
    </ul>
  );
}

function StarterCard({ starter: s, onImported, chosenBookId, onChoose }: { starter: Starter; onImported?: (res: StarterImport, starter: Starter) => void; chosenBookId: number | null; onChoose?: (bookId: number) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<StarterImport | null>(null);
  const bookId = result?.book.id ?? s.book_id;
  const missing = result ? result.file === "missing" : s.file_missing;
  const chosen = bookId !== null && bookId === chosenBookId;
  const headId = `starter-${s.slug}`;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.importStarter(s.slug);
      setResult(r);
      onImported?.(r, s);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className={`card starter${chosen ? " is-chosen" : ""}`} data-starter={s.slug} data-in-library={bookId !== null ? "true" : "false"} aria-labelledby={headId}>
      <div className="starter-head">
        <div>
          <h3 id={headId}>{s.title}</h3>
          <div className="muted small">
            {s.author} · {s.subject} · {s.n_pages} pages · {plural(s.built.n_items, "checked question")}
          </div>
        </div>
        {chosen ? <Badge tone="accent">Chosen</Badge> : bookId !== null ? <Badge tone="ok">In your library</Badge> : null}
      </div>
      <p className="starter-blurb">{s.blurb}</p>
      <p className="starter-built small">
        {builtLine(s.built)}
      </p>
      <div className="starter-licence small" data-testid="starter-licence">
        <span className="starter-label">Licence</span>{" "}
        {s.license.url ? (
          <a href={s.license.url} target="_blank" rel="noreferrer">
            {s.license.name}
          </a>
        ) : (
          s.license.name
        )}
        {s.license.note && <span className="muted"> · {s.license.note}</span>}
        <div className="starter-credit muted">
          {s.attribution}
          {s.homepage && (
            <>
              {" "}
              <a href={s.homepage} target="_blank" rel="noreferrer">
                The publisher’s page
              </a>
            </>
          )}
        </div>
      </div>

      {missing && (
        <div className="note note-warn starter-missing" data-testid="starter-missing">
          <span>
            The book is in your library, but its PDF could not be downloaded, so pages of the book (the images behind each citation) are unavailable.
            {result?.note && <> {result.note}</>}
          </span>
        </div>
      )}
      {result && result.file !== "missing" && (
        <p className="small starter-done" role="status">
          {result.file === "downloaded" ? "Downloaded and added to your library." : "Already in your library."}
        </p>
      )}
      {error !== null && <ErrorNote error={error} />}

      <div className="actions">
        {bookId === null ? (
          <>
            <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
              {busy ? "Importing…" : "Import"}
            </button>
            {!busy && <span className="muted small">Downloads the book’s PDF ({fmtMb(s.download_mb)}).</span>}
          </>
        ) : (
          <>
            {onChoose ? (
              <button className={`btn${chosen ? "" : " btn-primary"}`} aria-pressed={chosen} onClick={() => onChoose(bookId)}>
                {chosen ? "Chosen" : "Choose this book"}
              </button>
            ) : (
              <Link className="btn btn-primary" to={`/books/${bookId}/today`}>
                Study today
              </Link>
            )}
            {missing && (
              <button className="btn" disabled={busy} onClick={() => void run()}>
                {busy ? "Trying again…" : "Try the download again"}
              </button>
            )}
          </>
        )}
        {busy && <Spinner label="Downloading and importing… this can take a minute." />}
      </div>
    </article>
  );
}

const fmtMb = (mb: number) => `${mb < 10 ? Number(mb.toFixed(1)) : Math.round(mb)} MB`;
