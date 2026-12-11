// One sitting of the book, read in the app: the book's own blocks in order, with the app's
// questions set between them. The reading stops at the first question not yet dealt with, so
// the page grows as the learner goes: text, a question, (once answered) more text, the next.
//
// What is the book's and what is the app's is always visible: the book's text is set as a page
// (its page numbers in the margin), and everything the app adds is a card of its own, named.
import { ReactNode, useEffect, useMemo, useState } from "react";
import { useFigureAsk } from "../chat/ReaderTools";
import { MoreDetails } from "../components/help";
import { Markdown, type FigureLinks } from "../components/Markdown";
import { Modal } from "../components/controls";
import { errText, plural } from "../lib/format";
import { useActiveTimer } from "../lib/hooks";
import { ReaderQuestion } from "./Question";
import { api, type ReaderAnswerResponse, type ReaderLadderStop, type ReaderFigureRef, type ReaderQuestionStop, type ReaderStop, type ReaderTextBlock, type ReaderUnit } from "../api";
import "../styles/learn.css";
import "../styles/reader.css";

export interface UnitViewProps {
  unit: ReaderUnit;
  /** The unit as it reads after an answer (the server returns it with every answer). */
  onUnit: (u: ReaderUnit) => void;
  bookId: number | null;
  /** The button at the end, once every question has been dealt with. */
  finishLabel: string;
  /** Active seconds spent on the unit; a rejected promise is shown under the button. */
  onFinish: (seconds: number) => void | Promise<void>;
  /** Finished: the button at the end has done its work and is gone. */
  finished?: boolean;
  /** A row of tools under the section's title (chats, notes, read aloud). */
  tools?: ReactNode;
}

// ---------- which questions are dealt with ----------

/** Local to this device: problems the learner chose to pass over. */
const PASSED_KEY = (unitId: number) => `margin.reader.${unitId}.passed`;

function readPassed(unitId: number): Set<string> {
  try {
    const raw = window.localStorage.getItem(PASSED_KEY(unitId));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

const stopKey = (s: ReaderStop) => `stop-${s.id}`;

const isQuestion = (s: ReaderStop): s is ReaderQuestionStop => s.kind !== "ladder";

/** Has the reading got past this question? */
export function stopDealt(s: ReaderStop, passed: ReadonlySet<string>): boolean {
  if (isQuestion(s)) return s.result !== null;
  if (passed.has(stopKey(s))) return true;
  return s.rungs.every((r) => r.steps.every((st) => st.state !== "ask"));
}

// ---------- the unit ----------

export function UnitView({ unit, onUnit, bookId, finishLabel, onFinish, finished, tools }: UnitViewProps) {
  const timer = useActiveTimer();
  const [passed, setPassed] = useState<Set<string>>(() => readPassed(unit.id));
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  useEffect(() => setPassed(readPassed(unit.id)), [unit.id]);

  // A figure number in the text, tapped: the book's figure, from wherever it is printed.
  const [shownFigure, setShownFigure] = useState<ReaderFigureRef | null>(null);
  const figures = useMemo<FigureLinks | undefined>(() => {
    const refs = new Map((unit.figure_refs ?? []).map((f) => [f.key, f]));
    if (!refs.size) return undefined;
    return { has: (k) => refs.has(k), open: (k) => setShownFigure(refs.get(k) ?? null) };
  }, [unit.figure_refs]);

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
      parts.push(<StopCard key={stopKey(s)} stop={s} dealt={dealt} passed={passed.has(stopKey(s))} bookId={bookId} onAnswered={answered} onPass={() => pass(s)} />);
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
            <span>p. {b.page}</span>
          </div>,
        );
        lastPage = b.page;
      }
      parts.push(<BookBlock key={`b-${b.i}`} block={b} unitId={unit.id} answer={answerBlocks.has(b.i)} figures={figures} />);
      // A figure this block names that the book printed further on, past the section's end.
      for (const f of unit.figures_ahead ?? [])
        if (f.after_block === b.i)
          parts.push(
            <div key={`ahead-${f.unit_id}-${f.block.i}`} className="reader-block reader-figure-ahead" data-testid="reader-figure-ahead">
              <BookFigure block={f.block} unitId={f.unit_id} ask />
            </div>,
          );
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

  return (
    <article className="reader" data-unit={unit.id} data-testid="reader-unit">
      <header className="reader-head">
        <h1 className="reader-title">{unit.title}</h1>
        <div className="muted small">
          {unitFacts(unit)}
          {unit.status === "text" && !unit.plain && (
            <span data-testid="reader-plain" data-writing={unit.writing ? "1" : "0"}>
              {" · "}
              {unit.writing ? "questions being written" : "no questions yet"}
            </span>
          )}
        </div>
        {tools}
      </header>
      <div className="reader-flow">{parts}</div>
      {shownFigure && (
        <Modal title={shownFigure.block.label ?? "Figure"} onClose={() => setShownFigure(null)} wide>
          <div data-testid="figure-ref-shown">
            <BookFigure block={shownFigure.block} unitId={shownFigure.unit_id} ask />
          </div>
        </Modal>
      )}
      {open === null && !finished && (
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

/** "pp. 59–61 · 9 min · 3 questions" */
export function unitFacts(unit: Pick<ReaderUnit, "page_start" | "page_end" | "paged" | "est_minutes" | "n_stops">): string {
  const pages = unit.page_start !== null && unit.paged ? (unit.page_end !== null && unit.page_end !== unit.page_start ? `pp. ${unit.page_start}–${unit.page_end}` : `p. ${unit.page_start}`) : null;
  const questions = unit.n_stops > 0 ? plural(unit.n_stops, "question") : null;
  return [pages, `${Math.max(1, Math.round(unit.est_minutes))} min`, questions].filter(Boolean).join(" · ");
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const sameTitle = (md: string, title: string) => norm(md) === norm(title);

// ---------- the book's blocks ----------

/** One block of the book. ask: offer "Ask about this figure" in a figure's menu (not in a citation's excerpt, components/SourceModal.tsx). */
export function BookBlock({ block, unitId, answer, ask = true, figures }: { block: ReaderTextBlock; unitId: number; answer: boolean; ask?: boolean; figures?: FigureLinks }) {
  const cls = `reader-block reader-${block.type}${answer ? " is-answer" : ""}`;
  // A description of a figure whose own drawing is shown: redundant, and not the book's words.
  if (block.role === "described") return null;
  if (block.role === "cut" || block.role === "aside") {
    const kind = block.role === "cut" ? "Filler" : "Aside";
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
          <BlockBody block={block} unitId={unitId} ask={ask} figures={figures} />
        </MoreDetails>
      </div>
    );
  }
  return (
    <div className={cls} data-i={block.i}>
      <BlockBody block={block} unitId={unitId} ask={ask} figures={figures} />
    </div>
  );
}

function BlockBody({ block, unitId, ask, figures }: { block: ReaderTextBlock; unitId: number; ask: boolean; figures?: FigureLinks }) {
  if (block.type === "heading") {
    const level = Math.min(4, Math.max(2, block.level ?? 2));
    return (
      <div role="heading" aria-level={level} className={`reader-h reader-h${level}`}>
        <Markdown inline figures={figures}>
          {block.md}
        </Markdown>
      </div>
    );
  }
  if (block.type === "figure") return <BookFigure block={block} unitId={unitId} ask={ask} />;
  return (
    <Markdown className="reader-prose" figures={figures}>
      {block.md}
    </Markdown>
  );
}

/** The book's drawing when it can be fetched; otherwise the book's own description of it. */
function BookFigure({ block, unitId, ask }: { block: ReaderTextBlock; unitId: number; ask: boolean }) {
  const [failed, setFailed] = useState(false);
  const text = figureText(block.md, block.label);
  const drawn = !!block.image && !failed;
  const fig = useFigureAsk(unitId, block, { ask, described: !drawn });
  if (drawn) {
    return (
      <figure className="reader-figure" data-testid="reader-figure" {...fig.menu}>
        <img src={api.readerFigureUrl(unitId, block.i)} alt={text} loading="lazy" onError={() => setFailed(true)} />
        {block.label && <figcaption>{block.label}</figcaption>}
      </figure>
    );
  }
  return (
    <figure className="reader-figure is-described" data-testid="reader-figure" {...fig.menu}>
      <figcaption>{block.label ?? "Figure"}</figcaption>
      <Markdown className="reader-prose">{text}</Markdown>
      {fig.button}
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
  bookId: number | null;
  onAnswered: (r: ReaderAnswerResponse) => void;
  onPass: () => void;
}

function StopCard(props: StopCardProps) {
  const { stop } = props;
  return (
    <section className={`reader-stop reader-stop-${stop.kind}${props.dealt ? " is-dealt" : ""}`} data-testid="reader-stop" data-kind={stop.kind} data-dealt={props.dealt ? "1" : "0"} aria-label={STOP_NAME[stop.kind]}>
      <div className="reader-stop-tag">{STOP_NAME[stop.kind]}</div>
      {isQuestion(stop) ? (
        <QuestionStop {...props} stop={stop} />
      ) : (
        <LadderStopCard {...props} stop={stop} />
      )}
    </section>
  );
}

const STOP_NAME: Record<ReaderStop["kind"], string> = {
  recall: "Check yourself",
  predict: "Before you read on",
  example: "Your turn",
  ladder: "Your turn",
};

function QuestionStop({ stop, dealt, onAnswered }: StopCardProps & { stop: ReaderQuestionStop }) {
  return <ReaderQuestion item={stop.item} result={stop.result} predict={stop.kind === "predict"} active={!dealt} onAnswered={onAnswered} />;
}

/** Problems of the book's example's shape, more of the working left to the learner each time
 * (written before December 2026; now one whole problem follows a worked example). */
function LadderStopCard({ stop, dealt, passed, onAnswered, onPass }: StopCardProps & { stop: ReaderLadderStop }) {
  const n = stop.rungs.length;
  const firstOpen = stop.rungs.findIndex((r) => r.steps.some((s) => s.state === "ask"));
  // One problem open at a time: those finished, then the one being worked.
  const shown = firstOpen === -1 ? stop.rungs : passed ? stop.rungs.slice(0, firstOpen) : stop.rungs.slice(0, firstOpen + 1);
  return (
    <div className="reader-ladder">
      {shown.map((rung, r) => (
        <div className="reader-rung" key={r} data-testid="reader-rung" data-rung={r}>
          <div className="reader-rung-head">
            <b>{rung.title}</b>
            {n > 1 && (
              <span className="muted small">
                {r + 1} of {n}
              </span>
            )}
          </div>
          <Markdown>{rung.setup_md}</Markdown>
          <ol className="reader-steps">
            {rung.steps.map((st, k) => (
              <li key={k} className={`reader-step is-${st.state}`} data-state={st.state}>
                <div className="reader-step-name">
                  {k + 1}. {st.name}
                </div>
                {st.state === "shown" && st.work_md && <Markdown>{st.work_md}</Markdown>}
                {(st.state === "ask" || st.state === "done") && st.item && (
                  <ReaderQuestion key={st.item.item_id} item={st.item} result={st.result} working={st.work_md} active={!dealt && st.state === "ask"} onAnswered={onAnswered} />
                )}
              </li>
            ))}
          </ol>
        </div>
      ))}
      {passed && firstOpen !== -1 ? (
        <p className="muted small" data-testid="reader-ladder-skipped">
          Skipped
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
