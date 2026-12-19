// The browser's sidebar (Study Reader's browser.py Sidebar): saved searches, flags, decks (each
// deck with decks inside starts folded, except around the deck searched for or one just made or
// moved; New deck, and each deck's menu, a right-click or a long press: rename or move, a deck inside, delete when
// empty), tags, types and note types. A click searches for it; Ctrl or Cmd adds it to the search (AND), Shift
// offers it as an alternative (OR).
import { Dispatch, SetStateAction, useState } from "react";
import { api, CardDeck } from "../api";
import { useContextMenu } from "../components/ContextMenu";
import { ErrorNote, Modal } from "../components/controls";
import { plural } from "../lib/format";
import { FLAG_COLORS, FLAG_NAMES } from "../practice/CardAnswer";
import { TYPE_LABELS, TYPES } from "./cardData";
import { noteSearch, useNoteTypes } from "./noteTypes";

export const SAVED: [label: string, q: string][] = [
  ["Due", "is:due"],
  ["New", "is:new"],
  ["Learning", "is:learn"],
  ["Added today", "added:1"],
  ["Practised today", "rated:1"],
  ["Missed today", "rated:1:1"],
  ["Suspended", "is:suspended"],
  ["Reported", "is:reported"],
  ["All cards", ""],
];

/** A search term for a name, quoted when it holds a space. */
export const term = (key: string, value: string) => (/[\s"()]/.test(value) ? `"${key}:${value.replace(/"/g, '\\"')}"` : `${key}:${value}`);

export function combine(current: string, q: string, how: "replace" | "and" | "or"): string {
  const cur = current.trim();
  if (how === "replace" || !cur || !q) return q;
  return how === "and" ? `${cur} ${q}` : `(${cur}) OR ${q}`;
}

type OnPick = (q: string, how: "replace" | "and" | "or") => void;

function Entry({ label, q, active, onPick, count, dot, depth = 0, testid }: { label: string; q: string; active: boolean; onPick: OnPick; count?: number; dot?: string; depth?: number; testid?: string }) {
  return (
    <button
      type="button"
      className={`qside-entry${active ? " is-on" : ""}`}
      style={depth ? { paddingLeft: 10 + depth * 14 } : undefined}
      onClick={(e) => onPick(q, e.ctrlKey || e.metaKey ? "and" : e.shiftKey ? "or" : "replace")}
      data-testid={testid}
      title={q || "Every card"}
    >
      {dot && <span className="flag-dot" style={{ background: dot }} aria-hidden="true" />}
      <span className="qside-label">{label}</span>
      {count !== undefined && <span className="qside-count">{count}</span>}
    </button>
  );
}

type DeckDialog = { kind: "new"; parent: string } | { kind: "rename"; deck: CardDeck } | { kind: "delete"; deck: CardDeck };

/** A deck in the tree: a click searches for it; its menu renames or moves it, adds a deck inside, deletes it. */
function DeckRow({ deck: d, parent, folded, onFold, active, onPick, onDialog }: { deck: CardDeck; parent: boolean; folded: boolean; onFold: () => void; active: boolean; onPick: OnPick; onDialog: (d: DeckDialog) => void }) {
  const menu = useContextMenu(
    () => [
      { label: "Rename or move…", onSelect: () => onDialog({ kind: "rename", deck: d }), testid: `deck-rename-${d.id}` },
      { label: "New deck inside…", onSelect: () => onDialog({ kind: "new", parent: d.name }), testid: `deck-new-inside-${d.id}` },
      "-",
      { label: "Delete…", danger: true, onSelect: () => onDialog({ kind: "delete", deck: d }), testid: `deck-delete-${d.id}` },
    ],
    { title: d.name },
  );
  return (
    <div className="qside-deck" data-deck-id={d.id} {...menu}>
      {parent ? (
        <button type="button" className="qside-fold" aria-label={folded ? `Show the decks in ${d.short}` : `Hide the decks in ${d.short}`} aria-expanded={!folded} onClick={onFold} style={{ marginLeft: d.depth * 14 }}>
          {folded ? "▸" : "▾"}
        </button>
      ) : (
        <span className="qside-fold-space" style={{ marginLeft: d.depth * 14 }} />
      )}
      <Entry label={d.short} q={term("deck", d.name)} active={active} onPick={onPick} count={d.total} testid={`side-deck-${d.id}`} />
    </div>
  );
}

/** The decks a deck sits in, outermost first: "A::B::C" → ["A", "A::B"]. */
const ancestors = (name: string) => name.split("::").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("::"));

/** The sidebar's unfolded decks, by name; held by the page, so a phone's sidebar, a dialog closed and opened again, keeps them. */
export type Unfolded = [Set<string>, Dispatch<SetStateAction<Set<string>>>];

export function Sidebar({ query, onPick, decks, tags, onDecksChanged, unfolded: [unfolded, setUnfolded] }: { query: string; onPick: OnPick; decks: CardDeck[]; tags: string[]; onDecksChanged: () => void; unfolded: Unfolded }) {
  const [dialog, setDialog] = useState<DeckDialog | null>(null);
  const noteTypes = useNoteTypes();
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [allTags, setAllTags] = useState(false);
  const searched = decks.find((d) => query.trim() === term("deck", d.name))?.name ?? "";
  const isOpen = (n: string) => unfolded.has(n) || ancestors(searched).includes(n);
  const hidden = (d: CardDeck) => ancestors(d.name).some((n) => !isOpen(n));
  const reveal = (n: string) => setUnfolded((u) => new Set([...u, ...ancestors(n.trim())]));
  const toggle = (n: string) => setUnfolded((u) => (u.has(n) ? new Set([...u].filter((x) => x !== n)) : new Set([...u, n])));
  const open = (d: DeckDialog) => {
    setError(null);
    setName(d.kind === "rename" ? d.deck.name : d.kind === "new" && d.parent ? `${d.parent}::` : "");
    setDialog(d);
  };
  const run = async (fn: () => Promise<unknown>, show?: string) => {
    setError(null);
    try {
      await fn();
      if (show) reveal(show);
      setDialog(null);
      onDecksChanged();
    } catch (e) {
      setError(e);
    }
  };
  const shownTags = allTags ? tags : tags.slice(0, 30);
  return (
    <nav className="qside" aria-label="Browse cards">
      <div className="qside-group">
        {SAVED.map(([label, q]) => (
          <Entry key={label} label={label} q={q} active={query.trim() === q} onPick={onPick} testid={`side-${label.toLowerCase().replace(/\s+/g, "-")}`} />
        ))}
      </div>
      <div className="qside-group">
        <div className="qside-head">Flags</div>
        <div className="qside-flags">
          {[1, 2, 3, 4, 5, 6, 7].map((n) => (
            <button key={n} type="button" className={`qside-flag${query.trim() === `flag:${n}` ? " is-on" : ""}`} aria-label={`${FLAG_NAMES[n]} flag`} title={`${FLAG_NAMES[n]} flag`} onClick={(e) => onPick(`flag:${n}`, e.ctrlKey || e.metaKey ? "and" : e.shiftKey ? "or" : "replace")}>
              <span className="flag-dot" style={{ background: FLAG_COLORS[n] }} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
      <div className="qside-group">
        <div className="qside-head">
          Decks
          <button type="button" className="btn btn-ghost btn-small" onClick={() => open({ kind: "new", parent: "" })} data-testid="deck-new">
            New deck
          </button>
        </div>
        {decks.filter((d) => !hidden(d)).map((d) => (
          <DeckRow
            key={d.id}
            deck={d}
            parent={decks.some((x) => x.parent_id === d.id)}
            folded={!isOpen(d.name)}
            onFold={() => toggle(d.name)}
            active={query.trim() === term("deck", d.name)}
            onPick={onPick}
            onDialog={open}
          />
        ))}
      </div>
      {tags.length > 0 && (
        <div className="qside-group">
          <div className="qside-head">Tags</div>
          {shownTags.map((t) => (
            <Entry key={t} label={t} q={term("tag", t)} active={query.trim() === term("tag", t)} onPick={onPick} />
          ))}
          {tags.length > 30 && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => setAllTags((a) => !a)}>
              {allTags ? "Fewer tags" : `All ${tags.length} tags`}
            </button>
          )}
        </div>
      )}
      <div className="qside-group">
        <div className="qside-head">Types</div>
        {TYPES.map((t) => (
          <Entry key={t} label={TYPE_LABELS[t]} q={`type:${t}`} active={query.trim() === `type:${t}`} onPick={onPick} />
        ))}
        {noteTypes.map((n) => (
          <Entry key={`nt${n.id}`} label={n.name} q={noteSearch(n.name)} active={query.trim() === noteSearch(n.name)} onPick={onPick} />
        ))}
      </div>

      {dialog?.kind === "new" && (
        <Modal title={dialog.parent ? `New deck in ${dialog.parent}` : "New deck"} onClose={() => setDialog(null)}>
          <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(() => api.createDeck(name), name))}>
            <label className="field">
              <span>Name</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Parent::Child nests it" autoFocus data-testid="deck-name" />
            </label>
            {error !== null && <ErrorNote error={error} />}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={!name.replace(/:/g, "").trim()} data-testid="deck-save">
                Create
              </button>
              <button className="btn" type="button" onClick={() => setDialog(null)}>
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      )}
      {dialog?.kind === "rename" && (
        <Modal title={`Rename or move ${dialog.deck.short}`} onClose={() => setDialog(null)}>
          <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(() => api.renameDeck(dialog.deck.id, name), name))}>
            <label className="field">
              <span>Full name (Parent::Child)</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus data-testid="deck-name" />
            </label>
            {error !== null && <ErrorNote error={error} />}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={!name.trim() || name.trim() === dialog.deck.name} data-testid="deck-save">
                Save
              </button>
              <button className="btn" type="button" onClick={() => setDialog(null)}>
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      )}
      {dialog?.kind === "delete" && (
        <Modal title={`Delete ${dialog.deck.short}`} onClose={() => setDialog(null)}>
          {dialog.deck.total > 0 ? (
            <p data-testid="deck-not-empty">
              {dialog.deck.name} holds {plural(dialog.deck.total, "card")}. Only an empty deck can be deleted: move or delete its cards first.
            </p>
          ) : (
            <p>Delete the empty deck {dialog.deck.name}{decks.some((x) => x.parent_id === dialog.deck.id) ? " and the empty decks inside it" : ""}?</p>
          )}
          {error !== null && <ErrorNote error={error} />}
          <div className="actions">
            {dialog.deck.total > 0 ? (
              <button type="button" className="btn btn-primary" onClick={() => (onPick(term("deck", dialog.deck.name), "replace"), setDialog(null))}>
                Show its cards
              </button>
            ) : (
              <button type="button" className="btn btn-danger" onClick={() => void run(() => api.deleteDeck(dialog.deck.id))} data-testid="deck-delete-ok">
                Delete
              </button>
            )}
            <button className="btn" type="button" onClick={() => setDialog(null)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </nav>
  );
}
