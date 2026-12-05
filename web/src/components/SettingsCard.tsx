// Settings the learner changes at run time: their interests (read when a mission is written),
// notifications on this device, the daily reminder, and the time zone. Shown on the General tab of
// Settings (/settings).
import { useEffect, useState } from "react";
import { api, Settings } from "../api";
import { errText } from "../lib/format";
import { loadSettings, setSettings, useSettings } from "../lib/settings";
import { ErrorNote, Spinner } from "./controls";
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
  const [reminder, setReminder] = useState(settings.reminder_at ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const zone = browserZone();
  const dirty = timezone !== settings.timezone || interests !== settings.interests || reminder !== (settings.reminder_at ?? "");
  const touch = () => setSaved(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await api.saveSettings({ timezone: timezone.trim(), interests, reminder_at: reminder });
      setSettings(s);
      setTimezone(s.timezone);
      setInterests(s.interests);
      setReminder(s.reminder_at ?? "");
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
          <span>Interests</span>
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
          <div className="field-hint">Optional. Missions are set in situations from them.</div>
        </label>

        <PushSetting settings={settings} />

        <div className="field" data-testid="reminder-setting">
          <span>Daily reminder</span>
          <div className="reminder-row">
            <label className="check-row">
              <input
                type="checkbox"
                checked={reminder !== ""}
                onChange={(e) => {
                  setReminder(e.target.checked ? "19:00" : "");
                  touch();
                }}
                data-testid="reminder-on"
              />
              <span>Remind me to practise at</span>
            </label>
            <input
              type="time"
              className="input reminder-time"
              value={reminder}
              disabled={reminder === ""}
              aria-label="Time of the daily reminder"
              onChange={(e) => {
                setReminder(e.target.value);
                touch();
              }}
              data-testid="reminder-time"
            />
          </div>
          <div className="field-hint">Needs notifications on this device.</div>
        </div>

        <div className="field">
          <span>Time zone</span>
          <input
            className="input"
            value={timezone}
            placeholder="The server's zone"
            spellCheck={false}
            autoComplete="off"
            aria-label="Time zone"
            onChange={(e) => {
              setTimezone(e.target.value);
              touch();
            }}
          />
          <div className="field-hint">
            A name such as <span className="mono">Europe/Berlin</span>. Empty: the server&apos;s zone.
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
    </div>
  );
}
