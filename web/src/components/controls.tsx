import { Component, lazy, ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { api, AnswerSpec, Citation, Confidence, ItemView, MarkUnknownResult } from "../api";
import { errText } from "../lib/format";
import { useKey } from "../lib/hooks";
import { useSettings } from "../lib/settings";
import { setLastMarked, useLastMarked } from "../lib/unknown";
import { CalculatorSiteContext, useAnswerSite, useButtonBesideAnswer, useCalculatorAnswer, useCalculatorSite } from "../calc/store";
import { BookFigures } from "./BookFigure";
import { CalculatorButton } from "./Calculator";
import { FigureView } from "./FigureView";
import { Markdown } from "./Markdown";
import "../styles/calculator.css";

// ---------- small building blocks ----------

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="spinner" role="status">
      <span className="spinner-dot" />
      {label ?? "Loading…"}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="note note-bad" role="alert">
      <span>{errText(error)}</span>
      {onRetry && (
        <button className="btn btn-small" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "ok" | "warn" | "bad" | "info" | "accent"; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function Meter({ value, max, tone = "accent" }: { value: number; max: number; tone?: string }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div className="meter" role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max}>
      <div className={`meter-fill meter-${tone}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? " modal-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="btn btn-ghost btn-small" onClick={onClose} aria-label="Close">
            Close
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

// ---------- confidence: one tap, three levels ----------

const CONF_LABELS: Record<Confidence, string> = { 1: "Unsure", 2: "Fairly sure", 3: "Certain" };

/** "Fairly sure ~70%": each level with the probability it stands for (Settings.calibration_levels). */
export function confidenceLabel(c: Confidence, levels: readonly number[] | null | undefined): string {
  const p = levels?.[c - 1];
  return typeof p === "number" ? `${CONF_LABELS[c]} ~${Math.round(p * 100)}%` : CONF_LABELS[c];
}

export function ConfidenceTap({
  value,
  onChange,
  disabled,
  hotkeys = true,
}: {
  value: Confidence | null;
  onChange: (c: Confidence) => void;
  disabled?: boolean;
  hotkeys?: boolean;
}) {
  // What each tap stands for comes from the server's settings. Until they load (or against a
  // server without them) the levels are shown by name only.
  const levels = useSettings()?.calibration_levels ?? null;
  useKey(
    (e) => {
      if (!hotkeys || disabled || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "1" || e.key === "2" || e.key === "3") {
        e.preventDefault();
        onChange(Number(e.key) as Confidence);
      }
    },
    [hotkeys, disabled, onChange],
  );
  return (
    <div className="confidence" role="radiogroup" aria-label="How confident are you?">
      <span className="confidence-label">How sure are you?</span>
      {([1, 2, 3] as Confidence[]).map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          className={`conf-btn${value === c ? " is-on" : ""}`}
          disabled={disabled}
          onClick={(e) => {
            onChange(c);
            // Hand focus back to the page so the next Enter commits instead of re-pressing this.
            e.currentTarget.blur();
          }}
        >
          <kbd>{c}</kbd>
          <span className="conf-word">{CONF_LABELS[c]}</span>
          {levels && typeof levels[c - 1] === "number" && (
            <span className="conf-pct" title={`You expect to be right about ${Math.round(levels[c - 1] * 100)}% of the time when you tap this.`}>
              ~{Math.round(levels[c - 1] * 100)}%
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

// ---------- a share from 0 to 100% ----------

/**
 * A percentage the learner states: a forecast, or their own score for an answer. `value` is
 * 0..100, or null while nothing has been chosen (no default: a preset would anchor the answer).
 */
export function PercentInput({
  value,
  onChange,
  onEnter,
  disabled,
  label,
  autoFocus,
}: {
  value: number | null;
  onChange: (v: number) => void;
  onEnter?: () => void;
  disabled?: boolean;
  label: string;
  autoFocus?: boolean;
}) {
  const clamp = (v: number) => Math.min(100, Math.max(0, Math.round(v)));
  return (
    <div className={`percent${value === null ? " is-unset" : ""}`}>
      <input
        type="range"
        min={0}
        max={100}
        step={5}
        value={value ?? 50}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(clamp(Number(e.target.value)))}
        onPointerDown={() => value === null && onChange(50)}
      />
      <span className="percent-read">
        <input
          type="number"
          inputMode="numeric"
          min={0}
          max={100}
          className="input percent-num"
          value={value === null ? "" : value}
          placeholder="–"
          disabled={disabled}
          autoFocus={autoFocus}
          aria-label={`${label} (percent)`}
          onChange={(e) => {
            if (e.target.value !== "" && isFinite(Number(e.target.value))) onChange(clamp(Number(e.target.value)));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && onEnter) {
              e.preventDefault();
              onEnter();
            }
          }}
        />
        <span className="percent-sign">%</span>
      </span>
    </div>
  );
}

// ---------- numeric answer entry ----------

// The answer box is a math field (calc/AnswerField.tsx, with MathLive): a plain text box stands in
// while that chunk loads, and for good if it cannot be loaded (offline before it was ever fetched).
const AnswerField = lazy(() => import("../calc/AnswerField"));

class FallbackOnError extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function AnswerInput({
  spec,
  value,
  onChange,
  onEnter,
  disabled,
  error,
  autoFocus,
  placeholder,
}: {
  spec: AnswerSpec | null;
  value: string;
  onChange: (v: string) => void;
  onEnter?: () => void;
  disabled?: boolean;
  error?: string | null;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useCalculatorAnswer(ref, onChange, disabled);
  const site = useAnswerSite(ref); // the calculator's button sits beside the box it fills
  const isProb = spec?.kind === "probability";
  const hint = placeholder ?? (isProb ? "e.g. 0.25, 1/4 or 25%" : "your answer");
  const plain = (
    <input
      type="text"
      inputMode="text"
      autoComplete="off"
      spellCheck={false}
      className={`input input-answer-plain${error ? " is-bad" : ""}`}
      value={value}
      disabled={disabled}
      placeholder={hint}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && onEnter) {
          e.preventDefault();
          onEnter();
        }
      }}
      aria-label="Your answer"
      aria-invalid={!!error}
    />
  );
  return (
    <div className="answer-input">
      <div className="answer-row" ref={ref}>
        <FallbackOnError fallback={plain}>
          <Suspense fallback={plain}>
            <AnswerField value={value} onChange={onChange} onEnter={onEnter} disabled={disabled} invalid={!!error} placeholder={hint} autoFocus={autoFocus} />
          </Suspense>
        </FallbackOnError>
        {spec?.unit && <span className="answer-unit">{spec.unit}</span>}
        {site && <CalculatorButton site={{ current: site }} />}
      </div>
      {/* The placeholder shows the usual forms; the server's hint is shown only when it narrows them (a whole number). */}
      {error ? <div className="field-error">{error}</div> : spec?.hint && /whole number/i.test(spec.hint) && <div className="field-hint">{spec.hint}</div>}
    </div>
  );
}

// ---------- choice answers ----------

export function ChoiceList({
  options,
  value,
  onChange,
  disabled,
  correctIndex,
}: {
  options: string[];
  value: number | null;
  onChange: (i: number) => void;
  disabled?: boolean;
  correctIndex?: number | null;
}) {
  return (
    <div className="choices" role="radiogroup">
      {options.map((opt, i) => {
        const letter = String.fromCharCode(65 + i);
        let cls = "choice";
        if (value === i) cls += " is-on";
        if (correctIndex !== null && correctIndex !== undefined) {
          if (i === correctIndex) cls += " is-right";
          else if (value === i) cls += " is-wrong";
        }
        return (
          <button key={i} type="button" role="radio" aria-checked={value === i} className={cls}
            disabled={disabled}
            onClick={(e) => {
              onChange(i);
              e.currentTarget.blur();
            }}
          >
            <span className="choice-letter">{letter}</span>
            <Markdown inline>{opt}</Markdown>
          </button>
        );
      })}
    </div>
  );
}

// ---------- the question itself ----------

/**
 * An item's text, with the calculator's button under it when the item allows one
 * (`item.calculator`; missing means the full calculator). `calculator={false}` leaves the button
 * out where nobody is answering (the question check). The book's figures the question names
 * (`book_figures`) and the item's own figure are shown under the setup text, except an own figure
 * on a graph item: there the figure is the answer field (`GraphField` in answer.tsx).
 */
export function ItemPrompt({
  item,
  showTitle = true,
  calculator = true,
}: {
  item: Pick<ItemView, "title" | "setup_md" | "question_md"> & Partial<Pick<ItemView, "calculator" | "kind" | "figure" | "book_id" | "book_figures">>;
  showTitle?: boolean;
  calculator?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const level = calculator ? (item.calculator ?? "full") : "none";
  useCalculatorSite(ref, level, `${item.setup_md}\n${item.question_md}`, item.book_id ?? null);
  const beside = useButtonBesideAnswer(ref);
  return (
    <div className="item-prompt" ref={ref} data-calculator={level}>
      {showTitle && item.title && <h2 className="item-title">{item.title}</h2>}
      <CalculatorSiteContext.Provider value={level === "none" ? null : ref}>
        <Markdown>{item.setup_md}</Markdown>
        <BookFigures figures={item.book_figures} />
        {item.figure && item.kind !== "graph" && <FigureView figure={item.figure} />}
        <div className="item-question">
          <Markdown>{item.question_md}</Markdown>
        </div>
      </CalculatorSiteContext.Provider>
      {level !== "none" && !beside && (
        <div className="calc-open-row">
          <CalculatorButton site={ref} />
        </div>
      )}
    </div>
  );
}

// ---------- citations ----------

export function Citations({ citations, bookId, label = "From the textbook" }: { citations: Citation[]; bookId: number | null; label?: string }) {
  const [open, setOpen] = useState<Citation | null>(null);
  if (!citations?.length) return null;
  return (
    <div className="citations">
      {label && <span className="citations-label">{label}</span>}
      {citations.map((c, i) => (
        <button key={`${c.chunk_id}-${i}`} type="button" className="cite" onClick={() => setOpen(c)} title={c.quote}>
          {c.page !== null ? `p. ${c.page}` : "source"}
          {c.section ? ` · ${c.section}` : ""}
        </button>
      ))}
      {open && <CitationModal citation={open} bookId={bookId} onClose={() => setOpen(null)} />}
    </div>
  );
}

/**
 * The book's own words beside an answer: the first passage quoted in full (not behind a tap),
 * and every source as a chip that opens its page.
 */
export function BookPassage({ citations, bookId, label = "From the book" }: { citations: Citation[] | null | undefined; bookId: number | null; label?: string }) {
  if (!citations?.length) return null;
  return (
    <div className="block book-passage" data-testid="book-passage">
      <div className="block-label">{label}</div>
      <blockquote className="book-quote">
        <Markdown>{citations[0].quote}</Markdown>
      </blockquote>
      <Citations citations={citations} bookId={bookId} label="" />
    </div>
  );
}

function CitationModal({ citation, bookId, onClose }: { citation: Citation; bookId: number | null; onClose: () => void }) {
  const [imgFailed, setImgFailed] = useState(false);
  const [chunk, setChunk] = useState<string | null>(null);
  const showImage = citation.page !== null && bookId !== null && !imgFailed;
  // When there is no page image (EPUB, or the render failed) show the surrounding text instead.
  useEffect(() => {
    if (showImage) return;
    let live = true;
    api.chunk(citation.chunk_id).then(
      (c) => live && setChunk(c.text_md),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [showImage, citation.chunk_id]);
  const title = `${citation.section ?? "Source"}${citation.page !== null ? ` — page ${citation.page}` : ""}`;
  return (
    <Modal title={title} onClose={onClose} wide>
      <blockquote className="cite-quote">{citation.quote}</blockquote>
      {showImage ? (
        <img
          className="cite-page"
          src={api.pageImageUrl(bookId as number, citation.page as number)}
          alt={`Textbook page ${citation.page}`}
          onError={() => setImgFailed(true)}
        />
      ) : chunk ? (
        <div className="cite-chunk">
          <Markdown>{chunk}</Markdown>
        </div>
      ) : null}
    </Modal>
  );
}

// ---------- report error ----------

export function ReportButton({ itemId, onReported }: { itemId: number; onReported?: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("wrong_answer");
  const [note, setNote] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  // a new item gets a fresh button
  useEffect(() => {
    setState("idle");
    setOpen(false);
    setNote("");
  }, [itemId]);
  if (state === "sent") return <span className="muted small">Reported — this item is retired.</span>;
  const send = async () => {
    setState("sending");
    setError(null);
    try {
      await api.reportItem(itemId, { reason, note: note.trim() || undefined });
      setState("sent");
      setOpen(false);
      onReported?.();
    } catch (e) {
      setError(errText(e));
      setState("idle");
    }
  };
  return (
    <>
      <button type="button" className="btn btn-ghost btn-small" onClick={() => setOpen(true)}>
        Report error
      </button>
      {open && (
        <Modal title="Report an error in this item" onClose={() => setOpen(false)}>
          <p className="muted">Reporting retires the item so it is never shown again, and flags its siblings for review.</p>
          <label className="field">
            <span>What is wrong?</span>
            <select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="wrong_answer">The answer is wrong</option>
              <option value="ambiguous">The question is ambiguous</option>
              <option value="bad_figure">The drawing does not match the question</option>
              <option value="bad_explanation">The explanation is wrong or misleading</option>
              <option value="off_topic">Not about this concept</option>
              <option value="other">Something else</option>
            </select>
          </label>
          <label className="field">
            <span>Note (optional)</span>
            <textarea className="input" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          {error && <div className="field-error">{error}</div>}
          <div className="actions">
            <button className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" disabled={state === "sending"} onClick={send}>
              Report and retire
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

/**
 * "The placement quiz was wrong: I do not know this." Offered where a concept the quiz placed,
 * and no lesson has taught, is in front of the learner: on a review question, and on the concept
 * in the map. It asks before acting, and it never names the concept: before an answer the name
 * could give the method away. `announce` hands the concept to the screen's UnknownUndoNote, for
 * an undo on the spot; the map shows the undo on the concept itself instead.
 */
export function MarkUnknownButton({ nodeId, onMarked, announce = true }: { nodeId: number; onMarked: (r: MarkUnknownResult) => void; announce?: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.markUnknown(nodeId);
      setOpen(false);
      if (announce) setLastMarked(nodeId);
      onMarked(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-ghost btn-small" data-testid="mark-unknown" onClick={() => setOpen(true)}>
        Mark as not known
      </button>
      {open && (
        <Modal title="Mark this concept as not known" onClose={() => setOpen(false)}>
          <p>The placement quiz judged that you may already know this concept, so you get questions on it without ever having been taught it.</p>
          <p className="muted">
            Mark it as not known and it is taught as a new concept: its section comes up to read on Today once what it builds on is in place. You can undo this until it has been taught: straight away, or later on the
            concept in the map.
          </p>
          {error && <div className="field-error">{error}</div>}
          <div className="actions">
            <button className="btn" onClick={() => setOpen(false)} autoFocus>
              Cancel
            </button>
            <button className="btn btn-primary" disabled={busy} data-testid="mark-unknown-confirm" onClick={() => void send()}>
              Mark as not known
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

/** Takes a "not known" mark back. The server refuses once the concept has been taught. */
export function UnmarkUnknownButton({ nodeId, onUndone }: { nodeId: number; onUndone: (r: MarkUnknownResult) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      onUndone(await api.unmarkUnknown(nodeId));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-small" disabled={busy} data-testid="unmark-unknown" onClick={() => void undo()}>
        Undo
      </button>
      {error && <span className="field-error">{error}</span>}
    </>
  );
}

/**
 * Right after a concept was marked as not known on this screen: what that did, and an undo. It
 * goes away when the learner answers the next question or leaves the screen.
 */
export function UnknownUndoNote({ onUndone }: { onUndone?: (r: MarkUnknownResult) => void }) {
  const nodeId = useLastMarked();
  const [undone, setUndone] = useState(false);
  useEffect(() => () => setLastMarked(null), []);
  useEffect(() => {
    if (nodeId !== null) setUndone(false);
  }, [nodeId]);
  if (nodeId === null) {
    return undone ? (
      <div className="note note-info" role="status" data-testid="unknown-undone">
        <span>The mark is taken back. The concept stands as the placement quiz left it.</span>
      </div>
    ) : null;
  }
  return (
    <div className="note note-info" role="status" data-testid="unknown-undo">
      <span>Marked as not known. It will be taught as a new concept.</span>
      <UnmarkUnknownButton
        nodeId={nodeId}
        onUndone={(r) => {
          setLastMarked(null);
          setUndone(true);
          onUndone?.(r);
        }}
      />
    </div>
  );
}
