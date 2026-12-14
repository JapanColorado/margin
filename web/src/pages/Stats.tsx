// Stats: the one page of measures, for everything, one deck or one book (the choice is kept on the
// device). In order:
//   Practice and memory: today's answers, the coming week (concepts and cards, GET
//     /api/practice/forecast), the practice calendar (with rewards on, rewards.py's: every answer,
//     concepts and cards, and the days a streak freeze covered; otherwise the cards'), answers over
//     the last 30 days, the cards' next 30 days, true retention (cards.stats through GET
//     /api/cards/stats), and the concepts' memory (GET /api/stats/memory: learned and mastered,
//     the recall-chance spread, how far the memory model's predictions held, folded). The spread
//     of the cards' intervals, stability and so on is folded.
//   Reading: sections read and time spent by book and chapter (GET /api/stats/reading).
//   Self-judgement: confidence against results (GET /api/calibration), week by week and by
//     chapter folded with the record of second looks at model marks (GET /api/grading).
//   Unseen tests: the past scores, and a test waiting (GET /api/sealed-tests).
//   Rewards: level, streak freezes, achievements.
// A deck has no concepts, reading or tests: with a deck chosen only its cards and rewards show.
import { ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { api, CalibrationLedger, CalibrationLevel, CardScope, CardStats, MemoryReport, PracticeForecastDay, PracticeScope, ReadingStats, RetentionBin, Rewards, SealedTestSummary, Weather } from "../api";
import { confidenceLabel, ErrorNote, Spinner } from "../components/controls";
import { Hint, MoreDetails, Term } from "../components/help";
import { BarChart, CalibrationChart, RetentionChart, TrendChart } from "../components/plots";
import { fmtDay, fmtDuration, fmtNum, fmtPct, fmtPoints, plural } from "../lib/format";
import { RECALL_NAME, RECALL_RANGE } from "../lib/glossary";
import { useAsync } from "../lib/hooks";
import { AchievementGrid, ForecastStrip, Heatmap, PlayerBar } from "../practice/rewards";
import { testName } from "./Tests";
import "../styles/practice.css";
import "../styles/progress.css";

type Pick = { kind: "all" } | { kind: "deck"; id: number } | { kind: "book"; id: number };
const KEY = "margin.stats.scope";

function remembered(): Pick {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (v && (v.kind === "deck" || v.kind === "book") && typeof v.id === "number") return v;
  } catch {
    /* nothing kept */
  }
  return { kind: "all" };
}

const scopeOf = (p: Pick): CardScope => (p.kind === "deck" ? { deck: [p.id] } : p.kind === "book" ? { book: [p.id] } : {});
const practiceScopeOf = (p: Pick): PracticeScope => (p.kind === "deck" ? { decks: [p.id] } : p.kind === "book" ? { books: [p.id] } : {});
const valueOf = (p: Pick) => (p.kind === "all" ? "all" : `${p.kind}:${p.id}`);
/** The book chosen, or undefined for every book (a deck has none). */
const bookOf = (p: Pick) => (p.kind === "book" ? p.id : undefined);

export function StatsPage() {
  const [pick, setPick] = useState<Pick>(remembered);
  const scopes = useAsync(() => api.practiceScopes(), []);
  const stats = useAsync(() => api.cardStats(scopeOf(pick)), [valueOf(pick)]);
  const week = useAsync(() => api.practiceForecast(practiceScopeOf(pick), 7).catch(() => null), [valueOf(pick)]);
  const rewards = useAsync(() => api.rewards().catch(() => null), []);
  const library = useAsync(() => api.books().catch(() => null), []);
  const books = pick.kind !== "deck";
  // A study book chosen, or every book: concepts, reading and tests (a Read-only book has reading only).
  const readOnly = pick.kind === "book" && library.data?.find((b) => b.id === pick.id)?.mode === "read";
  const concepts = books && !readOnly;
  const choose = (v: string) => {
    const [kind, id] = v.split(":");
    const p: Pick = kind === "deck" || kind === "book" ? { kind, id: Number(id) } : { kind: "all" };
    try {
      localStorage.setItem(KEY, JSON.stringify(p));
    } catch {
      /* private mode */
    }
    setPick(p);
  };

  return (
    <div className="page-narrow stats-page" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>Stats</h1>
        </div>
      </div>
      <div className="stats-scope">
        <label className="field">
          <span className="field-label">Showing</span>
          <select className="input" value={valueOf(pick)} onChange={(e) => choose(e.target.value)} data-testid="stats-scope">
            <option value="all">Every deck and book</option>
            {scopes.data && scopes.data.decks.length > 0 && (
              <optgroup label="Decks">
                {scopes.data.decks.map((d) => (
                  <option key={d.id} value={`deck:${d.id}`}>
                    {d.name.replace(/::/g, " › ")}
                  </option>
                ))}
              </optgroup>
            )}
            {scopes.data && scopes.data.books.length > 0 && (
              <optgroup label="Books">
                {scopes.data.books.map((b) => (
                  <option key={b.id} value={`book:${b.id}`}>
                    {b.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
      </div>

      <h2 className="stats-group">Practice and memory</h2>
      {stats.error ? <ErrorNote error={stats.error} onRetry={stats.reload} /> : !stats.data ? <Spinner /> : <PracticeLoad s={stats.data} week={week.data ?? null} rewards={rewards.data ?? null} />}
      {concepts && <ConceptMemory key={valueOf(pick)} bookId={bookOf(pick)} />}
      {stats.data && <CardSpread s={stats.data} />}

      {books && <Reading key={`r-${valueOf(pick)}`} bookId={bookOf(pick)} />}
      {concepts && <Judgement key={`c-${valueOf(pick)}`} bookId={bookOf(pick)} />}
      {concepts && <UnseenTests bookId={bookOf(pick)} />}

      {rewards.data?.enabled && (
        <section className="stats-section" data-testid="stats-rewards">
          <h2>Rewards</h2>
          <PlayerBar r={rewards.data} />
          <p className="muted small">
            {plural(rewards.data.freezes, "streak freeze")} held of {rewards.data.max_freezes} · {rewards.data.achievements.filter((a) => a.unlocked_at).length} of {rewards.data.achievements.length} achievements
          </p>
          <AchievementGrid achievements={rewards.data.achievements} />
        </section>
      )}
    </div>
  );
}

function Loaded<T>({ state, children }: { state: { data: T | undefined; error: Error | null; loading: boolean; reload: () => void }; children: (d: T) => ReactNode }) {
  if (state.loading && state.data === undefined) return <Spinner />;
  if (state.error || state.data === undefined) return <ErrorNote error={state.error ?? "No data"} onRetry={state.reload} />;
  return <>{children(state.data)}</>;
}

const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });

// ================================================================ practice load

function PracticeLoad({ s, week, rewards }: { s: CardStats; week: PracticeForecastDay[] | null; rewards: Rewards | null }) {
  const t = s.today;
  const c = s.counts;
  return (
    <>
      <section className="stats-section" data-testid="stats-today">
        <h3>Today</h3>
        <p className="stats-today">
          {t.reviews
            ? [
                `${plural(t.reviews, "card")} in ${t.minutes < 1 ? "under a minute" : plural(Math.round(t.minutes), "minute")}`,
                t.new ? `${t.new} new` : "",
                `${t.missed || "none"} missed`,
                t.pass_rate !== null ? `${fmtPct(t.pass_rate)} remembered` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            : "No cards answered yet"}
        </p>
        <div className="stat-tiles" data-testid="stats-counts">
          {(
            [
              ["new", "new", c.new],
              ["learning", "learning", c.learning + c.relearning],
              ["young", "young", c.young],
              ["mature", "mature", c.mature],
              ["suspended", "suspended", c.suspended],
              ["total", "cards in all", c.total],
            ] as const
          ).map(([k, label, n]) => (
            <div className={`stat-tile stat-${k}`} key={k}>
              <b>{n.toLocaleString()}</b>
              <span>{label}</span>
            </div>
          ))}
        </div>
        {s.estimated.average_retrievability !== null && (
          <p className="muted small">
            Average recall chance today {fmtPct(s.estimated.average_retrievability)} · about {s.estimated.remembered.toLocaleString()} of {s.estimated.scheduled.toLocaleString()} remembered
          </p>
        )}
      </section>

      {week && week.length > 0 && (
        <section className="stats-section" data-testid="stats-week">
          <h3>The coming week</h3>
          <ForecastStrip days={week} />
        </section>
      )}

      <Calendar s={s} rewards={rewards} />

      <section className="stats-section" data-testid="stats-reviews">
        <h3>Card answers, the last 30 days</h3>
        <BarChart
          labels={s.reviews.map((r) => day(r.date))}
          series={[
            { label: "remembered", tone: "exact", values: s.reviews.map((r) => r.passed) },
            { label: "missed", tone: "bad", values: s.reviews.map((r) => r.missed) },
            { label: "new", tone: "accent", values: s.reviews.map((r) => r.first) },
          ]}
          label={`Cards answered on each of the last 30 days: ${s.reviews.reduce((n, r) => n + r.passed + r.missed + r.first, 0)} in all`}
        />
        <Legend items={[["exact", "remembered"], ["bad", "missed"], ["accent", "new"]]} />
      </section>

      <section className="stats-section" data-testid="stats-forecast">
        <h3>Cards coming due, the next 30 days</h3>
        <BarChart labels={s.forecast.map((f) => (f.day === 0 ? "today" : day(f.date)))} series={[{ label: "due", tone: "bar", values: s.forecast.map((f) => f.count) }]} label={`Cards falling due on each of the next 30 days: ${s.forecast.reduce((n, f) => n + f.count, 0)} in all`} />
      </section>

      <section className="stats-section" data-testid="stats-retention">
        <h3>
          True retention
          <Hint text="Of the cards that came back after a day or more, the share you remembered (anything but Missed). Compare it with your desired retention; the scheduler aims for that." />
        </h3>
        <div className="table-wrap">
          <table className="table stats-table">
            <thead>
              <tr>
                <th />
                <th>Young</th>
                <th>Mature</th>
                <th>All</th>
              </tr>
            </thead>
            <tbody>
              {(["today", "week", "month", "year"] as const).map((k) => (
                <tr key={k}>
                  <th scope="row">{{ today: "Today", week: "Last week", month: "Last month", year: "Last year" }[k]}</th>
                  {(["young", "mature", "all"] as const).map((g) => {
                    const r = s.retention[k][g];
                    return (
                      <td key={g}>
                        {r.rate === null ? <span className="muted">–</span> : <b>{fmtPct(r.rate)}</b>}
                        <span className="muted small"> {r.total ? `${r.passed}/${r.total}` : ""}</span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">
          Desired retention {fmtPct(s.settings.desired_retention)}
          {s.settings.custom_parameters ? " · memory model fitted to your answers" : ""}
        </p>
      </section>
    </>
  );
}

/** The spread of the cards' intervals, stability, difficulty and recall chance: long, rarely needed, folded. */
function CardSpread({ s }: { s: CardStats }) {
  if (!s.counts.total) return null;
  return (
    <MoreDetails label="How your cards are spread" testid="stats-distributions">
      <div className="stats-dists">
        {(
          [
            ["interval", "Interval", null],
            ["stability", "Stability", "How many days until the chance of remembering a card falls to 90%."],
            ["difficulty", "Difficulty", null],
            ["retrievability", "Recall chance", null],
          ] as const
        ).map(([k, title, hint]) => (
          <div key={k} className="stats-dist">
            <h3>
              {title}
              {hint && <Hint text={hint} />}
            </h3>
            <BarChart labels={s.distributions[k].map((b) => b.label)} series={[{ label: title, tone: "accent", values: s.distributions[k].map((b) => b.count) }]} label={`${title}: ${s.distributions[k].map((b) => `${b.label} ${b.count}`).join(", ")}`} height={150} />
          </div>
        ))}
      </div>
    </MoreDetails>
  );
}

/**
 * One practice calendar. With rewards on it is rewards.py's: every question answered, concepts and
 * cards in every deck and book, with the days a streak freeze covered; otherwise the picked cards'.
 */
function Calendar({ s, rewards: r }: { s: CardStats; rewards: Rewards | null }) {
  if (r?.enabled) {
    const studied = r.heat.days.filter((d) => d.count > 0).length;
    const span = Math.round((Date.parse(`${r.heat.end}T12:00:00`) - Date.parse(`${r.heat.start}T12:00:00`)) / 86_400_000) + 1;
    return (
      <section className="stats-section" data-testid="stats-calendar" data-source="rewards">
        <h3>Calendar</h3>
        <p className="muted small">
          Practised on {plural(studied, "day")} of {span} ({fmtPct(studied / span)}) · current run {plural(r.streak, "day")} · longest {plural(r.longest_streak, "day")}
        </p>
        <Heatmap heat={r.heat} />
      </section>
    );
  }
  return (
    <section className="stats-section" data-testid="stats-calendar" data-source="cards">
      <h3>Calendar</h3>
      <p className="muted small">
        Practised on {plural(s.calendar.studied, "day")} of {s.calendar.span}
        {s.calendar.studied_pct !== null ? ` (${fmtPct(s.calendar.studied_pct)})` : ""} · current run {plural(s.calendar.streak, "day")} · longest {plural(s.calendar.longest, "day")}
      </p>
      <Heatmap heat={{ start: s.calendar.start, end: s.calendar.end, days: s.calendar.days, frozen: [] }} />
    </section>
  );
}

function Legend({ items }: { items: [string, string][] }) {
  return (
    <div className="legend small muted">
      {items.map(([tone, label]) => (
        <span key={label}>
          <i className={`fc-swatch tone-${tone}`} /> {label}
        </span>
      ))}
    </div>
  );
}

function KeyLegend({ items }: { items: { kind: "line" | "dot" | "dash"; tone: "model" | "observed" | "learner" | "muted"; text: string }[] }) {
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

// ================================================================ concepts' memory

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

/** Concepts learned and mastered, each by its recall chance today, and (folded) how far the memory model's predictions held. */
function ConceptMemory({ bookId }: { bookId?: number }) {
  const report = useAsync(() => api.memory(bookId), [bookId]);
  return (
    <section className="stats-section" data-testid="stats-concepts">
      <h3>Concepts</h3>
      <Loaded state={report}>
        {(m) => {
          const n = (w: Weather) => m.weather[w] ?? 0;
          const most = Math.max(1, ...WEATHER.map(n));
          const reviewed = n("clear") + n("cloudy") + n("rain") + n("storm");
          const atRisk = n("rain") + n("storm");
          const mastered = Math.min(m.n_mastered, m.n_learned);
          const total = m.n_nodes || 1;
          return (
            <>
              <p data-testid="concepts-learned">
                {m.n_learned === 0 ? `None learned yet, of ${plural(m.n_nodes, "concept")}.` : `${m.n_learned} of ${plural(m.n_nodes, "concept")} learned, ${mastered} mastered.`}
                {reviewed > 0 && <> {atRisk === 0 ? "None at risk." : `${atRisk} at risk (slipping or likely forgotten).`}</>}
              </p>
              <div className="learn-bar" role="img" aria-label={`${mastered} mastered, ${m.n_learned - mastered} learned and not yet mastered, ${Math.max(0, m.n_nodes - m.n_learned)} not learned yet`}>
                <span className="learn-mastered" style={{ width: `${(mastered / total) * 100}%` }} />
                <span className="learn-learned" style={{ width: `${(Math.max(0, m.n_learned - mastered) / total) * 100}%` }} />
              </div>
              <div className="block-label" style={{ marginTop: 14 }}>
                By <Term k="recall">recall chance</Term> today
              </div>
              <div className="recall-rows" role="img" aria-label={WEATHER.map((w) => `${RECALL_NAME[w]} ${n(w)}`).join(", ")}>
                {WEATHER.map((w) => (
                  <div key={w} className="recall-row">
                    <span className="recall-name">
                      {RECALL_NAME[w]}
                      {w !== "fog" ? <span className="muted">, {RECALL_RANGE[w]}</span> : null}
                    </span>
                    <span className="recall-track">
                      <i className={`weather-${w}`} style={{ width: `${(n(w) / most) * 100}%` }} />
                    </span>
                    <b>{n(w)}</b>
                  </div>
                ))}
              </div>
              <p className="muted small">
                {plural(m.n_reviews, "review")} so far · {m.n_transfer_verified} <Term k="applied">applied</Term> in a new setting
              </p>
              {(m.retention_curve.length > 0 || m.model_calibration.n > 0) && <ModelFold m={m} />}
            </>
          );
        }}
      </Loaded>
    </section>
  );
}

/** How far the recall chances can be trusted: the memory model's predictions against what happened. */
function ModelFold({ m }: { m: MemoryReport }) {
  const cal = m.model_calibration;
  return (
    <MoreDetails label="How well the memory model predicts" testid="stats-model">
      {cal.n > 0 && (
        <p>
          Over {plural(cal.n, "answer")} it expected you to be right {fmtPct(cal.mean_predicted)} of the time; you were right {fmtPct(cal.mean_observed)}. Brier score {fmtNum(cal.brier, 3)} (0 is perfect, always saying 50% scores 0.25)
          {cal.skill !== null ? `, skill ${fmtPct(cal.skill)} against always predicting your average` : ""}.
        </p>
      )}
      <div className="chart-pair chart-pair-even">
        {m.retention_curve.length > 0 && (
          <div>
            <h4>Remembered, by time since the last review</h4>
            <RetentionChart points={m.retention_curve.map((b) => ({ label: binLabel(b), n: b.n, observed: b.recalled, lo: b.ci_low, hi: b.ci_high, predicted: b.predicted_recall }))} target={m.target_retention} />
            <KeyLegend
              items={[
                { kind: "dot", tone: "observed", text: "you remembered, with its 95% interval" },
                { kind: "line", tone: "model", text: "the model predicted" },
                { kind: "dash", tone: "muted", text: "review threshold" },
              ]}
            />
          </div>
        )}
        {cal.n > 0 && (
          <div>
            <h4>Predicted against actual</h4>
            <CalibrationChart points={cal.bins.map((b) => ({ x: b.predicted, y: b.observed, lo: b.ci_low, hi: b.ci_high, n: b.n }))} xLabel="the model predicted" yLabel="you got right" tone="model" />
          </div>
        )}
      </div>
    </MoreDetails>
  );
}

// ================================================================ reading

/** Sections read and time spent: each book, and its chapters with something read. */
function Reading({ bookId }: { bookId?: number }) {
  const report = useAsync(() => api.readingStats(bookId), [bookId]);
  return (
    <section className="stats-section" data-testid="stats-reading">
      <h2>Reading</h2>
      <Loaded state={report}>
        {(r: ReadingStats) =>
          r.books.length === 0 || r.books.every((b) => b.sections_read === 0 && b.seconds < 1) ? (
            <p className="muted">Nothing read yet.</p>
          ) : (
            <div className="table-wrap">
              <table className="table stats-table reading-table">
                <thead>
                  <tr>
                    <th>{bookId === undefined ? "Book and chapter" : "Chapter"}</th>
                    <th className="num">Sections</th>
                    <th className="num">Time</th>
                  </tr>
                </thead>
                {r.books.map((b) => (
                  <tbody key={b.book_id} data-book={b.book_id}>
                    {bookId === undefined && (
                      <tr className="reading-book">
                        <th scope="row">
                          <Link to={`/books/${b.book_id}`}>{b.title}</Link>
                        </th>
                        <td className="num">
                          <b>{b.sections_read}</b>
                          <span className="muted"> of {b.sections}</span>
                        </td>
                        <td className="num">{fmtTime(b.seconds)}</td>
                      </tr>
                    )}
                    {b.chapters.map((c) => (
                      <tr key={c.chapter_id}>
                        <td className={bookId === undefined ? "reading-chapter" : undefined}>
                          {c.number !== null && <span className="muted">{c.number} </span>}
                          {c.title}
                        </td>
                        <td className="num">
                          {c.sections_read}
                          <span className="muted"> of {c.sections}</span>
                        </td>
                        <td className="num">{fmtTime(c.seconds)}</td>
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
          )
        }
      </Loaded>
    </section>
  );
}

/** "45 min", "2 h 05 min", "–" for nothing timed. */
const fmtTime = (seconds: number) => (seconds < 60 ? (seconds > 0 ? "under a minute" : "–") : fmtDuration(Math.round(seconds / 60) * 60).replace(/ 00s$/, ""));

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
  return over > 0 ? `Overconfident by ${pts} points overall.` : `Underconfident by ${pts} points overall.`;
}

/** How sure you said you were against how often you were right. */
function Judgement({ bookId }: { bookId?: number }) {
  const ledger = useAsync(() => api.calibration(bookId), [bookId]);
  return (
    <section className="stats-section" data-testid="stats-calibration">
      <h2>
        <Term k="judgement">Self-judgement</Term>
      </h2>
      <Loaded state={ledger}>{(c) => <JudgementView c={c} />}</Loaded>
    </section>
  );
}

function JudgementView({ c }: { c: CalibrationLedger }) {
  if (c.n === 0)
    return (
      <p className="muted" data-testid="calibration-empty">
        No marked answers yet.
      </p>
    );
  const stated = c.levels.map((l) => l.stated);
  const withData = c.levels.filter((l) => l.n > 0 && l.observed !== null);
  const trend = c.trend.filter((t) => t.n > 0);
  const weekLabel = (w: string) => w.replace(/^\d{4}-/, "");
  return (
    <>
      <p className="calib-headline" data-testid="calib-headline">
        {judgementWords(c.levels)} <span className="muted">{biasWords(c.overconfidence)}</span>
      </p>
      <div className="chart-pair">
        <div>
          <CalibrationChart points={withData.map((l) => ({ x: l.stated, y: l.observed as number, lo: l.ci_low ?? (l.observed as number), hi: l.ci_high ?? (l.observed as number), n: l.n }))} xLabel="how sure you said you were" yLabel="how often you were right" tone="learner" />
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>You said</th>
                <th className="num">Answers</th>
                <th className="num">Right</th>
                <th className="num">Gap</th>
              </tr>
            </thead>
            <tbody>
              {c.levels.map((l) => (
                <tr key={l.level}>
                  <td>{confidenceLabel(l.level, stated)}</td>
                  <td className="num">{l.n}</td>
                  <td className="num">{l.observed === null ? "–" : fmtPct(l.observed)}</td>
                  <td className="num">{l.observed === null ? "–" : fmtPoints(l.stated - l.observed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {(trend.length > 0 || c.by_topic.length > 0) && (
        <MoreDetails label="Week by week, and by chapter" testid="calibration-more">
          {trend.length > 0 && (
            <div className="chart-pair chart-pair-even">
              <div>
                <h4>Over- or underconfidence, in points</h4>
                <TrendChart points={trend.map((t) => ({ label: weekLabel(t.week), value: t.overconfidence }))} label="Over- or underconfidence by week" fmt={(v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v * 100))}`} zero />
              </div>
              <div>
                <h4>Brier score (lower is better)</h4>
                <TrendChart points={trend.map((t) => ({ label: weekLabel(t.week), value: t.brier }))} label="Brier score by week" fmt={(v) => v.toFixed(2)} />
              </div>
            </div>
          )}
          {c.by_topic.length > 0 && (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Chapter</th>
                    <th className="num">Answers</th>
                    <th className="num">Right</th>
                    <th>Overconfidence</th>
                  </tr>
                </thead>
                <tbody>
                  {c.by_topic.map((t) => (
                    <tr key={t.chapter_id}>
                      <td>
                        {t.number !== null && <span className="muted">{t.number} </span>}
                        {t.title}
                      </td>
                      <td className="num">{t.n}</td>
                      <td className="num">{fmtPct(t.accuracy)}</td>
                      <td>
                        <BiasBar value={t.overconfidence} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <GradingLine />
        </MoreDetails>
      )}
    </>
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

/** The learner's second looks at the model's marks of written answers (all books), in one line. */
function GradingLine() {
  const grading = useAsync(() => api.grading().catch(() => null), []);
  const g = grading.data;
  if (!g || (g.n_graded === 0 && g.n_self_graded === 0)) return null;
  return (
    <p className="muted small" data-testid="grading-line">
      Written answers marked by the model: {g.n_graded}, {g.n_checked} checked with a <Term k="second_look">second look</Term>
      {g.agreement !== null ? `, ${fmtPct(g.agreement)} agreed with` : ""}
      {g.n_self_graded ? ` · ${g.n_self_graded} scored by you` : ""}
    </p>
  );
}

// ================================================================ unseen tests

/** The scores of the unseen tests taken, newest first, and the one waiting. */
function UnseenTests({ bookId }: { bookId?: number }) {
  const all = useAsync(() => api.sealedTests(), []);
  const tests = (all.data ?? []).filter((t) => bookId === undefined || t.book_id === bookId);
  const taken = tests.filter((t) => t.status === "taken").sort((a, b) => (b.taken_at ?? "").localeCompare(a.taken_at ?? ""));
  const waiting = tests.filter((t) => t.status !== "taken");
  const name = (t: SealedTestSummary) => (
    <>
      {bookId === undefined && <span className="muted">{t.book_title} · </span>}
      {t.kind === "span" ? t.label : `${t.chapter_title ?? ""} ${testName(t)}`.trim()}
    </>
  );
  return (
    <section className="stats-section" data-testid="stats-tests">
      <h2>
        <Term k="unseen_test">Unseen tests</Term>
      </h2>
      {all.loading && !all.data ? (
        <Spinner />
      ) : all.error ? (
        <ErrorNote error={all.error} onRetry={all.reload} />
      ) : tests.length === 0 ? (
        <p className="muted">None yet: one comes after about five chapters read.</p>
      ) : (
        <ul className="unseen-list">
          {waiting.map((t) => (
            <li key={t.id} data-test-id={t.id}>
              <Link to={`/tests/${t.id}`}>{name(t)}</Link>
              <span className="muted"> · {t.status === "available" ? "ready to take" : t.available_at ? `opens ${fmtDay(t.available_at.slice(0, 10), false)}` : "opens once its chapters are read"}</span>
            </li>
          ))}
          {taken.map((t) => (
            <li key={t.id} data-test-id={t.id}>
              <b>{fmtPct(t.score)}</b> {name(t)}
              <span className="muted"> · {t.taken_at ? fmtDay(t.taken_at.slice(0, 10), false) : "taken"}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
