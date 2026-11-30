// Progress for one book. The default view answers three questions in plain sentences, one picture
// each: how much have I learned, what am I about to forget, do I know what I know. The statistics
// behind every answer (intervals, Brier score, the memory model's own track record, week by week)
// sit folded under each section. A second tab goes further into self-judgement; a third reports
// both experiments: Crucible against the textbook, and spot the mistake against explaining it
// yourself.
import { ReactNode, useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AbArm, AbOutcome, AbReport, api, CalibrationLedger, CalibrationLevel, MemoryReport, RetentionBin, Weather } from "../api";
import { confidenceLabel, ErrorNote, Spinner } from "../components/controls";
import { Hint, MoreDetails, ScreenIntro, Term } from "../components/help";
import { BarsChart, CalibrationChart, ForecastChart, IntervalChart, RetentionChart, TrendChart } from "../components/plots";
import { rememberBook } from "../lib/book";
import { fmtDay, fmtDuration, fmtNum, fmtPct, fmtPoints, plural } from "../lib/format";
import { RECALL_NAME, RECALL_RANGE, TermKey } from "../lib/glossary";
import { useAsync } from "../lib/hooks";
import "../styles/learn.css";
import "../styles/progress.css";

type Tab = "memory" | "calibration" | "experiments";
const TABS: { key: Tab; label: string }[] = [
  { key: "memory", label: "Memory" },
  { key: "calibration", label: "Self-judgement" },
  { key: "experiments", label: "Experiments" },
];

export function ProgressPage() {
  const bookId = Number(useParams().id);
  const [search, setSearch] = useSearchParams();
  const asked = search.get("tab") === "ab" ? "experiments" : search.get("tab"); // "ab": the tab's earlier name
  const tab: Tab = TABS.some((t) => t.key === asked) ? (asked as Tab) : "memory";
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
        </div>
        <div className="linkrow">
          <Link className="btn btn-small" to="/tests" data-testid="to-tests">
            Unseen tests
          </Link>
          <Hint k="unseen_test" />
        </div>
      </div>
      <ScreenIntro id="progress" title="How you are doing">
        <p>Three questions, answered from your own results: how much you have learned, what you are about to forget, and whether your confidence matches how often you are right.</p>
        <p>Everything here is measured on what you can still do after a delay, not on time spent. The exact figures are folded away under each section.</p>
      </ScreenIntro>
      <div className="page-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? "is-on" : ""} onClick={() => setSearch(t.key === "memory" ? {} : { tab: t.key }, { replace: true })}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "memory" ? <MemoryTab bookId={bookId} /> : tab === "calibration" ? <CalibrationTab bookId={bookId} /> : <ExperimentsTab bookId={bookId} />}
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

/** A tile like the shared Stat, but its label can hold a term. */
function Tile({ value, label, k }: { value: ReactNode; label: ReactNode; k?: TermKey }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{k ? <Term k={k}>{label}</Term> : label}</div>
    </div>
  );
}

// ================================================================ memory

const WEATHER: Weather[] = ["clear", "cloudy", "rain", "storm", "fog"];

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
  const ledger = useAsync(() => api.calibration(bookId), [bookId]);
  return (
    <Loaded state={report}>
      {(m) => (
        <div data-testid="memory-tab">
          <LearnedCard m={m} />
          <ForgetCard m={m} />
          <Loaded state={ledger}>{(c) => <JudgementCard c={c} more />}</Loaded>
        </div>
      )}
    </Loaded>
  );
}

function LearnedCard({ m }: { m: MemoryReport }) {
  const total = m.n_nodes || 1;
  const mastered = Math.min(m.n_mastered, m.n_learned);
  return (
    <div className="card" data-testid="learned-card">
      <h2>How much have I learned?</h2>
      <p className="answer">
        {m.n_learned === 0 ? (
          <>
            Nothing <Term k="learned" /> yet, out of {plural(m.n_nodes, "concept")} in this book.
          </>
        ) : (
          <>
            You have <Term k="learned" /> {m.n_learned} of the {m.n_nodes} concepts in this book and <Term k="mastered" /> {mastered} of them.
          </>
        )}
      </p>
      <div className="stats">
        <Tile value={m.n_learned} label={`learned of ${m.n_nodes}`} k="learned" />
        <Tile value={m.n_mastered} label="mastered" k="mastered" />
        <Tile value={m.n_transfer_verified} label="applied in a new setting" k="applied" />
      </div>
      <div className="learn-bar" role="img" aria-label={`${mastered} mastered, ${m.n_learned - mastered} learned and not yet mastered, ${Math.max(0, m.n_nodes - m.n_learned)} not learned yet`}>
        <span className="learn-mastered" style={{ width: `${(mastered / total) * 100}%` }} />
        <span className="learn-learned" style={{ width: `${(Math.max(0, m.n_learned - mastered) / total) * 100}%` }} />
      </div>
      <MoreDetails label="The numbers">
        <dl className="kv">
          <dt>Concepts in the book</dt>
          <dd>{m.n_nodes}</dd>
          <dt>Learned</dt>
          <dd>{m.n_learned}</dd>
          <dt>Mastered</dt>
          <dd>{m.n_mastered} (95% sure, from right answers on two different days)</dd>
          <dt>Applied</dt>
          <dd>{m.n_transfer_verified} (right on an unseen question in a new setting, 7 or more days after study)</dd>
          <dt>Reviews so far</dt>
          <dd>{m.n_reviews}</dd>
        </dl>
      </MoreDetails>
    </div>
  );
}

function ForgetCard({ m }: { m: MemoryReport }) {
  const cal = m.model_calibration;
  const n = (w: Weather) => m.weather[w] ?? 0;
  const totalWeather = WEATHER.reduce((s, w) => s + n(w), 0) || 1;
  const reviewed = n("clear") + n("cloudy") + n("rain") + n("storm");
  const atRisk = n("rain") + n("storm");
  const dueTotal = m.due_forecast.reduce((s, d) => s + d.n_due, 0);
  const dueToday = m.due_forecast[0]?.n_due ?? 0;
  const days = m.due_forecast.length;
  return (
    <div className="card" data-testid="forget-card">
      <h2>What am I about to forget?</h2>
      <p className="answer">
        {reviewed === 0 ? (
          "Nothing yet: concepts appear here once you have learned them."
        ) : atRisk === 0 ? (
          <>
            All {plural(reviewed, "concept")} you have learned are fresh or fading. Nothing is slipping.
          </>
        ) : (
          <>
            {atRisk} of the {plural(reviewed, "concept")} you have learned {atRisk === 1 ? "is" : "are"} slipping or likely forgotten. Reviews bring them back.
          </>
        )}
      </p>
      <div className="block-label">
        <Term k="recall">Recall chance</Term> of each concept, right now
      </div>
      <div className="weather-bar" role="img" aria-label={WEATHER.map((w) => `${RECALL_NAME[w]} ${n(w)}`).join(", ")}>
        {WEATHER.map((w) => (n(w) ? <span key={w} className={`weather-${w}`} style={{ width: `${(n(w) / totalWeather) * 100}%` }} /> : null))}
      </div>
      <div className="weather-legend">
        {WEATHER.map((w) => (
          <span key={w}>
            <i className={`legend-dot weather-${w}`} />
            <b>{n(w)}</b> {RECALL_NAME[w]}
          </span>
        ))}
      </div>

      <h3 className="forget-due">
        <Term k="review">Reviews</Term> falling <Term k="due">due</Term>
      </h3>
      {dueTotal === 0 ? (
        <p className="muted">Nothing falls due in the next {days} days.</p>
      ) : (
        <>
          <p>
            {dueToday === 0 ? "None today" : `${dueToday} today`}, {dueTotal} over the next {days} days.
          </p>
          <BarsChart
            label={`Reviews falling due over the next ${days} days`}
            bars={m.due_forecast.map((d, i) => ({ label: i === 0 ? "today" : String(new Date(`${d.date}T12:00:00`).getDate()), value: d.n_due, strong: i === 0 }))}
          />
        </>
      )}

      <MoreDetails label="The numbers, and how well these predictions hold up" testid="forget-details">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Recall chance</th>
                <th>Range</th>
                <th className="num">Concepts</th>
              </tr>
            </thead>
            <tbody>
              {WEATHER.map((w) => (
                <tr key={w}>
                  <td>{RECALL_NAME[w]}</td>
                  <td className="muted">{RECALL_RANGE[w]}</td>
                  <td className="num">{n(w)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">
          A concept falls due when its predicted recall reaches {fmtPct(m.target_retention)}. Today includes anything overdue.
        </p>

        <h3>How often you remembered</h3>
        {m.retention_curve.length === 0 ? (
          <p className="muted" data-testid="retention-empty">
            No reviews yet. This fills in once concepts you have learned come back for their first reviews.
          </p>
        ) : (
          <>
            <p className="muted small">How often you answered a review correctly, by how long it had been since the last one, against the recall the memory model predicted beforehand.</p>
            <RetentionChart points={m.retention_curve.map((b) => ({ label: binLabel(b), n: b.n, observed: b.recalled, lo: b.ci_low, hi: b.ci_high, predicted: b.predicted_recall }))} target={m.target_retention} />
            <Legend
              items={[
                { kind: "dot", tone: "observed", text: "how often you remembered, with its 95% interval" },
                { kind: "line", tone: "model", text: "what the model predicted" },
                { kind: "dash", tone: "muted", text: "review threshold" },
              ]}
            />
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Since last review</th>
                    <th className="num">Reviews</th>
                    <th className="num">Remembered</th>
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
            <p className="muted small">Predicted success is the model's chance of a correct answer: recall, adjusted for slips, guesses and how well the concept was learned.</p>
          </>
        )}

        <h3>Is the memory model right about you?</h3>
        {cal.n === 0 ? (
          <p className="muted">No marked reviews yet, so there is nothing to check the model against.</p>
        ) : (
          <>
            <p className="muted small">Before each answer the model commits to a chance that you will get it right. Grouped by that chance: how often you did. Points on the diagonal mean it can be trusted.</p>
            <div className="chart-pair">
              <div>
                <CalibrationChart points={cal.bins.map((b) => ({ x: b.predicted, y: b.observed, lo: b.ci_low, hi: b.ci_high, n: b.n }))} xLabel="the model predicted" yLabel="you got right" tone="model" />
                <Legend
                  items={[
                    { kind: "dot", tone: "model", text: "a group of answers (larger = more of them), with its 95% interval" },
                    { kind: "dash", tone: "muted", text: "a perfect prediction" },
                  ]}
                />
              </div>
              <div className="measures">
                <Measure label="Brier score" value={fmtNum(cal.brier, 3)}>
                  The mean squared gap between the model's chance and what happened. 0 is perfect; always saying 50% scores 0.25.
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
      </MoreDetails>
    </div>
  );
}

// ================================================================ self-judgement

const CONF_WORD: Record<1 | 2 | 3, string> = { 1: "unsure", 2: "fairly sure", 3: "certain" };

/** "When you say certain, you are right 81% of the time", from the most telling level with answers. */
function judgementWords(levels: CalibrationLevel[]): string {
  const withData = levels.filter((l) => l.n > 0 && l.observed !== null);
  const pick = withData.find((l) => l.level === 3) ?? [...withData].sort((a, b) => b.n - a.n)[0];
  if (!pick) return "Not enough answers yet.";
  return `When you say ${CONF_WORD[pick.level]}, you are right ${fmtPct(pick.observed)} of the time.`;
}

function biasWords(over: number | null): string {
  if (over === null) return "";
  const pts = Math.abs(Math.round(over * 100));
  if (pts <= 2) return "Overall, your confidence matches your results.";
  return over > 0 ? `Overconfident by ${pts} points overall: you expect to be right more often than you are.` : `Underconfident by ${pts} points overall: you are right more often than you expect.`;
}

function LevelsTable({ levels, stated }: { levels: CalibrationLevel[]; stated: readonly number[] }) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>You said</th>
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

/** "Do I know what I know?": one sentence, the chart, the numbers folded. `more` links to the full tab. */
function JudgementCard({ c, more }: { c: CalibrationLedger; more?: boolean }) {
  const stated = c.levels.map((l) => l.stated);
  const withData = c.levels.filter((l) => l.n > 0 && l.observed !== null);
  return (
    <div className="card" data-testid="judgement-card">
      <h2>Do I know what I know?</h2>
      {c.n === 0 ? (
        <p className="muted" data-testid="calibration-empty">
          No marked answers yet. With every answer you say how sure you are; this compares that with how often you turn out to be right.
        </p>
      ) : (
        <>
          <p className="answer calib-headline">{judgementWords(c.levels)}</p>
          <p className="muted" data-testid="calib-bias">
            {biasWords(c.overconfidence)}
          </p>
          <CalibrationChart points={withData.map((l) => ({ x: l.stated, y: l.observed as number, lo: l.ci_low ?? (l.observed as number), hi: l.ci_high ?? (l.observed as number), n: l.n }))} xLabel="how sure you said you were" yLabel="how often you were right" tone="learner" />
          <Legend
            items={[
              { kind: "dot", tone: "learner", text: "one level of confidence (larger = more answers)" },
              { kind: "dash", tone: "muted", text: "where it would sit if your confidence were exact" },
            ]}
          />
          <MoreDetails label="The numbers">
            <LevelsTable levels={c.levels} stated={stated} />
            <div className="measures">
              <Measure label="Brier score" value={fmtNum(c.brier, 3)}>
                The mean squared gap between the chance your confidence stands for and what happened, over {plural(c.n, "answer")}. 0 is perfect; 0.25 is what a coin-flip forecast scores.
              </Measure>
              <Measure label="Over- or underconfidence" value={fmtPoints(c.overconfidence)}>
                Stated chance minus how often you were right, averaged. Above zero is overconfident. Concepts where this runs high come back for review sooner.
              </Measure>
            </div>
          </MoreDetails>
        </>
      )}
      {more && (
        <div className="actions">
          <Link className="btn btn-small" to="?tab=calibration" replace>
            More on self-judgement
          </Link>
        </div>
      )}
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
 * The record of the learner's second looks at model marks (all books together): how far the
 * marking of written answers can be trusted, measured against the learner's own judgement.
 */
function GradingCard() {
  const grading = useAsync(() => api.grading(), []);
  const g = grading.data;
  if (!g) return null; // still loading, or a server without the record: nothing to show
  const none = g.n_graded === 0 && g.n_self_graded === 0;
  return (
    <div className="card card-flat">
      <MoreDetails label="How far to trust the marking of written answers (all books)" testid="grading-card">
        <p className="muted small">
          Written answers are marked by a model, and you can take a <Term k="second_look" /> at any mark. This is the record of those checks: if you often disagree, or by a lot, treat its scores with more caution.
        </p>
        {none ? (
          <p className="muted" data-testid="grading-empty">
            No written answer has been marked yet.
          </p>
        ) : (
          <div className="measures">
            <Measure label={g.n_graded === 1 ? "answer graded by the model" : "answers graded by the model"} value={String(g.n_graded)}>
              {g.n_checked === 0 ? "You have not checked any of them yet." : `You checked ${g.n_checked} of them${g.n_graded > 0 ? ` (${fmtPct(Math.min(1, g.n_checked / g.n_graded))})` : ""}.`}
            </Measure>
            <Measure label="agreement" value={g.agreement === null ? "–" : fmtPct(g.agreement)}>
              {g.agreement === null ? "Shown once you have checked a mark." : `${g.n_agree} of the ${plural(g.n_checked, "grade")} you checked looked right to you.`}
            </Measure>
            <Measure label="average difference" value={g.mean_abs_difference === null ? "–" : `${Math.round(g.mean_abs_difference * 100)} pts`}>
              How far your own score was from the model's, on average, over the marks you checked. Agreeing counts as no difference.
            </Measure>
            <Measure label="self-graded" value={String(g.n_self_graded)}>
              {g.n_self_graded === 1 ? "Answer" : "Answers"} you scored yourself because the model could not be reached.
            </Measure>
          </div>
        )}
      </MoreDetails>
    </div>
  );
}

function CalibrationView({ c }: { c: CalibrationLedger }) {
  const stated = c.levels.map((l) => l.stated);
  const trend = c.trend.filter((t) => t.n > 0);
  const weekLabel = (w: string) => w.replace(/^\d{4}-/, "");
  return (
    <div data-testid="calibration-tab">
      <JudgementCard c={c} />

      <div className="card">
        <h2>
          How good are my <Term k="score_forecast">score forecasts</Term>?
        </h2>
        {c.forecasts.length === 0 ? (
          <p className="muted">No finished session with a forecast yet.</p>
        ) : (
          <>
            <p className="answer">
              {c.forecast_bias === null
                ? ""
                : Math.abs(c.forecast_bias) < 0.025
                  ? "About right on average."
                  : c.forecast_bias > 0
                    ? `You expect to score ${Math.round(c.forecast_bias * 100)} points higher than you do, on average.`
                    : `You score ${Math.round(-c.forecast_bias * 100)} points higher than you expect, on average.`}
            </p>
            <ForecastChart rows={c.forecasts.map((f) => ({ label: fmtDay(f.day, false), forecast: f.forecast, actual: f.actual }))} />
            <Legend
              items={[
                { kind: "diamond", tone: "learner", text: "your forecast" },
                { kind: "dot", tone: "observed", text: "your score" },
              ]}
            />
            <MoreDetails label="The numbers">
              {c.forecast_mae !== null && <p className="muted small">A typical forecast is off by {Math.round(c.forecast_mae * 100)} points.</p>}
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Session</th>
                      <th className="num">Forecast</th>
                      <th className="num">Score</th>
                      <th className="num">Marked</th>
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
            </MoreDetails>
          </>
        )}
      </div>

      {(trend.length > 0 || c.by_topic.length > 0) && (
        <div className="card card-flat">
          <MoreDetails label="Week by week, and by chapter" testid="calibration-more">
            {trend.length > 0 && (
              <>
                <div className="chart-pair chart-pair-even">
                  <div>
                    <h4>Over- or underconfidence</h4>
                    <TrendChart points={trend.map((t) => ({ label: weekLabel(t.week), value: t.overconfidence }))} label="Over- or underconfidence by week" fmt={(v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v * 100))}`} zero />
                    <p className="muted small">In points; zero is exact, above zero overconfident.</p>
                  </div>
                  <div>
                    <h4>Brier score</h4>
                    <TrendChart points={trend.map((t) => ({ label: weekLabel(t.week), value: t.brier }))} label="Brier score by week" fmt={(v) => v.toFixed(2)} />
                    <p className="muted small">Lower is better.</p>
                  </div>
                </div>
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
              </>
            )}
            {c.by_topic.length > 0 && (
              <>
                <h3>By chapter</h3>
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
              </>
            )}
          </MoreDetails>
        </div>
      )}

      <div className="card card-flat">
        <MoreDetails label="Guesses before a concept is taught (counted separately)" testid="predictions-card">
          <p className="muted small">
            Before a new concept is explained you <Term k="predict">predict first</Term>. Those guesses are meant to be missed: each question is built so that the intuitive answer is wrong. They are not part of the numbers above.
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
        </MoreDetails>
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

// ================================================================ the experiments

/** Both experiments Crucible can run on you: against the textbook, and between two follow-ups. */
function ExperimentsTab({ bookId }: { bookId: number }) {
  return (
    <div data-testid="experiments-tab">
      <TextbookExperiment bookId={bookId} />
      <AbTab bookId={bookId} />
    </div>
  );
}

/** The self-experiment, in a sentence, with the way in to set it up or read it in full. */
function TextbookExperiment({ bookId }: { bookId: number }) {
  const exp = useAsync(() => api.experiment(bookId), [bookId]);
  const e = exp.data ?? null;
  const tests = e ? e.units.flatMap((u) => u.tests) : [];
  const taken = tests.filter((t) => t.status === "taken").length;
  return (
    <div className="card" data-testid="textbook-experiment" data-status={e?.status ?? "none"}>
      <h2>Does Crucible beat the textbook for you?</h2>
      <p>
        Matched chapters are studied one each way, <Term k="pair">in pairs</Term>: one with Crucible, one from the textbook and its own questions alone. They are compared on <Term k="unseen_test">unseen tests</Term> 1, 7 and 28 days later.
        It is optional, and costs the study time for every chapter in it.
      </p>
      {exp.loading && exp.data === undefined ? (
        <Spinner />
      ) : exp.error ? (
        <ErrorNote error={exp.error} onRetry={exp.reload} />
      ) : (
        <p className="answer" data-testid="textbook-experiment-state">
          {e === null
            ? "Not set up for this book."
            : e.status === "draft"
              ? `${e.name} is drafted with ${plural(e.pairs.length, "pair")}, and not registered yet.`
              : `${e.name} is ${e.status === "finished" ? "finished" : "running"}: ${plural(e.pairs.length, "pair")}, ${taken} of ${plural(tests.length, "unseen test")} taken. ${e.summary.kill_rule.text}`}
        </p>
      )}
      <div className="actions">
        <Link className="btn" to={`/books/${bookId}/experiment`} data-testid="open-experiment">
          {e === null ? "Set it up" : e.status === "draft" ? "Continue setting up" : "Open the experiment"}
        </Link>
        <span>
          <Link className="btn btn-ghost" to="/experiment">
            Pilot report
          </Link>
          <Hint k="pilot" />
        </span>
      </div>
    </div>
  );
}

// ================================================================ the spot-the-mistake trial

function AbTab({ bookId }: { bookId: number }) {
  const report = useAsync(() => api.abReport(bookId), [bookId]);
  return <Loaded state={report}>{(r) => <AbView r={r} />}</Loaded>;
}

function outcomeText(o: AbOutcome): string {
  if (o.rate === null) return "no questions yet";
  return `${fmtPct(o.rate)} (${o.correct} of ${plural(o.n_items, "question")}, ${plural(o.n_nodes, "concept")})`;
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
        <dt>Unseen questions in a new setting</dt>
        <dd>
          {outcomeText(arm.sealed)}
          {arm.sealed.ci_low !== null && arm.sealed.ci_high !== null && (
            <div className="muted small">
              95% interval {fmtPct(arm.sealed.ci_low)}–{fmtPct(arm.sealed.ci_high)}
            </div>
          )}
        </dd>
        <dt>Apply-it exercises</dt>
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

/** The result so far, in one sentence. */
function trialWords(d: { difference: number | null; ci_low: number | null; ci_high: number | null }): string {
  if (d.difference === null) return "Too few unseen test results yet to compare the two.";
  const pts = Math.abs(Math.round(d.difference * 100));
  if (pts === 0) return "So far the two come out level on unseen questions.";
  const who = d.difference > 0 ? "Spot the mistake" : "Explaining it yourself";
  const clear = d.ci_low !== null && d.ci_high !== null && (d.ci_low > 0 || d.ci_high < 0);
  return clear
    ? `${who} is ahead by ${pts} points on unseen questions, more than chance would explain.`
    : `${who} is ahead by ${pts} points on unseen questions so far, but that is within chance: no clear difference yet.`;
}

function AbView({ r }: { r: AbReport }) {
  const a = r.arms.apprentice;
  const b = r.arms.self_explain;
  const any = a.n_assigned + b.n_assigned > 0;
  return (
    <div data-testid="ab-tab">
      <div className="card">
        <h2>
          Does <Term k="spot_mistake" /> help you?
        </h2>
        <p>
          Crucible is testing this on you. After a new concept is taught it gets one of two follow-ups, chosen at random: spotting the mistakes in a worked solution, or explaining the idea in your own words for about the same time. Later, the two
          groups are compared on <Term k="unseen_test">unseen questions</Term> set in new situations, which you never practise on.
        </p>
        {!any ? (
          <p className="muted" data-testid="ab-empty">
            No concept has been assigned yet. This starts when a new concept's first follow-up is scheduled.
          </p>
        ) : (
          <p className="answer" data-testid="ab-result">
            {trialWords(r.difference.sealed)}
          </p>
        )}
        <MoreDetails label="The numbers" testid="ab-details">
          <div className="arms">
            <ArmCard name="Spot the mistake" what="Find and argue down the errors in another student's solution." arm={a} tone="a" />
            <ArmCard name="Explain it yourself" what="Explain in your own words why the tempting answer is wrong." arm={b} tone="b" />
          </div>
          {any && (
            <>
              <h3>Side by side</h3>
              <IntervalChart
                label="Share right with 95% interval, for each follow-up, on unseen questions in a new setting and on apply-it exercises"
                rows={[
                  { label: "Spot the mistake", sub: "unseen, new setting", rate: a.sealed.rate, lo: a.sealed.ci_low, hi: a.sealed.ci_high, tone: "a" },
                  { label: "Explain it", sub: "unseen, new setting", rate: b.sealed.rate, lo: b.sealed.ci_low, hi: b.sealed.ci_high, tone: "b" },
                  { label: "Spot the mistake", sub: "apply it", rate: a.mission.rate, lo: a.mission.ci_low, hi: a.mission.ci_high, tone: "a" },
                  { label: "Explain it", sub: "apply it", rate: b.mission.rate, lo: b.mission.ci_low, hi: b.mission.ci_high, tone: "b" },
                ]}
              />
              <dl className="kv ab-diff">
                <dt>Difference on unseen questions</dt>
                <dd data-testid="ab-difference">{diffText(r.difference.sealed)}</dd>
                <dt>Difference on apply it</dt>
                <dd>{diffText(r.difference.mission)}</dd>
              </dl>
              <p className="muted small">
                Spot the mistake minus explaining it yourself, in percentage points. The interval resamples concepts, not questions.
                <Hint text="A 95% interval is the range the true difference most likely lies in. While it includes zero, the trial cannot tell the two apart." />
              </p>
            </>
          )}
          <div className="note" data-testid="ab-note">
            <span>{r.note}</span>
          </div>
        </MoreDetails>
      </div>
    </div>
  );
}
