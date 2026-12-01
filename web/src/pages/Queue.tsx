// The two small queues, one question at a time, built for a phone:
//   quick questions  (micro) up to three one-tap questions on what is closest to being forgotten
//   bedtime five     (presleep) the day's hardest material, for a last look before sleep
// Answers go in without a session id (the server logs them under the day's ambient session).
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { AnswerResult, api, ItemView } from "../api";
import { ItemAnswer, LearnerNote } from "../components/answer";
import { ErrorNote, MarkUnknownButton, Spinner, UnknownUndoNote } from "../components/controls";
import { setLastMarked } from "../lib/unknown";
import { Hint, ScreenIntro, Term } from "../components/help";
import { Markdown } from "../components/Markdown";
import { rememberBook } from "../lib/book";
import { errText, plural } from "../lib/format";
import type { TermKey } from "../lib/glossary";
import { useAsync, useKey } from "../lib/hooks";
import "../styles/learn.css";
import "../styles/session.css";

type Kind = "micro" | "presleep";

const COPY: Record<Kind, { title: string; term: TermKey; intro: string; empty: string }> = {
  micro: {
    title: "Quick questions",
    term: "quick_questions",
    intro: "A few one-tap questions on the concepts you are closest to forgetting. Tap the answer you think is right; there is nothing else to do. It takes a minute, and each answer moves that concept's next review.",
    empty: "Nothing is waiting. Questions appear here as concepts come close to being forgotten.",
  },
  presleep: {
    title: "Bedtime five",
    term: "bedtime_five",
    intro: "Five questions from the material you found hardest today, for shortly before you sleep. Answering them then helps you keep them.",
    empty: "Nothing is waiting. The bedtime five is drawn from what you found hardest today.",
  },
};

export function QueuePage({ kind }: { kind: Kind }) {
  const bookId = Number(useParams().id);
  const queue = useAsync<{ items: (ItemView & { repeat?: boolean })[] }>(() => (kind === "micro" ? api.micro(bookId) : api.presleep(bookId)), [bookId, kind]);
  const [at, setAt] = useState(0);
  const [score, setScore] = useState({ right: 0, done: 0 });
  useEffect(() => rememberBook(bookId), [bookId]);
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [at]);

  const copy = COPY[kind];
  const items = queue.data?.items ?? [];
  const total = items.length;
  const finished = total > 0 && at >= total;
  const record = (correct: boolean | null) => setScore((s) => ({ right: s.right + (correct ? 1 : 0), done: s.done + (correct === null ? 0 : 1) }));

  return (
    <div className="study queue" style={{ margin: "0 auto" }}>
      <div className="block-head">
        <div>
          <b>
            <Term k={copy.term}>{copy.title}</Term>
          </b>
          {total > 0 && !finished && (
            <span className="muted">
              {" "}
              · {at + 1} of {total}
            </span>
          )}
        </div>
        <Link className="btn btn-ghost btn-small" to={`/books/${bookId}/today`}>
          Today
        </Link>
      </div>
      <ScreenIntro id={kind} title={`About the ${copy.title.toLowerCase()}`} help={copy.term}>
        <p>{copy.intro}</p>
      </ScreenIntro>

      <UnknownUndoNote />
      {queue.loading && !queue.data ? (
        <Spinner />
      ) : queue.error ? (
        <ErrorNote error={queue.error} onRetry={queue.reload} />
      ) : total === 0 ? (
        <div className="empty" data-testid="queue-empty">
          {copy.empty}
          <div className="actions" style={{ justifyContent: "center" }}>
            <Link className="btn" to={`/books/${bookId}/today`}>
              Back to Today
            </Link>
          </div>
        </div>
      ) : finished ? (
        <div className="card" data-testid="queue-done">
          <h2>Done</h2>
          <p className="muted">
            {score.done > 0 ? `${score.right} of ${plural(score.done, "question")} right.` : "All answered."} Each answer has moved the review schedule for its concept.
          </p>
          <div className="actions">
            <Link className="btn btn-primary btn-large" to={`/books/${bookId}/today`}>
              Back to Today
            </Link>
          </div>
        </div>
      ) : kind === "micro" ? (
        <>
          <MicroCard
            key={items[at].item_id}
            item={items[at]}
            last={at === total - 1}
            onNext={(correct) => {
              record(correct);
              setAt((i) => i + 1);
            }}
            onUnknown={() => setAt((i) => i + 1)}
          />
        </>
      ) : (
        <>
          <ItemAnswer
            key={items[at].item_id}
            item={items[at]}
            context="presleep"
            bookId={bookId}
            head={
              <>
                <span>
                  Question {at + 1} of {total}
                </span>
                {items[at].repeat && (
                  <span className="row" style={{ gap: 0 }}>
                    <span className="tag">seen before</span>
                    <Hint text="No new version of this problem was ready, so this is one you have answered before." />
                  </span>
                )}
              </>
            }
            nextLabel={at === total - 1 ? "Finish" : "Next question"}
            onNext={(res) => {
              record(res.correct);
              setAt((i) => i + 1);
            }}
            onUnknown={() => setAt((i) => i + 1)}
          />
        </>
      )}
    </div>
  );
}

/**
 * One-tap multiple choice: tapping an option is the answer. A micro answer states no
 * confidence (none is asked, none is sent), so the whole thing is one tap and a glance.
 * Anything that is not multiple choice falls back to the ordinary answer card, also without one.
 */
function MicroCard({ item, last, onNext, onUnknown }: { item: ItemView; last: boolean; onNext: (correct: boolean | null) => void; onUnknown: () => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  const [res, setRes] = useState<AnswerResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownAt = useRef(performance.now());

  const tap = async (i: number) => {
    if (busy || res) return;
    setLastMarked(null);
    setPicked(i);
    setBusy(true);
    setError(null);
    try {
      setRes(await api.answer(item.item_id, { choice_index: i, latency_ms: Math.round(performance.now() - shownAt.current), context: "micro" }));
    } catch (e) {
      setError(errText(e));
      setPicked(null);
    } finally {
      setBusy(false);
    }
  };

  useKey(
    (e) => {
      if (res && e.key === "Enter") onNext(res.correct);
      const n = Number(e.key);
      if (!res && Number.isInteger(n) && n >= 1 && n <= (item.options_md?.length ?? 0)) void tap(n - 1);
    },
    [res, busy],
  );

  if (item.kind !== "choice" || !item.options_md) {
    return <ItemAnswer item={item} context="micro" bookId={null} nextLabel={last ? "Finish" : "Next"} onNext={(r) => onNext(r.correct)} onUnknown={onUnknown} />;
  }
  const unknown = item.can_mark_unknown && item.node_id !== null ? <MarkUnknownButton nodeId={item.node_id} onMarked={onUnknown} /> : null;

  return (
    <div className="card micro" data-item-id={item.item_id}>
      {item.setup_md && <Markdown>{item.setup_md}</Markdown>}
      <div className="micro-question">
        <Markdown>{item.question_md}</Markdown>
      </div>
      <div className="choices micro-choices" role="radiogroup">
        {item.options_md.map((opt, i) => {
          let cls = "choice";
          if (picked === i) cls += " is-on";
          if (res && res.correct_index !== null) {
            if (i === res.correct_index) cls += " is-right";
            else if (picked === i) cls += " is-wrong";
          }
          return (
            <button key={i} type="button" role="radio" aria-checked={picked === i} className={cls} disabled={busy || !!res} onClick={() => void tap(i)}>
              <Markdown inline>{opt}</Markdown>
            </button>
          );
        })}
      </div>
      {error && <div className="field-error">{error}</div>}
      {!res && !busy && unknown && <div className="actions">{unknown}</div>}
      {res && (
        <>
          <div className={`result-line ${res.correct ? "is-right" : "is-wrong"}`} data-testid="answer-result">
            {res.correct ? "Right" : "Wrong"}
          </div>
          {res.solution_md && (
            <div className="micro-why">
              <Markdown>{res.solution_md}</Markdown>
            </div>
          )}
          <LearnerNote delta={res.learner} />
          <div className="actions">
            <button className="btn btn-primary btn-large micro-next" onClick={() => onNext(res.correct)} autoFocus>
              {last ? "Finish" : "Next"}
            </button>
            {unknown}
          </div>
        </>
      )}
    </div>
  );
}
