// A MathLive field in React: the calculator's input and the numeric answer box. The element is made
// once and kept (React would only set its attributes); the callbacks are read from a ref, so a
// parent can pass new ones on every render.
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { configureMathField, makeMathField, shortcutsFor, watchDigitGroups, type MathfieldElement, type Shortcuts } from "./mathlive";
import "../styles/mathfield.css";

export interface MathFieldProps {
  shortcuts: Shortcuts;
  label: string;
  /** Classes of the math-field element itself, and of the span around it. */
  className?: string;
  hostClassName?: string;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  testId?: string;
  /** What the field holds when it is made (LaTeX). */
  initial?: string;
  /** Set to the element once it exists. */
  field?: MutableRefObject<MathfieldElement | null>;
  onInput?: (latex: string) => void;
  /** Keys reach this first (capture), before MathLive acts on them. */
  onKeyDown?: (e: KeyboardEvent) => void;
  /** The caret tried to leave the field (↑ / ↓ from its top or bottom line). */
  onMoveOut?: (e: CustomEvent<{ direction: string }>) => void;
  onFocus?: () => void;
  /** Return on MathLive's own keyboard (a physical Enter reaches onKeyDown first). */
  onCommit?: () => void;
}

export default function MathField(props: MathFieldProps) {
  const host = useRef<HTMLSpanElement>(null);
  const mfRef = useRef<MathfieldElement | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const [filled, setFilled] = useState(!!props.initial);

  useEffect(() => {
    const p = latest.current;
    const mf = makeMathField();
    host.current?.appendChild(mf);
    configureMathField(mf, p.shortcuts);
    if (p.initial) mf.value = p.initial;
    const unwatch = watchDigitGroups(mf);
    mfRef.current = mf;
    if (p.field) p.field.current = mf;
    const onInput = () => {
      setFilled(mf.value !== "");
      latest.current.onInput?.(mf.value);
    };
    const onKey = (e: KeyboardEvent) => latest.current.onKeyDown?.(e);
    const onMove = (e: Event) => latest.current.onMoveOut?.(e as CustomEvent<{ direction: string }>);
    const onFocus = () => latest.current.onFocus?.();
    // MathLive says "change" for its keyboard's return key and also when the field loses focus
    // after an edit: only the first keeps the focus.
    const onChange = () => {
      if (mf.hasFocus()) latest.current.onCommit?.();
    };
    mf.addEventListener("input", onInput);
    mf.addEventListener("change", onChange);
    mf.addEventListener("keydown", onKey, { capture: true });
    mf.addEventListener("move-out", onMove);
    mf.addEventListener("focus", onFocus);
    return () => {
      unwatch();
      mf.removeEventListener("input", onInput);
      mf.removeEventListener("change", onChange);
      mf.removeEventListener("keydown", onKey, { capture: true });
      mf.removeEventListener("move-out", onMove);
      mf.removeEventListener("focus", onFocus);
      mf.remove();
      if (latest.current.field?.current === mf) latest.current.field.current = null;
      mfRef.current = null;
    };
  }, []);

  // The calculator's field stays when it moves to an item that allows more (or less): its typing follows.
  const shortcuts = props.shortcuts;
  const configured = useRef(shortcuts);
  useEffect(() => {
    const mf = mfRef.current;
    if (!mf || configured.current === shortcuts) return;
    configured.current = shortcuts;
    mf.inlineShortcuts = shortcutsFor(shortcuts);
  }, [shortcuts]);

  useEffect(() => {
    const mf = mfRef.current;
    if (!mf) return;
    mf.disabled = !!props.disabled;
    mf.setAttribute("aria-label", props.label);
    mf.setAttribute("aria-invalid", props.invalid ? "true" : "false");
    if (props.testId) mf.dataset.testid = props.testId;
    mf.className = props.className ?? "";
  });

  return (
    <span className={`math-host${filled ? " is-filled" : ""}${props.hostClassName ? " " + props.hostClassName : ""}`} ref={host}>
      {props.placeholder && <span className="math-placeholder" aria-hidden="true">{props.placeholder}</span>}
    </span>
  );
}

/** Set a field's LaTeX from outside (a result put into it, a cleared box) and let its host know. */
export function setFieldValue(mf: MathfieldElement, latex: string): void {
  mf.value = latex;
  mf.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
}
