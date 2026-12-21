// What the Reader gains from chats and notes, kept out of the Reader's own components:
//
//  - the buttons under the section's title (Ask Claude, the chats, the notes), and telling the chat
//    panel which book and unit are on screen;
//  - the popup on a selection of the book's text: Ask in new chat, Add to current chat, Note;
//  - the highlights: passages chats asked about in violet, notes in blue (the CSS Custom Highlight
//    API, so the book's text is never rewritten); tapping one opens its chat or note;
//  - "Ask about this figure" in each of the book's figures' menu (useFigureAsk, used by UnitView).
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { api, type ReaderTextBlock, type ReaderUnit, type UnitMarks } from "../api";
import { useContextMenu, useFinePointer } from "../components/ContextMenu";
import { useOfflineMode } from "../lib/mode";
import { ChatIcon, showBlock } from "./ChatPanel";
import { addToChat, hasCurrentChat, newChat, openChat, openNotes, openPanel, setPlace, useChatState, writeNote, type DraftPassage } from "./store";
import { blockOf, findQuote, sourceText } from "./text";
import "../styles/chat.css";

const CONTEXT = 120;
const short = (s: string, n = 60) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Everything that works on the Reader's text itself; it also tells the chat panel which book and unit are on screen. */
export function ReaderTools({ unit }: { unit: ReaderUnit }) {
  const offline = useOfflineMode();
  useEffect(() => {
    setPlace({ bookId: unit.book_id, unitId: unit.id, ...(offline ? { offline: true } : {}) });
  }, [unit.book_id, unit.id, offline]);
  useEffect(() => () => setPlace(null), []);
  return (
    <>
      <Selection unit={unit} />
      <Highlights unit={unit} />
    </>
  );
}

/** Ask Claude, the chats, the notes: buttons for the row under the section's title (offline: the notes only). */
export function ReaderChatButtons() {
  const offline = useOfflineMode();
  if (offline) {
    return (
      <button type="button" className="btn btn-small btn-ghost" onClick={() => openNotes()} data-testid="reader-notes">
        Notes
      </button>
    );
  }
  return (
    <>
      <button type="button" className="btn btn-small btn-ghost chat-open-btn" onClick={() => newChat()} data-testid="reader-ask">
        <ChatIcon /> Ask Claude
      </button>
      <button type="button" className="btn btn-small btn-ghost" onClick={() => openPanel("list")} data-testid="reader-chats">
        Chats
      </button>
      <button type="button" className="btn btn-small btn-ghost" onClick={() => openNotes()} data-testid="reader-notes">
        Notes
      </button>
    </>
  );
}

// ---------- a selection ----------

interface Picked {
  passage: DraftPassage & { quote: string; context_before: string; context_after: string };
  /** The first and last block the selection is in. */
  blocks: [number, number];
  rect: DOMRect;
}

/** The selection, if it lies in the book's text of this unit. */
function picked(unit: ReaderUnit): Picked | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const article = document.querySelector(`article.reader[data-unit="${unit.id}"]`);
  if (!article || !article.contains(range.commonAncestorContainer)) return null;
  const first = blockOf(range.startContainer) ?? blockOf(range.startContainer.childNodes[range.startOffset] ?? null);
  const last = blockOf(range.endContainer) ?? first;
  if (!first || !last) return null;
  const quote = sourceText(range);
  if (quote.replace(/\W/g, "").length < 3) return null;
  const before = document.createRange();
  before.setStart(first, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.setStart(range.endContainer, range.endOffset);
  after.setEndAfter(last.lastChild ?? last);
  const block = unit.blocks.find((b) => b.i === Number(first.dataset.i));
  const page = block && block.type !== "hidden" && unit.paged ? block.page : null;
  return {
    passage: { kind: "text", unit_id: unit.id, quote, context_before: sourceText(before).slice(-CONTEXT), context_after: sourceText(after).slice(0, CONTEXT), page, label: short(quote) },
    blocks: [Number(first.dataset.i), Number(last.dataset.i)],
    rect: range.getBoundingClientRect(),
  };
}

function Selection({ unit }: { unit: ReaderUnit }) {
  const s = useChatState();
  const offline = useOfflineMode();
  const [sel, setSel] = useState<Picked | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    const check = () => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSel(picked(unit)), 120);
    };
    const hide = () => setSel(null);
    document.addEventListener("selectionchange", check);
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", hide);
    return () => {
      document.removeEventListener("selectionchange", check);
      window.removeEventListener("scroll", check);
      window.removeEventListener("resize", hide);
      window.clearTimeout(timer.current);
    };
  }, [unit]);
  if (!sel) return null;
  const done = () => {
    window.getSelection()?.removeAllRanges();
    setSel(null);
  };
  const { passage, rect } = sel;
  const below = rect.bottom + 56 < window.innerHeight;
  const style = { top: Math.max(8, below ? rect.bottom + 10 : rect.top - 52), left: Math.min(Math.max(8, rect.left + rect.width / 2 - 160), Math.max(8, document.documentElement.clientWidth - 328)) };
  return (
    <div className="sel-pop" style={style} role="toolbar" aria-label="The selected passage" data-testid="selection-popup" onMouseDown={(e) => e.preventDefault()}>
      {!offline && (
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            newChat({ passages: [passage] });
            done();
          }}
          data-testid="sel-ask"
        >
          Ask in new chat
        </button>
      )}
      {!offline && hasCurrentChat(s) && (
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            addToChat(passage);
            done();
          }}
          data-testid="sel-add"
        >
          Add to current chat
        </button>
      )}
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          writeNote({ unit_id: unit.id, quote: passage.quote, context_before: passage.context_before, context_after: passage.context_after, page: passage.page ?? null, start_block: sel.blocks[0], end_block: sel.blocks[1] });
          done();
        }}
        data-testid="sel-note"
      >
        Note
      </button>
    </div>
  );
}

// ---------- highlights ----------

interface Mark {
  range: Range;
  kind: "chat" | "note";
  id: number;
  label: string;
}

const HIGHLIGHTS = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

function Highlights({ unit }: { unit: ReaderUnit }) {
  const { marks: version } = useChatState();
  // Offline a chat cannot be opened: its passages are still shown, but tapping one does nothing.
  const offline = useOfflineMode();
  const [data, setData] = useState<UnitMarks | null>(null);
  const placed = useRef<Mark[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number; marks: Mark[] } | null>(null);
  const loc = useLocation();

  useEffect(() => {
    let live = true;
    api.unitMarks(unit.id).then(
      (m) => live && setData(m),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [unit.id, version]);

  // Where each mark is in the page, again whenever the text changes (an answer shows more of it).
  const paint = useCallback(() => {
    const flow = document.querySelector(`article.reader[data-unit="${unit.id}"] .reader-flow`);
    if (!flow || !data) return;
    const out: Mark[] = [];
    for (const p of data.passages) {
      if (p.start_block === null) continue;
      const r = findQuote(flow, p.quote, p.start_block, p.end_block ?? p.start_block);
      if (r) out.push({ range: r, kind: "chat", id: p.chat_id, label: p.chat_title });
    }
    for (const n of data.notes) {
      if (n.start_block === null) continue;
      const r = findQuote(flow, n.quote, n.start_block, n.end_block ?? n.start_block);
      if (r) out.push({ range: r, kind: "note", id: n.id, label: short(n.body || n.quote, 40) });
    }
    placed.current = out;
    if (HIGHLIGHTS) {
      CSS.highlights.set("margin-chat", new Highlight(...out.filter((m) => m.kind === "chat").map((m) => m.range)));
      CSS.highlights.set("margin-note", new Highlight(...out.filter((m) => m.kind === "note").map((m) => m.range)));
    }
  }, [data, unit.id]);

  useEffect(() => {
    paint();
    const flow = document.querySelector(`article.reader[data-unit="${unit.id}"] .reader-flow`);
    if (!flow) return;
    let t = 0;
    const obs = new MutationObserver(() => {
      window.clearTimeout(t);
      t = window.setTimeout(paint, 80);
    });
    obs.observe(flow, { childList: true, subtree: true });
    return () => {
      obs.disconnect();
      window.clearTimeout(t);
    };
  }, [paint, unit.id]);

  useEffect(
    () => () => {
      if (HIGHLIGHTS) {
        CSS.highlights.delete("margin-chat");
        CSS.highlights.delete("margin-note");
      }
    },
    [],
  );

  // A place to go to (a passage's or a note's "Open in the Reader").
  useEffect(() => {
    const m = /^#b(\d+)$/.exec(loc.hash);
    if (!m || !data) return;
    const t = window.setTimeout(() => showBlock(Number(m[1])), 150);
    return () => window.clearTimeout(t);
  }, [loc.hash, data]);

  // Tapping a highlight opens its chat or note (several there: a short menu).
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const target = e.target as Element | null;
      if (!target?.closest(`article.reader[data-unit="${unit.id}"] .reader-flow`) || target.closest("button, a, input, textarea, .reader-stop")) return;
      const at = pointAt(e.clientX, e.clientY);
      if (!at) return;
      const hits = placed.current.filter((m) => {
        if (offline && m.kind === "chat") return false;
        try {
          return m.range.isPointInRange(at[0], at[1]);
        } catch {
          return false;
        }
      });
      if (!hits.length) return;
      if (hits.length === 1) open(hits[0]);
      else setMenu({ x: e.clientX, y: e.clientY, marks: hits });
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [unit.id, offline]);

  if (!menu) return null;
  return (
    <div className="sel-pop sel-menu" style={{ top: menu.y + 12, left: Math.min(menu.x, document.documentElement.clientWidth - 300) }} role="menu" data-testid="mark-menu">
      {menu.marks.map((m, k) => (
        <button
          key={k}
          type="button"
          role="menuitem"
          className="btn btn-small btn-ghost"
          onClick={() => {
            open(m);
            setMenu(null);
          }}
        >
          {m.kind === "chat" ? `Chat: ${m.label}` : `Note: ${m.label}`}
        </button>
      ))}
      <button type="button" className="btn btn-small btn-ghost" onClick={() => setMenu(null)}>
        Close
      </button>
    </div>
  );
}

function open(m: Mark): void {
  if (m.kind === "chat") openChat(m.id);
  else openNotes(m.id);
}

/** The text position under a point. */
function pointAt(x: number, y: number): [Node, number] | null {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null; caretRangeFromPoint?: (x: number, y: number) => Range | null };
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y);
    return p ? [p.offsetNode, p.offset] : null;
  }
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? [r.startContainer, r.startOffset] : null;
}

// ---------- figures ----------

/**
 * "Ask about this figure" (a new chat with the figure; its picture goes to Claude) and "Add to
 * current chat", in the figure's menu: spread `menu` on the figure, render `button` under it. A
 * drawing's menu opens by right-click or a long press, with no button. A figure described in words
 * is the book's text, which a long press selects on a touch screen: its menu opens by right-click
 * only, and on a touch screen "Ask about this figure" stays a button under it. `ask` false (a
 * citation's excerpt) or no chat panel offered: nothing.
 */
export function useFigureAsk(unitId: number, block: ReaderTextBlock, { ask, described }: { ask: boolean; described: boolean }) {
  const s = useChatState();
  const fine = useFinePointer();
  const on = ask && !!s.place && !s.place.offline;
  const passage = (): DraftPassage => ({ kind: "figure", unit_id: unitId, block: block.i, label: block.label ?? "Figure", image_url: block.image ? api.readerFigureUrl(unitId, block.i) : null });
  const menu = useContextMenu(
    () =>
      on
        ? [
            { label: "Ask about this figure", onSelect: () => newChat({ passages: [passage()] }), testid: "figure-ask-item" },
            hasCurrentChat(s) && { label: "Add to current chat", onSelect: () => addToChat(passage()), testid: "figure-add-item" },
          ]
        : [],
    { title: block.label ?? "Figure", selectable: described },
  );
  const button =
    on && described && !fine ? (
      <button type="button" className="btn btn-small btn-ghost figure-ask" onClick={() => newChat({ passages: [passage()] })} data-testid="figure-ask">
        <ChatIcon /> Ask about this figure
      </button>
    ) : null;
  return { menu, button };
}
