import { Link } from "react-router-dom";
import { api, ExperimentUnit } from "../api";
import { Badge, ErrorNote, Spinner, Stat } from "../components/controls";
import { fmtDate, fmtDuration, fmtNum, fmtPct } from "../lib/format";
import { useAsync } from "../lib/hooks";

export function ExperimentPage() {
  const rep = useAsync(() => api.experiments(), []);
  if (rep.loading && !rep.data) return <Spinner />;
  if (rep.error || !rep.data) return <ErrorNote error={rep.error} onRetry={rep.reload} />;
  const { units, summary } = rep.data;
  const order = (u: ExperimentUnit) => (u.condition === "crucible" ? 0 : 1);
  const sorted = [...units].sort((a, b) => order(a) - order(b) || a.title.localeCompare(b.title));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Self-experiment</h1>
          <p className="muted">
            The only number that counts: sealed-test score per hour of study, Crucible chapters against chapters you studied from the textbook alone.
          </p>
        </div>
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
            <table>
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
                    <td>
                      <Link to={`/chapters/${u.chapter_id}`}>{u.title}</Link>
                      <div className="muted small">{u.book_title}</div>
                    </td>
                    <td>
                      <Badge tone={u.condition === "crucible" ? "accent" : "neutral"}>{u.condition}</Badge>
                    </td>
                    <td className="num">{u.study_seconds > 0 ? fmtDuration(u.study_seconds) : "–"}</td>
                    <td className="num">{u.n_concepts || "–"}</td>
                    <td className="num">{fmtNum(u.minutes_per_concept, 3)}</td>
                    <td>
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
                    <td className="num">{fmtNum(u.efficiency, 3)}</td>
                    <td className="num">{u.want_to_return_avg === null ? "–" : `${fmtNum(u.want_to_return_avg, 2)} / 5`}</td>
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
