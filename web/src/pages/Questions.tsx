// Questions: every card (Study Reader's browser.py). Anki-style search with a sidebar of saved
// searches, flags, decks, tags and types; a sortable table with the owner's columns, a page of 100
// at a time; the full editor beside it (or over it on a small screen); bulk actions on a
// selection; and the ways in: Add card, Make a deck with Claude, Migrate from Anki. On a phone the
// table is a list and the sidebar a drawer.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, CardBulkBody, CardDeck, CardListPage, CardRow, DeckDraft } from "../api";
import { ErrorNote, Modal, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { plural } from "../lib/format";
import { FLAG_COLORS, FLAG_NAMES } from "../practice/CardAnswer";
import { CardEditorPanel, NewCardPanel } from "../questions/CardEditor";
import { Column, COLUMNS, ColumnKey, DEFAULT_COLUMNS, loadView, saveView } from "../questions/columns";
import { ImproveDialog, MakeDeckDialog } from "../questions/MakeDeck";
import { ForgetDialog, SetDueDialog } from "../questions/Reschedule";
import { SearchHelp } from "../questions/SearchHelp";
import { combine, Sidebar } from "../questions/Sidebar";
import "../styles/questions.css";

const PAGE = 100;
const PLACEHOLDER = 'Search: words, deck:Physics, tag:exam, is:due, -is:suspended, "a phrase", prop:ivl>30 …';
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
      <span className="field-label">Drafts not saved yet</span>
      {drafts.map((d) => (
        <Link key={d.id} className="qdraft-chip" to={`/questions/drafts/${d.id}`} data-testid={`draft-link-${d.id}`}>
          <span className={`qdot is-${d.status}`} aria-hidden="true" />
          <span className="qdraft-title">{d.title}</span>
          <span className="muted small">{d.status === "pending" ? "being written" : d.status === "error" ? "stopped" : plural(d.counts.proposed + d.counts.kept, "card")}</span>
        </Link>
      ))}
    </section>
  );
}

type Bulk = "move" | "add_tags" | "remove_tags" | "due" | "forget" | "delete" | "improve" | null;

function BulkBar({ ids, total, allSelected, onSelectAll, onClear, onDone }: { ids: number[]; total: number; allSelected: boolean; onSelectAll: () => void; onClear: () => void; onDone: (msg: string) => void }) {
  const [dialog, setDialog] = useState<Bulk>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [decks, setDecks] = useState<string[]>([]);
  const n = ids.length;
  const run = async (body: Omit<CardBulkBody, "ids">, msg: (changed: number) => string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.bulkCards({ ids, ...body });
      setDialog(null);
      onDone(msg(r.changed));
    } catch (e) {
      setError(e);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  const quiet = (p: Promise<unknown>) => void p.catch(() => undefined);
  const open = (d: Bulk) => {
    setText("");
    setError(null);
    setDialog(d);
    if (d === "move" && !decks.length) api.decks().then((ds) => setDecks(ds.map((x) => x.name)), () => undefined);
  };
  const tags = text.split(/\s+/).filter(Boolean);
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
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => quiet(run({ action: "suspend" }, (c) => `${plural(c, "card")} suspended.`))} data-testid="bulk-suspend">
          Suspend
        </button>
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => quiet(run({ action: "unsuspend" }, (c) => `${plural(c, "card")} back in practice.`))}>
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
              quiet(run({ action: "flag", flag: f }, (c) => (f ? `${plural(c, "card")} flagged ${FLAG_NAMES[f].toLowerCase()}.` : `Flag taken off ${plural(c, "card")}.`)));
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
        <button type="button" className="btn btn-small" onClick={() => open("move")} data-testid="bulk-move">
          Move
        </button>
        <button type="button" className="btn btn-small" onClick={() => open("add_tags")} data-testid="bulk-tag">
          Add tags
        </button>
        <button type="button" className="btn btn-small" onClick={() => open("remove_tags")}>
          Remove tags
        </button>
        <button type="button" className="btn btn-small" onClick={() => open("due")} data-testid="bulk-due">
          Set due date
        </button>
        <button type="button" className="btn btn-small" onClick={() => open("forget")} data-testid="bulk-forget">
          Forget
        </button>
        <button type="button" className="btn btn-small" onClick={() => open("improve")} data-testid="bulk-improve">
          Improve with Claude
        </button>
        <button type="button" className="btn btn-small btn-danger" onClick={() => open("delete")} data-testid="bulk-delete">
          Delete
        </button>
      </div>
      {error !== null && !dialog && <ErrorNote error={error} />}

      {(dialog === "move" || dialog === "add_tags" || dialog === "remove_tags") && (
        <Modal title={dialog === "move" ? `Move ${plural(n, "card")}` : dialog === "add_tags" ? `Add tags to ${plural(n, "card")}` : `Remove tags from ${plural(n, "card")}`} onClose={() => setDialog(null)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              quiet(
                dialog === "move"
                  ? run({ action: "move", deck: text.trim() }, (c) => `${plural(c, "card")} moved to ${text.trim()}.`)
                  : run({ action: dialog, tags }, (c) => `${dialog === "add_tags" ? "Tags added to" : "Tags removed from"} ${plural(c, "card")}.`),
              );
            }}
            data-testid="bulk-dialog"
          >
            <label className="field">
              <span>{dialog === "move" ? "To the deck (a new name makes it; Parent::Child nests it)" : "Tags, separated by spaces"}</span>
              <input className="input" list={dialog === "move" ? "bulk-decks" : undefined} value={text} onChange={(e) => setText(e.target.value)} autoFocus data-testid="bulk-text" />
              {dialog === "move" && (
                <datalist id="bulk-decks">
                  {decks.map((d) => (
                    <option key={d} value={d} />
                  ))}
                </datalist>
              )}
            </label>
            {error !== null && <ErrorNote error={error} />}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={busy || (dialog === "move" ? !text.trim() : !tags.length)} data-testid="bulk-ok">
                {dialog === "move" ? "Move" : dialog === "add_tags" ? "Add" : "Remove"}
              </button>
              <button className="btn" type="button" onClick={() => setDialog(null)}>
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      )}
      {dialog === "due" && <SetDueDialog count={n} onClose={() => setDialog(null)} onSet={(a, b) => run({ action: "set_due", days_from: a, days_to: b }, (c) => `${plural(c, "card")} rescheduled.`)} />}
      {dialog === "forget" && <ForgetDialog count={n} onClose={() => setDialog(null)} onForget={() => run({ action: "forget" }, (c) => `${plural(c, "card")} made new again.`)} />}
      {dialog === "improve" && <ImproveDialog cardIds={ids} onClose={() => setDialog(null)} />}
      {dialog === "delete" && (
        <Modal title={`Delete ${plural(n, "card")}`} onClose={() => setDialog(null)}>
          <p>Delete {n === 1 ? "this card" : `these ${n} cards`} and their past attempts? This can't be undone (Suspend keeps a card out of practice instead).</p>
          {error !== null && <ErrorNote error={error} />}
          <div className="actions">
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => quiet(run({ action: "delete" }, (c) => `${plural(c, "card")} deleted.`))} data-testid="bulk-delete-ok">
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
          The usual columns
        </button>
      </div>
    </details>
  );
}

const rowTone = (r: CardRow) => (r.reported ? " is-reported" : r.suspended ? " is-suspended" : "");
const LATEST_FIRST = new Set(["added", "modified", "reviewed"]);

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
  const last = useRef<number | null>(null);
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
  const after = (msg: string) => {
    setMessage(msg);
    setSelected(new Set());
    setAllSelected(false);
    setTick((t) => t + 1);
    refreshSide();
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
      key={open}
      cardId={open}
      onClose={roomy ? () => setOpen(null) : undefined}
      onChanged={() => {
        setTick((t) => t + 1);
        refreshSide();
      }}
      onDeleted={() => {
        setOpen(null);
        after("The card was deleted.");
      }}
    />
  ) : null;
  const side = <Sidebar query={query} onPick={pick} decks={decks} tags={tags} onDecksChanged={() => (refreshSide(), setTick((t) => t + 1))} />;
  const dueText = COLUMNS.find((c) => c.key === "due")!.text;

  return (
    <div className="qpage">
      <div className="page-head">
        <div>
          <h1>Questions</h1>
          <p className="muted">Every card you practise: find, edit and organise them, or make new ones.</p>
        </div>
        <div className="actions qhead-actions">
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)} data-testid="add-card">
            Add card
          </button>
          <button type="button" className="btn" onClick={() => setMaking(true)} data-testid="make-deck-open">
            Make a deck with Claude
          </button>
          <Link className="btn" to="/questions/anki" data-testid="anki-open">
            Migrate from Anki
          </Link>
        </div>
      </div>
      <ScreenIntro id="questions" title="Your cards" help="card">
        <p>
          Every <Term k="card" /> in every <Term k="deck" />, however it was made. Search the way Anki does, or pick an entry in the list of decks and tags; tap a card to edit it. Select several to move, tag, reschedule or improve them together.
        </p>
        <p>A card you report in Practice (Report error) is taken out of practice and listed under Reported until you mark it fixed.</p>
      </ScreenIntro>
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
            <button type="button" className={`btn btn-ghost${help ? " is-on" : ""}`} aria-expanded={help} onClick={() => setHelp((h) => !h)} data-testid="search-help-toggle">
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
          {selected.size > 0 && <BulkBar ids={[...selected]} total={total} allSelected={allSelected} onSelectAll={() => void selectAll()} onClear={() => (setSelected(new Set()), setAllSelected(false))} onDone={after} />}
          {error !== null && <ErrorNote error={error} onRetry={() => setTick((t) => t + 1)} />}
          {page && rows.length === 0 && !loading && error === null && <div className="empty">{query ? "No card matches this search." : "No cards yet. Add one, make a deck with Claude, or bring your cards over from Anki."}</div>}
          {rows.length > 0 &&
            (phone ? (
              <ul className="qlist" data-testid="card-list">
                {rows.map((r, i) => (
                  <li key={r.id} className={`qlist-item${open === r.id ? " is-open" : ""}${selected.has(r.id) ? " is-selected" : ""}${rowTone(r)}`}>
                    <label className="qlist-check">
                      <input type="checkbox" checked={selected.has(r.id)} onChange={(e) => toggle(i, (e.nativeEvent as MouseEvent).shiftKey)} aria-label={`Select: ${r.question.slice(0, 60)}`} />
                    </label>
                    <button type="button" className="qlist-body" onClick={() => setOpen(r.id)} data-testid={`card-row-${r.id}`}>
                      <span className="qlist-q">
                        {r.flag > 0 && <span className="flag-dot" style={{ background: FLAG_COLORS[r.flag] }} aria-label={`${FLAG_NAMES[r.flag]} flag`} />}
                        {r.question || "(no text)"}
                      </span>
                      {r.answer && <span className="qlist-a">{r.answer}</span>}
                      <span className="qlist-meta">
                        {r.deck.name} · {dueText(r)}
                        {r.reported ? " · reported" : r.suspended ? " · suspended" : ""}
                      </span>
                    </button>
                  </li>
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
                      <tr key={r.id} className={`${open === r.id ? "is-open" : ""}${selected.has(r.id) ? " is-selected" : ""}${rowTone(r)}`} onClick={() => setOpen(r.id)} data-testid={`card-row-${r.id}`}>
                        <td className="qcheck" onClick={(e) => e.stopPropagation()}>
                          <input type="checkbox" checked={selected.has(r.id)} onChange={(e) => toggle(i, (e.nativeEvent as MouseEvent).shiftKey)} aria-label={`Select: ${r.question.slice(0, 60)}`} />
                        </td>
                        {columns.map((c) => (
                          <td key={c.key} className={`${c.num ? "num" : ""}${c.wide ? " wide" : ""}`}>
                            {c.wide ? (
                              <div className="qclamp">
                                {c.key === "question" && r.flag > 0 && <span className="flag-dot" style={{ background: FLAG_COLORS[r.flag] }} aria-label={`${FLAG_NAMES[r.flag]} flag`} />}
                                {c.text(r)}
                              </div>
                            ) : (
                              c.text(r)
                            )}
                          </td>
                        ))}
                      </tr>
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
