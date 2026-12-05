// Mark read and Mark unread (POST /api/books/{id}/mark-read and /mark-unread): a button that first
// asks the server what the action would do (a dry run), says it in plain words with its counts,
// and does it only when confirmed. Used on a book's page (each chapter, and the whole book) and in
// a chapter's list of sections ("Read up to here", and a read section's Mark unread).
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

/** What Mark read does, line by line. */
function readLines(r: MarkReadReport): ReactNode[] {
  const study = r.mode === "study";
  const out: ReactNode[] = [];
  if (r.sections > 0 || r.already_read > 0)
    out.push(
      <>
        {r.sections > 0 ? `${plural(r.sections, "section")} ${one(r.sections, "is", "are")} marked read.` : "No section is left to mark."}
        {r.already_read > 0 && <span className="muted"> {r.already_read === 1 ? "One was" : `${r.already_read} were`} read already.</span>}
      </>,
    );
  if (r.to_prepare.length) {
    const n = r.to_prepare.length;
    out.push(
      <>
        {chapterList(r.to_prepare)} {one(n, "has", "have")} no sections yet. Margin prepares {one(n, "its", "their")} text in the background, then marks {one(n, "it", "them")}{" "}
        read.
        {study &&
          r.unmapped.length > 0 &&
          ` First it finds the concepts of ${r.unmapped.length === n ? one(n, "it", "them") : chapterList(r.unmapped)}, with a short model call each.`}
      </>,
    );
  }
  if (study && r.concepts > 0) out.push(`${plural(r.concepts, "concept")} ${one(r.concepts, "goes", "go")} into Practice, as when you finish a section here.`);
  if (study && r.practice.chapters > 0)
    out.push(
      <>
        Their practice questions are then written in the background, using model time: about{" "}
        {r.practice.chapters === 1
          ? fmtMinutes(r.practice.minutes)
          : `${fmtMinutes(r.practice.minutes / r.practice.chapters)} a chapter, so about ${fmtMinutes(r.practice.minutes)} for ${plural(r.practice.chapters, "chapter")}`}
        . It keeps to the daily budget for preparing ahead, so a long run carries on over the next days.
      </>,
    );
  else if (study && r.concepts > 0) out.push("Their practice questions are written already.");
  if (study && r.completed.length) {
    const n = r.completed.length;
    const days = Math.min(...r.completed.flatMap((c) => c.test_days));
    out.push(
      <>
        Your reading of {chapterList(r.completed)} is marked complete: {one(n, "its", "their")} <Term k="unseen_test">{one(n, "unseen test opens", "unseen tests open")}</Term> in{" "}
        {plural(days, "day")}.
      </>,
    );
  }
  if (r.left_out.length)
    out.push(`${chapterList(r.left_out)} ${one(r.left_out.length, "is", "are")} part of your running self-experiment and ${one(r.left_out.length, "is", "are")} left alone.`);
  return out;
}

/** What Mark unread does, and what it keeps. */
function unreadLines(r: MarkUnreadReport): ReactNode[] {
  const study = r.mode === "study";
  const out: ReactNode[] = [];
  if (r.sections > 0) out.push(`${plural(r.sections, "section")} ${one(r.sections, "is", "are")} marked unread.`);
  if (study && r.concepts_out > 0) out.push(`${plural(r.concepts_out, "concept")} ${one(r.concepts_out, "leaves", "leave")} Practice.`);
  if (study && r.concepts_kept > 0)
    out.push(
      `${plural(r.concepts_kept, "concept")} ${one(r.concepts_kept, "stays", "stay")} in Practice, because you have answered questions on ${one(r.concepts_kept, "it", "them")}.`,
    );
  if (r.reopened.length) {
    const n = r.reopened.length;
    out.push(
      <>
        {chapterList(r.reopened)} {one(n, "is", "are")} no longer marked complete: {one(n, "its", "their")}{" "}
        <Term k="unseen_test">{one(n, "unseen test locks", "unseen tests lock")}</Term> again.
      </>,
    );
  }
  if (r.tests_kept.length)
    out.push(`${chapterList(r.tests_kept)} ${one(r.tests_kept.length, "stays", "stay")} complete: an unseen test of ${one(r.tests_kept.length, "it", "theirs")} has been taken.`);
  if (study && (r.sections > 0 || r.concepts_out > 0)) out.push("Practice questions already written are kept.");
  if (r.left_out.length)
    out.push(`${chapterList(r.left_out)} ${one(r.left_out.length, "is", "are")} part of your running self-experiment and ${one(r.left_out.length, "is", "are")} left alone.`);
  return out;
}

const nothingToDo = (m: MarkReport) =>
  m.kind === "read"
    ? m.report.sections === 0 && m.report.to_prepare.length === 0 && m.report.concepts === 0 && m.report.completed.length === 0
    : m.report.sections === 0 && m.report.concepts_out === 0 && m.report.reopened.length === 0;

/** After the action: one line on what was done. */
export function doneText(m: MarkReport): string {
  if (m.kind === "unread") return m.report.sections > 0 ? `${plural(m.report.sections, "section")} marked unread.` : "Marked unread.";
  const r = m.report;
  const later = r.to_prepare.length
    ? ` ${chapterList(r.to_prepare)} ${one(r.to_prepare.length, "is", "are")} marked once ${one(r.to_prepare.length, "its", "their")} text is prepared.`
    : "";
  return `${r.sections > 0 ? `${plural(r.sections, "section")} marked read.` : "Marked read."}${later}`;
}

/**
 * A button for Mark read or Mark unread. Pressed, it shows what the action would do (`title` heads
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

  const run = (dryRun: boolean): Promise<MarkReport> =>
    request.kind === "read"
      ? api.markRead(bookId, { ...request.body, dry_run: dryRun }).then((report) => ({ kind: "read" as const, report }))
      : api.markUnread(bookId, { ...request.body, dry_run: dryRun }).then((report) => ({ kind: "unread" as const, report }));

  const ask = async () => {
    setOpen(true);
    setDry(null);
    setError(null);
    try {
      setDry(await run(true));
    } catch (e) {
      setError(errText(e));
    }
  };
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await run(false);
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
      {/* On the page's body: the button sits in table cells and list rows whose styles (no wrapping, right-aligned) the dialog must not take. */}
      {open &&
        createPortal(
          <Modal title={title} onClose={close}>
            <div data-testid="mark-dialog" data-kind={request.kind}>
              {error && <ErrorNote error={error} />}
              {!dry && !error && <Spinner label="Working out what it changes…" />}
              {dry && (
                <>
                  <ul className="mark-summary" data-testid="mark-summary">
                    {idle ? (
                      <li>{request.kind === "read" ? "Everything here is marked read already." : "Nothing here is marked read."}</li>
                    ) : (
                      lines.map((l, i) => <li key={i}>{l}</li>)
                    )}
                  </ul>
                  {!idle && request.kind === "read" && <p className="muted small">Mark unread undoes it.</p>}
                </>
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
