// What to practise, as Study Reader's picker (practice.html): tabs for decks and books; a book opens
// onto its chapters in reading order, and a chapter onto the topics in it (card tag groups; CardSection in the API). A click picks one
// row; Ctrl+click (a long press on a phone) adds or removes one; Shift+click picks a range.
import { useRef, useState } from "react";
import type { CardSection, PracticeScopes } from "../api";
import { Pick, pickKey } from "./scope";

interface Row {
  key: string;
  pick: Pick | null; // null: All
  depth: number;
  name: string;
  title?: string;
  due: number;
  new: number;
  twist: string | null; // the key that opens it, when it has rows under it
}

const LONG_PRESS_MS = 450;

export function Picker({ scopes, picks, onPick }: { scopes: PracticeScopes; picks: Pick[]; onPick: (picks: Pick[]) => void }) {
  const hasDecks = scopes.decks.length > 0;
  const hasBooks = scopes.books.length > 0;
  const firstKind = picks[0]?.kind;
  const [tab, setTab] = useState<"decks" | "books">(firstKind === "deck" || (!firstKind && hasDecks && !hasBooks) ? "decks" : hasBooks ? "books" : "decks");
  const [open, setOpen] = useState<Set<string>>(() => openFor(scopes, picks));
  const anchor = useRef<string | null>(null);
  // swallow: the row a long press just picked, whose own ending click is not a second pick.
  const press = useRef<{ timer: number | null; x: number; y: number; swallow: { key: string; until: number } | null }>({ timer: null, x: 0, y: 0, swallow: null });
  const picked = new Set(picks.map(pickKey));

  const rows: Row[] = [{ key: "all", pick: null, depth: 0, name: "All", title: "Every question, in every deck and book", due: scopes.all.due, new: scopes.all.new, twist: null }];
  if (tab === "decks") {
    const byParent = new Map<number | null, typeof scopes.decks>();
    for (const d of scopes.decks) byParent.set(d.parent_id, [...(byParent.get(d.parent_id) ?? []), d]);
    const add = (parent: number | null, depth: number) => {
      for (const d of byParent.get(parent) ?? []) {
        const key = `d:${d.id}`;
        const kids = (byParent.get(d.id) ?? []).length > 0;
        rows.push({ key, pick: { kind: "deck", id: d.id }, depth, name: d.short, title: d.name, due: d.due, new: d.new, twist: kids ? key : null });
        if (kids && open.has(key)) add(d.id, depth + 1);
      }
    };
    add(null, 0);
  } else {
    for (const b of scopes.books) {
      const key = `b:${b.id}`;
      rows.push({ key, pick: { kind: "book", id: b.id }, depth: 0, name: b.title, title: b.title, due: b.due, new: b.new, twist: b.chapters.length || b.sections.length ? key : null });
      if (!open.has(key)) continue;
      for (const ch of b.chapters) {
        const ck = `c:${ch.id}`;
        const name = ch.number !== null ? `${ch.number}. ${ch.title}` : ch.title;
        rows.push({ key: ck, pick: { kind: "chapter", id: ch.id }, depth: 1, name, title: name, due: ch.due, new: ch.new, twist: ch.sections.length ? ck : null });
        if (open.has(ck)) topicRows(ch.sections, 2, rows, open);
      }
      topicRows(b.sections, 1, rows, open);
    }
  }

  const choose = (row: Row, how: { toggle?: boolean; range?: boolean }) => {
    if (!row.pick) {
      anchor.current = null;
      onPick([]);
      return;
    }
    const current = picks;
    if (how.range && anchor.current) {
      const keys = rows.filter((r) => r.pick).map((r) => r.key);
      const a = keys.indexOf(anchor.current);
      const b = keys.indexOf(row.key);
      if (a >= 0 && b >= 0) {
        const range = rows.filter((r) => r.pick).slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.pick as Pick);
        onPick(dedupe(how.toggle ? [...current, ...range] : range));
        return;
      }
    }
    anchor.current = row.key;
    if (how.toggle) onPick(picked.has(row.key) ? current.filter((p) => pickKey(p) !== row.key) : [...current, row.pick]);
    else onPick([row.pick]);
  };

  const cancelPress = () => {
    if (press.current.timer !== null) window.clearTimeout(press.current.timer);
    press.current.timer = null;
  };

  return (
    <section className="card picker" data-testid="picker">
      {hasDecks && hasBooks && (
        <div className="picker-tabs" role="tablist">
          {(["decks", "books"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? "is-on" : ""} onClick={() => setTab(t)} data-testid={`picker-tab-${t}`}>
              {t === "decks" ? "Decks" : "Books"}
            </button>
          ))}
        </div>
      )}
      <div className="picker-rows" role="listbox" aria-multiselectable="true" aria-label={tab === "decks" ? "Decks" : "Books"} onContextMenu={(e) => e.preventDefault()}>
        <div className="picker-head" aria-hidden="true">
          <span className="picker-name">{tab === "decks" ? "Deck" : "Book"}</span>
          <span className="picker-n">Due</span>
          <span className="picker-n">New</span>
        </div>
        {rows.map((r) => {
          const sel = r.pick ? picked.has(r.key) : picks.length === 0;
          return (
            <div
              key={r.key}
              role="option"
              aria-selected={sel}
              tabIndex={0}
              className={`picker-row${sel ? " is-sel" : ""}${r.pick ? "" : " picker-all"}`}
              style={{ paddingLeft: 6 + r.depth * 16 }}
              title={r.title}
              data-row={r.key}
              onClick={(e) => {
                const sw = press.current.swallow;
                press.current.swallow = null;
                if (sw && sw.key === r.key && Date.now() < sw.until) return; // the click that ends a long press
                choose(r, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  choose(r, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey });
                }
              }}
              onTouchStart={(e) => {
                cancelPress();
                if (!r.pick || e.touches.length !== 1 || (e.target as HTMLElement).closest(".picker-twist")) return;
                press.current.x = e.touches[0].clientX;
                press.current.y = e.touches[0].clientY;
                press.current.timer = window.setTimeout(() => {
                  press.current.timer = null;
                  press.current.swallow = { key: r.key, until: Infinity };
                  navigator.vibrate?.(15);
                  choose(r, { toggle: true });
                }, LONG_PRESS_MS);
              }}
              onTouchMove={(e) => {
                const t = e.touches[0];
                if (Math.hypot(t.clientX - press.current.x, t.clientY - press.current.y) > 10) cancelPress();
              }}
              onTouchEnd={() => {
                cancelPress();
                // A browser's click follows the touch's end at once; a later one is the next tap.
                if (press.current.swallow) press.current.swallow.until = Date.now() + 400;
              }}
              onTouchCancel={cancelPress}
            >
              {r.twist ? (
                <button
                  type="button"
                  className="picker-twist"
                  aria-label={open.has(r.twist) ? `Close ${r.name}` : `Open ${r.name}`}
                  aria-expanded={open.has(r.twist)}
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = new Set(open);
                    if (next.has(r.twist as string)) next.delete(r.twist as string);
                    else next.add(r.twist as string);
                    setOpen(next);
                  }}
                >
                  {open.has(r.twist) ? "▾" : "▸"}
                </button>
              ) : (
                <span className="picker-twist-gap" />
              )}
              <span className="picker-name">{r.name}</span>
              <span className={`picker-n picker-due${r.due ? "" : " is-zero"}`}>{r.due}</span>
              <span className={`picker-n picker-new${r.new ? "" : " is-zero"}`}>{r.new}</span>
            </div>
          );
        })}
      </div>
      <p className="muted small picker-hint">
        <span className="keys-hint">Ctrl+click to pick several, Shift+click for a range</span>
        <span className="touch-hint">Long press to pick several</span>
      </p>
    </section>
  );
}

function topicRows(sections: CardSection[], depth: number, rows: Row[], open: Set<string>) {
  const byParent = new Map<string | null, CardSection[]>();
  for (const s of sections) byParent.set(s.parent, [...(byParent.get(s.parent) ?? []), s]);
  const known = new Set(sections.map((s) => s.tag));
  const add = (parent: string | null, d: number) => {
    for (const s of byParent.get(parent) ?? []) {
      const key = `s:${s.tag}`;
      const kids = (byParent.get(s.tag) ?? []).length > 0;
      rows.push({ key, pick: { kind: "topic", tag: s.tag }, depth: d, name: s.name, title: s.tag.split("::").slice(1).join(" › ").replace(/_/g, " "), due: s.due, new: s.new, twist: kids ? key : null });
      if (kids && open.has(key)) add(s.tag, d + 1);
    }
  };
  // Top-level topics here: those whose parent is not among them.
  const tops = sections.filter((s) => s.parent === null || !known.has(s.parent));
  for (const s of tops) {
    const key = `s:${s.tag}`;
    const kids = (byParent.get(s.tag) ?? []).length > 0;
    rows.push({ key, pick: { kind: "topic", tag: s.tag }, depth, name: s.name, title: s.tag.split("::").slice(1).join(" › ").replace(/_/g, " "), due: s.due, new: s.new, twist: kids ? key : null });
    if (kids && open.has(key)) add(s.tag, depth + 1);
  }
}

/** Open what holds the rows already picked, so the choice can be seen. */
function openFor(scopes: PracticeScopes, picks: Pick[]): Set<string> {
  const out = new Set<string>();
  for (const p of picks) {
    if (p.kind === "chapter") {
      const b = scopes.books.find((x) => x.chapters.some((c) => c.id === p.id));
      if (b) out.add(`b:${b.id}`);
    } else if (p.kind === "topic") {
      for (const b of scopes.books) {
        const ch = b.chapters.find((c) => c.sections.some((s) => s.tag === p.tag));
        if (ch) {
          out.add(`b:${b.id}`);
          out.add(`c:${ch.id}`);
        } else if (b.sections.some((s) => s.tag === p.tag)) out.add(`b:${b.id}`);
        const parts = p.tag.split("::");
        for (let i = 2; i < parts.length; i++) out.add(`s:${parts.slice(0, i).join("::")}`);
      }
    } else if (p.kind === "deck") {
      const d = scopes.decks.find((x) => x.id === p.id);
      let parent = d?.parent_id ?? null;
      while (parent !== null) {
        out.add(`d:${parent}`);
        parent = scopes.decks.find((x) => x.id === parent)?.parent_id ?? null;
      }
    }
  }
  return out;
}

function dedupe(picks: Pick[]): Pick[] {
  const seen = new Set<string>();
  return picks.filter((p) => !seen.has(pickKey(p)) && (seen.add(pickKey(p)), true));
}
