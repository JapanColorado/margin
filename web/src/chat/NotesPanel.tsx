// A book's notes, in the chat panel: in reading order, grouped by
// chapter and section, each with the passage it is on; those whose passage could not be found in
// the Reader's text (notes brought over from Study Reader whose page was transcribed differently)
// listed apart, by page. Each opens its place in the Reader, can be copied, edited or deleted (in
// its right-click menu with a mouse; buttons on a touch screen, where a long press selects its
// text), and the whole list exports as Markdown (Study Reader's export).
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type BookNotes, type Note } from "../api";
import { useContextMenu, useFinePointer } from "../components/ContextMenu";
import { ErrorNote, Spinner } from "../components/controls";
import { Markdown } from "../components/Markdown";
import { useAutoGrow } from "../lib/hooks";
import { copyText, showBlock } from "./ChatPanel";
import { marksChanged, noteDone, type NoteDraft, useChatState } from "./store";

export function NotesPanel({ bookId, unitId, focus, draft }: { bookId: number; unitId: number | null; focus: number | null; draft: NoteDraft | null }) {
  const { marks, place } = useChatState();
  const [data, setData] = useState<BookNotes | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [exporting, setExporting] = useState(false);
  const load = useCallback(() => {
    setError(null);
    api.bookNotes(bookId).then(setData, setError);
  }, [bookId]);
  useEffect(load, [load, marks]);
  useEffect(() => {
    if (focus === null || !data) return;
    document.querySelector(`[data-note="${focus}"]`)?.scrollIntoView({ block: "nearest" });
  }, [focus, data]);

  const download = async () => {
    setExporting(true);
    try {
      const { filename, markdown } = await api.exportNotes(bookId);
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e);
    } finally {
      setExporting(false);
    }
  };

  // Chapter, then section, as the notes come (reading order).
  const groups: { chapter: string; units: { unit: string; notes: Note[] }[] }[] = [];
  for (const n of data?.notes ?? []) {
    let g = groups[groups.length - 1];
    if (!g || g.chapter !== (n.chapter_title ?? "")) groups.push((g = { chapter: n.chapter_title ?? "", units: [] }));
    let u = g.units[g.units.length - 1];
    if (!u || u.unit !== (n.unit_title ?? "")) g.units.push((u = { unit: n.unit_title ?? "", notes: [] }));
    u.notes.push(n);
  }

  return (
    <div className="chat-body notes-panel" data-testid="notes-panel">
      <div className="notes-head">
        <h2 className="chat-title">Notes{data ? ` on ${data.title}` : ""}</h2>
        {!place?.offline && (
          <button type="button" className="btn btn-small" onClick={() => void download()} disabled={exporting || !data || (!data.notes.length && !data.unplaced.length)} data-testid="notes-export">
            Export as Markdown
          </button>
        )}
      </div>
      {draft && <NewNote draft={draft} />}
      {error ? (
        <ErrorNote error={error} onRetry={load} />
      ) : !data ? (
        <Spinner />
      ) : !data.notes.length && !data.unplaced.length ? (
        <p className="muted small">No notes yet. Select a passage in the Reader and choose Note.</p>
      ) : (
        <>
          {groups.map((g) => (
            <section key={g.chapter} className="notes-group">
              <h3 className="notes-chapter">{g.chapter}</h3>
              {g.units.map((u) => (
                <div key={u.unit}>
                  {u.unit && u.unit !== g.chapter && <h4 className="notes-unit muted small">{u.unit}</h4>}
                  {u.notes.map((n) => (
                    <NoteItem key={n.id} n={n} unitId={unitId} focused={n.id === focus} onChanged={load} />
                  ))}
                </div>
              ))}
            </section>
          ))}
          {data.unplaced.length > 0 && (
            <section className="notes-group" data-testid="notes-unplaced">
              <h3 className="notes-chapter">Not placed in the text</h3>
              {data.unplaced.map((n) => (
                <NoteItem key={n.id} n={n} unitId={unitId} focused={n.id === focus} onChanged={load} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function NewNote({ draft }: { draft: NoteDraft }) {
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(box, body);
  const [error, setError] = useState<unknown>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.createNote({ ...draft, body });
      marksChanged();
      noteDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="note-item note-new"
      data-testid="note-new"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <blockquote className="chat-passage">
        <Markdown className="chat-passage-text">{draft.quote}</Markdown>
      </blockquote>
      <textarea ref={box} className="chat-input" rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Your note (Markdown, $maths$)" aria-label="Your note" autoFocus data-testid="note-body" />
      {error ? <ErrorNote error={error} /> : null}
      <div className="chat-msg-actions">
        <button type="submit" className="btn btn-small btn-primary" disabled={busy} data-testid="note-save">
          Save note
        </button>
        <button type="button" className="btn btn-small" onClick={noteDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function NoteItem({ n, unitId, focused, onChanged }: { n: Note; unitId: number | null; focused: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(n.body);
  const [confirm, setConfirm] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(box, editing ? body : "");
  const [error, setError] = useState<unknown>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => setBody(n.body), [n.body]);
  const save = async () => {
    try {
      await api.patchNote(n.id, { body });
      setEditing(false);
      marksChanged();
      onChanged();
    } catch (e) {
      setError(e);
    }
  };
  const remove = async () => {
    try {
      await api.deleteNote(n.id);
      marksChanged();
      onChanged();
    } catch (e) {
      setError(e);
    }
  };
  const fine = useFinePointer();
  const navigate = useNavigate();
  const here = n.unit_id !== null && n.start_block !== null && n.unit_id === unitId;
  const there = n.unit_id !== null && n.start_block !== null && n.unit_id !== unitId;
  const to = `/read/${n.unit_id}#b${n.start_block}`;
  // Its text is there to be selected: the menu opens by right-click only (not a long press).
  const menu = useContextMenu(
    () =>
      editing || confirm
        ? []
        : [
            { label: "Copy", onSelect: () => copyText(n.body.trim() ? n.body : n.quote), testid: "note-copy" },
            here && { label: "Show in the text", onSelect: () => showBlock(n.start_block as number), testid: "note-show" },
            there && { label: "Open in the Reader", onSelect: () => navigate(to), testid: "note-open" },
            { label: "Edit", onSelect: () => setEditing(true), testid: "note-edit" },
            "-",
            { label: "Delete…", danger: true, onSelect: () => setConfirm(true), testid: "note-delete" },
          ],
    { title: n.unit_title ?? n.chapter_title ?? undefined, selectable: true },
  );
  const place = fine ? null : here ? (
    <button type="button" className="btn btn-small btn-ghost" onClick={() => showBlock(n.start_block as number)} data-testid="note-show">
      Show in the text
    </button>
  ) : there ? (
    <Link className="btn btn-small btn-ghost" to={to} data-testid="note-open">
      Open in the Reader
    </Link>
  ) : null;
  return (
    <div ref={ref} className={`note-item${focused ? " is-focused" : ""}`} data-note={n.id} data-testid="note-item" {...menu}>
      {n.quote && (
        <blockquote className="chat-passage note-quote">
          <Markdown className="chat-passage-text">{n.quote}</Markdown>
        </blockquote>
      )}
      {editing ? (
        <textarea ref={box} className="chat-input" rows={3} value={body} onChange={(e) => setBody(e.target.value)} aria-label="Your note" autoFocus data-testid="note-edit-body" />
      ) : n.body.trim() ? (
        <Markdown className="note-body">{n.body}</Markdown>
      ) : (
        <p className="muted small">Highlight only</p>
      )}
      {error ? <ErrorNote error={error} /> : null}
      {confirm ? (
        <div className="chat-msg-actions">
          <span className="small">Delete this note?</span>
          <button type="button" className="btn btn-small btn-danger" onClick={() => void remove()} data-testid="note-delete-yes">
            Delete
          </button>
          <button type="button" className="btn btn-small" onClick={() => setConfirm(false)}>
            Keep it
          </button>
        </div>
      ) : (n.page !== null || editing || !fine) && (
        <div className="chat-msg-actions">
          {n.page !== null && <span className="muted small">p. {n.page}</span>}
          {place}
          {editing ? (
            <>
              <button type="button" className="btn btn-small btn-primary" onClick={() => void save()} data-testid="note-edit-save">
                Save
              </button>
              <button type="button" className="btn btn-small" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </>
          ) : (
            !fine && (
              <>
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setEditing(true)} data-testid="note-edit">
                  Edit
                </button>
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setConfirm(true)} data-testid="note-delete">
                  Delete
                </button>
              </>
            )
          )}
        </div>
      )}
    </div>
  );
}
