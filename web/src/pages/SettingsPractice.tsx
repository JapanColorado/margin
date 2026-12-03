// Settings, the Practice tab (/settings/practice): cards (new cards a day, desired retention, new
// versions of cards), rewards (on or off, the daily goal), and the cards' memory model (FSRS's
// parameters, fitted to your answers on demand). Values are written to config.toml.
import { useState } from "react";
import { api, CardFsrs } from "../api";
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { Badge, ErrorNote, Meter, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { SettingsPage } from "../components/SettingsHead";
import { plural } from "../lib/format";
import { useAsync } from "../lib/hooks";

const CARDS: FieldSpec[] = [
  {
    key: "cards.new_per_day",
    label: "New cards a day",
    unit: "cards",
    hint: (
      <>
        At most this many <Term k="new_card">new cards</Term> come up in a day, so that they never crowd out what is due. Problems on what you have read are not counted.
      </>
    ),
  },
  {
    key: "cards.desired_retention",
    label: "Desired retention",
    as: "pct",
    hint: "A card comes back when the chance of remembering it falls to this. Higher means more reviews, each easier; 90% suits most people.",
  },
  {
    key: "cards.variants",
    label: "New versions of cards",
    hint: "A choice or calculation card can come back with its choices mixed or its numbers changed, once the new version has been checked. Off: always the card as written.",
  },
];

const REWARDS: FieldSpec[] = [
  {
    key: "rewards.enabled",
    label: "Rewards",
    hint: (
      <>
        Your level, <Term k="xp" />, <Term k="streak" /> and achievements. Off hides them; they are still kept, so turning them on again loses nothing.
      </>
    ),
  },
  {
    key: "rewards.daily_goal",
    label: "Daily goal",
    unit: "questions",
    hint: (
      <>
        Your <Term k="daily_goal" />: cards and concept problems answered in a day.
      </>
    ),
  },
];

export function SettingsPracticePage() {
  const config = useConfig();
  return (
    <SettingsPage>
      <ScreenIntro id="settings-practice" title="How practice works">
        <p>How many new cards come up a day, how well you mean to remember them, and the rewards for practising. How concepts are reviewed is on the Studying tab.</p>
      </ScreenIntro>
      <ConfigGate state={config}>
        {(c) => (
          <>
            <ConfigCard title={<Term k="card">Cards</Term>} config={c} specs={CARDS} onSaved={config.setData} testid="config-cards" />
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
      setDone(kind === "fit" ? (out.changed === false ? "Fitted: the parameters came out as they were." : "Fitted to your answers. Cards are scheduled with the new parameters from now on.") : "Back on FSRS's default parameters.");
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
        FSRS decides when each card comes back. Its 21 parameters start at defaults fitted to many other learners; with enough answers of your own, fitting them makes the intervals yours. Fitting changes when cards come back from now on,
        not what you have answered.
      </p>
      <dl className="kv kv-stack" style={{ marginBottom: 12 }}>
        <dt>Answers to learn from</dt>
        <dd>
          {enough ? `${m.optimizable_reviews.toLocaleString()}, enough to fit (a fit needs ${m.min_optimize_reviews.toLocaleString()})` : `${m.optimizable_reviews.toLocaleString()} of the ${m.min_optimize_reviews.toLocaleString()} a fit needs`}
          <span className="muted small"> (answers to a card after its first)</span>
        </dd>
      </dl>
      {!enough && <Meter value={m.optimizable_reviews} max={m.min_optimize_reviews} tone="info" />}
      {!m.can_optimize && <div className="note note-warn">PyTorch is not installed on the server, so fitting is not available. Run pixi install in the repository.</div>}
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn btn-primary" disabled={busy !== null || !enough || !m.can_optimize} onClick={() => void act("fit")} data-testid="fsrs-optimize">
          Optimize FSRS parameters
        </button>
        {m.custom && (
          <button className="btn" disabled={busy !== null} onClick={() => void act("reset")} data-testid="fsrs-reset">
            Back to defaults
          </button>
        )}
      </div>
      {(busy || done || error !== null) && (
        <div className="stack" style={{ marginTop: 12 }}>
          {busy && <Spinner label={busy === "fit" ? "Fitting to your answers. This can take a minute…" : "Going back to the defaults…"} />}
          {done && !busy && (
            <div className="note note-ok" data-testid="fsrs-done">
              {done}
            </div>
          )}
          {error !== null && <ErrorNote error={error} />}
        </div>
      )}
      <p className="muted small" style={{ margin: "10px 0 0" }}>
        {plural(m.parameters.length, "parameter")} in use.
      </p>
    </div>
  );
}
