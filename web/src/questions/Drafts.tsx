// A draft from Make a deck or Improve with Claude (Study Reader's deck_maker_dialog.py, its
// review step): every card Claude proposes, with the Verifier's verdict on calculation and choice
// cards, each one kept, changed or dropped by the learner; follow-ups ("drop #4") to Claude; and
// saving, the only step that changes the learner's cards.
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, CardType, DeckDraft, DraftCard, DraftItem } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { JobCard } from "../components/JobCard";
import { plural } from "../lib/format";
import { CardFieldsEditor, draftOf, FieldDraft, fieldsOf, FIELD_SPECS } from "./CardEditor";
import { TYPE_LABELS, WRITABLE } from "./cardData";
import { CardPreview } from "./CardPreview";
import { term } from "./Sidebar";
import "../styles/questions.css";

const POLL_MS = 2000;

function saveLabel(d: DeckDraft): string {
  const { new_cards: n, rewrites: r } = d.counts;
  if (n && r) return `Add ${plural(n, "card")} and apply ${plural(r, "rewrite")}`;
  if (r) return `Apply ${plural(r, "rewrite")}`;
  return `Add ${plural(n, "card")}`;
}

function Checks({ part }: { part: DraftCard }) {
  if (!part.verified) return null;
  if (!part.check) return <p className="muted small">Not checked yet.</p>;
  return (
    <ul className={`dchecks${part.check.ok ? "" : " is-bad"}`} data-testid="verifier-checks">
      {part.check.checks.map((c, i) => (
        <li key={i} className={c.ok ? "is-ok" : "is-bad"}>
          <span className="dcheck-mark" aria-hidden="true">
            {c.ok ? "✓" : "✗"}
          </span>
          <span>
            <b>{c.name}:</b> {c.detail}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Proposal({ part }: { part: DraftCard }) {
  const more = part.cards.length - 1;
  return (
    <div className="dpart">
      <div className="dpart-head">
        <span className="dtype">{TYPE_LABELS[part.type]}</span>
        {part.tags.length > 0 && <span className="muted small">{part.tags.join(" ")}</span>}
      </div>
      {part.cards[0] ? <CardPreview data={part.cards[0]} compact /> : <p className="muted small">It makes no card as written.</p>}
      {more > 0 && <p className="muted small">and {plural(more, "more card")} from the same text ({part.type === "fill_in" ? "one a blank" : "the other way round"}).</p>}
      <Checks part={part} />
    </div>
  );
}

interface PartDraft {
  type: CardType;
  draft: FieldDraft;
  tags: string;
  base: DraftCard | null;
}

function ItemEditor({ item, onSave, onCancel }: { item: DraftItem; onSave: (parts: PartDraft[]) => Promise<void>; onCancel: () => void }) {
  const [parts, setParts] = useState<PartDraft[]>(() => item.parts.map((p) => ({ type: p.type, draft: draftOf(p.type, p.fields), tags: p.tags.join(" "), base: p })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const set = (i: number, p: Partial<PartDraft>) => setParts((ps) => ps.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <form
      className="stack dedit"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await onSave(parts);
        } catch (err) {
          setError(err);
          setBusy(false);
        }
      }}
      data-testid="draft-item-editor"
    >
      {parts.map((p, i) => (
        <fieldset key={i} className="dedit-part">
          {parts.length > 1 && <legend className="field-label">Card {i + 1}</legend>}
          <label className="field">
            <span>Type</span>
            <select
              className="input"
              value={p.type}
              onChange={(e) => {
                const t = e.target.value as CardType;
                set(i, { type: t, base: null, draft: { ...draftOf(t, (t === "choice" ? { question: "", choices: [], answer: 0 } : t === "truefalse" ? { question: "", answer: true } : {}) as never), ...Object.fromEntries(Object.entries(p.draft).filter(([k, v]) => v && FIELD_SPECS[t].some(([f]) => f === k))) } });
              }}
            >
              {(p.type === "image_labels" ? [...WRITABLE, "image_labels" as CardType] : WRITABLE).map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          <CardFieldsEditor type={p.type} draft={p.draft} setDraft={(d) => set(i, { draft: d })} base={p.base?.type === p.type ? p.base.fields : null} />
          <label className="field">
            <span>Tags, separated by spaces</span>
            <input className="input" value={p.tags} onChange={(e) => set(i, { tags: e.target.value })} />
          </label>
          {parts.length > 1 && (
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}>
              Leave this card out
            </button>
          )}
        </fieldset>
      ))}
      <p className="muted small">A card you change is saved as you wrote it: the check above was of Claude's version.</p>
      {error !== null && <ErrorNote error={error} />}
      <div className="actions">
        <button className="btn btn-primary" type="submit" disabled={busy || !parts.length} data-testid="draft-item-save">
          Keep my version
        </button>
        <button className="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ItemCard({ item, draft, busy, onChange }: { item: DraftItem; draft: DeckDraft; busy: boolean; onChange: (body: Parameters<typeof api.changeDraftItem>[2]) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const rewrite = item.card_id !== null;
  const proposed = item.status === "proposed";
  const label =
    item.status === "kept"
      ? "Kept as it is"
      : item.status === "error"
        ? "Could not be written"
        : item.status === "pending"
          ? "Being written"
          : rewrite
            ? item.parts.length > 1
              ? `Split into ${item.parts.length}`
              : "Rewrite"
            : "New card";
  return (
    <li className={`ditem is-${item.status}${item.flagged ? " is-flagged" : ""}${proposed && !item.checked ? " is-unticked" : ""}`} data-testid={`draft-item-${item.number}`} data-flagged={item.flagged ? "1" : undefined}>
      <div className="ditem-head">
        {proposed ? (
          <label className="check-row ditem-tick">
            <input type="checkbox" checked={item.checked} disabled={busy || draft.status !== "ready"} onChange={(e) => void onChange({ checked: e.target.checked })} aria-label={`Keep #${item.number}`} data-testid="draft-tick" />
            <b>#{item.number}</b>
          </label>
        ) : (
          <b className="ditem-num">#{item.number}</b>
        )}
        <span className={`dstatus is-${item.status}`}>{label}</span>
        {item.flagged && (
          <span className="dflag" data-testid="draft-flagged">
            Failed the check
          </span>
        )}
        {item.edited && <span className="dedited">Changed by you</span>}
        {rewrite && item.now && <span className="muted small ditem-deck">in {item.now.deck}</span>}
      </div>
      {item.reason && <p className="ditem-reason">{item.reason}</p>}
      {editing ? (
        <ItemEditor
          item={item}
          onCancel={() => setEditing(false)}
          onSave={async (parts) => {
            await onChange({ parts: parts.map((p) => ({ type: p.type, fields: fieldsOf(p.type, p.draft, p.base?.type === p.type ? p.base.fields : null), tags: p.tags.split(/\s+/).filter(Boolean) })) });
            setEditing(false);
          }}
        />
      ) : rewrite && item.now && item.parts.length ? (
        <div className="dcompare">
          <div>
            <div className="field-label">Now</div>
            <div className="dpart">
              <div className="dpart-head">
                <span className="dtype">{TYPE_LABELS[item.now.type]}</span>
              </div>
              <CardPreview data={item.now.card} compact />
            </div>
          </div>
          <div>
            <div className="field-label">Proposed</div>
            {item.parts.map((p, i) => (
              <Proposal key={i} part={p} />
            ))}
          </div>
        </div>
      ) : rewrite && item.now ? (
        <CardPreview data={item.now.card} compact />
      ) : (
        item.parts.map((p, i) => <Proposal key={i} part={p} />)
      )}
      {!editing && draft.status === "ready" && (proposed || (item.status === "error" && !rewrite)) && (
        <div className="ditem-actions">
          {proposed && (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setEditing(true)} data-testid="draft-edit">
              Edit
            </button>
          )}
          <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => void onChange({ drop: true })} data-testid="draft-drop">
            {rewrite ? "Keep the card as it is" : "Drop"}
          </button>
        </div>
      )}
    </li>
  );
}

export function DraftPage() {
  const { id } = useParams();
  const draftId = Number(id);
  const navigate = useNavigate();
  const [draft, setDraft] = useState<DeckDraft | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [deck, setDeck] = useState("");
  // The deck as typed and not yet sent: a poll leaves it alone, anything else follows the draft.
  const typing = useRef(false);
  const [feedback, setFeedback] = useState("");
  const [confirm, setConfirm] = useState(false);

  const load = useCallback(
    () =>
      api.deckDraft(draftId).then(
        (d) => {
          setDraft(d);
          setError(null);
          if (!typing.current) setDeck(d.deck);
        },
        (e) => setError(e),
      ),
    [draftId],
  );
  useEffect(() => {
    setDraft(null);
    void load();
  }, [load]);
  const writing = draft?.status === "pending";
  useEffect(() => {
    if (!writing) return;
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [writing, load]);

  const act = async (fn: () => Promise<DeckDraft>) => {
    setBusy(true);
    setActionError(null);
    try {
      const d = await fn();
      setDraft(d);
      typing.current = false;
      setDeck(d.deck);
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setActionError(null);
    try {
      if (deck.trim() && deck.trim() !== draft.deck) await api.changeDraft(draft.id, { deck: deck.trim() });
      const r = await api.saveDraft(draft.id);
      navigate(`/questions?q=${encodeURIComponent(r.deck && !r.rewritten ? term("deck", r.deck) : `qid:${r.card_ids.join(",")}`)}`);
    } catch (e) {
      setActionError(e);
      setBusy(false);
    }
  };

  if (error && !draft)
    return (
      <div className="dpage">
        <div className="crumbs">
          <Link to="/questions">Questions</Link>
        </div>
        <ErrorNote error={error} />
        <p className="muted">A draft is gone once it is saved or discarded.</p>
      </div>
    );
  if (!draft)
    return (
      <div className="dpage">
        <Spinner label="Opening the draft…" />
      </div>
    );
  const items = draft.items ?? [];
  const hasNew = draft.mode === "new" || items.some((i) => i.card_id === null);
  const proposed = items.filter((i) => i.status === "proposed");
  const ready = draft.status === "ready";
  return (
    <div className="dpage" data-testid="draft-page" data-status={draft.status}>
      <div className="crumbs">
        <Link to="/questions">Questions</Link> › Draft
      </div>
      <div className="page-head">
        <div>
          <h1>{draft.title}</h1>
          <p className="muted">
            {draft.mode === "new"
              ? `A new deck, written by Claude${draft.request.source_title ? `, from ${draft.request.source_title}` : ""}.`
              : draft.request.instructions
                ? `You asked: “${draft.request.instructions}”.`
                : "Claude's own reading of them."}{" "}
            Nothing changes in your cards until you save.
          </p>
        </div>
      </div>
      <ScreenIntro id="draft" title="Look the draft over">
        <p>
          Tick the cards to keep, change any of them, or drop them. Calculation and multiple-choice cards were <Term k="checked" />: one that failed is marked and left unticked, with what went wrong.
        </p>
        <p>You can also ask Claude for changes, referring to cards by number (drop #4, make #2 harder). Saving adds the ticked cards; a rewritten card keeps its schedule and past attempts.</p>
      </ScreenIntro>

      {writing && draft.job && (
        <div className="dwriting" data-testid="draft-writing">
          <JobCard job={draft.job} onChanged={() => void load()} />
          <p className="muted small">Claude is writing. This page updates by itself, and you can leave it: the draft waits under Questions.</p>
        </div>
      )}
      {writing && !draft.job && <Spinner label="Claude is writing…" />}
      {draft.status === "error" && (
        <div className="note note-bad dstopped" role="alert" data-testid="draft-error">
          <p>
            <b>The draft could not be written.</b> {draft.error}
          </p>
          <div className="actions">
            {draft.can_retry && (
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act(() => api.retryDraft(draft.id))} data-testid="draft-retry">
                Try again
              </button>
            )}
            <button type="button" className="btn" disabled={busy} onClick={() => setConfirm(true)}>
              Discard
            </button>
          </div>
        </div>
      )}
      {draft.note && (ready || items.length > 0) && (
        <blockquote className="dnote" data-testid="draft-note">
          <span className="field-label">Claude:</span> {draft.note}
        </blockquote>
      )}

      {items.length > 0 && (
        <>
          <div className="dsummary" data-testid="draft-summary">
            <span>
              {plural(draft.counts.proposed, "proposal")}
              {draft.counts.kept ? `, ${draft.counts.kept} kept as they are` : ""}
              {draft.counts.error ? `, ${draft.counts.error} could not be written` : ""}
              {draft.counts.flagged ? `, ${draft.counts.flagged} failed the check` : ""}.
            </span>
            {ready && proposed.length > 1 && (
              <span className="dsummary-tools">
                <button type="button" className="btn btn-small" disabled={busy} onClick={() => void act(() => api.changeDraft(draft.id, { checked: true }))}>
                  Tick all
                </button>
                <button type="button" className="btn btn-small" disabled={busy} onClick={() => void act(() => api.changeDraft(draft.id, { checked: false }))}>
                  Untick all
                </button>
              </span>
            )}
          </div>
          {hasNew && (
            <label className="field ddeck">
              <span>New cards go into the deck</span>
              <input
                className="input"
                value={deck}
                disabled={!ready || busy}
                onChange={(e) => {
                  typing.current = true;
                  setDeck(e.target.value);
                }}
                onBlur={() => {
                  if (deck.trim() && deck.trim() !== draft.deck) void act(() => api.changeDraft(draft.id, { deck: deck.trim() }));
                  else typing.current = false;
                }}
                data-testid="draft-deck"
              />
            </label>
          )}
          <ul className="ditems">
            {items.map((it) => (
              <ItemCard key={it.id} item={it} draft={draft} busy={busy} onChange={(body) => act(() => api.changeDraftItem(draft.id, it.id, body))} />
            ))}
          </ul>
        </>
      )}

      {draft.asks.length > 0 && (
        <ul className="dasks" aria-label="What you asked">
          {draft.asks.map((a, i) => (
            <li key={i}>
              <span className="field-label">You asked:</span> {a.feedback} <span className="muted small">{a.error ? `(failed: ${a.error})` : a.done ? "(done)" : "(Claude is on it)"}</span>
            </li>
          ))}
        </ul>
      )}
      {ready && (
        <form
          className="dask"
          onSubmit={(e) => {
            e.preventDefault();
            if (!feedback.trim()) return;
            void act(() => api.askDraft(draft.id, feedback.trim())).then(() => setFeedback(""));
          }}
        >
          <label className="field">
            <span>Ask Claude for changes</span>
            <textarea className="input" rows={2} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="e.g. drop #4; make #2 a calculation; add three on base rates" data-testid="draft-feedback" />
          </label>
          <button type="submit" className="btn" disabled={busy || !feedback.trim()} data-testid="draft-ask">
            Ask
          </button>
        </form>
      )}

      {actionError !== null && <ErrorNote error={actionError} />}
      {ready && (
        <div className="dfoot">
          <button type="button" className="btn btn-primary btn-large" disabled={busy || draft.counts.ticked === 0} onClick={() => void save()} data-testid="draft-save">
            {draft.counts.ticked === 0 ? "Nothing ticked" : saveLabel(draft)}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirm(true)} data-testid="draft-discard">
            Discard the draft
          </button>
        </div>
      )}
      {confirm && (
        <Modal title="Discard the draft" onClose={() => setConfirm(false)}>
          <p>Throw away every card in this draft? Your cards stay as they are.</p>
          <div className="actions">
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                try {
                  await api.discardDraft(draft.id);
                  navigate("/questions");
                } catch (e) {
                  setActionError(e);
                  setConfirm(false);
                }
              }}
              data-testid="draft-discard-ok"
            >
              Discard
            </button>
            <button type="button" className="btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
