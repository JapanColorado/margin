// Settings the learner changes at run time: their interests (read when a mission is written),
// notifications on this device, and the time zone. Shown on the General tab of Settings (/settings).
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, Settings } from "../api";
import { errText } from "../lib/format";
import { loadSettings, setSettings, useSettings } from "../lib/settings";
import { ErrorNote, Spinner } from "./controls";
import { Hint, Term } from "./help";
import { PushSetting } from "./PushSetting";

/** The server's limit (api/learn.py MAX_INTERESTS). */
const INTERESTS_MAX = 2000;

const browserZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
};

export function SettingsCard() {
  const settings = useSettings();
  const [failed, setFailed] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setFailed(null);
    loadSettings().catch(setFailed);
  }, [tick]);
  if (!settings) return failed ? <ErrorNote error={failed} onRetry={() => setTick((t) => t + 1)} /> : <Spinner />;
  return <SettingsForm settings={settings} />;
}

function SettingsForm({ settings }: { settings: Settings }) {
  const [timezone, setTimezone] = useState(settings.timezone);
  const [interests, setInterests] = useState(settings.interests);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const zone = browserZone();
  const dirty = timezone !== settings.timezone || interests !== settings.interests;
  const touch = () => setSaved(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await api.saveSettings({ timezone: timezone.trim(), interests });
      setSettings(s);
      setTimezone(s.timezone);
      setInterests(s.interests);
      setSaved(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" data-testid="settings-card">
      <div className="settings-grid">
        <label className="field">
          <span>
            Interests
            <Hint k="interests" />
          </span>
          <textarea
            className="input"
            rows={4}
            maxLength={INTERESTS_MAX}
            value={interests}
            placeholder="For example: I work in hospital logistics, and I follow football and cooking."
            data-testid="interests"
            onChange={(e) => {
              setInterests(e.target.value);
              touch();
            }}
          />
          <div className="field-hint">A few lines on your work and what you care about. Missions are set in situations from them. Optional.</div>
        </label>

        <PushSetting settings={settings} />

        <div className="field">
          <span>Time zone</span>
          <input
            className="input"
            value={timezone}
            placeholder="the server machine's zone"
            spellCheck={false}
            autoComplete="off"
            aria-label="Time zone"
            onChange={(e) => {
              setTimezone(e.target.value);
              touch();
            }}
          />
          <div className="field-hint">
            Decides when your day starts and ends. A name such as <span className="mono">Europe/Berlin</span>; empty means the zone of the machine Margin runs on.
          </div>
          {zone && zone !== timezone && (
            <button
              type="button"
              className="btn btn-small"
              style={{ marginTop: 6 }}
              onClick={() => {
                setTimezone(zone);
                touch();
              }}
            >
              Use this browser's zone: {zone}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn btn-primary" disabled={busy || !dirty} onClick={() => void save()}>
          Save settings
        </button>
        {saved && !dirty && <span className="muted small">Saved.</span>}
      </div>

      <p className="muted small settings-more" data-testid="settings-more">
        What the <Term k="confidence">confidence</Term> taps stand for, when a concept comes up for <Term k="review" />, and how material is prepared are on the <Link to="/settings/studying">Studying</Link> tab; preparing in the background and what it may spend, on the <Link to="/settings/claude">Claude</Link> tab.
      </p>
    </div>
  );
}
