// Map again (POST /api/books/{id}/remap): the book's "Map the book again" and a chapter's menu.
// Like Mark read, it first asks the server what it would do (a dry run), says it in a line or two,
// and does it on confirmation. Chapters already started keep their concepts; Map all, behind a
// second confirmation on top, maps those too, their progress reset first (what was read is
// marked read again).
import { useState } from "react";
import { createPortal } from "react-dom";
import { api, RemapReport } from "../api";
import { errText, plural } from "../lib/format";
import { useOfflineMode } from "../lib/mode";
import { ErrorNote, Modal, Spinner } from "./controls";
import { chapterList } from "./MarkRead";

const one = (n: number, a: string, b: string) => (n === 1 ? a : b);

function lines(r: RemapReport, single: boolean): string[] {
  if (!r.chapters.length) return [single ? "It has been started, so it keeps its concepts." : "Every mapped chapter has been started, so each keeps its concepts."];
  const n = r.chapters.length;
  const out = [
    `${chapterList(r.chapters)} ${one(n, "is", "are")} mapped again: ${one(n, "its", "their")} ${plural(r.concepts, "concept")} and the questions written for them are replaced.`,
  ];
  const after = [r.kept.length ? `${plural(r.kept.length, "chapter")} you have started ${one(r.kept.length, "keeps its", "keep theirs")}` : "", r.relinked ? `${plural(r.relinked, "later chapter")} ${one(r.relinked, "is", "are")} linked again` : ""].filter(Boolean);
  if (after.length) out.push(`${after.join("; ")}.`);
  return out;
}

/** What Map all does beyond Map again: the started chapters' progress, and their reading marked again. */
function allLines(r: RemapReport): string[] {
  const p = r.progress;
  const parts = [
    p.answers ? plural(p.answers, "answer") : "",
    p.concepts ? `the memory of ${plural(p.concepts, "concept")}` : "",
    p.placement ? plural(p.placement, "placement answer") : "",
    p.unseen_tests ? plural(p.unseen_tests, "unseen-test result") : "",
  ].filter(Boolean);
  const n = r.forced.length;
  const out = [
    `${chapterList(r.forced)} you have started ${one(n, "loses its", "lose their")} progress${parts.length ? `: ${parts.join(", ")}` : ""}.`,
    "Sections you had read are marked read again; their new concepts wait for a placement quiz.",
    `${plural(r.chapters.length, "chapter")} ${one(r.chapters.length, "is", "are")} mapped again in all: ${plural(r.concepts, "concept")} and the questions written for them are replaced.`,
  ];
  return out;
}

/** Map again for these chapters (null: the whole book), behind its confirmation. Render `dialog`. */
export function useMapAgain({ bookId, chapterIds, title, onDone }: { bookId: number; chapterIds: number[] | null; title: string; onDone: (r: RemapReport) => void }) {
  const offline = useOfflineMode();
  const [open, setOpen] = useState(false);
  const [dry, setDry] = useState<RemapReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ask = async () => {
    if (offline) return;
    setOpen(true);
    setDry(null);
    setError(null);
    try {
      setDry(await api.remap(bookId, { chapter_ids: chapterIds, dry_run: true }));
    } catch (e) {
      setError(errText(e));
    }
  };
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await api.remap(bookId, { chapter_ids: chapterIds });
      setOpen(false);
      onDone(done);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  // Map all: a second confirmation on top, with its own dry run.
  const [all, setAll] = useState<RemapReport | null>(null);
  const [allOpen, setAllOpen] = useState(false);
  const [allError, setAllError] = useState<string | null>(null);
  const askAll = async () => {
    setAllOpen(true);
    setAll(null);
    setAllError(null);
    try {
      setAll(await api.remap(bookId, { chapter_ids: chapterIds, dry_run: true, force: true }));
    } catch (e) {
      setAllError(errText(e));
    }
  };
  const confirmAll = async () => {
    setBusy(true);
    setAllError(null);
    try {
      const done = await api.remap(bookId, { chapter_ids: chapterIds, force: true });
      setAllOpen(false);
      setOpen(false);
      onDone(done);
    } catch (e) {
      setAllError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const closeAll = () => !busy && setAllOpen(false);
  const close = () => !busy && !allOpen && setOpen(false);
  const idle = dry !== null && dry.chapters.length === 0;

  const dialog = open
    ? createPortal(
        <Modal title={title} onClose={close}>
          <div data-testid="remap-dialog">
            {error && <ErrorNote error={error} />}
            {!dry && !error && <Spinner label="Working out what it changes…" />}
            {dry && (
              <div className="mark-summary" data-testid="remap-summary">
                {lines(dry, chapterIds?.length === 1).map((l, i) => (
                  <p key={i}>{l}</p>
                ))}
              </div>
            )}
            <div className="actions actions-end">
              <button className="btn" onClick={close} disabled={busy}>
                Cancel
              </button>
              {dry && dry.kept.length > 0 && (
                <button className="btn btn-danger" onClick={() => void askAll()} disabled={busy} data-testid="remap-all">
                  Map all
                </button>
              )}
              <button className="btn btn-primary" onClick={() => void confirm()} disabled={busy || !dry || idle || offline} data-testid="remap-confirm">
                Map again
              </button>
            </div>
          </div>
        </Modal>,
        document.body,
      )
    : null;
  const allDialog = allOpen
    ? createPortal(
        <Modal title="Map started chapters too?" onClose={closeAll}>
          <div data-testid="remap-all-dialog">
            {allError && <ErrorNote error={allError} />}
            {!all && !allError && <Spinner label="Working out what it changes…" />}
            {all && (
              <div className="mark-summary" data-testid="remap-all-summary">
                {allLines(all).map((l, i) => (
                  <p key={i}>{l}</p>
                ))}
              </div>
            )}
            <div className="actions actions-end">
              <button className="btn" onClick={closeAll} disabled={busy}>
                Cancel
              </button>
              <button className="btn btn-danger" onClick={() => void confirmAll()} disabled={busy || !all || all.chapters.length === 0 || offline} data-testid="remap-all-confirm">
                Map all
              </button>
            </div>
          </div>
        </Modal>,
        document.body,
      )
    : null;
  return {
    ask: () => void ask(),
    dialog: (
      <>
        {dialog}
        {allDialog}
      </>
    ),
  };
}
