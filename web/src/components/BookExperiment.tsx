// The ways in to a book's self-experiment (pages/Experiment.tsx), outside its own page: the
// book page's section (BookExperimentControls: where it stands, set one up or open it, Withdraw,
// the withdrawn ones), the card on the book's Progress (BookExperiment), and, with a book picker,
// Stats (ExperimentPicker). WithdrawModal is the one confirmation before withdrawing, used here
// and on the experiment's page.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, BookMode, Experiment, ExperimentBrief } from "../api";
import { errText, fmtDay, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { ErrorNote, Modal, Spinner } from "./controls";
import { Term } from "./help";
import "../styles/experiment.css";

const isLive = (e: ExperimentBrief) => e.status === "draft" || e.status === "registered";

function stateLine(all: ExperimentBrief[]): string {
  const live = all.find(isLive);
  const gone = all.filter((e) => e.status === "withdrawn").length;
  const past = gone ? ` ${plural(gone, "experiment")} withdrawn.` : "";
  if (!live) return `None running.${past}`;
  if (live.status === "draft") return `${live.name}: drafted with ${plural(live.n_pairs, "pair")}, not registered yet.${past}`;
  return `${live.name}: running since ${fmtDay(live.registered_at, false)}, ${plural(live.n_pairs, "pair")}.${past}`;
}

function buttonLabel(all: ExperimentBrief[]): string {
  const live = all.find(isLive);
  return !live ? "Set one up" : live.status === "draft" ? "Continue setting up" : "Open it";
}

/** The book's Progress: what the experiment is for, where it stands, and the way in. */
export function BookExperiment({ bookId }: { bookId: number }) {
  const list = useAsync(() => api.experiments(), []);
  const mine = (list.data ?? []).filter((e) => e.book_id === bookId);
  const line = list.data ? stateLine(mine) : list.error ? "Could not be loaded." : "…";
  return (
    <div className="card" data-testid="book-experiment" data-status={mine.find(isLive)?.status ?? "none"}>
      <h2>Do the questions and practice help you?</h2>
      <p>
        The <Term k="experiment" /> reads matched chapters of this book one each way, <Term k="pair">in pairs</Term>: one with Margin's questions and practice, one <Term k="reading_only" />. They are compared on{" "}
        <Term k="unseen_test">unseen tests</Term> 1, 7 and 28 days later. It is optional, and costs the reading time for every chapter in it.
      </p>
      <p className="answer" data-testid="book-experiment-state">
        {line}
      </p>
      <div className="actions">
        <Link className="btn btn-small" to={`/books/${bookId}/experiment`} data-testid="open-experiment">
          {list.data ? buttonLabel(mine) : "Open"}
        </Link>
      </div>
    </div>
  );
}

/** The book page's section: where the experiment stands, set one up or open it, Withdraw
 * behind its confirmation, and the withdrawn ones, each opening its record. */
export function BookExperimentControls({ bookId, onChanged }: { bookId: number; onChanged?: () => void }) {
  const data = useAsync(() => api.bookExperiments(bookId), [bookId]);
  const [withdrawing, setWithdrawing] = useState(false);
  if (data.error) return <ErrorNote error={data.error} onRetry={data.reload} />;
  if (!data.data) return <Spinner />;
  const d = data.data;
  const e = d.current;
  const tests = e ? e.units.flatMap((u) => u.tests) : [];
  const taken = tests.filter((t) => t.status === "taken").length;
  const line =
    e === null
      ? `None running. Any ${plural(d.chapters.filter((c) => c.problem === null).length, "chapter")} of this book not read yet can join one.`
      : e.status === "draft"
        ? `${e.name}: drafted with ${plural(e.pairs.length, "pair")}, not registered yet.`
        : `${e.name}: running since ${fmtDay(e.registered_at, false)}, ${plural(e.pairs.length, "pair")}, ${taken} of ${plural(tests.length, "unseen test")} taken.`;
  return (
    <div className="book-experiment-controls" data-testid="book-experiment-controls" data-status={e?.status ?? "none"}>
      <div className="book-control">
        <p className="small" data-testid="book-experiment-state">
          {line}
        </p>
        <span className="book-control-actions">
          <Link className="btn btn-small" to={`/books/${bookId}/experiment`} data-testid="open-experiment">
            {e === null ? "Set one up" : e.status === "draft" ? "Continue setting up" : "Open it"}
          </Link>
          {e?.status === "registered" && (
            <button className="btn btn-small btn-danger" onClick={() => setWithdrawing(true)} data-testid="book-experiment-withdraw">
              Withdraw…
            </button>
          )}
        </span>
      </div>
      {d.past.length > 0 && (
        <ul className="past-list" data-testid="book-experiments-past">
          {d.past.map((p) => (
            <li key={p.id}>
              <Link to={`/experiments/${p.id}`}>{p.name}</Link>
              <span className="muted small">
                withdrawn {fmtDay(p.withdrawn_at, false)}, kept as the record
              </span>
            </li>
          ))}
        </ul>
      )}
      {withdrawing && e && (
        <WithdrawModal
          exp={e}
          mode={d.mode}
          preparing={e.units.some((u) => !u.prepared)}
          onClose={() => setWithdrawing(false)}
          onDone={() => {
            data.reload();
            onChanged?.();
          }}
        />
      )}
    </div>
  );
}

/** The confirmation before withdrawing, saying exactly what happens. */
export function WithdrawModal({ exp, mode, preparing, onClose, onDone }: { exp: Experiment; mode: BookMode; preparing: boolean; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tests = exp.units.flatMap((u) => u.tests);
  const taken = tests.filter((t) => t.status === "taken").length;
  const waiting = tests.length - taken;
  const reading = exp.units.filter((u) => u.condition === "baseline").length;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.withdrawExperiment(exp.id);
      onClose();
      onDone();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <Modal title="Withdraw this experiment?" onClose={() => !busy && onClose()}>
      <div data-testid="withdraw-confirm">
        <p>
          <b>This cannot be undone.</b> What happens:
        </p>
        <ol className="confirm-steps">
          <li>
            <b>It stops, and is kept as the record:</b> its text, hash and seed, the assignment, the study time of each chapter, and the {plural(taken, "unseen test")} taken so far. From now on they count toward nothing.
          </li>
          <li>
            <b>Unseen tests not taken yet are deleted</b> ({waiting} now), except one for each chapter, as every ordinary chapter has. That one keeps all their questions.
          </li>
          {mode === "read" ? (
            <li>
              <b>Every chapter goes back to being read only</b>, like the rest of this book: the chapters with Margin lose their questions and practice. Switch the book to Study to keep them.
            </li>
          ) : (
            <li>
              <b>
                The {plural(reading, "reading-only chapter")} {reading === 1 ? "becomes an ordinary chapter" : "become ordinary chapters"}
              </b>
              : their questions between the paragraphs come back, practice on them is written just ahead of your reading, and they are scheduled with the rest.
            </li>
          )}
          {preparing && (
            <li>
              <b>Preparing its chapters stops.</b> What is ready is kept; the rest is prepared like any other chapter, when you come to it.
            </li>
          )}
        </ol>
        <p className="muted small">Nothing you have read, answered or practised is lost.</p>
        {error && (
          <div className="field-error" role="alert">
            {error}
          </div>
        )}
        <div className="actions actions-end">
          <button className="btn btn-primary" disabled={busy} onClick={onClose}>
            Keep it running
          </button>
          <button className="btn btn-danger" disabled={busy} onClick={() => void go()} data-testid="withdraw-go">
            {busy ? "Withdrawing…" : "Withdraw it"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Stats: every experiment, and a book picker to set one up or open a book's. */
export function ExperimentPicker() {
  const books = useAsync(() => api.books(), []);
  const list = useAsync(() => api.experiments(), []);
  const [chosen, setChosen] = useState<number | null>(null);
  const shelf = books.data ?? [];
  const bookId = chosen ?? shelf[0]?.id ?? null;
  const all = list.data ?? [];
  return (
    <section className="stats-section" data-testid="stats-experiment">
      <h2>Self-experiment</h2>
      <p className="muted">
        Whether Margin's questions and practice teach you more per hour than reading alone, tested on matched chapters of one book. It is optional; each book has its own.
      </p>
      {all.length > 0 && (
        <ul className="past-list" data-testid="experiment-list">
          {all.map((e) => (
            <li key={e.id} data-experiment={e.id} data-status={e.status}>
              <Link to={e.status === "draft" ? `/books/${e.book_id}/experiment` : `/experiments/${e.id}`}>{e.name}</Link>
              <span className="muted small">
                {e.book_title} · {plural(e.n_pairs, "pair")} ·{" "}
                {e.status === "draft" ? "draft" : e.status === "registered" ? `running since ${fmtDay(e.registered_at, false)}` : `withdrawn ${fmtDay(e.withdrawn_at, false)}`}
              </span>
            </li>
          ))}
        </ul>
      )}
      {shelf.length === 0 ? (
        <p className="muted small">Add a book first.</p>
      ) : (
        <div className="actions">
          <label className="field" style={{ margin: 0, minWidth: 0, flex: "1 1 220px" }}>
            <span className="field-label">Book</span>
            <select className="input" value={bookId ?? ""} onChange={(ev) => setChosen(Number(ev.target.value))} data-testid="experiment-book">
              {shelf.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
          </label>
          {bookId !== null && (
            <Link className="btn" to={`/books/${bookId}/experiment`} data-testid="experiment-book-open">
              Open its experiment
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
