// Mark read and Mark unread (POST /api/books/{id}/mark-read and /mark-unread). A chapter's button
// on the book's page (MarkButton) first asks the server what it would do (a dry run) and says it
// in a line or two before doing it; a section's on its chapter's contents page (MarkToggle) acts
// at once. Either ends with one line on what was done (`doneText`).
import { ReactNode, useState } from "react";
import { createPortal } from "react-dom";
import { api, ChapterRef, MarkReadBody, MarkReadReport, MarkUnreadBody, MarkUnreadReport } from "../api";
import { errText, fmtMinutes, plural } from "../lib/format";
import { ErrorNote, Modal, Spinner } from "./controls";
import { Term } from "./help";

export type MarkRequest = { kind: "read"; body: Omit<MarkReadBody, "dry_run"> } | { kind: "unread"; body: Omit<MarkUnreadBody, "dry_run"> };
export type MarkReport = { kind: "read"; report: MarkReadReport } | { kind: "unread"; report: MarkUnreadReport };

/** "Chapter 5", "Chapters 1, 2 and 5", "“Appendix”", or "12 chapters" for a long list. */
export function chapterList(refs: ChapterRef[]): string {
  if (refs.length > 4) return `${refs.length} chapters`;
  const join = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  if (refs.every((r) => r.number !== null)) return `${refs.length === 1 ? "Chapter" : "Chapters"} ${join(refs.map((r) => String(r.number)))}`;
  return join(refs.map((r) => (r.number !== null ? `Chapter ${r.number}` : `“${r.title}”`)));
}

const one = (n: number, a: string, b: string) => (n === 1 ? a : b);

/** What Mark read on a chapter does, in at most two lines: what goes into Practice and its model time, and any text to prepare first. */
function readLines(r: MarkReadReport): ReactNode[] {
  const study = r.mode === "study";
  const out: ReactNode[] = [];
  const time = study && r.practice.minutes > 0 ? `about ${fmtMinutes(r.practice.minutes)} of model time` : null;
  if (study && r.concepts > 0)
    out.push(
      `${plural(r.concepts, "concept")} ${one(r.concepts, "goes", "go")} into Practice.${time ? ` Writing ${one(r.concepts, "its", "their")} questions takes ${time}.` : ""}`,
    );
  else if (time) out.push(`Writing its practice questions takes ${time}.`);
  if (r.to_prepare.length) {
    const n = r.to_prepare.length;
    const unmapped = study && r.unmapped.length > 0;
    out.push(`${one(n, "Its", "Their")} text is prepared first${unmapped ? `, and ${one(n, "its", "their")} concepts found` : ""}.`);
  }
  return out;
}

/** What Mark unread on a chapter does: what leaves Practice and what stays, and its unseen test. */
function unreadLines(r: MarkUnreadReport): ReactNode[] {
  const study = r.mode === "study";
  const out: ReactNode[] = [];
  const leave = study && r.concepts_out > 0 ? `${plural(r.concepts_out, "concept")} ${one(r.concepts_out, "leaves", "leave")} Practice` : null;
  const stay = study && r.concepts_kept > 0 ? `${r.concepts_kept} you have practised ${one(r.concepts_kept, "stays", "stay")}` : null;
  if (leave || stay) out.push(leave && stay ? `${leave}; ${stay}.` : leave ? `${leave}.` : `${plural(r.concepts_kept, "concept")} you have practised ${one(r.concepts_kept, "stays", "stay")} in Practice.`);
  if (r.reopened.length)
    out.push(
      <>
        {one(r.reopened.length, "Its", "Their")} <Term k="unseen_test">unseen tests</Term> lock again.
      </>,
    );
  else if (r.tests_kept.length) out.push("It stays complete: an unseen test of it was taken.");
  return out;
}

const nothingToDo = (m: MarkReport) =>
  m.kind === "read"
    ? m.report.sections === 0 && m.report.to_prepare.length === 0 && m.report.concepts === 0 && m.report.completed.length === 0
    : m.report.sections === 0 && m.report.concepts_out === 0 && m.report.reopened.length === 0;

/** After the action: one line on what was done. */
export function doneText(m: MarkReport): string {
  if (m.kind === "unread") {
    const r = m.report;
    const reopened = r.reopened.length ? ` ${chapterList(r.reopened)} ${one(r.reopened.length, "is", "are")} no longer complete.` : "";
    return `${r.sections > 0 ? `${plural(r.sections, "section")} marked unread.` : "Marked unread."}${reopened}`;
  }
  const r = m.report;
  const later = r.to_prepare.length
    ? ` ${chapterList(r.to_prepare)} ${one(r.to_prepare.length, "is", "are")} marked once ${one(r.to_prepare.length, "its", "their")} text is prepared.`
    : "";
  const done = r.completed.filter((c) => !r.to_prepare.some((p) => p.id === c.id));
  const complete = done.length ? ` ${chapterList(done)} ${one(done.length, "is", "are")} complete.` : "";
  return `${r.sections > 0 ? `${plural(r.sections, "section")} marked read.` : "Marked read."}${complete}${later}`;
}

const run = (bookId: number, request: MarkRequest, dryRun: boolean): Promise<MarkReport> =>
  request.kind === "read"
    ? api.markRead(bookId, { ...request.body, dry_run: dryRun }).then((report) => ({ kind: "read" as const, report }))
    : api.markUnread(bookId, { ...request.body, dry_run: dryRun }).then((report) => ({ kind: "unread" as const, report }));

/**
 * A chapter's Mark read or Mark unread. Pressed, it shows what the action would do (`title` heads
 * the confirmation) and does it on confirmation; `onDone` gets the report.
 */
export function MarkButton({
  bookId,
  request,
  label,
  title,
  className = "btn btn-small",
  testid,
  onDone,
}: {
  bookId: number;
  request: MarkRequest;
  label: string;
  title: string;
  className?: string;
  testid?: string;
  onDone: (m: MarkReport) => void;
}) {
  const [open, setOpen] = useState(false);
  const [dry, setDry] = useState<MarkReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ask = async () => {
    setOpen(true);
    setDry(null);
    setError(null);
    try {
      setDry(await run(bookId, request, true));
    } catch (e) {
      setError(errText(e));
    }
  };
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await run(bookId, request, false);
      setOpen(false);
      onDone(done);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const close = () => !busy && setOpen(false);
  const lines = dry ? (dry.kind === "read" ? readLines(dry.report) : unreadLines(dry.report)) : [];
  const idle = dry !== null && nothingToDo(dry);

  return (
    <>
      <button className={className} onClick={() => void ask()} data-testid={testid}>
        {label}
      </button>
      {/* On the page's body: the button sits in table cells whose styles (no wrapping, right-aligned) the dialog must not take. */}
      {open &&
        createPortal(
          <Modal title={title} onClose={close}>
            <div data-testid="mark-dialog" data-kind={request.kind}>
              {error && <ErrorNote error={error} />}
              {!dry && !error && <Spinner label="Working out what it changes…" />}
              {dry && (idle || lines.length > 0) && (
                <div className="mark-summary" data-testid="mark-summary">
                  {idle ? (
                    <p>{request.kind === "read" ? "Everything here is marked read already." : "Nothing here is marked read."}</p>
                  ) : (
                    lines.map((l, i) => <p key={i}>{l}</p>)
                  )}
                </div>
              )}
              <div className="actions actions-end">
                <button className="btn" onClick={close} disabled={busy}>
                  Cancel
                </button>
                <button className="btn btn-primary" onClick={() => void confirm()} disabled={busy || !dry || idle} data-testid="mark-confirm">
                  {request.kind === "read" ? "Mark read" : "Mark unread"}
                </button>
              </div>
            </div>
          </Modal>,
          document.body,
        )}
    </>
  );
}

/** A section's Mark read or Mark unread: acts at once, with no confirmation; `onDone` gets the report, `onError` the message. */
export function MarkToggle({
  bookId,
  request,
  label,
  className = "btn btn-small btn-ghost",
  testid,
  onDone,
  onError,
}: {
  bookId: number;
  request: MarkRequest;
  label: string;
  className?: string;
  testid?: string;
  onDone: (m: MarkReport) => void;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const act = async () => {
    setBusy(true);
    try {
      onDone(await run(bookId, request, false));
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={className} disabled={busy} onClick={() => void act()} data-testid={testid}>
      {label}
    </button>
  );
}
