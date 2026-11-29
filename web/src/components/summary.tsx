// Two sentences used on more than one screen: the plan's forecast, and a score against the
// learner's own forecast of it.
import { PlanForecast } from "../api";
import { fmtDay, fmtPct, plural } from "../lib/format";

export function PlanForecastLine({ forecast: f, examDate }: { forecast: PlanForecast; examDate: string | null }) {
  if (f.n_remaining === 0 || f.date === null) {
    return (
      <p className="plan-line" data-testid="plan-forecast">
        Everything on the path is learned ({f.n_learned} of {f.n_path} concepts, {f.n_mastered} mastered).
      </p>
    );
  }
  return (
    <p className="plan-line" data-testid="plan-forecast">
      At this pace the path is finished on <b>{fmtDay(f.date)}</b>: {plural(f.sessions_left, "session")} left, {plural(f.n_remaining, "concept")} to go.
      {examDate && f.on_track !== null && (
        <>
          {" "}
          {f.on_track ? (
            <span className="plan-ok">That is in time for {fmtDay(examDate, false)}.</span>
          ) : (
            <span className="plan-late">That is after {fmtDay(examDate, false)}: more minutes a day, more days a week, or a smaller goal would close the gap.</span>
          )}
        </>
      )}
    </p>
  );
}

export function scoreVsForecast(score: number | null, forecast: number | null): string {
  if (score === null) return "Nothing was graded.";
  if (forecast === null) return "No forecast was made.";
  const diff = Math.round((score - forecast) * 100);
  if (Math.abs(diff) <= 2) return `You forecast ${fmtPct(forecast)}: on the mark.`;
  return `You forecast ${fmtPct(forecast)} and scored ${Math.abs(diff)} points ${diff > 0 ? "higher" : "lower"}.`;
}
