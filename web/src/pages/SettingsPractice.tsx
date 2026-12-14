// Settings, the Practice tab (/settings/practice): the daily limits (new concepts a day, reviews a
// day), cards (new cards a day, desired retention, new
// versions of cards), rewards (on or off, the daily goal), and the cards' memory model (FSRS's
// parameters, fitted to your answers on demand). Values are written to config.toml.
import { useState } from "react";
import { api, CardFsrs } from "../api";
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { Badge, ErrorNote, Meter, Spinner } from "../components/controls";
import { SettingsPage } from "../components/SettingsHead";
import { useAsync } from "../lib/hooks";

const LIMITS: FieldSpec[] = [
  { key: "review.new_concepts_per_day", label: "New concepts a day", unit: "concepts", hint: "Concepts you have read that start in Practice each day. The rest wait for later days." },
  { key: "review.max_reviews_per_day", label: "Reviews a day", unit: "reviews", hint: "Concepts and cards together, the least remembered first. The rest wait for later days." },
];

const CARDS: FieldSpec[] = [
  { key: "cards.new_per_day", label: "New cards a day", unit: "cards", hint: "Problems on what you have read are not counted." },
  { key: "cards.desired_retention", label: "Desired retention", as: "pct", hint: "A card comes back when its recall chance falls to this. Higher: more reviews, each easier." },
  { key: "cards.variants", label: "New versions of cards", hint: "Choice and calculation cards come back with new numbers or mixed choices, once checked. Off: always as written." },
];

const REWARDS: FieldSpec[] = [
  { key: "rewards.enabled", label: "Show rewards", hint: "Level, XP, streak and achievements. Off only hides them." },
  { key: "rewards.daily_goal", label: "Daily goal", unit: "questions", hint: "Cards and concept problems together." },
];

export function SettingsPracticePage() {
  const config = useConfig();
  return (
    <SettingsPage>
      <ConfigGate state={config}>
        {(c) => (
          <>
            <ConfigCard title="Daily limits" config={c} specs={LIMITS} onSaved={config.setData} testid="config-limits" />
            <ConfigCard title="Cards" config={c} specs={CARDS} onSaved={config.setData} testid="config-cards" />
            <ConfigCard title="Rewards" config={c} specs={REWARDS} onSaved={config.setData} testid="config-rewards" />
          </>
        )}
      </ConfigGate>
      <section className="section">
        <FsrsCard />
      </section>
    </SettingsPage>
  );
}

/** FSRS's parameters for cards: the defaults, or fitted to your own answers. */
function FsrsCard() {
  const status = useAsync(() => api.cardFsrs(), []);
  const [busy, setBusy] = useState<"fit" | "reset" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const m = status.data;

  const act = async (kind: "fit" | "reset") => {
    setBusy(kind);
    setError(null);
    setDone(null);
    try {
      const out: CardFsrs = kind === "fit" ? await api.optimizeFsrs() : await api.resetFsrs();
      setDone(kind === "fit" ? (out.changed === false ? "Fitted: the parameters came out as they were." : "Fitted to your answers.") : "Back on FSRS's default parameters.");
      status.setData(out);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  if (status.loading && !m) return <Spinner />;
  if (status.error || !m) return <ErrorNote error={status.error} onRetry={status.reload} />;
  const enough = m.optimizable_reviews >= m.min_optimize_reviews;
  return (
    <div className="card" data-testid="fsrs-card">
      <div className="card-head">
        <h2>Cards' memory model</h2>
        <Badge tone={m.custom ? "ok" : "neutral"}>{m.custom ? "fitted to your answers" : "default parameters"}</Badge>
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>
        FSRS schedules cards. Fitting it to your own answers tailors the intervals.
      </p>
      <dl className="kv kv-stack" style={{ marginBottom: 12 }}>
        <dt>Answers to learn from</dt>
        <dd>
          {enough ? `${m.optimizable_reviews.toLocaleString()} (a fit needs ${m.min_optimize_reviews.toLocaleString()})` : `${m.optimizable_reviews.toLocaleString()} of the ${m.min_optimize_reviews.toLocaleString()} a fit needs`}
        </dd>
      </dl>
      {!enough && <Meter value={m.optimizable_reviews} max={m.min_optimize_reviews} tone="info" />}
      {!m.can_optimize && <div className="note note-warn">Fitting needs PyTorch on the server: run pixi install there.</div>}
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn btn-primary" disabled={busy !== null || !enough || !m.can_optimize} onClick={() => void act("fit")} data-testid="fsrs-optimize">
          Fit parameters
        </button>
        {m.custom && (
          <button className="btn" disabled={busy !== null} onClick={() => void act("reset")} data-testid="fsrs-reset">
            Back to defaults
          </button>
        )}
      </div>
      {(busy || done || error !== null) && (
        <div className="stack" style={{ marginTop: 12 }}>
          {busy && <Spinner label={busy === "fit" ? "Fitting, up to a minute…" : "Going back to the defaults…"} />}
          {done && !busy && (
            <div className="note note-ok" data-testid="fsrs-done">
              {done}
            </div>
          )}
          {error !== null && <ErrorNote error={error} />}
        </div>
      )}
    </div>
  );
}
