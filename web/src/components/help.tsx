// Explanations built into the interface:
//
//   <Term k="unseen_test" />            a specialised word with a dotted underline; hover, focus or
//   due today      tap shows what it means (text from lib/glossary.ts)
//   <Hint text="…" />                   a small "?" button for one-off explanations
//   <MoreDetails>                       a fold, only for what is long and rarely needed
import { ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GLOSSARY, TermKey } from "../lib/glossary";
import "../styles/help.css";

// ---------- the popover ----------

const GAP = 6;
const EDGE = 10;

function Popover({ anchor, id, title, children, onClose }: { anchor: HTMLElement; id: string; title?: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  // Placed under the word, or above it when there is no room below; kept inside the viewport.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const left = Math.max(EDGE, Math.min(a.left, vw - w - EDGE));
    const below = a.bottom + GAP;
    const top = below + h > vh - EDGE && a.top - GAP - h > EDGE ? a.top - GAP - h : below;
    setAt({ left, top });
  }, [anchor, children]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onDown = (e: Event) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !anchor.contains(t)) onClose();
    };
    const onScroll = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);
  return createPortal(
    <div ref={ref} id={id} role="tooltip" className="help-pop" style={at ? { left: at.left, top: at.top } : { left: 0, top: 0, visibility: "hidden" }}>
      {title && <div className="help-pop-title">{title}</div>}
      <div className="help-pop-body">{children}</div>
    </div>,
    document.body,
  );
}

/** Open on hover (a mouse), on focus (a keyboard) and on tap or click; a click keeps it open. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const timer = useRef<number | null>(null);
  const clear = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  const close = useCallback(() => {
    clear();
    pinned.current = false;
    setOpen(false);
  }, []);
  const handlers = {
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      clear();
      timer.current = window.setTimeout(() => setOpen(true), 180);
    },
    onPointerLeave: (e: React.PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      clear();
      if (!pinned.current) timer.current = window.setTimeout(() => setOpen(false), 120);
    },
    onFocus: (e: React.FocusEvent) => {
      // Only a keyboard's focus: a click handles itself, and would otherwise open then close.
      if ((e.target as HTMLElement).matches(":focus-visible")) setOpen(true);
    },
    onBlur: () => {
      if (!pinned.current) setOpen(false);
    },
    onClick: (e: React.SyntheticEvent) => {
      // Inside a label, link or summary the word must not also trigger its parent.
      e.preventDefault();
      e.stopPropagation();
      clear();
      if (open && pinned.current) close();
      else {
        pinned.current = true;
        setOpen(true);
      }
    },
  };
  return { open, close, handlers };
}

// ---------- a word with its meaning ----------

/**
 * A glossary word. With no children it prints the entry's own name; pass children to keep the
 * sentence's wording ("3 due today") while still explaining the term.
 */
export function Term({ k, children }: { k: TermKey; children?: ReactNode }) {
  const entry = GLOSSARY[k];
  const ref = useRef<HTMLSpanElement>(null);
  const id = useId();
  const { open, close, handlers } = usePopover();
  return (
    <>
      {/* A span, not a button: a word in running text has to wrap with its sentence. */}
      <span
        ref={ref}
        role="button"
        tabIndex={0}
        className="term"
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        data-term={k}
        {...handlers}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") handlers.onClick(e);
        }}
      >
        {children ?? entry.name}
      </span>
      {open && ref.current && (
        <Popover anchor={ref.current} id={id} title={entry.name} onClose={close}>
          {entry.short}
        </Popover>
      )}
    </>
  );
}

/** A small "?" that explains the thing beside it. For a glossary word use `k`, otherwise `text`. */
export function Hint({ k, text, label }: { k?: TermKey; text?: ReactNode; label?: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  const { open, close, handlers } = usePopover();
  const entry = k ? GLOSSARY[k] : null;
  return (
    <>
      <button ref={ref} type="button" className="hint" aria-label={label ?? (entry ? `What is ${entry.name}?` : "What is this?")} aria-describedby={open ? id : undefined} aria-expanded={open} {...handlers}>
        <span className="hint-dot" aria-hidden="true">
          ?
        </span>
      </button>
      {open && ref.current && (
        <Popover anchor={ref.current} id={id} title={entry?.name} onClose={close}>
          {text ?? entry?.short}
        </Popover>
      )}
    </>
  );
}

// ---------- secondary detail ----------

/** A fold, for something long and rarely needed only. `label` says what is inside. */
export function MoreDetails({ label = "Details", children, testid, open }: { label?: ReactNode; children: ReactNode; testid?: string; open?: boolean }) {
  return (
    <details className="more-details" data-testid={testid} open={open}>
      <summary>{label}</summary>
      <div className="more-details-body">{children}</div>
    </details>
  );
}
