// The full card editor (Study Reader's question_editor.py): every type's fields, Markdown with
// maths, images uploaded to the media store, a blank made from the selection, and a live preview of
// every card the fields make. CardFieldsEditor is the form alone (also used for a draft's cards);
// CardEditorPanel edits a saved card with its schedule, reports and history; NewCardPanel adds one.
// A card of a note type (type "custom") has the note type's own fields, each card text, and its
// preview drawn by the note type's templates and style (lib/noteTemplate.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import { api, CardDetail, CardFields, CardType, NoteType } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { errText, fmtDate, fmtDue, plural } from "../lib/format";
import { FLAG_COLORS, FLAG_NAMES, RATING_LABELS } from "../practice/CardAnswer";
import { cardData as noteCardData, cardOrds as noteCardOrds, type NoteValues } from "../lib/noteTemplate";
import { cardsOf, nextBlank, TYPE_LABELS, WRITABLE } from "./cardData";
import { CardPreview } from "./CardPreview";
import { typeLabel, useNoteTypes } from "./noteTypes";
import { ForgetDialog, SetDueDialog } from "./Reschedule";
import "../styles/questions.css";

/** The form's values: every field as text (choices one a line), as typed. */
export type FieldDraft = Record<string, string>;

type Spec = [field: string, label: string, rows: number, placeholder?: string];
const EXTRA: Spec = ["extra", "Extra", 2, "Shown with the answer"];
const EXPLAIN: Spec = ["explanation", "Explanation", 2, "Shown after answering"];
export const FIELD_SPECS: Record<CardType, Spec[]> = {
  self_check: [["front", "Front", 3], ["back", "Back", 3], EXTRA],
  both_ways: [["front", "Front", 3], ["back", "Back", 3], EXTRA],
  fill_in: [["text", "Text", 4, "Paris is the {{c1::capital}} of France. With a hint: {{c1::capital::city}}"], EXTRA],
  image_labels: [["header", "Question", 2], EXTRA],
  choice: [["question", "Question", 3], ["choices", "Choices, one a line", 4], EXPLAIN],
  truefalse: [["question", "Statement", 3, "A claim that is true or false"], EXPLAIN],
  calculation: [["question", "Question", 3], ["answer", "Answer", 1, "e.g. 0.25, 3/8 or sqrt(2)/2"], ["unit", "Unit", 1], ["tolerance", "Tolerance", 1, "1% of the answer when empty"], EXPLAIN],
  short_answer: [["question", "Question", 3], ["answer", "Model answer", 3], ["rubric", "Rubric, a point a line", 3], EXPLAIN],
  custom: [], // a note type's fields are its own (lib/noteTemplate.ts)
};
const MARKDOWN = new Set(["front", "back", "extra", "text", "header", "question", "explanation", "rubric", "choices"]);

/** The form's fields for a type: a note type's are its own, each card text. */
function specsOf(type: CardType, nt?: NoteType | null): Spec[] {
  return type === "custom" ? (nt?.fields ?? []).map((f): Spec => [f, f, 2]) : FIELD_SPECS[type];
}

/** The form's text for some fields. */
export function draftOf(type: CardType, fields: CardFields, nt?: NoteType | null): FieldDraft {
  const f = fields as unknown as Record<string, unknown>;
  if (type === "custom") return Object.fromEntries((nt?.fields ?? Object.keys(f)).map((k) => [k, f[k] === undefined || f[k] === null ? "" : String(f[k])]));
  const out: FieldDraft = {};
  for (const [k] of FIELD_SPECS[type]) out[k] = k === "choices" ? ((f.choices as string[] | undefined) ?? []).join("\n") : f[k] === undefined || f[k] === null ? "" : String(f[k]);
  if (type === "choice") out.answer = String(f.answer ?? 0);
  if (type === "truefalse") out.answer = String(f.answer ?? true);
  if (type === "choice" || type === "calculation") out.varies = f.varies === false ? "false" : "true";
  return out;
}

/** Fields from the form, keeping what it doesn't show (an image's shapes, a question's html). */
export function fieldsOf(type: CardType, d: FieldDraft, base: CardFields | null = null, nt?: NoteType | null): CardFields {
  if (type === "custom") return Object.fromEntries((nt?.fields ?? Object.keys(d)).map((k) => [k, d[k] ?? ""])) as unknown as CardFields;
  const f: Record<string, unknown> = { ...((base as unknown as Record<string, unknown>) ?? {}) };
  for (const [k] of FIELD_SPECS[type]) f[k] = k === "choices" ? (d.choices ?? "").split("\n").map((x) => x.trim()).filter(Boolean) : (d[k] ?? "");
  if (type === "choice") f.answer = Number(d.answer ?? 0);
  if (type === "truefalse") f.answer = (d.answer ?? "true") === "true";
  if (type === "calculation") {
    const tol = (d.tolerance ?? "").trim();
    if (tol) f.tolerance = Number(tol);
    else delete f.tolerance;
  }
  if (type === "choice" || type === "calculation") f.varies = d.varies !== "false";
  if (type !== "choice" && type !== "calculation") delete f.varies;
  return f as unknown as CardFields;
}

/** Insert text at a textarea's cursor (or around its selection), in the form's state. */
function insertAt(el: HTMLTextAreaElement | null, value: string, make: (selected: string) => string): [string, number] {
  const start = el?.selectionStart ?? value.length;
  const end = el?.selectionEnd ?? value.length;
  const piece = make(value.slice(start, end));
  return [value.slice(0, start) + piece + value.slice(end), start + piece.length];
}

function FieldBox({ type, spec, draft, setDraft, testid, index }: { type: CardType; spec: Spec; draft: FieldDraft; setDraft: (d: FieldDraft) => void; testid?: string; index: number }) {
  const [k, label, rows, placeholder] = spec;
  // A note type's field names may hold spaces: the element's id goes by position.
  const id = type === "custom" ? `qf-nt-${index}` : `qf-${k}`;
  const ref = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = draft[k] ?? "";
  const put = (make: (sel: string) => string) => {
    const [next, cursor] = insertAt(ref.current, value, make);
    setDraft({ ...draft, [k]: next });
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(cursor, cursor);
    });
  };
  const upload = async (f: File) => {
    setUploading(true);
    setError(null);
    try {
      const m = await api.uploadMedia(f, f.name);
      put(() => `![](${m.url})`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setUploading(false);
    }
  };
  const tools = (MARKDOWN.has(k) || type === "custom") && rows > 1;
  return (
    <div className="field qfield">
      <div className="qfield-head">
        <label className="field-label" htmlFor={id}>
          {label}
        </label>
        {tools && (
          <span className="qfield-tools">
            {type === "fill_in" && k === "text" && (
              <button type="button" className="btn btn-ghost btn-small" title="Make the selected words a blank" onClick={() => put((sel) => `{{c${nextBlank(value)}::${sel || "answer"}}}`)} data-testid="make-blank">
                […] Blank
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-small" disabled={uploading} onClick={() => file.current?.click()} title="Add an image here">
              {uploading ? "Adding…" : "Image"}
            </button>
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/avif,image/bmp"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void upload(f);
              }}
              data-testid={`image-input-${k}`}
            />
          </span>
        )}
      </div>
      {rows > 1 ? (
        <textarea id={id} ref={ref} className="input" rows={rows} value={value} placeholder={placeholder} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} data-field={k} data-testid={testid} />
      ) : (
        <input id={id} className="input" value={value} placeholder={placeholder} inputMode={k === "tolerance" ? "decimal" : undefined} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} data-field={k} data-testid={testid} />
      )}
      {error && <div className="field-error">{error}</div>}
    </div>
  );
}

/** The fields of one card of a type, with its preview beside or under them. A note type's card
 * needs its note type, `noteType`. */
export function CardFieldsEditor({ type, draft, setDraft, base, preview = true, noteType }: { type: CardType; draft: FieldDraft; setDraft: (d: FieldDraft) => void; base?: CardFields | null; preview?: boolean; noteType?: NoteType | null }) {
  const choices = (draft.choices ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
  const nt = type === "custom" ? (noteType ?? null) : null;
  const fields = useMemo(() => fieldsOf(type, draft, base ?? null, nt), [type, draft, base, nt]);
  const cards = useMemo((): Record<string, unknown>[] => {
    if (type !== "custom") return cardsOf(type, fields);
    if (!nt) return [];
    const values = fields as unknown as NoteValues;
    return noteCardOrds(nt, values).map((o) => noteCardData(nt, values, o));
  }, [type, fields, nt]);
  const [shown, setShown] = useState(0);
  const at = Math.min(shown, Math.max(cards.length - 1, 0));
  return (
    <div className={`qeditor${preview ? "" : " no-preview"}`}>
      <div className="qeditor-fields stack">
        {specsOf(type, nt).map((spec, i) => (
          <FieldBox key={spec[0]} type={type} spec={spec} draft={draft} setDraft={setDraft} index={i} />
        ))}
        {type === "choice" && (
          <label className="field">
            <span className="field-label">The right choice</span>
            <select className="input" value={draft.answer ?? "0"} onChange={(e) => setDraft({ ...draft, answer: e.target.value })} data-field="answer">
              {choices.map((c, i) => (
                <option key={i} value={i}>
                  {String.fromCharCode(65 + i)}. {c.slice(0, 60)}
                </option>
              ))}
            </select>
          </label>
        )}
        {type === "truefalse" && (
          <label className="field">
            <span className="field-label">The answer</span>
            <select className="input" value={draft.answer ?? "true"} onChange={(e) => setDraft({ ...draft, answer: e.target.value })} data-field="answer">
              <option value="true">True</option>
              <option value="false">False</option>
            </select>
          </label>
        )}
        {(type === "choice" || type === "calculation") && (
          <label className="check-row">
            <input type="checkbox" checked={draft.varies !== "false"} onChange={(e) => setDraft({ ...draft, varies: e.target.checked ? "true" : "false" })} data-field="varies" />
            <span>
              {type === "choice" ? "New choices after each attempt" : "New numbers after each attempt"}
            </span>
          </label>
        )}
        {type === "image_labels" && <p className="muted small">The image and its labels can't be edited here.</p>}
      </div>
      {preview && (
        <div className="qeditor-preview" aria-live="polite">
          <div className="qeditor-preview-head">
            <span className="field-label">Preview</span>
            {cards.length > 1 && (
              <span className="qeditor-preview-tabs" role="group" aria-label="Which card">
                {cards.map((_, i) => (
                  <button key={i} type="button" className={`btn btn-small${i === at ? " is-on" : ""}`} aria-pressed={i === at} onClick={() => setShown(i)}>
                    {type === "both_ways" ? (i === 0 ? "Front to back" : "Back to front") : type === "fill_in" ? `Blank ${i + 1}` : type === "custom" ? String(cards[i].template || `Card ${i + 1}`) : `Card ${i + 1}`}
                  </button>
                ))}
              </span>
            )}
          </div>
          {cards.length ? <CardPreview data={cards[at]} css={nt?.css} /> : <p className="muted small">{type === "fill_in" ? "Select words and press Blank." : type === "custom" && nt ? "Every card's front is empty." : "Nothing to show yet."}</p>}
        </div>
      )}
    </div>
  );
}

const tagList = (s: string) => s.split(/\s+/).map((t) => t.trim()).filter(Boolean);

/** Deck and tags, shared by the panels. */
function PlaceFields({ deck, setDeck, tags, setTags, decks }: { deck: string; setDeck: (s: string) => void; tags: string; setTags: (s: string) => void; decks: string[] }) {
  return (
    <div className="qplace">
      <label className="field">
        <span className="field-label">Deck</span>
        <input className="input" list="qeditor-decks" value={deck} onChange={(e) => setDeck(e.target.value)} data-field="deck" placeholder="Parent::Child nests it" />
        <datalist id="qeditor-decks">
          {decks.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
      </label>
      <label className="field">
        <span className="field-label">Tags</span>
        <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} data-field="tags" placeholder="exam chapter_2" />
      </label>
    </div>
  );
}

function useDeckNames(): string[] {
  const [decks, setDecks] = useState<string[]>([]);
  useEffect(() => {
    api.decks().then((ds) => setDecks(ds.map((d) => d.name)), () => undefined);
  }, []);
  return decks;
}

const REPORT_NAMES = { wrong_answer: "The answer is wrong", unclear: "The question is unclear", typo: "A typo or formatting", other: "Something else" } as const;

/** A saved card: its fields, deck and tags, and what can be done to it. onChanged: anything saved;
 * onSaved: the form saved (Practice closes the editor then). */
export function CardEditorPanel({ cardId, onChanged, onSaved, onClose, onDeleted }: { cardId: number; onChanged?: (c: CardDetail) => void; onSaved?: () => void; onClose?: () => void; onDeleted?: () => void }) {
  const decks = useDeckNames();
  const [card, setCard] = useState<CardDetail | null>(null);
  const [draft, setDraft] = useState<FieldDraft>({});
  const [deck, setDeck] = useState("");
  const [tags, setTags] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dialog, setDialog] = useState<"due" | "forget" | "delete" | null>(null);
  const noteTypes = useNoteTypes();
  const nt = card?.type === "custom" ? (noteTypes.find((n) => n.id === card.note_type_id) ?? null) : null;

  const load = (c: CardDetail) => {
    setCard(c);
    setDraft(draftOf(c.type, c.fields));
    setDeck(c.deck.name);
    setTags(c.tags.join(" "));
  };
  useEffect(() => {
    setCard(null);
    setError(null);
    setSaved(false);
    api.card(cardId).then(load, setError);
  }, [cardId]);

  const changed = useMemo(() => {
    if (!card) return false;
    const now = JSON.stringify(fieldsOf(card.type, draft, card.fields, nt));
    return now !== JSON.stringify(fieldsOf(card.type, draftOf(card.type, card.fields, nt), card.fields, nt)) || deck.trim() !== card.deck.name || tags.trim() !== card.tags.join(" ");
  }, [card, draft, deck, tags, nt]);

  const act = async (fn: () => Promise<CardDetail>) => {
    setBusy(true);
    setError(null);
    try {
      const c = await fn();
      load(c);
      onChanged?.(c);
      return c;
    } catch (e) {
      setError(e);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!card) return;
    const custom = card.type === "custom" && card.note_type_id !== null ? { type: "custom" as const, note_type_id: card.note_type_id } : {};
    const c = await act(() => api.editCard(card.id, { ...custom, fields: fieldsOf(card.type, draft, card.fields, nt), deck: deck.trim() || card.deck.name, tags: tagList(tags) }));
    if (c) {
      setSaved(true);
      onSaved?.();
    }
  };

  if (!card) return <div className="qpanel">{error ? <ErrorNote error={error} /> : <Spinner label="Opening the card…" />}</div>;
  return (
    <div className="qpanel" data-testid="card-editor">
      <div className="qpanel-head">
        <div>
          <div className="qpanel-title">{typeLabel(card)}</div>
          <div className="muted small">
            {card.state === "new" ? "New" : `Due ${fmtDue(card.due)}`} · {plural(card.reps, "attempt")}
            {card.suspended ? " · suspended" : ""}
            {card.siblings.length ? ` · ${plural(card.siblings.length + 1, "card")} from these fields` : ""}
          </div>
        </div>
        {onClose && (
          <button type="button" className="btn btn-ghost btn-small" onClick={onClose} data-testid="editor-close">
            Close
          </button>
        )}
      </div>
      {card.reports.length > 0 && (
        <div className="qnotice is-warn" data-testid="card-reports">
          <span>
            <b>Reported:</b>{" "}
            {card.reports.map((r) => (
              <span key={r.id}>
                {REPORT_NAMES[r.reason]}
                {r.note ? `: “${r.note}”` : ""} ({fmtDate(r.created_at)}){" "}
              </span>
            ))}
          </span>
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void act(() => api.resolveCardReports(card.id))} data-testid="resolve-report">
            Mark fixed
          </button>
        </div>
      )}
      {card.rewritten_at && (
        <div className="qnotice" data-testid="card-rewritten">
          <span>Rewritten with Claude on {fmtDate(card.rewritten_at)}.</span>
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void act(() => api.undoRewrite(card.id))} data-testid="undo-rewrite">
            Undo rewrite
          </button>
        </div>
      )}
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <CardFieldsEditor type={card.type} draft={draft} setDraft={(d) => (setDraft(d), setSaved(false))} base={card.fields} noteType={nt} />
        <PlaceFields deck={deck} setDeck={(s) => (setDeck(s), setSaved(false))} tags={tags} setTags={(s) => (setTags(s), setSaved(false))} decks={decks} />
        {error !== null && <ErrorNote error={error} />}
        <div className="actions qpanel-actions">
          <button className="btn btn-primary" type="submit" disabled={busy || !changed} data-testid="editor-save">
            Save
          </button>
          {saved && !changed && <span className="muted small">Saved.</span>}
        </div>
      </form>
      <div className="qpanel-section">
        <div className="field-label">This card</div>
        <div className="qpanel-row">
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void act(() => api.editCard(card.id, { suspended: !card.suspended }))} data-testid="editor-suspend">
            {card.suspended ? "Unsuspend" : "Suspend"}
          </button>
          <span className="qflags" role="group" aria-label="Flag">
            {[1, 2, 3, 4, 5, 6, 7].map((n) => (
              <button key={n} type="button" className={`flag-btn${card.flag === n ? " is-on" : ""}`} style={{ background: FLAG_COLORS[n] }} aria-label={`${FLAG_NAMES[n]} flag`} aria-pressed={card.flag === n} disabled={busy} onClick={() => void act(() => api.editCard(card.id, { flag: card.flag === n ? 0 : n }))} />
            ))}
          </span>
        </div>
        <div className="qpanel-row">
          <button type="button" className="btn btn-small" disabled={busy || card.state === "new"} onClick={() => setDialog("due")} title={card.state === "new" ? "A new card has no due date yet" : undefined}>
            Set due date
          </button>
          <button type="button" className="btn btn-small" disabled={busy || card.state === "new"} onClick={() => setDialog("forget")}>
            Forget
          </button>
          <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => setDialog("delete")} data-testid="editor-delete">
            Delete
          </button>
        </div>
      </div>
      {card.reviews.length > 0 && (
        <div className="qpanel-section">
          <div className="field-label">Past attempts</div>
          <ul className="qhistory">
            {card.reviews
              .slice(-8)
              .reverse()
              .map((r) => (
                <li key={r.id}>
                  <span>{fmtDate(r.reviewed_at)}</span>
                  <span className={`qrating r${r.rating}`}>{RATING_LABELS[r.rating]}</span>
                  {r.source === "import" && <span className="muted small">imported</span>}
                </li>
              ))}
          </ul>
          {card.reviews.length > 8 && <div className="muted small">and {plural(card.reviews.length - 8, "earlier attempt")}</div>}
        </div>
      )}
      {dialog === "due" && <SetDueDialog count={1} onClose={() => setDialog(null)} onSet={async (from, to) => (await api.bulkCards({ ids: [card.id], action: "set_due", days_from: from, days_to: to }), act(() => api.card(card.id)))} />}
      {dialog === "forget" && <ForgetDialog count={1} onClose={() => setDialog(null)} onForget={async () => (await api.bulkCards({ ids: [card.id], action: "forget" }), act(() => api.card(card.id)))} />}
      {dialog === "delete" && (
        <Modal title="Delete this card" onClose={() => setDialog(null)}>
          <p>{card.siblings.length ? `Only this card, not the ${plural(card.siblings.length, "other card")} made from the same fields. ` : ""}This can't be undone.</p>
          <div className="actions">
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                try {
                  await api.deleteCard(card.id);
                  setDialog(null);
                  onDeleted?.();
                } catch (e) {
                  setError(e);
                  setDialog(null);
                }
              }}
              data-testid="confirm-delete"
            >
              Delete
            </button>
            <button type="button" className="btn" onClick={() => setDialog(null)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** A new card: its type, fields, deck and tags. */
export function NewCardPanel({ deck: startDeck, onAdded, onClose }: { deck?: string; onAdded: (ids: number[]) => void; onClose?: () => void }) {
  const decks = useDeckNames();
  const [type, setType] = useState<CardType>("self_check");
  const noteTypes = useNoteTypes();
  const [ntId, setNtId] = useState<number | null>(null);
  const nt = type === "custom" ? (noteTypes.find((n) => n.id === ntId) ?? null) : null;
  const [draft, setDraft] = useState<FieldDraft>(() => draftOf("self_check", { front: "", back: "" }));
  const [deck, setDeck] = useState(startDeck ?? "");
  const [tags, setTags] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(0);
  const blank = (t: CardType, n: NoteType | null = nt): FieldDraft => draftOf(t, (t === "choice" ? { question: "", choices: [], answer: 0 } : t === "truefalse" ? { question: "", answer: true } : {}) as unknown as CardFields, n);
  const add = async (another: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.createCard({ type, fields: fieldsOf(type, draft, null, nt), ...(type === "custom" && ntId !== null ? { note_type_id: ntId } : {}), deck: deck.trim() || "Default", tags: tagList(tags) });
      setAdded((n) => n + r.cards.length);
      onAdded(r.cards.map((c) => c.id));
      if (another) setDraft(blank(type));
      else onClose?.();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="qpanel" data-testid="new-card">
      {onClose && (
        <div className="qpanel-head">
          <div className="qpanel-title">New card</div>
          <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>
            Close
          </button>
        </div>
      )}
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void add(true);
        }}
      >
        <label className="field">
          <span className="field-label">Type</span>
          <select
            className="input"
            value={type === "custom" ? `nt:${ntId}` : type}
            onChange={(e) => {
              const v = e.target.value;
              const n = v.startsWith("nt:") ? (noteTypes.find((x) => x.id === Number(v.slice(3))) ?? null) : null;
              const t: CardType = n ? "custom" : (v as CardType);
              setType(t);
              setNtId(n?.id ?? null);
              // What is written carries over to a field of the same name.
              const names = specsOf(t, n).map(([f]) => f.toLowerCase());
              const kept = Object.entries(draft).filter(([k, v]) => v && names.includes(k.toLowerCase()));
              const fresh = blank(t, n);
              for (const [k, v] of kept) {
                const to = Object.keys(fresh).find((f) => f.toLowerCase() === k.toLowerCase());
                if (to) fresh[to] = v;
              }
              setDraft(fresh);
            }}
            data-testid="new-card-type"
          >
            {WRITABLE.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABELS[t]}
              </option>
            ))}
            {noteTypes.length > 0 && (
              <optgroup label="Note types">
                {noteTypes.map((n) => (
                  <option key={n.id} value={`nt:${n.id}`}>
                    {n.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        <CardFieldsEditor type={type} draft={draft} setDraft={setDraft} noteType={nt} />
        <PlaceFields deck={deck} setDeck={setDeck} tags={tags} setTags={setTags} decks={decks} />
        {error !== null && <ErrorNote error={error} />}
        <div className="actions qpanel-actions">
          <button className="btn btn-primary" type="submit" disabled={busy} data-testid="new-card-add">
            Add
          </button>
          <button className="btn" type="button" disabled={busy} onClick={() => void add(false)}>
            Add and close
          </button>
          {added > 0 && <span className="muted small">{plural(added, "card")} added.</span>}
        </div>
      </form>
    </div>
  );
}

/** The full editor in a dialog (Practice's Edit opens it). */
export function CardEditorDialog({ cardId, onClose, onChanged, onDeleted, closeOnSave }: { cardId: number; onClose: () => void; onChanged?: () => void; onDeleted?: () => void; closeOnSave?: boolean }) {
  return (
    <Modal title="Edit card" onClose={onClose} wide>
      <CardEditorPanel cardId={cardId} onChanged={() => onChanged?.()} onSaved={closeOnSave ? onClose : undefined} onDeleted={() => (onDeleted ? onDeleted() : onClose())} />
    </Modal>
  );
}
