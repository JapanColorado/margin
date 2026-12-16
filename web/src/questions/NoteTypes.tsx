// Note types (/cards/note-types): the learner's own kinds of card, as in Anki (docs/overview.md,
// "Note type"; docs/api.md, "Note types"). The list has a row per note type (tap to edit; Edit,
// its cards and Delete in its menu); the editor (/cards/note-types/:id, /cards/note-types/new) has
// the name, then Fields, Cards (templates) and Style tabs beside a live preview of a real note of
// this type drawn as Practice draws a card, and a box asking Claude to design or restyle it. Claude's
// reply is a proposal shown before and after in the preview, kept into the editor or discarded;
// nothing is saved until Save. An edit that would empty fields or delete cards is confirmed first,
// saying what goes (checkNoteTypeEdit).
import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, NoteTypeChange, NoteTypeRow } from "../api";
import { useContextMenu } from "../components/ContextMenu";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { NoteFace } from "../components/NoteFace";
import { plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { blank, cardData, type NoteValues } from "../lib/noteTemplate";
import { EdState, EdTemplate, fromDesign, fromRow, moved, newKey, sameDraft, sampleTitle, sampleValues, starter, toDraft } from "./noteTypeEdit";
import { noteSearch, reloadNoteTypes } from "./noteTypes";
import "../styles/practice.css";
import "../styles/notetypes.css";

// ---------------------------------------------------------------- the preview

/** One side of a template as Practice shows it: the raised face, a line above, the note type's face. */
function FacePreview({ html, css, ord, side, label }: { html: string; css: string; ord: number; side: "front" | "back"; label: string }) {
  return (
    <div className="item-prompt card-prompt card-face is-recall nt-face" data-testid={`nt-preview-${side}`}>
      <span className="card-meta muted small">
        <span>{label}</span>
      </span>
      <div className="item-question">{blank(html) ? <p className="muted small nt-face-empty">{side === "front" ? "The front is empty: this note makes no card here." : "Nothing on the back."}</p> : <NoteFace html={html} css={css} side={side} className={`card${ord + 1}`} />}</div>
    </div>
  );
}

/** A note type's card, front and back, with a pick of its templates; `values` fill the fields. */
export function NotePreview({ state, values, sel, onSel, head }: { state: EdState; values: NoteValues; sel: number; onSel: (i: number) => void; head?: ReactNode }) {
  const at = Math.min(sel, Math.max(state.templates.length - 1, 0));
  const nt = useMemo(() => ({ fields: state.fields.map((f) => f.name.trim()), templates: state.templates.map((t) => ({ name: t.name, front: t.front, back: t.back })) }), [state]);
  const data = state.templates.length ? cardData(nt, values, at) : null;
  const name = state.templates[at]?.name.trim() || `Card ${at + 1}`;
  return (
    <div className="nt-preview" aria-live="polite" data-testid="nt-preview">
      <div className="nt-preview-head">
        <span className="field-label">Preview</span>
        {state.templates.length > 1 && (
          <span className="nt-picks" role="group" aria-label="Which card">
            {state.templates.map((t, i) => (
              <button key={t.key} type="button" className={`btn btn-small${i === at ? " is-on" : ""}`} aria-pressed={i === at} onClick={() => onSel(i)}>
                {t.name.trim() || `Card ${i + 1}`}
              </button>
            ))}
          </span>
        )}
      </div>
      {head}
      {data ? (
        <>
          <FacePreview html={data.question} css={state.css} ord={at} side="front" label={`${name} · Front`} />
          <FacePreview html={data.answer} css={state.css} ord={at} side="back" label={`${name} · Back`} />
        </>
      ) : (
        <p className="muted small">No card templates.</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the list

function NoteTypeRowView({ n, onOpen, onDelete }: { n: NoteTypeRow; onOpen: () => void; onDelete: () => void }) {
  const navigate = useNavigate();
  const menu = useContextMenu(
    () => [
      { label: "Edit", onSelect: onOpen, testid: "nt-menu-edit" },
      n.cards > 0 && { label: "Show its cards", onSelect: () => navigate(`/cards?q=${encodeURIComponent(noteSearch(n.name))}`), testid: "nt-menu-cards" },
      "-",
      { label: "Delete…", danger: true, onSelect: onDelete, testid: "nt-menu-delete" },
    ],
    { title: n.name },
  );
  return (
    <li data-note-type={n.id} {...menu}>
      <button type="button" className="nt-list-row" onClick={onOpen} data-testid={`nt-row-${n.id}`}>
        <span className="nt-list-name">
          <b>{n.name}</b>
          {n.source_ref?.startsWith("anki:") && <span className="dtype">From Anki</span>}
        </span>
        <span className="nt-list-fields muted small">{n.fields.join(" · ")}</span>
        <span className="nt-list-counts muted small">
          {plural(n.notes, "note")} · {plural(n.cards, "card")}
        </span>
      </button>
    </li>
  );
}

export function NoteTypesPage() {
  const navigate = useNavigate();
  const list = useAsync(() => api.noteTypes(), []);
  const [deleting, setDeleting] = useState<NoteTypeRow | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const rows = list.data?.note_types ?? [];
  const remove = async (n: NoteTypeRow) => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteNoteType(n.id);
      setDeleting(null);
      list.reload();
      void reloadNoteTypes();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ntpage" data-testid="nt-page">
      <div className="crumbs">
        <Link to="/cards" data-testid="nt-back">
          Back to Cards
        </Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Note types</h1>
        </div>
        <div className="actions qhead-actions">
          <Link className="btn btn-primary" to="/cards/note-types/new" data-testid="nt-new">
            New note type
          </Link>
        </div>
      </div>
      {list.error && <ErrorNote error={list.error} onRetry={list.reload} />}
      {list.loading && !list.data && <Spinner />}
      {list.data && !rows.length && <div className="empty">No note types yet.</div>}
      {rows.length > 0 && (
        <ul className="nt-list" data-testid="nt-list">
          {rows.map((n) => (
            <NoteTypeRowView key={n.id} n={n} onOpen={() => navigate(`/cards/note-types/${n.id}`)} onDelete={() => (setError(null), setDeleting(n))} />
          ))}
        </ul>
      )}
      {deleting && (
        <Modal title={`Delete ${deleting.name}`} onClose={() => setDeleting(null)}>
          <p>{deleting.cards ? `${plural(deleting.cards, "card")} still ${deleting.cards === 1 ? "uses" : "use"} it.` : "No card uses it."}</p>
          {error !== null && <ErrorNote error={error} />}
          <div className="actions">
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove(deleting)} data-testid="nt-delete-ok">
              Delete
            </button>
            <button type="button" className="btn" onClick={() => setDeleting(null)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the editor's tabs

type Tab = "fields" | "cards" | "style";
const TABS: [Tab, string][] = [
  ["fields", "Fields"],
  ["cards", "Cards"],
  ["style", "Style"],
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Templates with a renamed field's placeholders following it ({{Old}}, {{#Old}}, {{text:Old}}…). */
function renameInTemplates(templates: EdTemplate[], from: string, to: string): EdTemplate[] {
  if (!from.trim() || !to.trim() || from.trim() === to.trim()) return templates;
  const re = new RegExp(`\\{\\{([#^/]?)((?:[^{}:]+:)*)\\s*${escapeRe(from.trim())}\\s*\\}\\}`, "gi");
  const swap = (s: string) => s.replace(re, (_m, mark: string, filters: string) => `{{${mark}${filters}${to.trim()}}}`);
  return templates.map((t) => ({ ...t, front: swap(t.front), back: swap(t.back) }));
}

function FieldsTab({ ed, set }: { ed: EdState; set: (s: EdState) => void }) {
  const before = useRef("");
  const field = (i: number, name: string) => set({ ...ed, fields: ed.fields.map((f, j) => (j === i ? { ...f, name } : f)) });
  return (
    <div className="stack" data-testid="nt-fields">
      <ol className="nt-rows">
        {ed.fields.map((f, i) => (
          <li key={f.key} className="nt-row">
            <span className="nt-row-main">
              <input
                className="input"
                value={f.name}
                aria-label={`Field ${i + 1}`}
                onFocus={() => (before.current = f.name)}
                onChange={(e) => field(i, e.target.value)}
                onBlur={() => before.current !== f.name && set({ ...ed, templates: renameInTemplates(ed.templates, before.current, f.name) })}
                data-testid={`nt-field-${i}`}
              />
              {f.from !== null && f.from !== f.name.trim() && <span className="muted small nt-was">was {f.from}</span>}
            </span>
            <span className="nt-row-tools">
              <button type="button" className="btn btn-ghost btn-small nt-icon" aria-label={`Move ${f.name || "field"} up`} disabled={i === 0} onClick={() => set({ ...ed, fields: moved(ed.fields, i, -1) })}>
                ↑
              </button>
              <button type="button" className="btn btn-ghost btn-small nt-icon" aria-label={`Move ${f.name || "field"} down`} disabled={i === ed.fields.length - 1} onClick={() => set({ ...ed, fields: moved(ed.fields, i, 1) })}>
                ↓
              </button>
              <button type="button" className="btn btn-ghost btn-small nt-icon" aria-label={`Remove ${f.name || "field"}`} disabled={ed.fields.length === 1} onClick={() => set({ ...ed, fields: ed.fields.filter((_, j) => j !== i) })} data-testid={`nt-field-remove-${i}`}>
                ×
              </button>
            </span>
          </li>
        ))}
      </ol>
      <div>
        <button type="button" className="btn btn-small" onClick={() => set({ ...ed, fields: [...ed.fields, { key: newKey(), name: `Field ${ed.fields.length + 1}`, from: null }] })} data-testid="nt-field-add">
          Add field
        </button>
      </div>
    </div>
  );
}

function CardsTab({ ed, set, sel, onSel }: { ed: EdState; set: (s: EdState) => void; sel: number; onSel: (i: number) => void }) {
  const at = Math.min(sel, Math.max(ed.templates.length - 1, 0));
  const t = ed.templates[at];
  const put = (patch: Partial<EdTemplate>) => set({ ...ed, templates: ed.templates.map((x, j) => (j === at ? { ...x, ...patch } : x)) });
  return (
    <div className="stack" data-testid="nt-cards">
      <div className="nt-picks" role="group" aria-label="Card templates">
        {ed.templates.map((x, i) => (
          <button key={x.key} type="button" className={`btn btn-small${i === at ? " is-on" : ""}`} aria-pressed={i === at} onClick={() => onSel(i)} data-testid={`nt-template-${i}`}>
            {x.name.trim() || `Card ${i + 1}`}
          </button>
        ))}
        <button
          type="button"
          className="btn btn-small btn-ghost"
          onClick={() => {
            const first = ed.fields[0]?.name.trim() || "Front";
            set({ ...ed, templates: [...ed.templates, { key: newKey(), name: `Card ${ed.templates.length + 1}`, front: `{{${first}}}`, back: "{{FrontSide}}\n\n<hr id=answer>\n\n", from: null }] });
            onSel(ed.templates.length);
          }}
          data-testid="nt-template-add"
        >
          Add template
        </button>
      </div>
      {t && (
        <>
          <label className="field">
            <span>Name</span>
            <input className="input" value={t.name} onChange={(e) => put({ name: e.target.value })} data-testid="nt-template-name" />
          </label>
          <label className="field">
            <span>Front</span>
            <textarea className="input nt-code" rows={5} value={t.front} spellCheck={false} onChange={(e) => put({ front: e.target.value })} data-testid="nt-template-front" />
          </label>
          <label className="field">
            <span>Back</span>
            <textarea className="input nt-code" rows={7} value={t.back} spellCheck={false} onChange={(e) => put({ back: e.target.value })} data-testid="nt-template-back" />
          </label>
          <p className="muted small nt-placeholders">
            {ed.fields.map((f) => (
              <code key={f.key}>{`{{${f.name.trim()}}}`}</code>
            ))}
            <code>{"{{FrontSide}}"}</code> on the back
          </p>
          <div className="row">
            <button type="button" className="btn btn-small" disabled={at === 0} onClick={() => (set({ ...ed, templates: moved(ed.templates, at, -1) }), onSel(at - 1))}>
              Move earlier
            </button>
            <button type="button" className="btn btn-small" disabled={at === ed.templates.length - 1} onClick={() => (set({ ...ed, templates: moved(ed.templates, at, 1) }), onSel(at + 1))}>
              Move later
            </button>
            <button type="button" className="btn btn-small btn-danger" disabled={ed.templates.length === 1} onClick={() => (set({ ...ed, templates: ed.templates.filter((_, j) => j !== at) }), onSel(Math.max(0, at - 1)))} data-testid="nt-template-remove">
              Remove template
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function StyleTab({ ed, set }: { ed: EdState; set: (s: EdState) => void }) {
  return (
    <div className="stack" data-testid="nt-style">
      <label className="field">
        <span>Style sheet (CSS)</span>
        <textarea className="input nt-code" rows={16} value={ed.css} spellCheck={false} onChange={(e) => set({ ...ed, css: e.target.value })} data-testid="nt-css" />
      </label>
      <p className="muted small">
        <code>.card</code> is the card&apos;s face; <code>.night_mode</code> is added in the dark scheme.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- Ask Claude

/** Claude's reply waiting to be kept or discarded. */
export interface Proposal {
  state: EdState;
  summary: string;
}

/** A request to Claude and its wait; the reply goes to `onReply`. */
export function AskClaude({ label, placeholder, ask, onReply, disabled }: { label: string; placeholder: string; ask: (request: string) => Promise<{ summary: string; state: EdState }>; onReply: (p: Proposal) => void; disabled?: boolean }) {
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      onReply(await ask(request.trim()));
      setRequest("");
    } catch (e) {
      setError(e instanceof ApiError && e.status === 429 ? new Error(`Claude's usage limit is reached: ${e.detail}`) : e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="nt-ask"
      onSubmit={(e) => {
        e.preventDefault();
        if (request.trim() && !busy) void go();
      }}
      data-testid="nt-ask"
    >
      <label className="field">
        <span>{label}</span>
        <textarea className="input" rows={2} value={request} onChange={(e) => setRequest(e.target.value)} placeholder={placeholder} disabled={busy} data-testid="nt-ask-text" />
      </label>
      <div className="row">
        <button type="submit" className="btn" disabled={busy || disabled || !request.trim()} data-testid="nt-ask-go">
          Ask Claude
        </button>
        {busy && <Spinner label="Claude is working on it…" />}
      </div>
      {error !== null && <ErrorNote error={error} />}
    </form>
  );
}

/** The proposal's line over the preview: what Claude did, before or after, Keep or Discard. */
export function ProposalBar({ proposal, view, setView, onKeep, onDiscard, keepLabel = "Keep", busy }: { proposal: Proposal; view: "before" | "after" | null; setView?: (v: "before" | "after") => void; onKeep: () => void; onDiscard: () => void; keepLabel?: string; busy?: boolean }) {
  return (
    <div className="nt-proposal" data-testid="nt-proposal">
      <div className="nt-proposal-summary">
        <b>Claude:</b> <span data-testid="nt-proposal-summary">{proposal.summary}</span>
      </div>
      <div className="row">
        {view && setView && (
          <span className="tabs" role="group" aria-label="Show">
            {(["before", "after"] as const).map((v) => (
              <button key={v} type="button" className={view === v ? "is-on" : ""} aria-pressed={view === v} onClick={() => setView(v)} data-testid={`nt-view-${v}`}>
                {v === "before" ? "Before" : "After"}
              </button>
            ))}
          </span>
        )}
        <button type="button" className="btn btn-primary btn-small" disabled={busy} onClick={onKeep} data-testid="nt-keep">
          {keepLabel}
        </button>
        <button type="button" className="btn btn-small" disabled={busy} onClick={onDiscard} data-testid="nt-discard">
          Discard
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the editor

/** What a confirmed edit loses, in plain words. */
function LossList({ change }: { change: NoteTypeChange }) {
  const fields = Object.entries(change.fields_emptied);
  return (
    <ul className="nt-loss" data-testid="nt-loss">
      {fields.map(([f, n]) => (
        <li key={f}>
          The field <b>{f}</b> and its text in {plural(n, "note")}.
        </li>
      ))}
      {change.cards_deleted > 0 && (
        <li>
          {plural(change.cards_deleted, "card")} of removed templates
          {change.reviewed_deleted > 0 ? `, ${change.reviewed_deleted} of them with past attempts, whose history goes too` : ""}.
        </li>
      )}
    </ul>
  );
}

function Editor({ id }: { id: number | null }) {
  const navigate = useNavigate();
  const loc = useLocation();
  const [row, setRow] = useState<NoteTypeRow | null>(null);
  const [ed, setEdState] = useState<EdState>(starter);
  const [touched, setTouched] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [tab, setTab] = useState<Tab>("fields");
  const [sel, setSel] = useState(0);
  const [sample, setSample] = useState<NoteValues | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [view, setView] = useState<"before" | "after">("after");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<NoteTypeChange | null>(null);
  const [saved, setSaved] = useState(Boolean((loc.state as { saved?: boolean } | null)?.saved));

  const set = (s: EdState) => {
    setEdState(s);
    setTouched(true);
    setSaved(false);
  };

  useEffect(() => {
    if (id === null) return;
    let live = true;
    api.noteType(id).then(
      (r) => {
        if (!live) return;
        setRow(r);
        setEdState(fromRow(r));
        // A real note of this type for the preview.
        if (r.notes > 0)
          api
            .cards({ q: noteSearch(r.name), limit: 20 })
            .then((p) => {
              const c = p.cards.find((x) => x.type === "custom" && x.note_type_id === r.id);
              return c ? api.card(c.id) : null;
            })
            .then(
              (c) => live && c && setSample(Object.fromEntries(Object.entries(c.fields as unknown as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]))),
              () => undefined,
            );
      },
      (e) => live && setLoadError(e),
    );
    return () => {
      live = false;
    };
  }, [id]);

  const changed = id === null ? true : row !== null && !sameDraft(ed, fromRow(row));
  const shown = proposal && view === "after" ? proposal.state : ed;
  const values = useMemo(() => sampleValues(shown, sample), [shown, sample]);
  const title = sampleTitle(sample, row?.fields ?? []);

  const ask = async (request: string) => {
    const base = proposal?.state ?? ed;
    const sendCurrent = id !== null || touched || proposal !== null;
    const r = await api.designNoteType({ request, current: sendCurrent ? toDraft(base) : null, note_type_id: id });
    return { summary: r.summary, state: fromDesign(r.note_type, sendCurrent ? base : null) };
  };

  const finish = (r: NoteTypeRow, was: EdState) => {
    void reloadNoteTypes();
    // The preview's note keeps its text under the fields' new names.
    setSample((old) => (old ? Object.fromEntries(was.fields.flatMap((f) => (f.from !== null ? [[f.name.trim(), old[f.from] ?? ""]] : []))) : old));
    if (id === null) {
      navigate(`/cards/note-types/${r.id}`, { replace: true, state: { saved: true } });
      return;
    }
    setRow(r);
    setEdState(fromRow(r));
    setConfirm(null);
    setSaved(true);
  };
  const save = async (confirmed = false) => {
    setBusy(true);
    setError(null);
    try {
      const body = toDraft(ed);
      if (id === null) return finish(await api.createNoteType(body), ed);
      if (!confirmed) {
        const change = await api.checkNoteTypeEdit(id, body);
        if (change.loses) {
          setConfirm(change);
          return;
        }
      }
      finish(await api.editNoteType(id, { ...body, confirm: confirmed }), ed);
    } catch (e) {
      setConfirm(null);
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (id !== null && !row) return loadError ? <ErrorNote error={loadError} /> : <Spinner label="Opening the note type…" />;

  return (
    <>
      <div className="page-head">
        <div>
          <h1 data-testid="nt-title">{id === null ? "New note type" : row?.name}</h1>
          {row && (
            <p className="muted small">
              {plural(row.notes, "note")} · {plural(row.cards, "card")}
            </p>
          )}
        </div>
      </div>
      <div className="nt-layout">
        <section className="nt-edit" aria-label="Note type">
          <AskClaude
            label={id === null && !touched ? "Describe it" : "Ask Claude to change it"}
            placeholder={id === null && !touched ? "e.g. era and event on the front, the date large on the back, significance under it" : "e.g. larger dates, a serif face, the era as a small heading"}
            ask={ask}
            onReply={(p) => {
              setProposal(p);
              setView("after");
              setSel(0);
              // On a narrow screen the preview is under the editor: bring the proposal into view.
              requestAnimationFrame(() => document.querySelector('[data-testid="nt-proposal"]')?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
            }}
          />
          <label className="field">
            <span>Name</span>
            <input className="input" value={ed.name} onChange={(e) => set({ ...ed, name: e.target.value })} placeholder="e.g. Vocabulary" data-testid="nt-name" />
          </label>
          <div className="tabs nt-tabs" role="tablist" aria-label="Edit">
            {TABS.map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "is-on" : ""} onClick={() => setTab(k)} data-testid={`nt-tab-${k}`}>
                {label}
              </button>
            ))}
          </div>
          <div className="nt-tab" role="tabpanel">
            {tab === "fields" && <FieldsTab ed={ed} set={set} />}
            {tab === "cards" && <CardsTab ed={ed} set={set} sel={sel} onSel={setSel} />}
            {tab === "style" && <StyleTab ed={ed} set={set} />}
          </div>
          {error !== null && <ErrorNote error={error} />}
          <div className="actions nt-save">
            <button type="button" className="btn btn-primary" disabled={busy || !changed || !ed.name.trim() || proposal !== null} onClick={() => void save()} data-testid="nt-save">
              {id === null ? "Save note type" : "Save"}
            </button>
            {saved && !changed && (
              <span className="muted small" role="status" data-testid="nt-saved">
                Saved.
              </span>
            )}
            {proposal && <span className="muted small">Keep or discard Claude&apos;s proposal first.</span>}
          </div>
        </section>
        <aside className="nt-side" aria-label="Preview">
          <NotePreview
            state={shown}
            values={values}
            sel={sel}
            onSel={setSel}
            head={
              <>
                {proposal && (
                  <ProposalBar
                    proposal={proposal}
                    view={view}
                    setView={setView}
                    onKeep={() => {
                      set(proposal.state);
                      setProposal(null);
                    }}
                    onDiscard={() => setProposal(null)}
                  />
                )}
                <p className="muted small nt-sample" data-testid="nt-sample">
                  {sample ? `A note of this type${title ? `: ${title}` : ""}` : "Field names stand in for a note."}
                </p>
              </>
            }
          />
        </aside>
      </div>
      {confirm && (
        <Modal title="Save and remove" onClose={() => setConfirm(null)}>
          <div className="stack" data-testid="nt-confirm">
            <p>Saving this deletes:</p>
            <LossList change={confirm} />
            <div className="actions">
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void save(true)} data-testid="nt-confirm-ok">
                Save and delete
              </button>
              <button type="button" className="btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

export function NoteTypeEditorPage() {
  const { id } = useParams();
  const n = id === "new" ? null : Number(id);
  return (
    <div className="ntpage nt-editor-page" data-testid="nt-editor">
      <div className="crumbs">
        <Link to="/cards/note-types" data-testid="nt-editor-back">
          Back to note types
        </Link>
      </div>
      {n !== null && !Number.isFinite(n) ? <div className="empty">No such note type.</div> : <Editor key={id} id={n} />}
    </div>
  );
}
