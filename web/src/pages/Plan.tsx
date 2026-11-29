// The plan for one book: what to learn (the whole book or chosen chapters), how many minutes
// on how many days, and an optional exam date. The forecast is the server's.
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, Plan } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { PlanForecastLine } from "../components/summary";
import { rememberBook } from "../lib/book";
import { errText, fmtDay, fmtMinutes } from "../lib/format";
import { useAsync } from "../lib/hooks";
import "../styles/today.css";

export function PlanPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const loaded = useAsync(() => api.plan(bookId), [bookId]);
  useEffect(() => rememberBook(bookId), [bookId]);

  if ((book.loading && !book.data) || (loaded.loading && !loaded.data)) return <Spinner />;
  if (book.error || !book.data) return <ErrorNote error={book.error ?? "Book not found"} onRetry={book.reload} />;
  if (loaded.error || !loaded.data) return <ErrorNote error={loaded.error ?? "Plan not found"} onRetry={loaded.reload} />;

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${bookId}/today`}>{book.data.title}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Plan</h1>
          <p className="muted">What to learn, and how much time you give it. The forecast follows from your own pace so far.</p>
        </div>
      </div>
      <PlanForm key={bookId} bookId={bookId} chapters={book.data.chapters.map((c) => ({ id: c.id, number: c.number, title: c.title, n: c.graph.n_nodes }))} initial={loaded.data} />
    </div>
  );
}

function PlanForm({ bookId, chapters, initial }: { bookId: number; chapters: { id: number; number: number | null; title: string; n: number }[]; initial: Plan }) {
  const [plan, setPlan] = useState<Plan>(initial);
  const wholeAtFirst = initial.goal_chapter_ids.length === 0 && initial.goal_node_ids.length === 0;
  const [whole, setWhole] = useState(wholeAtFirst);
  const [picked, setPicked] = useState<number[]>(initial.goal_chapter_ids);
  const [minutes, setMinutes] = useState(String(initial.daily_minutes));
  const [days, setDays] = useState(initial.days_per_week);
  const [exam, setExam] = useState(initial.exam_date ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const mins = Number(minutes);
  const problem = !(Number.isFinite(mins) && mins >= 5 && mins <= 240) ? "Daily minutes must be between 5 and 240." : !whole && picked.length === 0 && initial.goal_node_ids.length === 0 ? "Pick at least one chapter, or choose the whole book." : null;

  const save = async () => {
    if (busy || problem) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const p = await api.savePlan(bookId, {
        goal_chapter_ids: whole ? [] : picked,
        // Single concepts as goals are not editable here; ones already in the plan are kept.
        goal_node_ids: whole ? [] : initial.goal_node_ids,
        daily_minutes: Math.round(mins),
        days_per_week: days,
        exam_date: exam || null,
      });
      setPlan(p);
      setSaved(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: number) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const f = plan.forecast;

  return (
    <>
      <div className="card">
        <h2>Goal</h2>
        <div className="goal-choice" role="radiogroup" aria-label="Goal">
          <label className="check-row">
            <input type="radio" name="goal" checked={whole} onChange={() => setWhole(true)} />
            <span>The whole book</span>
          </label>
          <label className="check-row">
            <input type="radio" name="goal" checked={!whole} onChange={() => setWhole(false)} />
            <span>
              Selected chapters
              <span className="muted small"> · everything they rest on is added to the path</span>
            </span>
          </label>
        </div>
        {!whole && (
          <>
            <div className="row" style={{ margin: "10px 0 6px" }}>
              <button type="button" className="btn btn-small" onClick={() => setPicked(chapters.map((c) => c.id))}>
                All
              </button>
              <button type="button" className="btn btn-small" onClick={() => setPicked([])}>
                None
              </button>
              <span className="muted small">{picked.length} chosen</span>
            </div>
            <ul className="chapter-pick" data-testid="chapter-pick">
              {chapters.map((c) => (
                <li key={c.id}>
                  <label className="check-row">
                    <input type="checkbox" checked={picked.includes(c.id)} onChange={() => toggle(c.id)} />
                    <span>
                      <span className="muted mono">{c.number ?? "–"}</span> {c.title}
                      {c.n > 0 && <span className="muted small"> · {c.n} concepts</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            {initial.goal_node_ids.length > 0 && <p className="muted small">This plan also names {initial.goal_node_ids.length} single concepts as goals; they are kept.</p>}
          </>
        )}
      </div>

      <div className="card">
        <h2>Time</h2>
        <div className="plan-time">
          <label className="field">
            <span>Minutes a day</span>
            <input className="input" type="number" inputMode="numeric" min={5} max={240} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          </label>
          <div className="field">
            <span>Days a week</span>
            <div className="tabs days-pick" role="radiogroup" aria-label="Days a week">
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <button key={d} type="button" role="radio" aria-checked={days === d} className={days === d ? "is-on" : ""} onClick={() => setDays(d)}>
                  {d}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            <span>Exam date (optional)</span>
            <span className="row" style={{ flexWrap: "nowrap" }}>
              <input className="input" type="date" value={exam} onChange={(e) => setExam(e.target.value)} />
              {exam && (
                <button type="button" className="btn btn-ghost btn-small" onClick={() => setExam("")}>
                  Clear
                </button>
              )}
            </span>
          </label>
        </div>
        {(problem || error) && (
          <div className="field-error" role="alert">
            {error ?? problem}
          </div>
        )}
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy || !!problem} onClick={() => void save()}>
            Save plan
          </button>
          <Link className="btn" to={`/books/${bookId}/today`}>
            Back to Today
          </Link>
        </div>
      </div>

      <div className="card" data-testid="plan-result">
        <div className="card-head">
          <h2>{saved ? "Forecast for the saved plan" : plan.is_default ? "Forecast for the default plan" : "Forecast for the current plan"}</h2>
        </div>
        {saved && (
          <div className="note note-ok">
            <span>Plan saved.</span>
          </div>
        )}
        <PlanForecastLine forecast={f} examDate={plan.exam_date} />
        <dl className="kv">
          <dt>Path</dt>
          <dd>
            {f.n_path} concepts{plan.path_node_ids ? " (the goal and what it rests on)" : " (the whole book)"}
          </dd>
          <dt>Learned</dt>
          <dd>
            {f.n_learned} · {f.n_mastered} mastered
          </dd>
          <dt>Still to learn</dt>
          <dd>{f.n_remaining}</dd>
          <dt>Your pace</dt>
          <dd>{f.minutes_per_concept.toFixed(1)} min per new concept (your median)</dd>
          <dt>Time left</dt>
          <dd>
            {fmtMinutes(f.minutes_left)} of new material, plus about {fmtMinutes(f.review_minutes_per_session)} of review in each session
          </dd>
          <dt>Sessions left</dt>
          <dd>{f.sessions_left}</dd>
          <dt>Finished by</dt>
          <dd>{f.date ? fmtDay(f.date) : "nothing left"}</dd>
          {plan.exam_date && (
            <>
              <dt>Exam</dt>
              <dd>
                {fmtDay(plan.exam_date)} · {f.on_track === null ? "–" : f.on_track ? "on track" : "not on track"}
              </dd>
            </>
          )}
        </dl>
      </div>
    </>
  );
}
