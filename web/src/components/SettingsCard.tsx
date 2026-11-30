// Settings the learner changes at run time, in the order they are most often changed: when the
// quick questions come, bedtime (the bedtime five is offered half an hour before), notifications
// on this device, and the time zone. Shown on the Settings page (/system).
import { useEffect, useState } from "react";
import { api, Settings } from "../api";
import { errText, fmtPct } from "../lib/format";
import { loadSettings, setSettings, useSettings } from "../lib/settings";
import { confidenceLabel, ErrorNote, Spinner } from "./controls";
import { Hint, MoreDetails, Term } from "./help";
import { PushSetting } from "./PushSetting";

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
  const [times, setTimes] = useState(settings.micro_times);
  const [bedtime, setBedtime] = useState(settings.bedtime);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const zone = browserZone();
  const dirty = timezone !== settings.timezone || bedtime !== settings.bedtime || times.join(",") !== settings.micro_times.join(",");
  const touch = () => setSaved(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await api.saveSettings({ timezone: timezone.trim(), micro_times: times.filter(Boolean), bedtime });
      setSettings(s);
      // The server sorts and de-duplicates the times: show what it kept.
      setTimezone(s.timezone);
      setTimes(s.micro_times);
      setBedtime(s.bedtime);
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
        <div className="field">
          <span>
            Quick-question times
            <Hint k="quick_questions" />
          </span>
          <ul className="time-list" data-testid="micro-times">
            {times.map((t, i) => (
              <li key={i}>
                <input
                  className="input"
                  type="time"
                  value={t}
                  aria-label={`Quick-question time ${i + 1}`}
                  onChange={(e) => {
                    setTimes(times.map((x, k) => (k === i ? e.target.value : x)));
                    touch();
                  }}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  aria-label={`Remove ${t}`}
                  onClick={() => {
                    setTimes(times.filter((_x, k) => k !== i));
                    touch();
                  }}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="btn btn-small"
            disabled={times.length >= 6}
            onClick={() => {
              setTimes([...times, "12:00"]);
              touch();
            }}
          >
            Add a time
          </button>
          <div className="field-hint">Two or three one-tap questions at each time, up to six times a day.</div>
        </div>

        <div className="field">
          <span>Bedtime</span>
          <input
            className="input"
            type="time"
            value={bedtime}
            style={{ width: 150 }}
            aria-label="Bedtime"
            onChange={(e) => {
              setBedtime(e.target.value);
              touch();
            }}
          />
          <div className="field-hint">
            The <Term k="bedtime_five" /> is offered half an hour before.
          </div>
        </div>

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
            Decides when your day starts and ends. A name such as <span className="mono">Europe/Berlin</span>; empty means the zone of the machine Crucible runs on.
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

      <div className="settings-fixed">
        <MoreDetails label="Fixed in the configuration file">
          <dl className="kv kv-stack" data-testid="settings-readonly">
            <dt>
              <Term k="confidence">Confidence</Term> taps stand for
            </dt>
            <dd>{([1, 2, 3] as const).map((c) => confidenceLabel(c, settings.calibration_levels)).join(" · ")}</dd>
            <dt>Review threshold</dt>
            <dd>
              {fmtPct(settings.target_retention)} <Term k="recall" />: a concept comes up for review when it falls to this
            </dd>
            <dt>Prepare material automatically</dt>
            <dd>{settings.prepare_auto ? "on: upcoming material is prepared in the background after a session" : "off: use “Prepare now” on the Today page"}</dd>
          </dl>
          <p className="muted small">These are set in config.toml on the machine Crucible runs on.</p>
        </MoreDetails>
      </div>
    </div>
  );
}
