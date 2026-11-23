import { Link } from "react-router-dom";
import { api, ExperimentUnit } from "../api";
import { Badge, ErrorNote, Spinner, Stat } from "../components/controls";
import { fmtDate, fmtDuration, fmtNum, fmtPct } from "../lib/format";
import { useAsync } from "../lib/hooks";

export function ExperimentPage() {
  const rep = useAsync(() => api.experiments(), []);
  const books = useAsync(() => api.books(), []);
  if (rep.loading && !rep.data) return <Spinner />;
  if (rep.error || !rep.data) return <ErrorNote error={rep.error} onRetry={rep.reload} />;
  const { units, summary } = rep.data;
  const order = (u: ExperimentUnit) => (u.condition === "crucible" ? 0 : 1);
  const sorted = [...units].sort((a, b) => order(a) - order(b) || a.title.localeCompare(b.title));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Self-experiment: pilot report</h1>
          <p className="muted">
            The only number that counts: sealed-test score per hour of study, Crucible chapters against chapters you studied from the textbook alone.
          </p>
        </div>
      </div>

      <div className="note note-info note-stack" data-testid="proper-link">
        <span>
          This is the pilot: every chapter you built for either arm, compared as they stand. The experiment proper is stricter (pre-registered, pairs assigned by chance, tests at 1, 7 and 28 days) and is set up per book.
        </span>
        <span className="row" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
          {(books.data ?? []).map((b) => (
            <Link key={b.id} className="btn btn-small" to={`/books/${b.id}/experiment`} data-proper-book={b.id}>
              {(books.data ?? []).length === 1 ? "The experiment proper" : b.title.length > 28 ? `${b.title.slice(0, 27)}…` : b.title}
            </Link>
          ))}
        </span>
      </div>

      <div className="stats">
        <Stat label="Crucible — score per study hour" value={fmtNum(summary.crucible_efficiency, 3)} />
        <Stat label="Textbook only — score per study hour" value={fmtNum(summary.baseline_efficiency, 3)} />
        <Stat label="speed-up (ratio of the two)" value={summary.speedup === null ? "–" : `${fmtNum(summary.speedup, 3)}×`} />
      </div>
      {summary.note && (
        <div className="note">
          <span>{summary.note}</span>
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="empty">
          No chapters in the experiment yet. Build one chapter for Crucible study and a comparable one as a textbook-only baseline from the <Link to="/">library</Link>.
        </div>
      ) : (
        <div className="card">
          <div className="table-scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th>Chapter</th>
                  <th>Arm</th>
                  <th className="num">Study time</th>
                  <th className="num">Concepts</th>
                  <th className="num">Min / concept</th>
                  <th>Sealed tests</th>
                  <th className="num">Score / hour</th>
                  <th className="num">Want to return</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((u) => (
                  <tr key={u.chapter_id}>
                    <td className="stack-head stack-wide">
                      <Link to={`/chapters/${u.chapter_id}`}>{u.title}</Link>
                      <div className="muted small">{u.book_title}</div>
                    </td>
                    <td data-label="Arm">
                      <Badge tone={u.condition === "crucible" ? "accent" : "neutral"}>{u.condition}</Badge>
                    </td>
                    <td className="num" data-label="Study time">
                      {u.study_seconds > 0 ? fmtDuration(u.study_seconds) : "–"}
                    </td>
                    <td className="num" data-label="Concepts">
                      {u.n_concepts || "–"}
                    </td>
                    <td className="num" data-label="Minutes per concept">
                      {fmtNum(u.minutes_per_concept, 3)}
                    </td>
                    <td data-label="Sealed tests">
                      {u.tests.length === 0 ? (
                        <span className="muted">–</span>
                      ) : (
                        u.tests.map((t, i) => (
                          <span key={i} className="nowrap" style={{ marginRight: 12 }} title={t.taken_at ? `taken ${fmtDate(t.taken_at)}` : "not taken yet"}>
                            <span className="muted">{t.label}</span> <b>{t.score === null ? "pending" : fmtPct(t.score)}</b>
                          </span>
                        ))
                      )}
                    </td>
                    <td className="num" data-label="Score per hour">
                      {fmtNum(u.efficiency, 3)}
                    </td>
                    <td className="num" data-label="Want to return">
                      {u.want_to_return_avg === null ? "–" : `${fmtNum(u.want_to_return_avg, 2)} / 5`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small" style={{ marginTop: 12 }}>
            Score per hour = latest sealed-test score (0–1) ÷ hours of study. Study time for Crucible chapters is active session time; for baseline chapters it is the
            timer you ran.
          </p>
        </div>
      )}
    </>
  );
}
