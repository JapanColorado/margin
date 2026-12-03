// A card's actions in Practice: Suspend, Flag and Edit (a small dialog for its fields, deck and tags;
// the full question browser comes later). All through the cards API (PATCH /api/cards/{id}).
import { useEffect, useState } from "react";
import { api, CardDetail, CardFields, CardPatch, CardType, PracticeCard } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { errText } from "../lib/format";
import { FLAG_COLORS, FLAG_NAMES } from "./CardAnswer";

export function CardActions({ card, onChanged, answered }: { card: PracticeCard; onChanged: () => void; answered: boolean }) {
  const [flags, setFlags] = useState(false);
  const [editing, setEditing] = useState(false);
  const [flag, setFlag] = useState(card.flag);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setFlag(card.flag), [card.id, card.flag]);

  const patch = async (body: CardPatch) => {
    setBusy(true);
    setError(null);
    try {
      await api.editCard(card.id, body);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="card-actions">
      <button
        type="button"
        className="btn btn-ghost btn-small"
        disabled={busy}
        title="Leave this card out of practice until you take the suspension off in the question browser"
        onClick={async () => {
          if (await patch({ suspended: true })) onChanged();
        }}
        data-testid="card-suspend"
      >
        Suspend
      </button>
      <span className="flag-wrap">
        <button type="button" className={`btn btn-ghost btn-small${flags ? " is-on" : ""}`} aria-expanded={flags} disabled={busy} onClick={() => setFlags((f) => !f)} data-testid="card-flag">
          {flag ? <span className="flag-dot" style={{ background: FLAG_COLORS[flag] }} aria-hidden="true" /> : null}
          Flag
        </button>
        {flags && (
          <span className="flag-pick" role="group" aria-label="Flag colour" data-testid="flag-pick">
            {[1, 2, 3, 4, 5, 6, 7].map((n) => (
              <button
                key={n}
                type="button"
                className={`flag-btn${flag === n ? " is-on" : ""}`}
                style={{ background: FLAG_COLORS[n] }}
                aria-label={`${FLAG_NAMES[n]} flag`}
                aria-pressed={flag === n}
                onClick={async () => {
                  setFlags(false);
                  if (await patch({ flag: n })) setFlag(n);
                }}
              />
            ))}
            <button
              type="button"
              className="flag-btn flag-none"
              aria-label="No flag"
              onClick={async () => {
                setFlags(false);
                if (await patch({ flag: 0 })) setFlag(0);
              }}
            >
              ✕
            </button>
          </span>
        )}
      </span>
      <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => setEditing(true)} data-testid="card-edit">
        Edit
      </button>
      {error && <span className="field-error">{error}</span>}
      {editing && (
        <EditDialog
          cardId={card.id}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            // An answered card stays as it was answered; one not yet answered is shown again as edited.
            if (!answered) onChanged();
          }}
        />
      )}
    </span>
  );
}

type Draft = Record<string, string>;

/** The fields a dialog edits, by type: [field, label, rows]. */
const FIELDS: Record<CardType, [string, string, number][]> = {
  self_check: [["front", "Front", 3], ["back", "Back", 3], ["extra", "Extra (shown with the answer)", 2]],
  both_ways: [["front", "Front", 3], ["back", "Back", 3], ["extra", "Extra (shown with the answer)", 2]],
  fill_in: [["text", "Text, with blanks as {{c1::answer}} or {{c1::answer::hint}}", 4], ["extra", "Extra (shown with the answer)", 2]],
  image_labels: [["header", "Question", 2], ["extra", "Extra (shown with the answer)", 2]],
  choice: [["question", "Question", 3], ["choices", "Choices, one a line", 4], ["explanation", "Explanation", 2]],
  truefalse: [["question", "Question", 3], ["explanation", "Explanation", 2]],
  calculation: [["question", "Question", 3], ["answer", "Answer (a number or an expression)", 1], ["unit", "Unit", 1], ["explanation", "Explanation", 2]],
  short_answer: [["question", "Question", 3], ["answer", "Model answer", 3], ["rubric", "What a full answer covers, a point a line", 3], ["explanation", "Explanation", 2]],
};

function draftOf(c: CardDetail): Draft {
  const f = c.fields as unknown as Record<string, unknown>;
  const out: Draft = {};
  for (const [k] of FIELDS[c.type]) out[k] = k === "choices" ? ((f.choices as string[] | undefined) ?? []).join("\n") : f[k] === undefined || f[k] === null ? "" : String(f[k]);
  if (c.type === "choice" || c.type === "truefalse") out.answer = String(f.answer ?? (c.type === "truefalse" ? "true" : "0"));
  return out;
}

function fieldsOf(c: CardDetail, d: Draft): CardFields {
  const f = { ...(c.fields as unknown as Record<string, unknown>) };
  for (const [k] of FIELDS[c.type]) f[k] = k === "choices" ? d.choices.split("\n").map((x) => x.trim()).filter(Boolean) : d[k];
  if (c.type === "choice") f.answer = Number(d.answer);
  if (c.type === "truefalse") f.answer = d.answer === "true";
  return f as unknown as CardFields;
}

function EditDialog({ cardId, onClose, onSaved }: { cardId: number; onClose: () => void; onSaved: () => void }) {
  const [card, setCard] = useState<CardDetail | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [deck, setDeck] = useState("");
  const [tags, setTags] = useState("");
  const [decks, setDecks] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.card(cardId).then(
      (c) => {
        setCard(c);
        setDraft(draftOf(c));
        setDeck(c.deck.name);
        setTags(c.tags.join(" "));
      },
      setError,
    );
    api.decks().then((ds) => setDecks(ds.map((d) => d.name)), () => undefined);
  }, [cardId]);

  const save = async () => {
    if (!card) return;
    setBusy(true);
    setError(null);
    try {
      await api.editCard(card.id, { fields: fieldsOf(card, draft), deck: deck.trim() || card.deck.name, tags: tags.split(/\s+/).filter(Boolean) });
      onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const choices = (draft.choices ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
  return (
    <Modal title="Edit card" onClose={onClose} wide>
      {!card ? (
        error ? <ErrorNote error={error} /> : <Spinner />
      ) : (
        <form
          className="stack card-edit"
          data-testid="card-edit-dialog"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {FIELDS[card.type].map(([k, label, rows]) => (
            <label key={k} className="field">
              <span className="field-label">{label}</span>
              {rows > 1 ? (
                <textarea className="input" rows={rows} value={draft[k] ?? ""} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} data-field={k} />
              ) : (
                <input className="input" value={draft[k] ?? ""} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} data-field={k} />
              )}
            </label>
          ))}
          {card.type === "choice" && (
            <label className="field">
              <span className="field-label">The right choice</span>
              <select className="input" value={draft.answer} onChange={(e) => setDraft({ ...draft, answer: e.target.value })}>
                {choices.map((c, i) => (
                  <option key={i} value={i}>
                    {String.fromCharCode(65 + i)}. {c.slice(0, 60)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {card.type === "truefalse" && (
            <label className="field">
              <span className="field-label">The answer</span>
              <select className="input" value={draft.answer} onChange={(e) => setDraft({ ...draft, answer: e.target.value })}>
                <option value="true">True</option>
                <option value="false">False</option>
              </select>
            </label>
          )}
          <label className="field">
            <span className="field-label">Deck</span>
            <input className="input" list="card-edit-decks" value={deck} onChange={(e) => setDeck(e.target.value)} data-field="deck" />
            <datalist id="card-edit-decks">
              {decks.map((d) => (
                <option key={d} value={d} />
              ))}
            </datalist>
          </label>
          <label className="field">
            <span className="field-label">Tags, separated by spaces</span>
            <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} data-field="tags" />
          </label>
          {error !== null && <ErrorNote error={error} />}
          <div className="actions">
            <button className="btn btn-primary" type="submit" disabled={busy} data-testid="card-edit-save">
              Save
            </button>
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

