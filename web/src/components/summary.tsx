// A sentence used on more than one screen: the plan's forecast.
import { PlanForecast } from "../api";
import { fmtDay, plural } from "../lib/format";

export function PlanForecastLine({ forecast: f, examDate }: { forecast: PlanForecast; examDate: string | null }) {
  if (f.n_remaining === 0 || f.date === null) {
    return (
      <p className="plan-line" data-testid="plan-forecast">
        Everything in your goal is learned.
      </p>
    );
  }
  return (
    <p className="plan-line" data-testid="plan-forecast">
      At this pace you reach your goal on <b>{fmtDay(f.date)}</b>, with {plural(f.sessions_left, "study day")} left.
      {examDate && f.on_track !== null && (
        <>
          {" "}
          {f.on_track ? (
            <span className="plan-ok">That is in time for your exam on {fmtDay(examDate, false)}.</span>
          ) : (
            <span className="plan-late">That is after your exam on {fmtDay(examDate, false)}: more minutes a day, more days a week, or a smaller goal would close the gap.</span>
          )}
        </>
      )}
    </p>
  );
}
