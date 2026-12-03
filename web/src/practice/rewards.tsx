// Rewards (rewards.py, Study Reader's gamify): the level and XP, the streak and its freezes, the
// daily goal, the practice calendar, achievements, and the quiet notes Practice shows when one is
// earned. No confetti: a short note in the corner and a "+15 XP" that fades.
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import type { Achievement, PracticeForecastDay, RewardEvent, Rewards } from "../api";
import { Hint } from "../components/help";
import { plural } from "../lib/format";

/** The icons rewards.py names, drawn as emoji. */
const ICONS: Record<string, string> = {
  sprout: "🌱", hundred: "💯", books: "📚", library: "🏛️", flame: "🔥", calendar: "📅", moon: "🌙", gem: "💎", crown: "👑",
  target: "🎯", bow: "🏹", bolt: "⚡", wave: "🌊", runner: "🏃", broom: "🧹", cookie: "🍪", tree: "🌳", forest: "🌲",
  star: "⭐", stars: "🌟", owl: "🦉", bird: "🐦", handshake: "🤝",
};
export const iconOf = (name: string) => ICONS[name] ?? "🏅";

/**
 * Level and XP, the streak with its freezes, and today against the daily goal. `compact` (Today):
 * one row on a phone too, with shorter second lines (the freezes left out while the streak waits
 * for today's practice) and no XP bar or explanation.
 */
export function PlayerBar({ r, compact }: { r: Rewards; compact?: boolean }) {
  if (!r.enabled) return null;
  const pct = r.need ? Math.min(100, (100 * r.into) / r.need) : 0;
  return (
    <div className={`player${compact ? " player-compact" : ""}`} data-testid="player">
      <div className="player-level" title={`${r.into.toLocaleString()} of ${r.need.toLocaleString()} XP to level ${r.level + 1}`}>
        <span className="level-badge">{r.level}</span>
        <span className="player-text">
          <b>{r.title}</b>
          {!compact && (
            <span className="xp-track" aria-hidden="true">
              <i style={{ width: `${pct}%` }} />
            </span>
          )}
          <span className="muted small">{r.xp.toLocaleString()} XP</span>
        </span>
      </div>
      <div className={`player-streak${r.at_risk ? " at-risk" : ""}`} data-testid="streak">
        <span className="streak-flame" aria-hidden="true">
          🔥
        </span>
        <span className="player-text">
          <b>{plural(r.streak, "day")}</b>
          <span className="muted small">
            {r.at_risk ? (compact ? "practise today" : "practise today to keep it") : "streak"}
            {r.freezes && !(compact && r.at_risk) ? ` · ${r.freezes} ❄` : ""}
          </span>
        </span>
        {!compact && <Hint text={`Days in a row with some practice. A streak freeze is earned every ${r.freeze_every} streak days (at most ${r.max_freezes} held) and covers a missed day by itself.`} />}
      </div>
      <GoalRing today={r.today} goal={r.goal} met={r.goal_met} />
    </div>
  );
}

export function GoalRing({ today, goal, met }: { today: number; goal: number; met: boolean }) {
  const f = Math.min(1, goal ? today / goal : 0);
  const c = 2 * Math.PI * 15;
  return (
    <div className={`player-goal${met ? " is-met" : ""}`} data-testid="goal" title={`${today} of ${goal} questions today`}>
      <svg viewBox="0 0 36 36" width="40" height="40" aria-hidden="true">
        <circle cx="18" cy="18" r="15" className="ring-track" />
        <circle cx="18" cy="18" r="15" className="ring-fill" strokeDasharray={`${f * c} ${c}`} transform="rotate(-90 18 18)" />
      </svg>
      <span className="player-text">
        <b>
          {today} / {goal}
        </b>
        <span className="muted small">{met ? "daily goal met" : "daily goal"}</span>
      </span>
    </div>
  );
}

/** The practice calendar: a column a week, darker for more questions; a day a freeze covered is marked. */
export function Heatmap({ heat }: { heat: Rewards["heat"] }) {
  const counts = new Map(heat.days.map((d) => [d.date, d.count]));
  const frozen = new Set(heat.frozen);
  const start = new Date(`${heat.start}T12:00:00`);
  const end = new Date(`${heat.end}T12:00:00`);
  // Start on the Monday of the first week so each row is one weekday.
  const first = new Date(start);
  first.setDate(first.getDate() - ((first.getDay() + 6) % 7));
  const cells: { date: string; n: number; out: boolean }[] = [];
  for (const d = new Date(first); d <= end; d.setDate(d.getDate() + 1)) {
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    cells.push({ date: key, n: counts.get(key) ?? 0, out: d < start });
  }
  const max = Math.max(1, ...heat.days.map((d) => d.count));
  const level = (n: number) => (n === 0 ? 0 : Math.min(4, 1 + Math.floor((3 * n) / max)));
  const active = heat.days.filter((d) => d.count > 0).length;
  return (
    <div className="heatmap" role="img" aria-label={`Practice on ${plural(active, "day")} of the last ${Math.round(cells.length / 7)} weeks`} data-testid="heatmap">
      {cells.map((c) => (
        <span
          key={c.date}
          className={`heat-cell heat-${c.out ? "out" : level(c.n)}${frozen.has(c.date) ? " heat-frozen" : ""}`}
          title={c.out ? undefined : `${new Date(`${c.date}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" })}: ${frozen.has(c.date) ? "covered by a streak freeze" : plural(c.n, "question")}`}
        />
      ))}
    </div>
  );
}

/** The coming days: concepts and cards falling due, stacked (Stats' "The coming week"). */
export function ForecastStrip({ days }: { days: PracticeForecastDay[] }) {
  if (!days.length) return null;
  const max = Math.max(1, ...days.map((d) => d.concepts + d.cards));
  return (
    <div data-testid="forecast">
      <div className="due-strip" role="img" aria-label={`Due over the next ${days.length} days: ${days.map((d) => d.concepts + d.cards).join(", ")}`}>
        {days.map((d, i) => (
          <div className="due-day" key={d.date}>
            <span className="due-n">{d.concepts + d.cards}</span>
            <span className="due-bar due-bar-stack">
              <i className="due-cards" style={{ height: `${(d.cards / max) * 100}%` }} />
              <i className="due-concepts" style={{ height: `${(d.concepts / max) * 100}%` }} />
            </span>
            <span className="due-label">{i === 0 ? "today" : new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" })}</span>
          </div>
        ))}
      </div>
      <div className="legend small muted">
        <span>
          <i className="fc-swatch due-concepts" /> concepts
        </span>
        <span>
          <i className="fc-swatch due-cards" /> cards
        </span>
      </div>
    </div>
  );
}

/** Earned ones first, the rest greyed out with what each takes. */
export function AchievementGrid({ achievements }: { achievements: Achievement[] }) {
  return (
    <div className="ach-grid" data-testid="achievements">
      {[...achievements.filter((a) => a.unlocked_at), ...achievements.filter((a) => !a.unlocked_at)].map((a) => (
        <div key={a.id} className={`ach${a.unlocked_at ? "" : " locked"}`} title={a.desc}>
          <span className="ach-icon" aria-hidden="true">
            {iconOf(a.icon)}
          </span>
          <span>
            <span className="ach-name">{a.name}</span>
            <span className="ach-desc">{a.desc}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------- the quiet celebrations ----------

interface Note {
  id: number;
  icon: string;
  title: string;
  detail?: string;
}

/** What an event says, if it says anything; xp and combo show as the floating XP instead. */
function noteOf(e: RewardEvent): Omit<Note, "id"> | null {
  switch (e.kind) {
    case "level":
      return { icon: "⭐", title: `Level ${e.level}`, detail: e.title };
    case "goal":
      return { icon: "🎯", title: "Daily goal reached", detail: "Anything more is a bonus." };
    case "freeze":
      return { icon: "❄️", title: "Streak freeze earned", detail: `You have ${e.freezes}. Each one covers a missed day.` };
    case "freeze_spent":
      return { icon: "❄️", title: "A streak freeze covered a missed day", detail: `${plural(e.freezes, "freeze")} left.` };
    case "achievement":
      return { icon: iconOf(e.icon), title: e.name, detail: e.desc };
    case "welcome":
      return { icon: "🤝", title: "Welcome back", detail: "Every question counts. Start small." };
    case "milestone":
      return { icon: "📈", title: `${e.n} questions in this sitting`, detail: "Keep going, or stop here: both are fine." };
    default:
      return null;
  }
}

/** Notes in the corner for what was earned, and the XP floating up; `celebrate` takes the events. */
export function useCelebrations(): { celebrate: (events: RewardEvent[]) => void; view: ReactElement } {
  const [notes, setNotes] = useState<Note[]>([]);
  const [xp, setXp] = useState<{ id: number; n: number } | null>(null);
  const next = useRef(1);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  const celebrate = useCallback((events: RewardEvent[]) => {
    const gained = events.reduce((n, e) => n + (e.kind === "xp" ? e.xp : 0), 0);
    if (gained) {
      const id = next.current++;
      setXp({ id, n: gained });
      timers.current.push(window.setTimeout(() => setXp((x) => (x?.id === id ? null : x)), 1400));
    }
    for (const e of events) {
      const n = noteOf(e);
      if (!n) continue;
      const id = next.current++;
      setNotes((list) => [...list.slice(-2), { id, ...n }]);
      timers.current.push(window.setTimeout(() => setNotes((list) => list.filter((x) => x.id !== id)), 4200));
    }
  }, []);
  const view = (
    <>
      {xp && (
        <div className="xp-float" key={xp.id} aria-hidden="true" data-testid="xp-float">
          +{xp.n} XP
        </div>
      )}
      <div className="toasts" role="status" aria-live="polite" data-testid="toasts">
        {notes.map((n) => (
          <div className="toast" key={n.id}>
            <span className="toast-icon" aria-hidden="true">
              {n.icon}
            </span>
            <span>
              <b>{n.title}</b>
              {n.detail && <span className="toast-detail">{n.detail}</span>}
            </span>
          </div>
        ))}
      </div>
    </>
  );
  return { celebrate, view };
}
