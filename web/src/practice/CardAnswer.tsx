// A card in Practice, drawn as Study Reader draws it (practice.html, quiz.js): self-check and
// both-ways, fill-in, image labels (recall, Show answer, then Missed / Shaky / Got it / Easy), and
// choice, true / false, calculation and short answer (a confidence tap, Check, then the rating the
// answer earned, which a key or a tap changes); a card of the learner's own note type is recalled,
// its back taking the front's place on the face once shown. Nothing of the answer is on the page before the
// attempt is recorded: the server sends it with the result (offline, offline/api.ts unseals it
// once the attempt is on the device). Offline a short answer is rated by the learner.
import { ReactNode, useMemo, useRef, useState } from "react";
import { api, CardAnswerResult, CardRating, CardShape, CardVerdict, Confidence, PracticeCard } from "../api";
import { RubricMarks } from "../components/answer";
import { CalculatorButton } from "../components/Calculator";
import { AnswerInput, ConfidenceTap, ErrorNote } from "../components/controls";
import { Markdown, mediaUrl } from "../components/Markdown";
import { NoteFace } from "../components/NoteFace";
import { SourceModal } from "../components/SourceModal";
import { CalculatorSiteContext, useButtonBesideAnswer, useCalculatorSite } from "../calc/store";
import { useKey } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { CardActions } from "./CardEdit";

export const RATING_LABELS: Record<CardRating, string> = { 1: "Missed", 2: "Shaky", 3: "Got it", 4: "Easy" };
const VERDICT_LABELS: Record<CardVerdict, string> = { correct: "Right", partial: "Partly right", incorrect: "Not quite" };
const LETTERS = "ABCDEFGHIJ";

/**
 * The order to draw a choice card's options in, mixed anew for every showing: order[k] is the index
 * in the written choices of the k-th option drawn. Choices that speak of the others ("none of the
 * above") keep their places, and nothing moves when a choice or the explanation names options by
 * letter ("Both A and B"). Study Reader's quiz.js.
 */
const CHOICE_LETTERS = /\b(?:[Oo]ptions?|[Cc]hoices?|[Aa]nswers?) \(?[A-E]\b|\b[A-E]\)?,? (?:and|or|&) \(?[A-E]\b/;
const CHOICE_PLACED = /\b(?:of the above|of these|of those|of the others?|the above)\b/i;
export function choiceOrder(choices: string[], random = Math.random): number[] {
  const order = choices.map((_, k) => k);
  if (CHOICE_LETTERS.test(choices.join("\n"))) return order;
  const free = order.filter((k) => !CHOICE_PLACED.test(choices[k]));
  const mixed = free.slice();
  for (let i = mixed.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [mixed[i], mixed[j]] = [mixed[j], mixed[i]];
  }
  free.forEach((k, i) => {
    order[k] = mixed[i];
  });
  return order;
}

/** The rating an answer earns : wrong is Missed; right at 40 / 70 / 95% is Shaky / Got it / Easy. */
export const derivedRating = (verdict: CardVerdict, confidence: Confidence): CardRating => (verdict === "incorrect" ? 1 : verdict === "partial" ? 2 : ((confidence + 1) as CardRating));

export interface CardDone {
  rating: CardRating;
  /** Missed or not: what the summary's "recalled" counts. */
  passed: boolean;
}

export function CardAnswer({ card, head, onAnswered, onDone, onSkip }: { card: PracticeCard; head?: ReactNode; onAnswered: () => void; onDone: (d: CardDone) => void; onSkip: () => void }) {
  const p = card.prompt;
  const auto = !card.self_rated;
  const offline = useOfflineMode();
  const order = useMemo(() => (p.type === "choice" && p.choices ? choiceOrder(p.choices) : null), [p]);
  const started = useRef(Date.now());
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [choice, setChoice] = useState<number | null>(null); // the written index
  const [tf, setTf] = useState<boolean | null>(null);
  const [text, setText] = useState("");
  const [result, setResult] = useState<CardAnswerResult | null>(null);
  const [rating, setRating] = useState<CardRating | null>(null);
  const [verdict, setVerdict] = useState<CardVerdict | null>(null);
  const [due, setDue] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const ready = p.type === "choice" ? choice !== null : p.type === "truefalse" ? tf !== null : text.trim() !== "";
  const response = p.type === "choice" ? { choice: choice as number } : p.type === "truefalse" ? { value: tf as boolean } : { text: text.trim() };
  const took = () => Date.now() - started.current;

  const settle = (r: CardAnswerResult) => {
    setResult(r);
    setRating(r.rating);
    setVerdict(r.verdict);
    setDue(r.schedule.in);
    onAnswered();
  };

  const check = async () => {
    if (!ready || confidence === null || busy || result) return;
    setBusy(true);
    setError(null);
    try {
      settle(await api.answerCard(card.id, { response, confidence, version: card.version, duration_ms: took() }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const reveal = async () => {
    if (busy || result) return;
    setBusy(true);
    setError(null);
    try {
      settle(await api.revealCard(card.id, { version: card.version, duration_ms: took() }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  /** Rate (or keep) and move on. A self-rated card's reveal recorded Missed; anything else replaces it.
   * A rating the learner was asked for is always sent, Missed too: offline it says the rating is theirs. */
  const rate = async (r: CardRating) => {
    if (!result || busy) return;
    if (r !== rating || result.pending) {
      setBusy(true);
      try {
        await api.rateCardReview(result.review_id, { rating: r });
      } catch (e) {
        setError(e);
        setBusy(false);
        return;
      }
      setBusy(false);
    }
    onDone({ rating: r, passed: r > 1 });
  };

  /** The learner's own verdict on a short answer: the rating follows from it. */
  const overrule = async (v: CardVerdict) => {
    if (!result || busy || v === verdict) return;
    setBusy(true);
    setError(null);
    try {
      const out = await api.rateCardReview(result.review_id, { verdict: v });
      setVerdict(out.verdict);
      setRating(out.rating);
      setDue(out.schedule.in);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  // Self-rated, and a short answer the grader could not mark: the learner rates it.
  const toRate = !!result && (result.pending || !auto);
  const suggested: CardRating = toRate ? (rating && rating > 1 ? rating : 3) : (rating ?? 3);
  useKey(
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!result) {
        if (!auto && (e.key === " " || e.key === "Enter")) {
          e.preventDefault();
          void reveal();
        } else if (auto && e.key === "Enter" && p.type !== "short_answer") {
          e.preventDefault();
          void check();
        }
        return;
      }
      if ("1234".includes(e.key) && e.key.length === 1) {
        e.preventDefault();
        void rate(Number(e.key) as CardRating);
      } else if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        void rate(suggested);
      }
    },
    [result, rating, busy, ready, confidence, text, choice, tf],
  );

  const shown = result?.answer;
  const correctIndex = shown && p.type === "choice" ? (shown.answer as number) : null;
  return (
    <div className={`card item-answer card-question${result ? " is-answered" : ""}`} data-testid="card" data-card-type={card.type} data-card-id={card.id}>
      <div className="item-head">
        <span className="row">{head}</span>
        {!offline && <CardActions card={card} onChanged={onSkip} answered={!!result} />}
      </div>
      <CardPromptBox card={card} revealed={!!result} answerText={shown?.answer}>
        {p.type === "image_labels" && <ImageLabels image={p.image ?? ""} shapes={shown?.shapes ?? p.shapes ?? []} active={p.active ?? 0} showing={!!result} />}
        {result && (p.type === "self_check" || p.type === "both_ways") && (
          <div className="card-back" data-testid="card-back">
            <Markdown rich={p.html}>{String(shown?.answer ?? "")}</Markdown>
          </div>
        )}
      </CardPromptBox>

      {p.type === "choice" && p.choices && order && (
        <div className="choices" role="radiogroup" aria-label="Choices">
          {order.map((k, drawn) => {
            let cls = "choice";
            if (choice === k) cls += " is-on";
            if (correctIndex !== null) cls += k === correctIndex ? " is-right" : choice === k ? " is-wrong" : " is-dim";
            return (
              <button key={k} type="button" role="radio" aria-checked={choice === k} className={cls} disabled={!!result || busy} onClick={(e) => (setChoice(k), e.currentTarget.blur())}>
                <span className="choice-letter">{LETTERS[drawn]}</span>
                <Markdown inline rich={p.html}>
                  {p.choices![k]}
                </Markdown>
              </button>
            );
          })}
        </div>
      )}
      {p.type === "truefalse" && (
        <div className="choices choices-tf" role="radiogroup" aria-label="True or false">
          {[true, false].map((v) => {
            let cls = "choice";
            if (tf === v) cls += " is-on";
            if (shown) cls += shown.answer === v ? " is-right" : tf === v ? " is-wrong" : " is-dim";
            return (
              <button key={String(v)} type="button" role="radio" aria-checked={tf === v} className={cls} disabled={!!result || busy} onClick={(e) => (setTf(v), e.currentTarget.blur())}>
                {v ? "True" : "False"}
              </button>
            );
          })}
        </div>
      )}
      {p.type === "calculation" &&
        (result ? (
          <div className="card-given">
            <div>
              <span className="block-label">Your answer</span> <code>{text}</code> {p.unit && <span className="muted">{p.unit}</span>}
            </div>
            {verdict !== "correct" && (
              <div data-testid="card-expected">
                <span className="block-label">Answer</span> <Markdown inline>{texAnswer(shown?.answer)}</Markdown> {shown?.unit && <span className="muted">{shown.unit}</span>}
              </div>
            )}
          </div>
        ) : (
          <AnswerInput spec={{ kind: "number", unit: p.unit || null, hint: null }} value={text} onChange={setText} onEnter={() => void check()} disabled={busy} autoFocus />
        ))}
      {p.type === "short_answer" &&
        (result ? (
          <div className="card-given" data-testid="card-given">
            {text}
          </div>
        ) : (
          <textarea
            className="input card-short"
            rows={3}
            placeholder="Your answer"
            aria-label="Your answer"
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void check();
              } else if (e.key === "Escape") e.currentTarget.blur();
            }}
          />
        ))}

      {error !== null && <ErrorNote error={error} />}

      {!result &&
        (auto ? (
          <div className="card-check">
            <ConfidenceTap value={confidence} onChange={setConfidence} disabled={busy} />
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={!ready || confidence === null || busy} onClick={() => void check()} data-testid="card-check">
                {p.type === "short_answer" ? "Check my answer" : "Check"}
              </button>
              {ready && confidence !== null && <span className="muted small keys-hint">{p.type === "short_answer" ? "Ctrl+Enter to check" : "Enter to check"}</span>}
            </div>
          </div>
        ) : (
          <div className="actions card-reveal-row">
            <button className="btn btn-primary btn-large" onClick={() => void reveal()} disabled={busy} data-testid="card-reveal">
              Show answer
            </button>
            <span className="muted small keys-hint">Space to show</span>
          </div>
        ))}

      {result && (
        <div className="card-result" data-testid="card-result">
          {auto && !result.pending && verdict && (
            <div className={`result-line ${verdict === "correct" ? "is-right" : verdict === "partial" ? "is-pending" : "is-wrong"}`} data-testid="card-verdict">
              {VERDICT_LABELS[verdict]}
            </div>
          )}
          {result.pending && auto && (
            <p className="muted" data-testid="card-pending">
              {offline ? "Written answers cannot be graded without a connection. Rate it yourself: your rating stands." : "The grader could not mark this answer. Rate it yourself."}
            </p>
          )}
          {p.type === "image_labels" && <ImageLabelNames shapes={shown?.shapes ?? []} active={p.active ?? 0} />}
          {p.type === "short_answer" && result.grade && <RubricMarks points={result.grade.points} wrongClaims={result.grade.wrong_claims} feedback={result.grade.feedback_md} />}
          {p.type === "short_answer" && (
            <>
              {shown?.answer ? (
                <div className="block">
                  <div className="block-label">Model answer</div>
                  <Markdown rich={p.html}>{String(shown.answer)}</Markdown>
                </div>
              ) : null}
              {!result.grade && shown?.rubric ? (
                <div className="block">
                  <div className="block-label">A full answer covers</div>
                  <Markdown rich={p.html}>{shown.rubric}</Markdown>
                </div>
              ) : null}
              {!result.pending && (
                <div className="verdict-override" role="group" aria-label="Your own verdict">
                  <span className="muted small">Not what you would say?</span>
                  {(["correct", "partial", "incorrect"] as CardVerdict[]).map((v) => (
                    <button key={v} type="button" className={`btn btn-small${verdict === v ? " is-on" : ""}`} aria-pressed={verdict === v} disabled={busy} onClick={() => void overrule(v)} data-testid={`verdict-${v}`}>
                      {VERDICT_LABELS[v]}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          {shown?.explanation ? (
            <div className="block card-explain">
              <Markdown rich={p.html}>{shown.explanation}</Markdown>
            </div>
          ) : null}
          <div className="rate-head">
            {toRate ? (
              <span>How well did you know it?</span>
            ) : (
              <span data-testid="card-rated">
                Rated <b>{RATING_LABELS[rating ?? 3]}</b>
                {due ? ` · back in ${due}` : ""}
              </span>
            )}
          </div>
          <RatingRow previews={result.previews} current={toRate ? null : rating} suggested={suggested} onRate={(r) => void rate(r)} disabled={busy} />
          <div className="muted small keys-hint" style={{ textAlign: "center" }}>
            1–4 to rate · Space for {RATING_LABELS[suggested]}
          </div>
        </div>
      )}
    </div>
  );
}

/** A calculation card's expected answer, as math. */
function texAnswer(a: unknown): string {
  const s = String(a ?? "").trim();
  if (!s) return "";
  return s.startsWith("$") ? s : `$${s}$`;
}

/** Answered and online, the card's page opens in place (SourceModal): before, it could give the answer away. */
function CardMeta({ card, answered }: { card: PracticeCard; answered: boolean }) {
  const deck = card.deck.name.split("::").pop() ?? card.deck.name;
  const offline = useOfflineMode();
  const [open, setOpen] = useState(false);
  const page = card.page !== null && card.book_id !== null ? card.page + 1 : null;
  return (
    <span className="card-meta muted small">
      {card.varied && <span className="card-tag">{card.type === "choice" ? "New choices" : "New numbers"}</span>}
      <span title={card.deck.name}>{deck}</span>
      {page !== null &&
        (answered && !offline ? (
          <button type="button" className="cite" onClick={() => setOpen(true)} data-testid="card-page">
            p. {page}
          </button>
        ) : (
          <span>p. {page}</span>
        ))}
      {open && page !== null && <SourceModal source={{ page, quote: null, section: null, chunkId: null }} bookId={card.book_id} onClose={() => setOpen(false)} />}
    </span>
  );
}

// Anki's flag colours (browser.py's FLAGS).
export const FLAG_COLORS: Record<number, string> = { 1: "#ff6b6b", 2: "#ffa94d", 3: "#51cf66", 4: "#4dabf7", 5: "#f783ac", 6: "#22b8cf", 7: "#b197fc" };
export const FLAG_NAMES: Record<number, string> = { 1: "Red", 2: "Orange", 3: "Green", 4: "Blue", 5: "Pink", 6: "Turquoise", 7: "Purple" };

/** Cards recalled from memory: drawn centred, as a flashcard's face. */
const RECALL_TYPES = new Set(["self_check", "both_ways", "fill_in", "image_labels", "custom"]);
/** Cards that may need arithmetic: the only ones offered the calculator's button. */
const CALC_TYPES = new Set(["calculation", "short_answer"]);

/** The card's face: its deck and page, the question (or a fill-in's or note type's revealed side),
 * a recalled card's back once shown, and the calculator's button on cards that may need it. */
function CardPromptBox({ card, revealed, answerText, children }: { card: PracticeCard; revealed: boolean; answerText: unknown; children?: ReactNode }) {
  const p = card.prompt;
  const ref = useRef<HTMLDivElement>(null);
  const custom = p.type === "custom";
  const text = (p.type === "fill_in" || custom) && revealed && typeof answerText === "string" ? answerText : p.question;
  useCalculatorSite(ref, "full", `${card.id}:${card.version}`, card.book_id);
  const beside = useButtonBesideAnswer(ref);
  return (
    <div className={`item-prompt card-prompt card-face${RECALL_TYPES.has(p.type) ? " is-recall" : ""}`} ref={ref} data-calculator="full">
      <CardMeta card={card} answered={revealed} />
      <CalculatorSiteContext.Provider value={ref}>
        {text && (
          <div className="item-question" data-testid="card-question">
            {custom ? (
              <NoteFace
                key={revealed ? "back" : "front"}
                html={text}
                css={card.note_type?.css ?? ""}
                scopeKey={card.note_type ? `nt${card.note_type.id}` : undefined}
                side={revealed ? "back" : "front"}
                className={card.note_type ? `card${card.note_type.template}` : undefined}
              />
            ) : (
              <Markdown rich={p.html}>{text}</Markdown>
            )}
          </div>
        )}
        {children}
      </CalculatorSiteContext.Provider>
      {!beside && CALC_TYPES.has(p.type) && (
        <div className="calc-open-row">
          <CalculatorButton site={ref} />
        </div>
      )}
    </div>
  );
}

/**
 * An image with its labels masked (Anki's image occlusion): the label asked for is hidden until the
 * answer shows, then outlined; the others stay covered if they were made "hide all, guess one" (oi).
 * Positions are fractions of the image.
 */
export function ImageLabels({ image, shapes, active, showing }: { image: string; shapes: CardShape[]; active: number; showing: boolean }) {
  return (
    <div className="image-labels" data-testid="image-labels">
      <img src={mediaUrl(image)} alt="" />
      <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
        {shapes.map((s, i) => {
          const mine = s.ord === active;
          if (!mine && !s.oi) return null;
          const cls = mine ? (showing ? "mask mine shown" : "mask mine") : "mask other";
          if (s.shape === "ellipse") {
            const rx = s.rx ?? (s.width ?? 0) / 2;
            const ry = s.ry ?? (s.height ?? 0) / 2;
            return <ellipse key={i} className={cls} cx={(s.left ?? 0) + rx} cy={(s.top ?? 0) + ry} rx={rx} ry={ry} />;
          }
          if (s.shape === "polygon" && s.points) return <polygon key={i} className={cls} points={s.points.map((pt) => pt.join(",")).join(" ")} />;
          if (s.shape === "text") return null;
          return <rect key={i} className={cls} x={s.left ?? 0} y={s.top ?? 0} width={s.width ?? 0} height={s.height ?? 0} />;
        })}
      </svg>
    </div>
  );
}

function ImageLabelNames({ shapes, active }: { shapes: CardShape[]; active: number }) {
  const names = shapes.filter((s) => s.ord === active && s.text).map((s) => s.text);
  if (!names.length) return null;
  return (
    <div className="card-back" data-testid="card-back">
      <b>{names.join(", ")}</b>
    </div>
  );
}

/** Missed / Shaky / Got it / Easy, each with when it would bring the card back. */
export function RatingRow({
  previews,
  current,
  suggested,
  onRate,
  disabled,
}: {
  previews: Record<string, string>;
  current: CardRating | null;
  suggested: CardRating;
  onRate: (r: CardRating) => void;
  disabled?: boolean;
}) {
  return (
    <div className="rate-row" role="group" aria-label="Rating">
      {([1, 2, 3, 4] as CardRating[]).map((k) => (
        <button
          key={k}
          type="button"
          className={`rate rate-${k}${k === suggested ? " is-suggested" : ""}${k === current ? " is-on" : ""}`}
          aria-pressed={k === current}
          disabled={disabled}
          onClick={() => onRate(k)}
          data-testid={`rate-${k}`}
        >
          <span className="rate-label">{RATING_LABELS[k]}</span>
          <span className="rate-when">{previews[String(k)] ?? ""}</span>
          <kbd className="rate-key">{k}</kbd>
        </button>
      ))}
    </div>
  );
}
