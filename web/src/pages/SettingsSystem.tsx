// Settings, the System tab (/settings/system): the health checks, where Margin keeps its data
// and configuration, the access token, and the background jobs.
import { useState } from "react";
import { api, ConfigView } from "../api";
import { useConfig } from "../components/ConfigFields";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { isActive, JobCard } from "../components/JobCard";
import { SettingsPage } from "../components/SettingsHead";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { HealthProblems } from "./Settings";

export function SettingsSystemPage() {
  const health = useAsync(() => api.health(), []);
  const jobs = useAsync(() => api.jobs(), []);
  const books = useAsync(() => api.books(), []);
  const config = useConfig();
  const anyActive = (jobs.data ?? []).some(isActive);
  useInterval(() => jobs.reload(), 2000, anyActive);
  const titleOf = (id: number) => books.data?.find((b) => b.id === id)?.title;
  const h = health.data;

  return (
    <SettingsPage>
      <HealthProblems />

      <section className="section" data-testid="system-details">
        {health.loading && !h ? (
          <Spinner />
        ) : !h ? (
          <ErrorNote error={health.error ?? "The health checks could not be loaded."} onRetry={health.reload} />
        ) : (
          <div className="card" data-testid="health-card">
            <div className="card-head">
              <h2>Health</h2>
              <Badge tone={h.ok ? "ok" : "bad"}>{h.ok ? "all checks pass" : "attention needed"}</Badge>
            </div>
            <dl className="kv kv-stack" style={{ marginBottom: 14 }}>
              <dt>Version</dt>
              <dd className="mono">{h.version}</dd>
              <dt>Data directory</dt>
              <dd className="mono wrap-anywhere">{h.data_dir}</dd>
              {config.data && (
                <>
                  <dt>Configuration file</dt>
                  <dd className="mono wrap-anywhere">{config.data.path}</dd>
                </>
              )}
            </dl>
            <ul className="checks">
              {h.checks.map((c) => (
                <li key={c.name}>
                  <span className={c.ok ? "check-ok" : "check-bad"}>{c.ok ? "✓" : "✗"}</span>
                  <span>{c.name}</span>
                  <span className="muted">{c.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section className="section">{config.data ? <TokenCard config={config.data} onSaved={config.setData} /> : config.error ? <ErrorNote error={config.error} onRetry={config.reload} /> : <Spinner />}</section>

      <section className="section">
        <h2 className="settings-title">Background jobs</h2>
        {jobs.loading && !jobs.data ? (
          <Spinner />
        ) : jobs.error ? (
          <ErrorNote error={jobs.error} onRetry={jobs.reload} />
        ) : (jobs.data ?? []).length === 0 ? (
          <div className="empty">None yet.</div>
        ) : (
          (jobs.data ?? []).map((j) => <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={jobs.reload} />)
        )}
      </section>
    </SettingsPage>
  );
}

/** The access token: a password for this server, needed once by each browser. */
function TokenCard({ config, onSaved }: { config: ConfigView; onSaved: (c: ConfigView) => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const t = config.token;
  const save = async (token: string | null) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      onSaved(await api.saveConfig({ values: { "server.token": token } }));
      setTyped("");
      setNote(token ? "Saved. Other browsers and the phone app will ask for it once." : "Removed.");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card" data-testid="token-card">
      <h2>Access token</h2>
      <p className="muted small" data-testid="auth-state">
        {t.set ? "Required: each browser enters it once." : "Not set: anyone who can reach this address can use Margin."}
      </p>
      {t.locked ? (
        <div className="field-hint config-locked" data-testid="config-locked">
          Set by <span className="mono">{t.locked}</span> where Margin was started; change it there.
        </div>
      ) : (
        <div className="row api-key-row">
          <input className="input mono" type="password" autoComplete="new-password" spellCheck={false} placeholder={t.set ? "A new token" : "Choose a token"} value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Access token" data-testid="token-input" />
          <button className="btn btn-primary" disabled={busy || typed.trim().length < 8 || /\s/.test(typed.trim())} onClick={() => void save(typed.trim())} data-testid="token-save">
            {t.set ? "Change token" : "Set token"}
          </button>
          {t.set && (
            <button className="btn btn-ghost btn-danger" disabled={busy} onClick={() => void save(null)}>
              Remove
            </button>
          )}
        </div>
      )}
      {!t.locked && typed.trim() !== "" && (typed.trim().length < 8 || /\s/.test(typed.trim())) && <div className="field-hint">At least 8 characters, without spaces.</div>}
      {note && (
        <div className="note note-ok" style={{ marginTop: 10 }}>
          <span>{note}</span>
        </div>
      )}
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
