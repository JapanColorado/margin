// The pilot report: every chapter studied for either arm, compared as it stands. The stricter
// experiment proper is set up per book (/books/:id/experiment).
import { Link } from "react-router-dom";
import { api, ExperimentUnit } from "../api";
import { Badge, ErrorNote, Spinner, Stat } from "../components/controls";
import { Hint, MoreDetails, ScreenIntro, Term } from "../components/help";
import { fmtDuration, fmtNum, fmtPct } from "../lib/format";
import { useAsync } from "../lib/hooks";
import "../styles/experiment.css";

/** The plain name of an arm (the API's condition). */
export const ARM_NAME = { crucible: "with Crucible", baseline: "textbook only" } as const;

export function ExperimentIntro({ id }: { id: string }) {
  return (
    <ScreenIntro id={id} title="An optional experiment" help="experiment">
      <p>
        The experiment tests, on you, whether studying with Crucible teaches more per hour than reading the textbook alone: matched chapters are studied one each way and compared with <Term k="unseen_test">unseen tests</Term>.
      </p>
      <p>It is optional: everyday study works the same without it.</p>
      <p>It costs the study time for every chapter in it (the textbook-only ones with a timer running) and three short tests per chapter, 1, 7 and 28 days after you finish it.</p>
    </ScreenIntro>
  );
}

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
          <h1>
            Experiment: pilot report
            <Hint k="pilot" />
          </h1>
        </div>
      </div>
      <ExperimentIntro id="experiment-pilot" />

      <div className="note note-info note-stack" data-testid="proper-link">
        <span>
          This page is the <Term k="pilot" />. The experiment proper, with <Term k="pair">pairs</Term> assigned by chance and a <Term k="prereg" />, is set up per book.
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
        <Stat
          label="speed-up"
          value={summary.speedup === null ? "–" : `${fmtNum(summary.speedup, 3)}×`}
          sub={
            <>
              score per hour with Crucible ÷ textbook only
              <Hint k="speedup" />
            </>
          }
        />
      </div>
      {summary.note && (
        <div className="note">
          <span>{summary.note}</span>
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="empty">
          No chapters in the pilot yet. From the <Link to="/">library</Link>, prepare one chapter to study with Crucible and mark a comparable one to read from the textbook only.
        </div>
      ) : (
        <div className="card">
          <div className="table-scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th>Chapter</th>
                  <th>
                    Studied
                    <Hint k="arm" />
                  </th>
                  <th className="num">Study time</th>
                  <th>Unseen tests</th>
                  <th className="num">Score / hour</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((u) => (
                  <tr key={u.chapter_id}>
                    <td className="stack-head stack-wide">
                      <Link to={`/chapters/${u.chapter_id}`}>{u.title}</Link>
                      <div className="muted small">{u.book_title}</div>
                    </td>
                    <td data-label="Studied">
                      <Badge tone={u.condition === "crucible" ? "accent" : "neutral"}>{ARM_NAME[u.condition] ?? u.condition}</Badge>
                    </td>
                    <td className="num" data-label="Study time">
                      {u.study_seconds > 0 ? fmtDuration(u.study_seconds) : "–"}
                    </td>
                    <td data-label="Unseen tests">
                      {u.tests.length === 0 ? (
                        <span className="muted">–</span>
                      ) : (
                        u.tests.map((t, i) => (
                          <span key={i} className="nowrap" style={{ marginRight: 12 }}>
                            <span className="muted">{t.label}</span> <b>{t.score === null ? "pending" : fmtPct(t.score)}</b>
                          </span>
                        ))
                      )}
                    </td>
                    <td className="num" data-label="Score per hour">
                      {fmtNum(u.efficiency, 3)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <MoreDetails label="The numbers" testid="pilot-numbers">
            <div className="stats">
              <Stat label="with Crucible: score per study hour" value={fmtNum(summary.crucible_efficiency, 3)} />
              <Stat label="textbook only: score per study hour" value={fmtNum(summary.baseline_efficiency, 3)} />
            </div>
            <div className="table-scroll">
              <table className="stack">
                <thead>
                  <tr>
                    <th>Chapter</th>
                    <th className="num">Concepts</th>
                    <th className="num">Min / concept</th>
                    <th className="num">Want to return</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((u) => (
                    <tr key={u.chapter_id}>
                      <td className="stack-head">{u.title}</td>
                      <td className="num" data-label="Concepts">
                        {u.n_concepts || "–"}
                      </td>
                      <td className="num" data-label="Minutes per concept">
                        {fmtNum(u.minutes_per_concept, 3)}
                      </td>
                      <td className="num" data-label="Want to return">
                        {u.want_to_return_avg === null ? "–" : `${fmtNum(u.want_to_return_avg, 2)} / 5`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              Score per hour = latest unseen-test score (0 to 1) ÷ hours of study. Study time for chapters studied with Crucible is active session time; for textbook-only chapters it is the timer you ran. Want to return is the average of your answers
              to “How much do you want to come back tomorrow?” at the end of a session, from 1 to 5.
            </p>
          </MoreDetails>
        </div>
      )}
    </>
  );
}
