// Stats: Study Reader's statistics for cards (stats.py through GET /api/cards/stats), for every card,
// one deck or one book: today, the cards by state, the coming week (concepts and cards, from GET
// /api/practice/forecast, which Today showed until 3 December 2026), the practice calendar (with
// rewards on, rewards.py's: every answer, concepts and cards, and the days a streak freeze covered;
// otherwise the cards'), answers over the last 30 days, the next 30 days' forecast, true retention,
// and the spread of intervals, stability, difficulty and recall chance. Then rewards (level, streak
// freezes, achievements). Concept measures (calibration, the learner model's accuracy, unseen
// tests) stay on each book's Progress page, linked from here.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, CardScope, CardStats, PracticeForecastDay, PracticeScope, PracticeScopes, Rewards } from "../api";
import { ExperimentPicker } from "../components/BookExperiment";
import { ErrorNote, Spinner } from "../components/controls";
import { Hint, ScreenIntro, Term } from "../components/help";
import { BarChart } from "../components/plots";
import { fmtPct, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { AchievementGrid, ForecastStrip, Heatmap, PlayerBar } from "../practice/rewards";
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

export function StatsPage() {
  const [pick, setPick] = useState<Pick>(remembered);
  const scopes = useAsync(() => api.practiceScopes(), []);
  const stats = useAsync(() => api.cardStats(scopeOf(pick)), [valueOf(pick)]);
  const week = useAsync(() => api.practiceForecast(practiceScopeOf(pick), 7).catch(() => null), [valueOf(pick)]);
  const rewards = useAsync(() => api.rewards().catch(() => null), []);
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
          <p className="muted">How your cards are doing, and what you have earned.</p>
        </div>
      </div>
      <ScreenIntro id="stats" title="Your cards in numbers">
        <p>
          What your <Term k="card">cards</Term> show: how many you answered, how many you remembered when they came back (true retention), and when they come back next. Pick a <Term k="deck">deck</Term> or a book to see only its cards.
          The coming week and the calendar count your concepts too; for the rest on concepts, each book has its Progress page.
        </p>
      </ScreenIntro>
      <div className="stats-scope">
        <label className="field">
          <span className="field-label">Cards in</span>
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
      {stats.error ? <ErrorNote error={stats.error} onRetry={stats.reload} /> : !stats.data ? <Spinner /> : <CardStatsView s={stats.data} week={week.data ?? null} rewards={rewards.data ?? null} />}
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
      <MoreMeasures scopes={scopes.data ?? null} />
      <ExperimentPicker />
    </div>
  );
}

function CardStatsView({ s, week, rewards }: { s: CardStats; week: PracticeForecastDay[] | null; rewards: Rewards | null }) {
  const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const t = s.today;
  const c = s.counts;
  return (
    <>
      <section className="stats-section" data-testid="stats-today">
        <h2>Today</h2>
        <p className="stats-today">
          {t.reviews ? (
            <>
              {plural(t.reviews, "card")} answered in {t.minutes < 1 ? "under a minute" : plural(Math.round(t.minutes), "minute")}
              {t.new ? `, ${t.new} of them new` : ""}. {t.missed ? `${t.missed} missed` : "None missed"}
              {t.pass_rate !== null ? `: ${fmtPct(t.pass_rate)} remembered.` : "."}
            </>
          ) : (
            "No cards answered yet today."
          )}
        </p>
        <div className="stat-tiles" data-testid="stats-counts">
          {(
            [
              ["new", "new", c.new],
              ["learning", "learning", c.learning + c.relearning],
              ["young", "young", c.young],
              ["mature", "mature", c.mature],
              ["suspended", "suspended", c.suspended],
              ["total", "in all", c.total],
            ] as const
          ).map(([k, label, n]) => (
            <div className={`stat-tile stat-${k}`} key={k}>
              <b>{n.toLocaleString()}</b>
              <span>{label}</span>
            </div>
          ))}
        </div>
        <p className="muted small">
          Young cards come back within three weeks; mature ones are three weeks or more apart.
          {s.estimated.average_retrievability !== null ? ` On average a card would be remembered today with a chance of ${fmtPct(s.estimated.average_retrievability)}: about ${s.estimated.remembered.toLocaleString()} of ${s.estimated.scheduled.toLocaleString()}.` : ""}
        </p>
      </section>

      {week && week.length > 0 && (
        <section className="stats-section" data-testid="stats-week">
          <h2>
            The coming week
            <Hint text="Concepts and cards falling due on each day, in what is picked above; today's bar includes anything overdue. A day you skip is not lost: what was due waits in Practice." />
          </h2>
          <ForecastStrip days={week} />
        </section>
      )}

      <Calendar s={s} rewards={rewards} />

      <section className="stats-section" data-testid="stats-reviews">
        <h2>Answers, the last 30 days</h2>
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
        <h2>Coming due, the next 30 days</h2>
        <BarChart labels={s.forecast.map((f) => (f.day === 0 ? "today" : day(f.date)))} series={[{ label: "due", tone: "bar", values: s.forecast.map((f) => f.count) }]} label={`Cards falling due on each of the next 30 days: ${s.forecast.reduce((n, f) => n + f.count, 0)} in all`} />
      </section>

      <section className="stats-section" data-testid="stats-retention">
        <h2>
          True retention
          <Hint text="Of the cards that came back after a day or more, the share you remembered (anything but Missed). Compare it with your desired retention; the scheduler aims for that." />
        </h2>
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
        <p className="muted small">Desired retention: {fmtPct(s.settings.desired_retention)}{s.settings.custom_parameters ? " · memory model fitted to your answers" : ""}.</p>
      </section>

      <section className="stats-section stats-dists" data-testid="stats-distributions">
        <h2>How your cards are spread</h2>
        {(
          [
            ["interval", "Interval", "Days between a card's last answer and when it comes back."],
            ["stability", "Stability", "How many days until the chance of remembering a card falls to 90%."],
            ["difficulty", "Difficulty", "How hard the memory model finds each card, from 1 (easy) to 10."],
            ["retrievability", "Recall chance", "The chance of remembering each card if it were asked today."],
          ] as const
        ).map(([k, title, hint]) => (
          <div key={k} className="stats-dist">
            <h3>
              {title}
              <Hint text={hint} />
            </h3>
            <BarChart labels={s.distributions[k].map((b) => b.label)} series={[{ label: title, tone: "accent", values: s.distributions[k].map((b) => b.count) }]} label={`${title}: ${s.distributions[k].map((b) => `${b.label} ${b.count}`).join(", ")}`} height={150} />
          </div>
        ))}
      </section>
    </>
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
        <h2>
          Calendar
          <Hint text="Every question you answered, concepts and cards, in every deck and book whatever is picked above. Each square is a day, a column a week: the darker, the more questions. A day a streak freeze covered is outlined." />
        </h2>
        <p className="muted small">
          Practised on {plural(studied, "day")} of {span} ({fmtPct(studied / span)}) · current run {plural(r.streak, "day")} · longest {plural(r.longest_streak, "day")}
        </p>
        <Heatmap heat={r.heat} />
      </section>
    );
  }
  return (
    <section className="stats-section" data-testid="stats-calendar" data-source="cards">
      <h2>Calendar</h2>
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

/** What is measured elsewhere: each book's Progress page (calibration, the learner model) and unseen tests. */
function MoreMeasures({ scopes }: { scopes: PracticeScopes | null }) {
  const books = scopes?.books ?? [];
  return (
    <section className="stats-section" data-testid="stats-more">
      <h2>Concepts and tests</h2>
      <p className="muted">
        Calibration (how sure you said you were against how often you were right), how well the memory model predicts you, and your concepts' progress are on each book's Progress page. Unseen tests have their
        own page.
      </p>
      <div className="actions">
        {books.map((b) => (
          <Link key={b.id} className="btn btn-small" to={`/books/${b.id}/progress`}>
            Progress: {b.title}
          </Link>
        ))}
        <Link className="btn btn-small" to="/tests">
          Unseen tests
        </Link>
      </div>
    </section>
  );
}
