// The browser's sidebar (Study Reader's browser.py Sidebar): saved searches, flags, decks (with
// their management: new, rename or move, delete when empty), tags and types. A click searches for
// it; Ctrl or Cmd adds it to the search (AND), Shift offers it as an alternative (OR).
import { useState } from "react";
import { api, CardDeck } from "../api";
import { ErrorNote, Modal } from "../components/controls";
import { plural } from "../lib/format";
import { FLAG_COLORS, FLAG_NAMES } from "../practice/CardAnswer";
import { TYPE_LABELS, TYPES } from "./cardData";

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

export function Sidebar({ query, onPick, decks, tags, onDecksChanged }: { query: string; onPick: OnPick; decks: CardDeck[]; tags: string[]; onDecksChanged: () => void }) {
  const [dialog, setDialog] = useState<DeckDialog | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [folded, setFolded] = useState<Set<number>>(new Set());
  const [allTags, setAllTags] = useState(false);
  const [menu, setMenu] = useState<number | null>(null);
  const hidden = (d: CardDeck) => decks.some((p) => folded.has(p.id) && d.name.startsWith(p.name + "::"));
  const open = (d: DeckDialog) => {
    setError(null);
    setMenu(null);
    setName(d.kind === "rename" ? d.deck.name : d.kind === "new" && d.parent ? `${d.parent}::` : "");
    setDialog(d);
  };
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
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
        {decks.filter((d) => !hidden(d)).map((d) => {
          const parent = decks.some((x) => x.parent_id === d.id);
          return (
            <div key={d.id} className="qside-deck">
              {parent ? (
                <button type="button" className="qside-fold" aria-label={folded.has(d.id) ? `Show the decks in ${d.short}` : `Hide the decks in ${d.short}`} aria-expanded={!folded.has(d.id)} onClick={() => setFolded((f) => new Set(f.has(d.id) ? [...f].filter((x) => x !== d.id) : [...f, d.id]))} style={{ marginLeft: d.depth * 14 }}>
                  {folded.has(d.id) ? "▸" : "▾"}
                </button>
              ) : (
                <span className="qside-fold-space" style={{ marginLeft: d.depth * 14 }} />
              )}
              <Entry label={d.short} q={term("deck", d.name)} active={query.trim() === term("deck", d.name)} onPick={onPick} count={d.total} testid={`side-deck-${d.id}`} />
              <button
                type="button"
                className={`qside-more${menu === d.id ? " is-on" : ""}`}
                aria-label={`What to do with ${d.short}`}
                aria-expanded={menu === d.id}
                title="Rename, move, add a deck inside, delete"
                onClick={() => setMenu(menu === d.id ? null : d.id)}
                data-testid={`deck-menu-${d.id}`}
              >
                ⋯
              </button>
              {menu === d.id && (
                <div className="qside-menu-list" style={{ marginLeft: 20 + d.depth * 14 }}>
                  <button type="button" className="btn btn-ghost btn-small" onClick={() => open({ kind: "rename", deck: d })} data-testid={`deck-rename-${d.id}`}>
                    Rename or move
                  </button>
                  <button type="button" className="btn btn-ghost btn-small" onClick={() => open({ kind: "new", parent: d.name })}>
                    New deck inside
                  </button>
                  <button type="button" className="btn btn-ghost btn-small" onClick={() => open({ kind: "delete", deck: d })} data-testid={`deck-delete-${d.id}`}>
                    Delete
                  </button>
                </div>
              )}
            </div>
          );
        })}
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
      </div>

      {dialog?.kind === "new" && (
        <Modal title={dialog.parent ? `A new deck in ${dialog.parent}` : "A new deck"} onClose={() => setDialog(null)}>
          <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(() => api.createDeck(name)))}>
            <label className="field">
              <span>Name (Parent::Child puts it inside another deck)</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus data-testid="deck-name" />
            </label>
            {error !== null && <ErrorNote error={error} />}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={!name.replace(/:/g, "").trim()} data-testid="deck-save">
                Make the deck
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
          <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(() => api.renameDeck(dialog.deck.id, name)))}>
            <label className="field">
              <span>Its full name: change the part before :: to move it, with the decks inside it</span>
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
              {dialog.deck.name} holds {plural(dialog.deck.total, "card")}. Move them to another deck, or delete them, first: a deck is deleted only when it is empty, so its cards' history can't go with it by
              accident.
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
