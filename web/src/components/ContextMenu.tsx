// Right-click menus: the actions on one thing in a list (a book, a chapter, a deck, a card, a
// chat, a note…) are kept in a menu opened by right-clicking it, by pressing and holding it on a
// touch screen, or with the keyboard's menu key (or Shift+F10) on it. A page's main action, a
// form's Save and Cancel and answering stay buttons.
//
//   const menu = useContextMenu(() => [
//     { label: "Rename", onSelect: () => setRenaming(true) },
//     "-",
//     { label: "Delete", danger: true, onSelect: () => setConfirm(true) },
//   ], { title: deck.name });
//   <li {...menu}>…</li>
//
// One menu is open at a time, drawn by <ContextMenuHost/> (mounted once, in App). The innermost
// element with a menu wins. The browser's own menu is left alone in a text field, and where text
// inside the element is selected (to copy it). A menu with no items lets the browser's own show.
import { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, TouchEvent as ReactTouchEvent, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";

export interface MenuAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Drawn in the colour of a destructive action (Delete, Remove). */
  danger?: boolean;
  testid?: string;
}
/** An action, "-" for a separator, or nothing (left out: `cond && {...}`). */
export type MenuItem = MenuAction | "-" | null | undefined | false | "" | 0;

interface Open {
  items: (MenuAction | "-")[];
  title?: string;
  x: number;
  y: number;
  /** Opened by a long press: the touch that opened it has not ended yet, so taps are not taken. */
  touch: boolean;
  /** Where the focus goes back to when the menu closes from the keyboard. */
  from: HTMLElement | null;
  keyboard: boolean;
}

// ---------- the one open menu ----------

let current: Open | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
function show(o: Open | null) {
  current = o;
  emit();
}
export function closeContextMenu() {
  if (current) show(null);
}

const LONG_PRESS_MS = 500;
const MOVE_SLOP = 10;

function tidy(items: MenuItem[]): (MenuAction | "-")[] {
  const out: (MenuAction | "-")[] = [];
  for (const it of items) {
    if (!it) continue;
    if (it === "-") {
      if (out.length && out[out.length - 1] !== "-") out.push(it);
    } else out.push(it);
  }
  while (out[out.length - 1] === "-") out.pop();
  return out;
}

/** True where the browser's own menu is more use: a text field, or text selected in the element. */
function nativeWanted(target: EventTarget | null, el: HTMLElement): boolean {
  const t = target as HTMLElement | null;
  if (t?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], math-field")) return true;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim()) {
    const r = sel.getRangeAt(0);
    if (el.contains(r.commonAncestorContainer) || r.intersectsNode(el)) return true;
  }
  return false;
}

export interface ContextMenuOptions {
  /** A heading in the menu naming what it acts on (a book's title, a deck's name). */
  title?: string;
  /**
   * Text a reader may want to select and copy (a chat message, a note): a long press is left to
   * the system, which selects text with it, so the menu opens by right-click and the keyboard
   * only. Such an element keeps its buttons on a touch screen (see `useFinePointer`).
   */
  selectable?: boolean;
}

/** True with a mouse or trackpad (where right-click is there to be used), false on a touch screen. */
export function useFinePointer(): boolean {
  const q = "(hover: hover) and (pointer: fine)";
  const [fine, setFine] = useState(() => typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(q).matches);
  useEffect(() => {
    if (!window.matchMedia) return;
    const m = window.matchMedia(q);
    const on = () => setFine(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return fine;
}

/**
 * Props to spread on the element that has the menu. `items` may be a function, called when the
 * menu opens, so that a long list of rows does not build every menu on every render.
 */
export function useContextMenu(items: MenuItem[] | (() => MenuItem[]), opts: ContextMenuOptions = {}) {
  const latest = useRef({ items, opts });
  latest.current = { items, opts };
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  // The click that ends a long press is not a tap on the element.
  const swallowUntil = useRef(0);

  const openAt = (el: HTMLElement, x: number, y: number, how: "mouse" | "touch" | "keyboard"): boolean => {
    const { items: it, opts: o } = latest.current;
    const list = tidy(typeof it === "function" ? it() : it);
    if (!list.length) return false;
    show({ items: list, title: o.title, x, y, touch: how === "touch", from: el, keyboard: how === "keyboard" });
    return true;
  };

  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancelPress, []);

  return {
    // The attribute that turns off text selection under a long press (styles/contextmenu.css).
    [opts.selectable ? "data-menu-select" : "data-menu"]: "",
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      const el = e.currentTarget;
      if (nativeWanted(e.target, el)) return;
      // A long press on Android sends contextmenu as well, before or after our own timer.
      const byTouch = press.current !== null || (e.nativeEvent as PointerEvent).pointerType === "touch";
      if (byTouch && latest.current.opts.selectable) return;
      cancelPress();
      if (Date.now() < swallowUntil.current) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      let { clientX: x, clientY: y } = e;
      const byKey = !byTouch && x === 0 && y === 0;
      if (byKey) {
        const b = el.getBoundingClientRect();
        x = b.left + 12;
        y = b.top + Math.min(b.height, 32);
      }
      if (openAt(el, x, y, byKey ? "keyboard" : byTouch ? "touch" : "mouse")) {
        e.preventDefault();
        e.stopPropagation();
        if (byTouch) swallowUntil.current = Date.now() + 1000;
      }
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      // Shift+F10 sends contextmenu by itself in most browsers; this covers the rest.
      if (!(e.key === "F10" && e.shiftKey) && e.key !== "ContextMenu") return;
      if ((e.target as HTMLElement).closest("input, textarea, select")) return;
      const el = e.currentTarget;
      const b = el.getBoundingClientRect();
      if (openAt(el, b.left + 12, b.top + Math.min(b.height, 32), "keyboard")) {
        e.preventDefault();
        e.stopPropagation();
        swallowUntil.current = Date.now() + 300;
      }
    },
    onTouchStart: (e: ReactTouchEvent<HTMLElement>) => {
      if (latest.current.opts.selectable || e.touches.length !== 1 || press.current) return;
      swallowUntil.current = 0;
      const el = e.currentTarget;
      const target = e.target;
      const t = e.touches[0];
      const x = t.clientX;
      const y = t.clientY;
      press.current = {
        x,
        y,
        timer: window.setTimeout(() => {
          press.current = null;
          if (nativeWanted(target, el)) return;
          // Until the finger lifts (onTouchEnd shortens it to the click that follows).
          if (openAt(el, x, y, "touch")) swallowUntil.current = Date.now() + 60_000;
        }, LONG_PRESS_MS),
      };
      // The innermost element with a menu takes the press.
      e.stopPropagation();
    },
    onTouchMove: (e: ReactTouchEvent<HTMLElement>) => {
      const p = press.current;
      const t = e.touches[0];
      if (p && t && Math.hypot(t.clientX - p.x, t.clientY - p.y) > MOVE_SLOP) cancelPress();
    },
    onTouchEnd: () => {
      cancelPress();
      if (swallowUntil.current) swallowUntil.current = Math.min(swallowUntil.current, Date.now() + 400);
    },
    onTouchCancel: () => {
      cancelPress();
      swallowUntil.current = 0;
    },
    onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
      if (Date.now() < swallowUntil.current) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
}

// ---------- the host ----------

/** Draws the open menu. Mounted once, in App. */
export function ContextMenuHost() {
  const open = useSyncExternalStore(subscribe, () => current);
  const loc = useLocation();
  useEffect(() => closeContextMenu(), [loc.pathname, loc.search]);
  if (!open) return null;
  return createPortal(<Menu key={`${open.x},${open.y},${open.items.length}`} open={open} />, document.body);
}

function Menu({ open }: { open: Open }) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ left: open.x, top: open.y, visibility: "hidden" });
  // A long press's own lifting of the finger is not a tap on an item.
  const [armed, setArmed] = useState(!open.touch);

  const close = (back = open.keyboard) => {
    closeContextMenu();
    if (back) open.from?.focus();
  };

  // Kept inside the window: flipped to the left of or above the point where it would not fit.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 6;
    // Under a finger the menu starts a little away from it, so the finger does not hide it.
    const dx = open.touch ? 8 : 0;
    let left = open.x + dx;
    let top = open.y + (open.touch ? 8 : 0);
    if (left + w > vw - pad) left = Math.max(pad, open.x - dx - w);
    if (top + h > vh - pad) top = Math.max(pad, Math.min(open.y - h, vh - pad - h));
    setPos({ left, top });
    if (open.keyboard) el.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [open]);

  useEffect(() => {
    let armTimer = 0;
    const arm = () => {
      window.clearTimeout(armTimer);
      armTimer = window.setTimeout(() => setArmed(true), 350);
    };
    const onDown = (e: PointerEvent) => {
      if (box.current?.contains(e.target as Node)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      } else if (e.key === "Tab") close(false);
    };
    // Scrolling closes it once the element it belongs to has moved: a scroll event is sent a
    // frame late, so one from just before the right-click can arrive after the menu opened.
    const at = open.from?.getBoundingClientRect();
    const onScroll = (e: Event) => {
      if (box.current?.contains(e.target as Node)) return;
      const now = open.from?.isConnected ? open.from.getBoundingClientRect() : null;
      if (at && now && Math.abs(now.top - at.top) < 2 && Math.abs(now.left - at.left) < 2) return;
      close(false);
    };
    const onBlur = () => close(false);
    // pointerdown, not click: the click that ends a long press lands outside the menu.
    const t = window.setTimeout(() => {
      window.addEventListener("pointerdown", onDown, true);
    }, 0);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onBlur);
    window.addEventListener("blur", onBlur);
    if (open.touch) {
      window.addEventListener("touchend", arm, true);
      window.addEventListener("touchcancel", arm, true);
    }
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(armTimer);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onBlur);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("touchend", arm, true);
      window.removeEventListener("touchcancel", arm, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next].focus();
  };

  return (
    <div
      ref={box}
      className="ctx-menu"
      role="menu"
      aria-label={open.title ?? "Actions"}
      style={pos}
      onKeyDown={onKeyDown}
      // A fresh press on the menu means the one that opened it has ended.
      onPointerDown={() => setArmed(true)}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="context-menu"
    >
      {open.title && (
        <div className="ctx-menu-title" aria-hidden="true">
          {open.title}
        </div>
      )}
      {open.items.map((it, i) =>
        it === "-" ? (
          <div key={i} className="ctx-menu-sep" role="separator" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            className={`ctx-menu-item${it.danger ? " ctx-menu-danger" : ""}`}
            disabled={it.disabled}
            data-testid={it.testid}
            onClick={() => {
              if (!armed) return;
              close(false);
              it.onSelect();
            }}
          >
            {it.label}
          </button>
        ),
      )}
    </div>
  );
}
