// Where an answer's book passage comes from, opened in place (a citation's chip, or a card's
// page): the Reader's own text of that section, scrolled to the cited block, which flashes once.
// "Open in the Reader" goes there; "Show the page" shows the printed page (a PDF), unless a block
// on it is still held back by a question. Without a section to show (no units yet, a section not
// reached, offline) it is the page's picture, or the chunk's text, as before.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type ReaderExcerpt, type ReaderPlace } from "../api";
import { BookBlock } from "../reader/UnitView";
import { Markdown } from "./Markdown";
import { Modal, Spinner } from "./controls";
import "../styles/reader.css";

export interface Source {
  /** The page shown (1-based), or null. */
  page: number | null;
  quote: string | null;
  section: string | null;
  chunkId: number | null;
  /** Where it is in the Reader; left out, it is asked for by page (a card's). */
  place?: ReaderPlace;
}

const NOWHERE: ReaderPlace = { unit_id: null, block: null };

export function SourceModal({ source, bookId, onClose }: { source: Source; bookId: number | null; onClose: () => void }) {
  const [place, setPlace] = useState<ReaderPlace | null>(source.place ?? null);
  const [excerpt, setExcerpt] = useState<ReaderExcerpt | null>(null);
  const [noExcerpt, setNoExcerpt] = useState(false);
  const [showPage, setShowPage] = useState(false);

  useEffect(() => {
    if (source.place !== undefined) return;
    if (bookId === null || source.page === null) {
      setPlace(NOWHERE);
      return;
    }
    let live = true;
    api.pagePlace(bookId, source.page).then(
      (p) => live && setPlace(p),
      () => live && setPlace(NOWHERE),
    );
    return () => {
      live = false;
    };
  }, [source.place, source.page, bookId]);

  const unitId = place?.unit_id ?? null;
  useEffect(() => {
    if (place === null) return;
    if (unitId === null) {
      setNoExcerpt(true);
      return;
    }
    let live = true;
    api.readerExcerpt(unitId).then(
      (e) => live && setExcerpt(e),
      () => live && setNoExcerpt(true),
    );
    return () => {
      live = false;
    };
  }, [place, unitId]);

  // The printed page, unless something on it is still held back for a question.
  const held = excerpt?.blocks.some((b) => b.type === "hidden" && (b.page == null || b.page === source.page)) ?? false;
  const canShowPage = !!excerpt && excerpt.paged && source.page !== null && bookId !== null && !held;
  const block = place?.block ?? null;

  let body: ReactNode;
  if (excerpt && !showPage) body = <Excerpt excerpt={excerpt} block={block} />;
  else if (showPage || noExcerpt) body = <PageOrChunk source={source} bookId={bookId} />;
  else body = <Spinner />;

  const title = source.section ? `${source.section}${source.page !== null ? ` — page ${source.page}` : ""}` : source.page !== null ? `Page ${source.page}` : "Source";
  return (
    <Modal title={title} onClose={onClose} wide>
      {source.quote && <blockquote className="cite-quote">{source.quote}</blockquote>}
      {body}
      {(unitId !== null || canShowPage) && (
        <div className="cite-actions">
          {unitId !== null && (
            <Link className="btn btn-small" to={`/read/${unitId}${block !== null ? `#b${block}` : ""}`} data-testid="cite-open-reader">
              Open in the Reader
            </Link>
          )}
          {canShowPage && (
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setShowPage(!showPage)} data-testid="cite-show-page">
              {showPage ? "Show the text" : "Show the page"}
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}

/** The section's blocks in the Reader's styles, scrolled (in its own box) to the cited block. */
function Excerpt({ excerpt, block }: { excerpt: ReaderExcerpt; block: number | null }) {
  const box = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(true);
  useEffect(() => {
    const el = block === null ? null : box.current?.querySelector<HTMLElement>(`[data-at="${block}"]`);
    if (box.current && el) box.current.scrollTop = Math.max(0, el.offsetTop - box.current.clientHeight / 3);
    const t = window.setTimeout(() => setFlash(false), 1800);
    return () => window.clearTimeout(t);
  }, [excerpt.id, block]);

  const parts: ReactNode[] = [];
  let lastPage: number | null = null;
  for (const b of excerpt.blocks) {
    const page = b.page ?? null;
    if (excerpt.paged && page !== null && page !== lastPage) {
      parts.push(
        <div key={`page-${b.i}`} className="reader-page" aria-label={`Page ${page}`}>
          <span>p. {page}</span>
        </div>,
      );
      lastPage = page;
    }
    const cited = b.i === block;
    parts.push(
      <div key={b.i} data-at={b.i} data-cited={cited ? "1" : undefined} className={cited && flash ? "is-flash" : undefined}>
        {b.type === "hidden" ? <div className="cite-held muted small">Held back until you answer its question in the Reader</div> : <BookBlock block={b} unitId={excerpt.id} answer={false} ask={false} />}
      </div>,
    );
  }
  return (
    <div className="reader cite-excerpt" ref={box} data-testid="cite-excerpt">
      {parts}
    </div>
  );
}

/** As before the Reader had the text: the printed page (a PDF), else the chunk's text. */
function PageOrChunk({ source, bookId }: { source: Source; bookId: number | null }) {
  const [imgFailed, setImgFailed] = useState(false);
  const [chunk, setChunk] = useState<string | null>(null);
  const showImage = source.page !== null && bookId !== null && !imgFailed;
  useEffect(() => {
    if (showImage || source.chunkId === null) return;
    let live = true;
    api.chunk(source.chunkId).then(
      (c) => live && setChunk(c.text_md),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [showImage, source.chunkId]);
  if (showImage) return <img className="cite-page" src={api.pageImageUrl(bookId as number, source.page as number)} alt={`Textbook page ${source.page}`} onError={() => setImgFailed(true)} />;
  if (chunk)
    return (
      <div className="cite-chunk">
        <Markdown>{chunk}</Markdown>
      </div>
    );
  return source.chunkId === null ? <p className="muted small">The page cannot be shown.</p> : null;
}
