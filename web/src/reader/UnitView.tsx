// One sitting of the book, read in the app: the book's own blocks in order, with the app's
// questions set between them. The reading stops at the first question not yet dealt with, so
// the page grows as the learner goes: text, a question, (once answered) more text, the next.
//
// What is the book's and what is the app's is always visible: the book's text is set as a page
// (its page numbers in the margin), and everything the app adds is a card of its own, named.
import { ReactNode, useEffect, useMemo, useState } from "react";
import { Hint, MoreDetails, Term } from "../components/help";
import { Markdown } from "../components/Markdown";
import { errText, plural } from "../lib/format";
import { useActiveTimer } from "../lib/hooks";
import { ReaderQuestion } from "./Question";
import { TryScenario } from "./TryScenario";
import { api, type ReaderAnswerResponse, type ReaderLadderStop, type ReaderQuestionStop, type ReaderStop, type ReaderTextBlock, type ReaderTryStop, type ReaderUnit } from "../api";
import "../styles/learn.css";
import "../styles/reader.css";

export interface UnitViewProps {
  unit: ReaderUnit;
  /** The unit as it reads after an answer (the server returns it with every answer). */
  onUnit: (u: ReaderUnit) => void;
  /** The daily session's id; omitted when reading outside a session. */
  sessionId?: number;
  bookId: number | null;
  /** The section's title and length above the text; a session shows them in its block head instead. */
  head?: boolean;
  /** 1 on a page of its own, 2 inside a session (the session bar is the page's heading). */
  titleLevel?: 1 | 2;
  /** The button at the end, once every question has been dealt with. */
  finishLabel: string;
  /** Active seconds spent on the unit; a rejected promise is shown under the button. */
  onFinish: (seconds: number) => void | Promise<void>;
}

// ---------- which questions are dealt with ----------

/** Local to this device: problems and simulations the learner chose to pass over. */
const PASSED_KEY = (unitId: number) => `crucible.reader.${unitId}.passed`;

function readPassed(unitId: number): Set<string> {
  try {
    const raw = window.localStorage.getItem(PASSED_KEY(unitId));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

const stopKey = (s: ReaderStop) => (s.kind === "try" ? `try-${s.node_id}` : `stop-${s.id}`);

const isQuestion = (s: ReaderStop): s is ReaderQuestionStop => s.kind === "recall" || s.kind === "predict";

/** Has the reading got past this question? */
export function stopDealt(s: ReaderStop, passed: ReadonlySet<string>): boolean {
  if (isQuestion(s)) return s.result !== null;
  if (passed.has(stopKey(s))) return true;
  if (s.kind === "ladder") return s.rungs.every((r) => r.steps.every((st) => st.state !== "ask"));
  return s.done;
}

// ---------- the unit ----------

export function UnitView({ unit, onUnit, sessionId, bookId, head = true, titleLevel = 1, finishLabel, onFinish }: UnitViewProps) {
  const timer = useActiveTimer();
  const [passed, setPassed] = useState<Set<string>>(() => readPassed(unit.id));
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  useEffect(() => setPassed(readPassed(unit.id)), [unit.id]);

  const pass = (s: ReaderStop) => {
    const next = new Set(passed).add(stopKey(s));
    setPassed(next);
    try {
      window.localStorage.setItem(PASSED_KEY(unit.id), JSON.stringify([...next]));
    } catch {
      // not remembered: only this visit passes it over
    }
  };
  const answered = (r: ReaderAnswerResponse) => {
    if (r.unit) onUnit(r.unit);
  };

  // The blocks a predict stop held back and has now given: the book's own answer.
  const answerBlocks = useMemo(() => {
    const out = new Set<number>();
    for (const s of unit.stops) if (s.kind === "predict" && s.result && s.reveal_to !== null) for (let i = s.after_block + 1; i <= s.reveal_to; i++) out.add(i);
    return out;
  }, [unit.stops]);

  // Text, stops, more text: up to the first stop not dealt with.
  const parts: ReactNode[] = [];
  const at = { open: null as ReaderStop | null, stop: 0 };
  let lastPage: number | null = null;
  const pushStops = (upTo: number) => {
    while (at.open === null && at.stop < unit.stops.length && unit.stops[at.stop].after_block <= upTo) {
      const s = unit.stops[at.stop++];
      const dealt = stopDealt(s, passed);
      parts.push(<StopCard key={stopKey(s)} stop={s} dealt={dealt} passed={passed.has(stopKey(s))} sessionId={sessionId} bookId={bookId} chapterId={unit.chapter_id} onAnswered={answered} onPass={() => pass(s)} />);
      if (!dealt) at.open = s;
    }
  };
  // The section's own heading is the title above.
  const first = unit.blocks[0];
  const titleBlock = first && first.type === "heading" && sameTitle(first.md, unit.title) ? first.i : null;
  pushStops(-1);
  for (const b of unit.blocks) {
    pushStops(b.i - 1);
    if (at.open) break;
    if (b.type !== "hidden" && b.i !== titleBlock) {
      if (unit.paged && b.page !== null && b.page !== lastPage) {
        parts.push(
          <div key={`page-${b.i}`} className="reader-page" aria-label={`Page ${b.page}`}>
            p. {b.page}
          </div>,
        );
        lastPage = b.page;
      }
      parts.push(<BookBlock key={`b-${b.i}`} block={b} unitId={unit.id} answer={answerBlocks.has(b.i)} />);
    }
    pushStops(b.i);
    if (at.open) break;
  }
  pushStops(Number.POSITIVE_INFINITY);
  const open = at.open;

  const finish = async () => {
    if (finishing) return;
    setFinishing(true);
    setFinishError(null);
    try {
      await onFinish(timer.read());
    } catch (e) {
      setFinishError(errText(e));
    } finally {
      setFinishing(false);
    }
  };

  const Title = titleLevel === 1 ? "h1" : "h2";
  return (
    <article className="reader" data-unit={unit.id} data-testid="reader-unit">
      {head && (
        <header className="reader-head">
          <div className="reader-chapter">{unit.chapter_title}</div>
          <Title className="reader-title">{unit.title}</Title>
          <div className="muted small">{unitFacts(unit)}</div>
        </header>
      )}
      {unit.status === "text" && (
        <div className="note note-info" data-testid="reader-plain">
          <span>This section is the book's text alone: its questions have not been written yet.</span>
        </div>
      )}
      <div className="reader-flow">{parts}</div>
      {open === null && (
        <div className="reader-end" data-testid="reader-end">
          <button type="button" className="btn btn-primary btn-large" disabled={finishing} onClick={() => void finish()}>
            {finishLabel}
          </button>
          {finishError && <div className="field-error">{finishError}</div>}
        </div>
      )}
    </article>
  );
}

/** "pages 59–61 · about 9 min · 3 questions on the way" */
export function unitFacts(unit: Pick<ReaderUnit, "page_start" | "page_end" | "paged" | "est_minutes" | "n_stops">): string {
  const pages = unit.page_start !== null && unit.paged ? (unit.page_end !== null && unit.page_end !== unit.page_start ? `pages ${unit.page_start}–${unit.page_end}` : `page ${unit.page_start}`) : null;
  const questions = unit.n_stops > 0 ? `${plural(unit.n_stops, "question")} on the way` : null;
  return [pages, `about ${Math.max(1, Math.round(unit.est_minutes))} min`, questions].filter(Boolean).join(" · ");
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const sameTitle = (md: string, title: string) => norm(md) === norm(title);

// ---------- the book's blocks ----------

function BookBlock({ block, unitId, answer }: { block: ReaderTextBlock; unitId: number; answer: boolean }) {
  const cls = `reader-block reader-${block.type}${answer ? " is-answer" : ""}`;
  // A description of a figure whose own drawing is shown: redundant, and not the book's words.
  if (block.role === "described") return null;
  if (block.role === "cut" || block.role === "aside") {
    const kind = block.role === "cut" ? "Left out as filler" : "Aside";
    return (
      <div className={`${cls} reader-fold`} data-role={block.role} data-i={block.i}>
        <MoreDetails
          label={
            <>
              <span className="reader-fold-kind">{kind}</span>
              <span className="reader-fold-words">{firstWords(block.md)}</span>
            </>
          }
        >
          <BlockBody block={block} unitId={unitId} />
        </MoreDetails>
      </div>
    );
  }
  return (
    <div className={cls} data-i={block.i}>
      <BlockBody block={block} unitId={unitId} />
    </div>
  );
}

function BlockBody({ block, unitId }: { block: ReaderTextBlock; unitId: number }) {
  if (block.type === "heading") {
    const level = Math.min(4, Math.max(2, block.level ?? 2));
    return (
      <div role="heading" aria-level={level} className={`reader-h reader-h${level}`}>
        <Markdown inline>{block.md}</Markdown>
      </div>
    );
  }
  if (block.type === "figure") return <BookFigure block={block} unitId={unitId} />;
  return <Markdown className="reader-prose">{block.md}</Markdown>;
}

/** The book's drawing when it can be fetched; otherwise the book's own description of it. */
function BookFigure({ block, unitId }: { block: ReaderTextBlock; unitId: number }) {
  const [failed, setFailed] = useState(false);
  const text = figureText(block.md, block.label);
  if (block.image && !failed) {
    return (
      <figure className="reader-figure">
        <img src={api.readerFigureUrl(unitId, block.i)} alt={text} loading="lazy" onError={() => setFailed(true)} />
        {block.label && <figcaption>{block.label}</figcaption>}
      </figure>
    );
  }
  return (
    <figure className="reader-figure is-described">
      <figcaption>
        {block.label ?? "Figure"} <span className="muted">(described in words)</span>
      </figcaption>
      <Markdown className="reader-prose">{text}</Markdown>
    </figure>
  );
}

/** "[Figure 6.1: A die …]" → "A die …" (the label is shown on its own). */
function figureText(md: string, label: string | null): string {
  let t = md.trim().replace(/^\[([\s\S]*)\]$/, "$1");
  if (label && t.toLowerCase().startsWith(label.toLowerCase())) t = t.slice(label.length).replace(/^\s*[:.]\s*/, "");
  return t || md;
}

/** The first few words of a folded block, as plain text (formulas without their TeX commands). */
function firstWords(md: string): string {
  const plain = md
    .replace(/^>\s*/gm, "")
    .replace(/\*\*?|__?|`/g, "")
    .replace(/\$+([^$]*)\$+/g, (_m, tex: string) => tex.replace(/\\[a-zA-Z]+\s*/g, "").replace(/[{}]/g, ""))
    .replace(/\s+/g, " ")
    .trim();
  const w = plain.split(" ");
  return w.length > 9 ? `${w.slice(0, 9).join(" ")}…` : plain;
}

// ---------- the app's cards between the blocks ----------

interface StopCardProps {
  stop: ReaderStop;
  dealt: boolean;
  passed: boolean;
  sessionId?: number;
  bookId: number | null;
  chapterId: number;
  onAnswered: (r: ReaderAnswerResponse) => void;
  onPass: () => void;
}

function StopCard(props: StopCardProps) {
  const { stop } = props;
  return (
    <section className={`reader-stop reader-stop-${stop.kind}${props.dealt ? " is-dealt" : ""}`} data-testid="reader-stop" data-kind={stop.kind} data-dealt={props.dealt ? "1" : "0"} aria-label={STOP_NAME[stop.kind]}>
      <div className="reader-stop-head">
        <span className="reader-stop-tag">{STOP_NAME[stop.kind]}</span>
        <Hint text={STOP_WHY[stop.kind]} label={`Why ${STOP_NAME[stop.kind].toLowerCase()}?`} />
      </div>
      {isQuestion(stop) ? (
        <QuestionStop {...props} stop={stop} />
      ) : stop.kind === "ladder" ? (
        <LadderStopCard {...props} stop={stop} />
      ) : (
        <TryStopCard {...props} stop={stop} />
      )}
    </section>
  );
}

const STOP_NAME: Record<ReaderStop["kind"], string> = {
  recall: "Check yourself",
  predict: "Before you read on",
  ladder: "Your turn",
  try: "Try it",
};

const STOP_WHY: Record<ReaderStop["kind"], string> = {
  recall: "A question from Crucible, not the book, on what you have just read. Looking back at the text is fine.",
  predict: "The book is about to give this result. Say what you expect first: the passage that gives it is held back until you answer, and a guess is fine.",
  ladder: "Problems built like the book's example. Each one leaves more of the working to you; the steps not asked for are worked for you.",
  try: "A simulation of the idea you have just read about: predict the result, then run it.",
};

function QuestionStop({ stop, sessionId, dealt, onAnswered }: StopCardProps & { stop: ReaderQuestionStop }) {
  return <ReaderQuestion item={stop.item} result={stop.result} sessionId={sessionId} predict={stop.kind === "predict"} active={!dealt} onAnswered={onAnswered} />;
}

/** Problems of the book's example's shape, more of the working left to the learner each time. */
function LadderStopCard({ stop, sessionId, dealt, passed, onAnswered, onPass }: StopCardProps & { stop: ReaderLadderStop }) {
  const n = stop.rungs.length;
  const firstOpen = stop.rungs.findIndex((r) => r.steps.some((s) => s.state === "ask"));
  // One problem open at a time: those finished, then the one being worked.
  const shown = firstOpen === -1 ? stop.rungs : passed ? stop.rungs.slice(0, firstOpen) : stop.rungs.slice(0, firstOpen + 1);
  return (
    <div className="reader-ladder">
      <p className="reader-stop-lead">The same steps as the example, with less done for you each time.</p>
      {shown.map((rung, r) => (
        <div className="reader-rung" key={r} data-testid="reader-rung" data-rung={r}>
          <div className="reader-rung-head">
            <span className="muted small">
              Problem {r + 1} of {n}
            </span>
            <b>{rung.title}</b>
          </div>
          <Markdown>{rung.setup_md}</Markdown>
          <ol className="reader-steps">
            {rung.steps.map((st, k) => (
              <li key={k} className={`reader-step is-${st.state}`} data-state={st.state}>
                <div className="reader-step-name">
                  <span>
                    Step {k + 1}: {st.name}
                  </span>
                  <span className="muted small">{st.state === "shown" ? "worked for you" : st.state === "ask" ? "your turn" : st.state === "locked" ? "after the step before" : ""}</span>
                </div>
                {st.state === "shown" && st.work_md && <Markdown>{st.work_md}</Markdown>}
                {(st.state === "ask" || st.state === "done") && st.item && (
                  <ReaderQuestion key={st.item.item_id} item={st.item} result={st.result} sessionId={sessionId} working={st.work_md} active={!dealt && st.state === "ask"} onAnswered={onAnswered} />
                )}
              </li>
            ))}
          </ol>
        </div>
      ))}
      {passed && firstOpen !== -1 ? (
        <p className="muted small" data-testid="reader-ladder-skipped">
          You skipped {firstOpen === 0 ? "these problems" : "the rest of these problems"}.
        </p>
      ) : (
        !dealt && (
          <div className="actions">
            <button type="button" className="btn btn-ghost" data-testid="reader-ladder-skip" onClick={onPass}>
              Skip these problems
            </button>
          </div>
        )
      )}
    </div>
  );
}

function TryStopCard({ stop, sessionId, bookId, chapterId, passed, onPass }: StopCardProps & { stop: ReaderTryStop }) {
  const [ran, setRan] = useState(false);
  return (
    <div className="reader-try">
      <p className="reader-stop-lead">
        A <Term k="simulation" /> of {stop.node_name.toLowerCase()}.
      </p>
      {stop.done || ran ? (
        <p className="muted small" data-testid="reader-try-done">
          Done: you predicted the result and ran it.
        </p>
      ) : passed ? (
        <p className="muted small" data-testid="reader-try-skipped">
          Skipped.
        </p>
      ) : (
        <TryScenario
          nodeId={stop.node_id}
          itemId={stop.item_id}
          sessionId={sessionId}
          chapterId={chapterId}
          bookId={bookId}
          onDone={() => {
            // The unit says so the next time it is fetched; until then the reading goes on.
            setRan(true);
            onPass();
          }}
          onSkip={onPass}
        />
      )}
    </div>
  );
}
