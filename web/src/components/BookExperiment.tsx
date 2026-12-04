// A book's way in to its self-experiment (pages/Experiment.tsx): where it stands in a line, and
// a button to set one up or open it. Mounted with one line wherever a book's controls are (the
// Library's "Manage this book", a Read-only book's page, the map's options, Progress), and, with a
// book picker, on Stats.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, ExperimentBrief } from "../api";
import { fmtDay, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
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

/** `row`: a line among a book's controls. `card`: the same with what the experiment is for. */
export function BookExperiment({ bookId, variant = "row" }: { bookId: number; variant?: "row" | "card" }) {
  const list = useAsync(() => api.experiments(), []);
  const mine = (list.data ?? []).filter((e) => e.book_id === bookId);
  const line = list.data ? stateLine(mine) : list.error ? "Could not be loaded." : "…";
  const button = (
    <Link className="btn btn-small" to={`/books/${bookId}/experiment`} data-testid="open-experiment">
      {list.data ? buttonLabel(mine) : "Open"}
    </Link>
  );
  if (variant === "card") {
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
        <div className="actions">{button}</div>
      </div>
    );
  }
  return (
    <div className="book-manage-row" data-testid="book-experiment" data-status={mine.find(isLive)?.status ?? "none"}>
      <div>
        <div className="stat-label">
          <Term k="experiment">Self-experiment</Term>
        </div>
        <div className="small" data-testid="book-experiment-state">
          {line}
        </div>
      </div>
      {button}
    </div>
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
