// Cards (/cards): every card (Study Reader's browser.py). Anki-style search with a sidebar of saved
// searches, flags, decks, tags and types; a sortable table with the owner's columns, a page of 100
// at a time; the full editor beside it (or over it on a small screen); bulk actions on a
// selection (Change note type among them); and the ways in: Add card, Make a deck with Claude,
// Migrate from Anki, and the note types' own page. On a phone the
// table is a list and the sidebar a drawer. A row's menu (right-click, or a long press on a phone)
// has the actions on its card, or on the selection when the row is in one.
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, CardBulkBody, CardDeck, CardListPage, CardRow, DeckDraft } from "../api";
import { MenuItem, useContextMenu } from "../components/ContextMenu";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { MathText, mathSource } from "../components/MathText";
import { plural } from "../lib/format";
import { FLAG_COLORS, FLAG_NAMES } from "../practice/CardAnswer";
import { CardEditorPanel, NewCardPanel } from "../questions/CardEditor";
import { ChangeNoteTypeDialog } from "../questions/ChangeNoteType";
import { reloadNoteTypes, useNoteTypes } from "../questions/noteTypes";
import { Column, COLUMNS, ColumnKey, DEFAULT_COLUMNS, loadView, saveView } from "../questions/columns";
import { ImproveDialog, MakeDeckDialog } from "../questions/MakeDeck";
import { ForgetDialog, SetDueDialog } from "../questions/Reschedule";
import { SearchHelp } from "../questions/SearchHelp";
import { combine, Sidebar } from "../questions/Sidebar";
import "../styles/questions.css";

const PAGE = 100;
const PLACEHOLDER = "Search: words, deck:Physics, tag:exam, is:due …";
const PLACEHOLDER_SHORT = "deck:Physics, tag:exam, is:due …";

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const change = () => setOn(mq.matches);
    change();
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, [query]);
  return on;
}

function DraftsLine({ drafts }: { drafts: DeckDraft[] }) {
  if (!drafts.length) return null;
  return (
    <section className="qdrafts" aria-label="Drafts" data-testid="drafts-line">
      <span className="field-label">Drafts</span>
      {drafts.map((d) => (
        <Link key={d.id} className="qdraft-chip" to={`/cards/drafts/${d.id}`} data-testid={`draft-link-${d.id}`}>
          <span className={`qdot is-${d.status}`} aria-hidden="true" />
          <span className="qdraft-title">{d.title}</span>
          <span className="muted small">{d.status === "pending" ? "being written" : d.status === "error" ? "stopped" : plural(d.counts.proposed + d.counts.kept, "card")}</span>
        </Link>
      ))}
    </section>
  );
}

type Bulk = "move" | "add_tags" | "remove_tags" | "due" | "forget" | "delete" | "improve" | "note_type";

/**
 * What can be done to some cards: the bulk bar's actions on the selection, and a row's menu (on
 * one card, or on the selection when the row is in it). `ask` opens an action's dialog, `quick`
 * runs one that needs none; render `dialog`, and `error` where a quick action's failure shows.
 */
function useCardActions(onDone: (msg: string, ids: number[], deleted: boolean) => void) {
  const [dialog, setDialog] = useState<{ kind: Bulk; ids: number[] } | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [decks, setDecks] = useState<string[]>([]);
  const run = async (ids: number[], body: Omit<CardBulkBody, "ids">, msg: (changed: number) => string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.bulkCards({ ids, ...body });
      setDialog(null);
      onDone(msg(r.changed), ids, body.action === "delete");
    } catch (e) {
      setError(e);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  const quiet = (p: Promise<unknown>) => void p.catch(() => undefined);
  const ask = (kind: Bulk, ids: number[]) => {
    setText("");
    setError(null);
    setDialog({ kind, ids });
    if (kind === "move" && !decks.length) api.decks().then((ds) => setDecks(ds.map((x) => x.name)), () => undefined);
  };
  const quick = (ids: number[], body: Omit<CardBulkBody, "ids">, msg: (changed: number) => string) => quiet(run(ids, body, msg));
  const fixed = async (id: number) => {
    setBusy(true);
    setError(null);
    try {
      await api.resolveCardReports(id);
      onDone("The report was marked fixed.", [id], false);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const tags = text.split(/\s+/).filter(Boolean);
  const close = () => setDialog(null);
  let shown: ReactNode = null;
  if (dialog) {
    const { kind, ids } = dialog;
    const n = ids.length;
    if (kind === "move" || kind === "add_tags" || kind === "remove_tags")
      shown = (
        <Modal title={kind === "move" ? `Move ${plural(n, "card")}` : kind === "add_tags" ? `Add tags to ${plural(n, "card")}` : `Remove tags from ${plural(n, "card")}`} onClose={close}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              quiet(
                kind === "move"
                  ? run(ids, { action: "move", deck: text.trim() }, (c) => `${plural(c, "card")} moved to ${text.trim()}.`)
                  : run(ids, { action: kind, tags }, (c) => `${kind === "add_tags" ? "Tags added to" : "Tags removed from"} ${plural(c, "card")}.`),
              );
            }}
            data-testid="bulk-dialog"
          >
            <label className="field">
              <span>{kind === "move" ? "Deck" : "Tags"}</span>
              <input className="input" list={kind === "move" ? "bulk-decks" : undefined} value={text} onChange={(e) => setText(e.target.value)} placeholder={kind === "move" ? "A new name makes a deck; Parent::Child nests it" : "Separated by spaces"} autoFocus data-testid="bulk-text" />
              {kind === "move" && (
                <datalist id="bulk-decks">
                  {decks.map((d) => (
                    <option key={d} value={d} />
                  ))}
                </datalist>
              )}
            </label>
            {error !== null && <ErrorNote error={error} />}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={busy || (kind === "move" ? !text.trim() : !tags.length)} data-testid="bulk-ok">
                {kind === "move" ? "Move" : kind === "add_tags" ? "Add" : "Remove"}
              </button>
              <button className="btn" type="button" onClick={close}>
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      );
    else if (kind === "due") shown = <SetDueDialog count={n} onClose={close} onSet={(a, b) => run(ids, { action: "set_due", days_from: a, days_to: b }, (c) => `${plural(c, "card")} rescheduled.`)} />;
    else if (kind === "forget") shown = <ForgetDialog count={n} onClose={close} onForget={() => run(ids, { action: "forget" }, (c) => `${plural(c, "card")} made new again.`)} />;
    else if (kind === "improve") shown = <ImproveDialog cardIds={ids} onClose={close} />;
    else if (kind === "note_type")
      shown = (
        <ChangeNoteTypeDialog
          cardIds={ids}
          onClose={close}
          onDone={(msg) => {
            setDialog(null);
            onDone(msg, ids, false);
          }}
        />
      );
    else
      shown = (
        <Modal title={`Delete ${plural(n, "card")}`} onClose={close}>
          <p>Delete {n === 1 ? "this card" : `these ${n} cards`} and their past attempts? This can't be undone.</p>
          {error !== null && <ErrorNote error={error} />}
          <div className="actions">
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => quiet(run(ids, { action: "delete" }, (c) => `${plural(c, "card")} deleted.`))} data-testid="bulk-delete-ok">
              Delete
            </button>
            <button type="button" className="btn" onClick={close}>
              Cancel
            </button>
          </div>
        </Modal>
      );
  }
  return { ask, quick, fixed, busy, error: dialog ? null : error, dialog: shown };
}
type CardActions = ReturnType<typeof useCardActions>;

/** A row's menu: the actions on its card (`one`), or on the selection it is in (`one` null). */
function cardMenu(actions: CardActions, ids: number[], one: CardRow | null, edit: () => void): MenuItem[] {
  const { ask, quick, fixed, busy } = actions;
  const suspend = (on: boolean): MenuItem => ({
    label: on ? "Suspend" : "Unsuspend",
    disabled: busy,
    onSelect: () => quick(ids, { action: on ? "suspend" : "unsuspend" }, (c) => (on ? `${plural(c, "card")} suspended.` : `${plural(c, "card")} back in practice.`)),
    testid: on ? "card-suspend" : "card-unsuspend",
  });
  // A new card has no due date to set or schedule to forget.
  const learnt = !one || one.state !== "new";
  return [
    one && { label: "Edit", onSelect: edit, testid: "card-edit" },
    "-",
    one ? suspend(!one.suspended) : suspend(true),
    !one && suspend(false),
    one?.reported && { label: "Mark fixed", disabled: busy, onSelect: () => void fixed(one.id), testid: "card-fixed" },
    { label: "Move to deck…", onSelect: () => ask("move", ids), testid: "card-move" },
    { label: "Add tags…", onSelect: () => ask("add_tags", ids), testid: "card-tag" },
    (!one || one.tags.length > 0) && { label: "Remove tags…", onSelect: () => ask("remove_tags", ids), testid: "card-untag" },
    learnt && { label: "Set due date…", onSelect: () => ask("due", ids), testid: "card-due" },
    learnt && { label: "Forget…", onSelect: () => ask("forget", ids), testid: "card-forget" },
    { label: "Improve with Claude…", onSelect: () => ask("improve", ids), testid: "card-improve" },
    { label: "Change note type…", onSelect: () => ask("note_type", ids), testid: "card-note-type" },
    "-",
    { label: "Delete…", danger: true, onSelect: () => ask("delete", ids), testid: "card-delete" },
  ];
}

/** The selection's own controls: how many, Select all, Clear, and every action on them (a selected row's menu has the same). */
function BulkBar({ ids, total, allSelected, actions, onSelectAll, onClear }: { ids: number[]; total: number; allSelected: boolean; actions: CardActions; onSelectAll: () => void; onClear: () => void }) {
  const n = ids.length;
  const { ask, quick, busy } = actions;
  return (
    <div className="qbulk" role="region" aria-label="Selected cards" data-testid="bulk-bar">
      <div className="qbulk-count">
        <b>{plural(n, "card")} selected</b>
        {!allSelected && total > n && (
          <button type="button" className="btn btn-ghost btn-small" onClick={onSelectAll} data-testid="select-all">
            Select all {total.toLocaleString()}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-small" onClick={onClear} data-testid="select-clear">
          Clear
        </button>
      </div>
      <div className="qbulk-actions">
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => quick(ids, { action: "suspend" }, (c) => `${plural(c, "card")} suspended.`)} data-testid="bulk-suspend">
          Suspend
        </button>
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => quick(ids, { action: "unsuspend" }, (c) => `${plural(c, "card")} back in practice.`)}>
          Unsuspend
        </button>
        <label className="qbulk-flag">
          <span className="sr-only">Flag</span>
          <select
            className="input"
            value=""
            disabled={busy}
            onChange={(e) => {
              const f = Number(e.target.value);
              quick(ids, { action: "flag", flag: f }, (c) => (f ? `${plural(c, "card")} flagged ${FLAG_NAMES[f].toLowerCase()}.` : `Flag taken off ${plural(c, "card")}.`));
            }}
            data-testid="bulk-flag"
          >
            <option value="" disabled>
              Flag…
            </option>
            {[1, 2, 3, 4, 5, 6, 7].map((f) => (
              <option key={f} value={f}>
                {FLAG_NAMES[f]}
              </option>
            ))}
            <option value={0}>No flag</option>
          </select>
        </label>
        <button type="button" className="btn btn-small" onClick={() => ask("move", ids)} data-testid="bulk-move">
          Move
        </button>
        <button type="button" className="btn btn-small" onClick={() => ask("add_tags", ids)} data-testid="bulk-tag">
          Add tags
        </button>
        <button type="button" className="btn btn-small" onClick={() => ask("remove_tags", ids)}>
          Remove tags
        </button>
        <button type="button" className="btn btn-small" onClick={() => ask("due", ids)} data-testid="bulk-due">
          Set due date
        </button>
        <button type="button" className="btn btn-small" onClick={() => ask("forget", ids)} data-testid="bulk-forget">
          Forget
        </button>
        <button type="button" className="btn btn-small" onClick={() => ask("improve", ids)} data-testid="bulk-improve">
          Improve
        </button>
        <button type="button" className="btn btn-small" onClick={() => ask("note_type", ids)} data-testid="bulk-note-type">
          Change note type
        </button>
        <button type="button" className="btn btn-small btn-danger" onClick={() => ask("delete", ids)} data-testid="bulk-delete">
          Delete
        </button>
      </div>
    </div>
  );
}

function ColumnsMenu({ shown, setShown }: { shown: ColumnKey[]; setShown: (c: ColumnKey[]) => void }) {
  return (
    <details className="qcolumns">
      <summary className="btn btn-small" data-testid="columns-menu">
        Columns
      </summary>
      <div className="qcolumns-list" data-testid="columns-list">
        {COLUMNS.map((c) => (
          <label key={c.key} className="check-row">
            <input
              type="checkbox"
              checked={shown.includes(c.key)}
              disabled={shown.length === 1 && shown.includes(c.key)}
              onChange={(e) => setShown(e.target.checked ? COLUMNS.map((x) => x.key).filter((k) => k === c.key || shown.includes(k)) : shown.filter((k) => k !== c.key))}
              data-column={c.key}
            />
            <span>{c.label}</span>
          </label>
        ))}
        <button type="button" className="btn btn-ghost btn-small" onClick={() => setShown(DEFAULT_COLUMNS)}>
          Default columns
        </button>
      </div>
    </details>
  );
}

const rowTone = (r: CardRow) => (r.reported ? " is-reported" : r.suspended ? " is-suspended" : "");
const LATEST_FIRST = new Set(["added", "modified", "reviewed"]);

interface RowProps {
  r: CardRow;
  index: number;
  isOpen: boolean;
  isSelected: boolean;
  /** The row's menu: its items (built when it opens) and its heading. */
  menu: { items: () => MenuItem[]; title: string };
  onOpen: () => void;
  onToggle: (index: number, shift: boolean) => void;
}

/** A card on a phone: its box, then the card (a tap opens it in the editor); its menu by a long press. */
function ListRow({ r, index, isOpen, isSelected, menu, onOpen, onToggle, dueText }: RowProps & { dueText: (r: CardRow) => string }) {
  const props = useContextMenu(menu.items, { title: menu.title });
  return (
    <li className={`qlist-item${isOpen ? " is-open" : ""}${isSelected ? " is-selected" : ""}${rowTone(r)}`} data-card-id={r.id} {...props}>
      <label className="qlist-check">
        <input type="checkbox" checked={isSelected} onChange={(e) => onToggle(index, (e.nativeEvent as MouseEvent).shiftKey)} aria-label={`Select: ${mathSource(r.question).slice(0, 60)}`} />
      </label>
      <button type="button" className="qlist-body" onClick={onOpen} data-testid={`card-row-${r.id}`}>
        <span className="qlist-q">
          {r.flag > 0 && <span className="flag-dot" style={{ background: FLAG_COLORS[r.flag] }} aria-label={`${FLAG_NAMES[r.flag]} flag`} />}
          {r.question ? <MathText text={r.question} /> : "(no text)"}
        </span>
        {r.answer && (
          <span className="qlist-a">
            <MathText text={r.answer} />
          </span>
        )}
        <span className="qlist-meta">
          {r.deck.name} · {dueText(r)}
          {r.reported ? " · reported" : r.suspended ? " · suspended" : ""}
        </span>
      </button>
    </li>
  );
}

/** A card in the table: a click opens it in the editor, a right-click its menu. */
function TableRow({ r, index, isOpen, isSelected, menu, onOpen, onToggle, columns }: RowProps & { columns: Column[] }) {
  const props = useContextMenu(menu.items, { title: menu.title });
  return (
    <tr className={`${isOpen ? "is-open" : ""}${isSelected ? " is-selected" : ""}${rowTone(r)}`} onClick={onOpen} data-testid={`card-row-${r.id}`} data-card-id={r.id} {...props}>
      <td className="qcheck" onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" checked={isSelected} onChange={(e) => onToggle(index, (e.nativeEvent as MouseEvent).shiftKey)} aria-label={`Select: ${mathSource(r.question).slice(0, 60)}`} />
      </td>
      {columns.map((c) => (
        <td key={c.key} className={`${c.num ? "num" : ""}${c.wide ? " wide" : ""}`}>
          {c.wide ? (
            <div className="qclamp">
              {c.key === "question" && r.flag > 0 && <span className="flag-dot" style={{ background: FLAG_COLORS[r.flag] }} aria-label={`${FLAG_NAMES[r.flag]} flag`} />}
              <MathText text={c.text(r)} />
            </div>
          ) : (
            c.text(r)
          )}
        </td>
      ))}
    </tr>
  );
}

export function QuestionsPage() {
  const [params, setParams] = useSearchParams();
  const phone = useMedia("(max-width: 720px)");
  const roomy = useMedia("(min-width: 1180px)");
  const [view, setView] = useState(loadView);
  const query = params.get("q") ?? "";
  const [typed, setTyped] = useState(query);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<CardListPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [decks, setDecks] = useState<CardDeck[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<DeckDraft[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [allSelected, setAllSelected] = useState(false);
  const [message, setMessage] = useState("");
  const [help, setHelp] = useState(false);
  const [browse, setBrowse] = useState(false);
  const [adding, setAdding] = useState(false);
  const [making, setMaking] = useState(false);
  // Bumped to read the open card again after a row's menu changed it.
  const [rev, setRev] = useState(0);
  const last = useRef<number | null>(null);
  // The Type column names a note type's cards by it (read afresh here, as an Anki import may have
  // brought some, and the table redraws when it arrives).
  useNoteTypes();
  useEffect(() => void reloadNoteTypes(), []);
  const open = Number(params.get("card")) || null;

  const setParam = useCallback(
    (key: string, value: string | null, replace = true) =>
      setParams(
        (p) => {
          const next = new URLSearchParams(p);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace },
      ),
    [setParams],
  );
  const setQuery = useCallback(
    (q: string) => {
      setTyped(q);
      setParam("q", q);
    },
    [setParam],
  );
  const setOpen = (id: number | null) => setParam("card", id ? String(id) : null, false);

  // Typing searches after a pause, as Study Reader's box does; Enter at once.
  useEffect(() => {
    if (typed === query) return;
    const t = window.setTimeout(() => setQuery(typed), 450);
    return () => window.clearTimeout(t);
  }, [typed, query, setQuery]);

  // Every deck with decks inside starts folded (the sidebar's own docstring).
  const unfolded = useState<Set<string>>(() => new Set());
  const refreshSide = useCallback(() => {
    api.decks().then(setDecks, () => undefined);
    api.cardTags().then(setTags, () => undefined);
    api.deckDrafts().then(setDrafts, () => undefined);
  }, []);
  useEffect(refreshSide, [refreshSide]);

  useEffect(() => {
    setOffset(0);
    setSelected(new Set());
    setAllSelected(false);
  }, [query, view.sort, view.desc]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api.cards({ q: query, sort: view.sort, desc: view.desc, offset, limit: PAGE }).then(
      (p) => {
        if (!live) return;
        setPage(p);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setError(e);
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [query, view.sort, view.desc, offset, tick]);

  const changeView = (v: Partial<typeof view>) => {
    const next = { ...view, ...v };
    setView(next);
    saveView(next);
  };
  const columns = useMemo(() => COLUMNS.filter((c) => view.columns.includes(c.key)), [view.columns]);
  const rows = page?.cards ?? [];
  const total = page?.total ?? 0;

  const toggle = (index: number, shift: boolean) => {
    const id = rows[index].id;
    setAllSelected(false);
    setSelected((s) => {
      const next = new Set(s);
      const on = !next.has(id);
      if (shift && last.current !== null && last.current < rows.length) {
        const [a, b] = [Math.min(last.current, index), Math.max(last.current, index)];
        for (let i = a; i <= b; i++) {
          if (on) next.add(rows[i].id);
          else next.delete(rows[i].id);
        }
      } else if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    last.current = index;
  };
  const pageAll = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const togglePage = () => {
    setAllSelected(false);
    setSelected((s) => {
      const next = new Set(s);
      rows.forEach((r) => (pageAll ? next.delete(r.id) : next.add(r.id)));
      return next;
    });
  };
  const selectAll = async () => {
    try {
      const r = await api.cardIds({ q: query, sort: view.sort, desc: view.desc });
      setSelected(new Set(r.ids));
      setAllSelected(true);
    } catch (e) {
      setError(e);
    }
  };
  // After an action on some cards: the selection is cleared when they were in it (a row's menu on
  // a card outside the selection leaves it alone), and the card open in the editor is read again.
  const after = (msg: string, ids: number[] = [], deleted = false) => {
    setMessage(msg);
    if (!ids.length || ids.some((id) => selected.has(id))) {
      setSelected(new Set());
      setAllSelected(false);
    }
    if (open !== null && ids.includes(open)) {
      if (deleted) setOpen(null);
      else setRev((n) => n + 1);
    }
    setTick((t) => t + 1);
    refreshSide();
  };
  const actions = useCardActions(after);
  const menuFor = (r: CardRow): RowProps["menu"] => {
    const many = selected.has(r.id) && selected.size > 1;
    const ids = many ? [...selected] : [r.id];
    return { items: () => cardMenu(actions, ids, many ? null : r, () => setOpen(r.id)), title: many ? `${plural(ids.length, "card")} selected` : mathSource(r.question).slice(0, 60) || "This card" };
  };
  const sortBy = (c: Column) => {
    if (!c.sort) return;
    changeView(view.sort === c.sort ? { desc: !view.desc } : { sort: c.sort, desc: LATEST_FIRST.has(c.sort) });
  };
  const pick = (q: string, how: "replace" | "and" | "or") => {
    setQuery(combine(query, q, how));
    setBrowse(false);
  };
  const editor = open ? (
    <CardEditorPanel
      key={`${open}:${rev}`}
      cardId={open}
      onClose={roomy ? () => setOpen(null) : undefined}
      onChanged={() => {
        setTick((t) => t + 1);
        refreshSide();
      }}
      onDeleted={() => {
        const id = open;
        setOpen(null);
        after("The card was deleted.", id ? [id] : []);
      }}
    />
  ) : null;
  const side = <Sidebar query={query} onPick={pick} decks={decks} tags={tags} onDecksChanged={() => (refreshSide(), setTick((t) => t + 1))} unfolded={unfolded} />;
  const dueText = COLUMNS.find((c) => c.key === "due")!.text;

  return (
    <div className="qpage">
      <div className="page-head">
        <div>
          <h1>Cards</h1>
        </div>
        <div className="actions qhead-actions">
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)} data-testid="add-card">
            Add card
          </button>
          <button type="button" className="btn" onClick={() => setMaking(true)} data-testid="make-deck-open">
            Make a deck
          </button>
          <Link className="btn" to="/cards/anki" data-testid="anki-open">
            Migrate from Anki
          </Link>
          <Link className="btn" to="/cards/note-types" data-testid="note-types-open">
            Note types
          </Link>
        </div>
      </div>
      <DraftsLine drafts={drafts} />

      <div className={`qbrowser${open && roomy ? " has-editor" : ""}${phone ? " is-phone" : ""}`}>
        {!phone && <aside className="qside-wrap">{side}</aside>}
        <section className="qmain" aria-label="Cards">
          <form
            className="qsearch"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed === query) setTick((t) => t + 1);
              else setQuery(typed);
            }}
          >
            {phone && (
              <button type="button" className="btn" onClick={() => setBrowse(true)} data-testid="browse-open">
                Browse
              </button>
            )}
            <input className="input qsearch-input" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={phone ? PLACEHOLDER_SHORT : PLACEHOLDER} aria-label="Search cards" spellCheck={false} autoCapitalize="off" data-testid="card-search" />
            <button type="button" className="btn btn-ghost" aria-expanded={help} onClick={() => setHelp((h) => !h)} data-testid="search-help-toggle">
              {phone ? "Help" : "Search help"}
            </button>
          </form>
          {help && (
            <SearchHelp
              onTry={(q) => {
                setQuery(q);
                setHelp(false);
              }}
            />
          )}
          <div className="qresult">
            <span className="muted" data-testid="card-count" aria-live="polite">
              {loading && !page ? "Searching…" : `${plural(total, "card")}${query ? " found" : ""}`}
            </span>
            {message && (
              <span className="qmessage" role="status" data-testid="bulk-message">
                {message}
              </span>
            )}
            <span className="qresult-tools">
              {phone ? (
                <label className="qsort">
                  <span className="sr-only">Sort by</span>
                  <select
                    className="input"
                    value={`${view.sort}:${view.desc ? "d" : "a"}`}
                    onChange={(e) => {
                      const [s, d] = e.target.value.split(":");
                      changeView({ sort: s as typeof view.sort, desc: d === "d" });
                    }}
                    data-testid="sort-select"
                  >
                    {COLUMNS.filter((c) => c.sort).flatMap((c) => [
                      <option key={`${c.key}a`} value={`${c.sort}:a`}>
                        {c.label}, {c.num ? "lowest" : c.sort === "due" || LATEST_FIRST.has(c.sort!) ? "earliest" : "A to Z"} first
                      </option>,
                      <option key={`${c.key}d`} value={`${c.sort}:d`}>
                        {c.label}, {c.num ? "highest" : c.sort === "due" || LATEST_FIRST.has(c.sort!) ? "latest" : "Z to A"} first
                      </option>,
                    ])}
                  </select>
                </label>
              ) : (
                <ColumnsMenu shown={view.columns} setShown={(c) => changeView({ columns: c })} />
              )}
            </span>
          </div>
          {selected.size > 0 && <BulkBar ids={[...selected]} total={total} allSelected={allSelected} actions={actions} onSelectAll={() => void selectAll()} onClear={() => (setSelected(new Set()), setAllSelected(false))} />}
          {actions.error !== null && <ErrorNote error={actions.error} />}
          {actions.dialog}
          {error !== null && <ErrorNote error={error} onRetry={() => setTick((t) => t + 1)} />}
          {page && rows.length === 0 && !loading && error === null && <div className="empty">{query ? "No card matches this search." : "No cards yet."}</div>}
          {rows.length > 0 &&
            (phone ? (
              <ul className="qlist" data-testid="card-list">
                {rows.map((r, i) => (
                  <ListRow key={r.id} r={r} index={i} isOpen={open === r.id} isSelected={selected.has(r.id)} menu={menuFor(r)} onOpen={() => setOpen(r.id)} onToggle={toggle} dueText={dueText} />
                ))}
              </ul>
            ) : (
              <div className="qtable-wrap">
                <table className="qtable" data-testid="card-table">
                  <thead>
                    <tr>
                      <th className="qcheck">
                        <input type="checkbox" checked={pageAll} onChange={togglePage} aria-label="Select every card on this page" data-testid="select-page" />
                      </th>
                      {columns.map((c) => (
                        <th key={c.key} className={`${c.num ? "num" : ""}${c.wide ? " wide" : ""}`} aria-sort={c.sort && view.sort === c.sort ? (view.desc ? "descending" : "ascending") : undefined}>
                          {c.sort ? (
                            <button type="button" className="qth" onClick={() => sortBy(c)} data-sort={c.sort}>
                              {c.label}
                              {view.sort === c.sort && <span aria-hidden="true">{view.desc ? " ▾" : " ▴"}</span>}
                            </button>
                          ) : (
                            <span className="qth">{c.label}</span>
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <TableRow key={r.id} r={r} index={i} isOpen={open === r.id} isSelected={selected.has(r.id)} menu={menuFor(r)} onOpen={() => setOpen(r.id)} onToggle={toggle} columns={columns} />
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          {total > PAGE && (
            <div className="qpager" data-testid="pager">
              <button type="button" className="btn btn-small" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} data-testid="page-prev">
                Previous
              </button>
              <span className="muted small" data-testid="page-range">
                {(offset + 1).toLocaleString()}–{Math.min(offset + PAGE, total).toLocaleString()} of {total.toLocaleString()}
              </span>
              <button type="button" className="btn btn-small" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)} data-testid="page-next">
                Next
              </button>
              {loading && <Spinner />}
            </div>
          )}
        </section>
        {open && roomy && <aside className="qeditor-wrap">{editor}</aside>}
      </div>

      {open && !roomy && (
        <Modal title="Edit card" onClose={() => setOpen(null)} wide>
          {editor}
        </Modal>
      )}
      {phone && browse && (
        <Modal title="Browse cards" onClose={() => setBrowse(false)}>
          {side}
        </Modal>
      )}
      {adding && (
        <Modal title="Add card" onClose={() => setAdding(false)} wide>
          <NewCardPanel deck={/^"?deck:([^"]+)"?$/.exec(query.trim())?.[1]} onAdded={() => (setTick((t) => t + 1), refreshSide())} />
        </Modal>
      )}
      {making && <MakeDeckDialog onClose={() => setMaking(false)} />}
    </div>
  );
}
