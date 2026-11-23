// Progress for one book, in verified terms: how memory is holding (and how well the model
// predicts it), how well the learner's confidence matches outcomes, and the in-app A/B of the
// Flawed Apprentice against self-explanation.
import { ReactNode, useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AbArm, AbOutcome, AbReport, api, CalibrationLedger, CalibrationLevel, MemoryReport, RetentionBin, Weather } from "../api";
import { Badge, confidenceLabel, ErrorNote, Spinner, Stat } from "../components/controls";
import { BarsChart, CalibrationChart, ForecastChart, IntervalChart, RetentionChart, TrendChart } from "../components/plots";
import { rememberBook } from "../lib/book";
import { fmtDay, fmtDuration, fmtNum, fmtPct, fmtPoints, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import "../styles/learn.css";
import "../styles/progress.css";

type Tab = "memory" | "calibration" | "ab";
const TABS: { key: Tab; label: string }[] = [
  { key: "memory", label: "Memory" },
  { key: "calibration", label: "Calibration" },
  { key: "ab", label: "Apprentice A/B" },
];

export function ProgressPage() {
  const bookId = Number(useParams().id);
  const [search, setSearch] = useSearchParams();
  const tab: Tab = TABS.some((t) => t.key === search.get("tab")) ? (search.get("tab") as Tab) : "memory";
  const book = useAsync(() => api.book(bookId), [bookId]);
  useEffect(() => rememberBook(bookId), [bookId]);

  return (
    <div className="progress">
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${bookId}/today`}>{book.data?.title ?? "…"}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Progress</h1>
          <p className="muted">Measured on what you can still do after a delay, not on time spent.</p>
        </div>
      </div>
      <div className="page-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? "is-on" : ""} onClick={() => setSearch(t.key === "memory" ? {} : { tab: t.key }, { replace: true })}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "memory" ? <MemoryTab bookId={bookId} /> : tab === "calibration" ? <CalibrationTab bookId={bookId} /> : <AbTab bookId={bookId} />}
    </div>
  );
}

function Loaded<T>({ state, children }: { state: { data: T | undefined; error: Error | null; loading: boolean; reload: () => void }; children: (d: T) => ReactNode }) {
  if (state.loading && state.data === undefined) return <Spinner />;
  if (state.error || state.data === undefined) return <ErrorNote error={state.error ?? "No data"} onRetry={state.reload} />;
  return <>{children(state.data)}</>;
}

/** One number with the sentence that says what it means. */
function Measure({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="measure">
      <div className="measure-head">
        <span className="measure-value">{value}</span>
        <span className="measure-label">{label}</span>
      </div>
      <div className="measure-text">{children}</div>
    </div>
  );
}

function Legend({ items }: { items: { kind: "line" | "dot" | "diamond" | "dash"; tone: "model" | "observed" | "learner" | "muted"; text: string }[] }) {
  return (
    <div className="sim-legend">
      {items.map((it) => (
        <span key={it.text}>
          <i className={`key key-${it.kind} key-${it.tone}`} /> {it.text}
        </span>
      ))}
    </div>
  );
}

// ================================================================ memory

const WEATHER: { key: Weather; label: string; text: string }[] = [
  { key: "clear", label: "clear", text: "recall 90% or better" },
  { key: "cloudy", label: "cloudy", text: "75 to 90%" },
  { key: "rain", label: "rain", text: "50 to 75%" },
  { key: "storm", label: "storm", text: "below 50%" },
  { key: "fog", label: "fog", text: "never retrieved" },
];

/** "< 1 d", "1–3 d", "1–2 wk", "2–4 wk", "1–3 mo", "3 mo+": both ends in the unit of the longer one. */
function binLabel(b: RetentionBin): string {
  const top = b.days_hi ?? b.days_lo;
  const [unit, per] = top <= 7 ? ["d", 1] : top <= 30 ? ["wk", 7] : ["mo", 30];
  const n = (days: number) => String(Math.max(1, Math.round(days / (per as number))));
  if (b.days_hi === null) return `${n(b.days_lo)} ${unit}+`;
  if (b.days_lo === 0) return `< ${n(b.days_hi)} ${unit}`;
  return `${n(b.days_lo)}–${n(b.days_hi)} ${unit}`;
}

function MemoryTab({ bookId }: { bookId: number }) {
  const report = useAsync(() => api.memory(bookId), [bookId]);
  return <Loaded state={report}>{(m) => <MemoryView m={m} />}</Loaded>;
}

function MemoryView({ m }: { m: MemoryReport }) {
  const cal = m.model_calibration;
  const totalWeather = WEATHER.reduce((n, w) => n + (m.weather[w.key] ?? 0), 0) || 1;
  const dueTotal = m.due_forecast.reduce((n, d) => n + d.n_due, 0);
  return (
    <div data-testid="memory-tab">
      <div className="stats">
        <Stat label="reviews logged" value={m.n_reviews} />
        <Stat label={`learned of ${m.n_nodes}`} value={m.n_learned} />
        <Stat label="mastered" value={m.n_mastered} sub="95% sure, two problems a day apart" />
        <Stat label="transfer verified" value={m.n_transfer_verified} sub="right on a sealed far-transfer item after 7+ days" />
      </div>

      <div className="card">
        <h2>Memory weather</h2>
        <p className="muted small">Each concept by the chance you could retrieve it right now, according to the memory model.</p>
        <div className="weather-bar" role="img" aria-label={WEATHER.map((w) => `${w.label} ${m.weather[w.key] ?? 0}`).join(", ")}>
          {WEATHER.map((w) => (m.weather[w.key] ? <span key={w.key} className={`weather-${w.key}`} style={{ width: `${((m.weather[w.key] ?? 0) / totalWeather) * 100}%` }} /> : null))}
        </div>
        <div className="weather-legend">
          {WEATHER.map((w) => (
            <span key={w.key}>
              <i className={`legend-dot weather-${w.key}`} />
              <b>{m.weather[w.key] ?? 0}</b> {w.label} <span className="muted">· {w.text}</span>
            </span>
          ))}
        </div>
      </div>

      <div className="card">
        <h2>Retention</h2>
        {m.retention_curve.length === 0 ? (
          <p className="muted" data-testid="retention-empty">
            No reviews yet. This fills in once concepts you have learned come back for their first spaced reviews.
          </p>
        ) : (
          <>
            <p className="muted small">How often you answered a review correctly, by how long it had been since the last one, against the recall the model predicted beforehand.</p>
            <RetentionChart points={m.retention_curve.map((b) => ({ label: binLabel(b), n: b.n, observed: b.recalled, lo: b.ci_low, hi: b.ci_high, predicted: b.predicted_recall }))} target={m.target_retention} />
            <Legend
              items={[
                { kind: "dot", tone: "observed", text: "observed recall, with its 95% interval" },
                { kind: "line", tone: "model", text: "the model's predicted recall" },
                { kind: "dash", tone: "muted", text: "review threshold" },
              ]}
            />
            <details>
              <summary>The numbers</summary>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Since last review</th>
                      <th className="num">Reviews</th>
                      <th className="num">Recalled</th>
                      <th className="num">95% interval</th>
                      <th className="num">Predicted recall</th>
                      <th className="num">Predicted success</th>
                    </tr>
                  </thead>
                  <tbody>
                    {m.retention_curve.map((b) => (
                      <tr key={b.days_lo}>
                        <td>{binLabel(b)}</td>
                        <td className="num">{b.n}</td>
                        <td className="num">{fmtPct(b.recalled)}</td>
                        <td className="num">
                          {fmtPct(b.ci_low)}–{fmtPct(b.ci_high)}
                        </td>
                        <td className="num">{fmtPct(b.predicted_recall)}</td>
                        <td className="num">{fmtPct(b.predicted_success)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted small" style={{ marginTop: 8 }}>
                Predicted success is the model's chance of a correct answer: recall, adjusted for slips, guesses and how well the concept was learned.
              </p>
            </details>
          </>
        )}
      </div>

      <div className="card">
        <h2>Is the model right about you?</h2>
        {cal.n === 0 ? (
          <p className="muted">No graded retrievals yet, so there is nothing to check the model against.</p>
        ) : (
          <>
            <p className="muted small">Before each answer the model commits to a probability that you will get it right. Grouped by that probability: how often you did. Points on the diagonal mean it can be trusted.</p>
            <div className="chart-pair">
              <div>
                <CalibrationChart points={cal.bins.map((b) => ({ x: b.predicted, y: b.observed, lo: b.ci_low, hi: b.ci_high, n: b.n }))} xLabel="the model predicted" yLabel="you got right" tone="model" />
                <Legend
                  items={[
                    { kind: "dot", tone: "model", text: "a group of answers (larger = more of them), with its 95% interval" },
                    { kind: "dash", tone: "muted", text: "perfect calibration" },
                  ]}
                />
              </div>
              <div className="measures">
                <Measure label="Brier score" value={fmtNum(cal.brier, 3)}>
                  The mean squared gap between the model's probability and what happened. 0 is perfect; always saying 50% scores 0.25.
                </Measure>
                <Measure label="Skill" value={cal.skill === null ? "–" : fmtPct(cal.skill)}>
                  How much better that is than always predicting your overall success rate (which scores {fmtNum(cal.brier_baseline, 3)}). Above zero, the model knows something about which answers you will miss.
                </Measure>
                <Measure label="Log loss" value={fmtNum(cal.log_loss, 3)}>
                  Like the Brier score, but it punishes confident wrong predictions harder. Lower is better.
                </Measure>
                <Measure label="Predicted against observed" value={`${fmtPct(cal.mean_predicted)} / ${fmtPct(cal.mean_observed)}`}>
                  The model's average prediction beside your actual success rate over {plural(cal.n, "answer")}.
                </Measure>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <h2>Reviews falling due</h2>
        {dueTotal === 0 ? (
          <p className="muted">Nothing falls due in the next {m.due_forecast.length} days.</p>
        ) : (
          <>
            <p className="muted small">Concepts whose predicted recall reaches the {fmtPct(m.target_retention)} threshold on each of the next {m.due_forecast.length} days. Today includes anything overdue.</p>
            <BarsChart
              label={`Reviews falling due over the next ${m.due_forecast.length} days`}
              bars={m.due_forecast.map((d, i) => ({ label: i === 0 ? "today" : String(new Date(`${d.date}T12:00:00`).getDate()), value: d.n_due, strong: i === 0 }))}
            />
          </>
        )}
      </div>
    </div>
  );
}

// ================================================================ calibration

function biasWords(over: number | null): string {
  if (over === null) return "Not enough answers yet.";
  const pts = Math.abs(Math.round(over * 100));
  if (pts <= 2) return "Your confidence matches your results.";
  return over > 0 ? `Overconfident by ${pts} points: on average you expect to be right ${pts} points more often than you are.` : `Underconfident by ${pts} points: you are right ${pts} points more often than you expect.`;
}

function LevelsTable({ levels, stated }: { levels: CalibrationLevel[]; stated: readonly number[] }) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Tap</th>
            <th className="num">Answers</th>
            <th className="num">Right</th>
            <th className="num">95% interval</th>
            <th className="num">Gap</th>
          </tr>
        </thead>
        <tbody>
          {levels.map((l) => (
            <tr key={l.level}>
              <td>{confidenceLabel(l.level, stated)}</td>
              <td className="num">{l.n}</td>
              <td className="num">{l.observed === null ? "–" : fmtPct(l.observed)}</td>
              <td className="num">{l.ci_low === null || l.ci_high === null ? "–" : `${fmtPct(l.ci_low)}–${fmtPct(l.ci_high)}`}</td>
              <td className="num">{l.observed === null ? "–" : fmtPoints(l.stated - l.observed)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CalibrationTab({ bookId }: { bookId: number }) {
  const ledger = useAsync(() => api.calibration(bookId), [bookId]);
  return (
    <>
      <Loaded state={ledger}>{(c) => <CalibrationView c={c} />}</Loaded>
      <GradingCard />
    </>
  );
}

/**
 * The record of the learner's checks on model grades (all books together): how far the
 * grader of free-text answers can be trusted, measured against the learner's own judgement.
 */
function GradingCard() {
  const grading = useAsync(() => api.grading(), []);
  const g = grading.data;
  if (!g) return null; // still loading, or a server without the record: nothing to show
  const none = g.n_graded === 0 && g.n_self_graded === 0;
  return (
    <div className="card card-flat" data-testid="grading-card">
      <div className="card-head">
        <h2>Checks on the grader</h2>
        <Badge>all books</Badge>
      </div>
      <p className="muted small">
        Free-text answers are graded by a model, and you can check any grade. This is the record of those checks: if you often disagree, or by a lot, treat its scores with more caution.
      </p>
      {none ? (
        <p className="muted" data-testid="grading-empty">
          No free-text answer has been graded yet.
        </p>
      ) : (
        <div className="measures">
          <Measure label={g.n_graded === 1 ? "answer graded by the model" : "answers graded by the model"} value={String(g.n_graded)}>
            {g.n_checked === 0 ? "You have not checked any of them yet." : `You checked ${g.n_checked} of them${g.n_graded > 0 ? ` (${fmtPct(Math.min(1, g.n_checked / g.n_graded))})` : ""}.`}
          </Measure>
          <Measure label="agreement" value={g.agreement === null ? "–" : fmtPct(g.agreement)}>
            {g.agreement === null ? "Shown once you have checked a grade." : `${g.n_agree} of the ${plural(g.n_checked, "grade")} you checked looked right to you.`}
          </Measure>
          <Measure label="average difference" value={g.mean_abs_difference === null ? "–" : `${Math.round(g.mean_abs_difference * 100)} pts`}>
            How far your own score was from the model's, on average, over the grades you checked. Agreeing counts as no difference.
          </Measure>
          <Measure label="self-graded" value={String(g.n_self_graded)}>
            {g.n_self_graded === 1 ? "Answer" : "Answers"} you scored yourself because the grader could not be reached.
          </Measure>
        </div>
      )}
    </div>
  );
}

function CalibrationView({ c }: { c: CalibrationLedger }) {
  const stated = c.levels.map((l) => l.stated);
  const withData = c.levels.filter((l) => l.n > 0 && l.observed !== null);
  const trend = c.trend.filter((t) => t.n > 0);
  const weekLabel = (w: string) => w.replace(/^\d{4}-/, "");
  return (
    <div data-testid="calibration-tab">
      {c.n === 0 ? (
        <div className="empty" data-testid="calibration-empty">
          No graded answers yet. Every answer you give with a confidence tap lands here.
        </div>
      ) : (
        <>
          <div className="card">
            <h2>Your confidence against your results</h2>
            <p className="calib-headline">{biasWords(c.overconfidence)}</p>
            <div className="chart-pair">
              <div>
                <CalibrationChart points={withData.map((l) => ({ x: l.stated, y: l.observed as number, lo: l.ci_low ?? (l.observed as number), hi: l.ci_high ?? (l.observed as number), n: l.n }))} xLabel="what your tap stands for" yLabel="you were right" tone="learner" />
                <Legend
                  items={[
                    { kind: "dot", tone: "learner", text: "one confidence level, with its 95% interval" },
                    { kind: "dash", tone: "muted", text: "perfect calibration" },
                  ]}
                />
              </div>
              <div className="measures">
                <Measure label="Brier score" value={fmtNum(c.brier, 3)}>
                  The mean squared gap between the probability your tap stands for and what happened, over {plural(c.n, "answer")}. 0 is perfect; 0.25 is what a coin-flip forecast scores.
                </Measure>
                <Measure label="Over- or underconfidence" value={fmtPoints(c.overconfidence)}>
                  Stated probability minus hit rate, averaged. Above zero is overconfident. Concepts where this runs high are pulled forward for review.
                </Measure>
              </div>
            </div>
            <LevelsTable levels={c.levels} stated={stated} />
          </div>

          {trend.length > 0 && (
            <div className="card">
              <h2>Week by week</h2>
              <div className="chart-pair chart-pair-even">
                <div>
                  <h4>Over- or underconfidence</h4>
                  <TrendChart points={trend.map((t) => ({ label: weekLabel(t.week), value: t.overconfidence }))} label="Over- or underconfidence by week" fmt={(v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v * 100))}`} zero />
                  <p className="muted small">In points; zero is calibrated, above zero overconfident.</p>
                </div>
                <div>
                  <h4>Brier score</h4>
                  <TrendChart points={trend.map((t) => ({ label: weekLabel(t.week), value: t.brier }))} label="Brier score by week" fmt={(v) => v.toFixed(2)} />
                  <p className="muted small">Lower is better.</p>
                </div>
              </div>
              <details>
                <summary>The numbers</summary>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Week</th>
                        <th className="num">Answers</th>
                        <th className="num">Brier</th>
                        <th className="num">Overconfidence</th>
                      </tr>
                    </thead>
                    <tbody>
                      {trend.map((t) => (
                        <tr key={t.week}>
                          <td>{t.week}</td>
                          <td className="num">{t.n}</td>
                          <td className="num">{fmtNum(t.brier, 3)}</td>
                          <td className="num">{fmtPoints(t.overconfidence)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
          )}

          {c.by_topic.length > 0 && (
            <div className="card">
              <h2>By topic</h2>
              <p className="muted small">Most overconfident first.</p>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Chapter</th>
                      <th className="num">Answers</th>
                      <th className="num">Right</th>
                      <th className="num">Brier</th>
                      <th>Overconfidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.by_topic.map((t) => (
                      <tr key={t.chapter_id}>
                        <td>
                          {t.number !== null && <span className="muted mono">{t.number} </span>}
                          {t.title}
                        </td>
                        <td className="num">{t.n}</td>
                        <td className="num">{fmtPct(t.accuracy)}</td>
                        <td className="num">{fmtNum(t.brier, 3)}</td>
                        <td>
                          <BiasBar value={t.overconfidence} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      <div className="card">
        <h2>Session forecasts</h2>
        {c.forecasts.length === 0 ? (
          <p className="muted">No finished session with a forecast yet.</p>
        ) : (
          <>
            <p className="calib-headline">
              {c.forecast_bias === null
                ? ""
                : Math.abs(c.forecast_bias) < 0.025
                  ? "Your forecasts of your session scores are about right on average."
                  : c.forecast_bias > 0
                    ? `You expect to score ${Math.round(c.forecast_bias * 100)} points higher than you do, on average.`
                    : `You score ${Math.round(-c.forecast_bias * 100)} points higher than you expect, on average.`}{" "}
              {c.forecast_mae !== null && <span className="muted">A typical forecast is off by {Math.round(c.forecast_mae * 100)} points.</span>}
            </p>
            <ForecastChart rows={c.forecasts.map((f) => ({ label: fmtDay(f.day, false), forecast: f.forecast, actual: f.actual }))} />
            <Legend
              items={[
                { kind: "diamond", tone: "learner", text: "your forecast" },
                { kind: "dot", tone: "observed", text: "your score" },
              ]}
            />
            <details>
              <summary>The numbers</summary>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Session</th>
                      <th className="num">Forecast</th>
                      <th className="num">Score</th>
                      <th className="num">Graded</th>
                      <th className="num">Gap</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.forecasts.map((f) => (
                      <tr key={f.daily_session_id}>
                        <td>{fmtDay(f.day)}</td>
                        <td className="num">{fmtPct(f.forecast)}</td>
                        <td className="num">{fmtPct(f.actual)}</td>
                        <td className="num">{f.n_graded}</td>
                        <td className="num">{fmtPoints(f.forecast - f.actual)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </>
        )}
      </div>

      <div className="card card-flat" data-testid="predictions-card">
        <div className="card-head">
          <h2>Predictions before instruction</h2>
          <Badge>kept apart</Badge>
        </div>
        <p className="muted small">
          These are the predictions you commit to before a concept is taught. They are meant to be missed: each scenario is built so that the intuitive answer is wrong. They are not part of the numbers above.
        </p>
        {c.predictions.n === 0 ? (
          <p className="muted">No predictions yet.</p>
        ) : (
          <>
            <p>
              {plural(c.predictions.n, "prediction")} · Brier score {fmtNum(c.predictions.brier, 3)}
            </p>
            <LevelsTable levels={c.predictions.levels} stated={stated} />
          </>
        )}
      </div>
    </div>
  );
}

/** A signed bar around zero: right of centre is overconfident. */
function BiasBar({ value }: { value: number | null }) {
  if (value === null) return <span className="muted">–</span>;
  const width = Math.min(50, Math.abs(value) * 200); // 25 points fills a side
  return (
    <span className="bias">
      <span className="bias-track" aria-hidden="true">
        <i className={value > 0 ? "is-over" : "is-under"} style={value > 0 ? { left: "50%", width: `${width}%` } : { right: "50%", width: `${width}%` }} />
      </span>
      <span className="bias-num">{fmtPoints(value)}</span>
    </span>
  );
}

// ================================================================ the in-app A/B

function AbTab({ bookId }: { bookId: number }) {
  const report = useAsync(() => api.abReport(bookId), [bookId]);
  return <Loaded state={report}>{(r) => <AbView r={r} />}</Loaded>;
}

function outcomeText(o: AbOutcome): string {
  if (o.rate === null) return "no items yet";
  return `${fmtPct(o.rate)} (${o.correct} of ${o.n_items} items, ${plural(o.n_nodes, "concept")})`;
}

function ArmCard({ name, what, arm, tone }: { name: string; what: string; arm: AbArm; tone: "a" | "b" }) {
  return (
    <div className="card arm" data-arm={tone}>
      <h3>
        <i className={`key key-dot key-${tone === "a" ? "model" : "learner"}`} /> {name}
      </h3>
      <p className="muted small">{what}</p>
      <dl className="kv">
        <dt>Concepts assigned</dt>
        <dd>{arm.n_assigned}</dd>
        <dt>Had the activity</dt>
        <dd>{arm.n_exposed}</dd>
        <dt>Sealed far transfer</dt>
        <dd>
          {outcomeText(arm.sealed)}
          {arm.sealed.ci_low !== null && arm.sealed.ci_high !== null && (
            <div className="muted small">
              95% interval {fmtPct(arm.sealed.ci_low)}–{fmtPct(arm.sealed.ci_high)}
            </div>
          )}
        </dd>
        <dt>Transfer missions</dt>
        <dd>
          {outcomeText(arm.mission)}
          {arm.mission.ci_low !== null && arm.mission.ci_high !== null && (
            <div className="muted small">
              95% interval {fmtPct(arm.mission.ci_low)}–{fmtPct(arm.mission.ci_high)}
            </div>
          )}
        </dd>
        <dt>Time on the activity</dt>
        <dd>{arm.mean_seconds === null ? "–" : `${fmtDuration(arm.mean_seconds)} on average`}</dd>
      </dl>
    </div>
  );
}

function diffText(d: { difference: number | null; ci_low: number | null; ci_high: number | null }): ReactNode {
  if (d.difference === null) return <span className="muted">not available yet</span>;
  return (
    <>
      <b>{fmtPoints(d.difference)}</b>
      {d.ci_low !== null && d.ci_high !== null && (
        <span className="muted">
          {" "}
          · 95% interval {fmtPoints(d.ci_low)} to {fmtPoints(d.ci_high)}
          {d.ci_low <= 0 && d.ci_high >= 0 ? " (includes zero: no difference shown)" : ""}
        </span>
      )}
    </>
  );
}

function AbView({ r }: { r: AbReport }) {
  const a = r.arms.apprentice;
  const b = r.arms.self_explain;
  const any = a.n_assigned + b.n_assigned > 0;
  return (
    <div data-testid="ab-tab">
      <p className="muted" style={{ maxWidth: 760 }}>
        Each concept is assigned once, at random, to one of two activities after it is taught: arguing with the Flawed Apprentice, or explaining it yourself for about the same time. The comparison is on sealed far-transfer items, which the
        app never trains on.
      </p>
      {!any && (
        <div className="empty" style={{ marginBottom: 16 }} data-testid="ab-empty">
          No concept has been assigned to an arm yet. Assignment happens when a concept's first argue-or-explain activity is scheduled.
        </div>
      )}
      <div className="arms">
        <ArmCard name="Flawed Apprentice" what="Find and argue down the errors in another student's solution." arm={a} tone="a" />
        <ArmCard name="Self-explanation" what="Explain in your own words why the tempting answer is wrong." arm={b} tone="b" />
      </div>
      {any && (
        <div className="card">
          <h2>Side by side</h2>
          <IntervalChart
            label="Success rate with 95% interval, by arm, on sealed far-transfer items and on transfer missions"
            rows={[
              { label: "Apprentice", sub: "sealed far transfer", rate: a.sealed.rate, lo: a.sealed.ci_low, hi: a.sealed.ci_high, tone: "a" },
              { label: "Self-explanation", sub: "sealed far transfer", rate: b.sealed.rate, lo: b.sealed.ci_low, hi: b.sealed.ci_high, tone: "b" },
              { label: "Apprentice", sub: "missions", rate: a.mission.rate, lo: a.mission.ci_low, hi: a.mission.ci_high, tone: "a" },
              { label: "Self-explanation", sub: "missions", rate: b.mission.rate, lo: b.mission.ci_low, hi: b.mission.ci_high, tone: "b" },
            ]}
          />
          <dl className="kv ab-diff">
            <dt>Difference on sealed far transfer</dt>
            <dd data-testid="ab-difference">{diffText(r.difference.sealed)}</dd>
            <dt>Difference on missions</dt>
            <dd>{diffText(r.difference.mission)}</dd>
          </dl>
          <p className="muted small">Apprentice minus self-explanation, in percentage points. The interval resamples concepts, not items.</p>
        </div>
      )}
      <div className="note" data-testid="ab-note">
        <span>{r.note}</span>
      </div>
    </div>
  );
}
