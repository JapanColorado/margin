// The ways in to a book's self-experiment (pages/Experiment.tsx), outside its own page: the
// book page's section (BookExperimentControls: where it stands, set one up or open it, Withdraw in
// its menu, the withdrawn ones), the card on the book's Progress (BookExperiment), and, with a book
// picker, Stats (ExperimentPicker). Each experiment listed has a right-click menu (a long press on
// a touch screen). WithdrawModal is the one confirmation before withdrawing, used here
// and on the experiment's page.
import { ReactNode, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, BookMode, Experiment, ExperimentBrief } from "../api";
import { errText, fmtDay, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { useContextMenu } from "./ContextMenu";
import { ErrorNote, Modal, Spinner } from "./controls";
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
      <h2>Self-experiment</h2>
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

/** A withdrawn experiment in a list: its name opens its record, as does its menu. */
export function PastExperiment({ id, name, children }: { id: number; name: string; children: ReactNode }) {
  const navigate = useNavigate();
  const to = `/experiments/${id}`;
  const menu = useContextMenu(() => [{ label: "Open", onSelect: () => navigate(to) }], { title: name });
  return (
    <li data-experiment={id} {...menu}>
      <Link to={to}>{name}</Link>
      {children}
    </li>
  );
}

/** The book page's section: where the experiment stands, set one up or open it (with Withdraw,
 * behind its confirmation, in its menu), and the withdrawn ones, each opening its record. */
export function BookExperimentControls({ bookId, onChanged }: { bookId: number; onChanged?: () => void }) {
  const data = useAsync(() => api.bookExperiments(bookId), [bookId]);
  const [withdrawing, setWithdrawing] = useState(false);
  const navigate = useNavigate();
  const cur = data.data?.current ?? null;
  const open = cur === null ? "Set one up" : cur.status === "draft" ? "Continue setting up" : "Open it";
  const menu = useContextMenu(
    () => [
      { label: open, onSelect: () => navigate(`/books/${bookId}/experiment`) },
      cur?.status === "registered" && "-",
      cur?.status === "registered" && { label: "Withdraw…", danger: true, onSelect: () => setWithdrawing(true), testid: "book-experiment-withdraw" },
    ],
    { title: cur?.name ?? "Self-experiment" },
  );
  if (data.error) return <ErrorNote error={data.error} onRetry={data.reload} />;
  if (!data.data) return <Spinner />;
  const d = data.data;
  const e = d.current;
  const tests = e ? e.units.flatMap((u) => u.tests) : [];
  const taken = tests.filter((t) => t.status === "taken").length;
  const line =
    e === null
      ? "None running"
      : e.status === "draft"
        ? `${e.name} · draft, ${plural(e.pairs.length, "pair")}`
        : `${e.name} · running since ${fmtDay(e.registered_at, false)} · ${plural(e.pairs.length, "pair")} · ${taken} of ${plural(tests.length, "unseen test")} taken`;
  return (
    <div className="book-experiment-controls" data-testid="book-experiment-controls" data-status={e?.status ?? "none"}>
      <div className="book-control" data-testid="book-experiment-current" {...menu}>
        <p className="small" data-testid="book-experiment-state">
          {line}
        </p>
        <span className="book-control-actions">
          <Link className="btn btn-small" to={`/books/${bookId}/experiment`} data-testid="open-experiment">
            {open}
          </Link>
        </span>
      </div>
      {d.past.length > 0 && (
        <ul className="past-list" data-testid="book-experiments-past">
          {d.past.map((p) => (
            <PastExperiment key={p.id} id={p.id} name={p.name}>
              <span className="muted small">withdrawn {fmtDay(p.withdrawn_at, false)}</span>
            </PastExperiment>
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

/** One experiment in Stats' list: its name opens it; its menu also has the book's experiments and the book. */
function ListedExperiment({ exp: e }: { exp: ExperimentBrief }) {
  const navigate = useNavigate();
  const to = e.status === "draft" ? `/books/${e.book_id}/experiment` : `/experiments/${e.id}`;
  const menu = useContextMenu(
    () => [
      { label: e.status === "draft" ? "Continue setting up" : "Open", onSelect: () => navigate(to) },
      e.status !== "draft" && { label: "The book's experiments", onSelect: () => navigate(`/books/${e.book_id}/experiment`) },
      { label: "Open the book", onSelect: () => navigate(`/books/${e.book_id}`) },
    ],
    { title: e.name },
  );
  return (
    <li data-experiment={e.id} data-status={e.status} {...menu}>
      <Link to={to}>{e.name}</Link>
      <span className="muted small">
        {e.book_title} · {plural(e.n_pairs, "pair")} ·{" "}
        {e.status === "draft" ? "draft" : e.status === "registered" ? `running since ${fmtDay(e.registered_at, false)}` : `withdrawn ${fmtDay(e.withdrawn_at, false)}`}
      </span>
    </li>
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
      {all.length > 0 && (
        <ul className="past-list" data-testid="experiment-list">
          {all.map((e) => (
            <ListedExperiment key={e.id} exp={e} />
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
