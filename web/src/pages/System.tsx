import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { Badge, ErrorNote, Spinner, Stat } from "../components/controls";
import { isActive, JobCard } from "../components/JobCard";
import { SettingsCard } from "../components/SettingsCard";
import { fmtTokens, fmtUsd } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";

export function SystemPage() {
  const health = useAsync(() => api.health(), []);
  const usage = useAsync(() => api.usage(), []);
  const jobs = useAsync(() => api.jobs(), []);
  const books = useAsync(() => api.books(), []);
  const auth = useAsync(() => api.authState(), []);
  const anyActive = (jobs.data ?? []).some(isActive);
  useInterval(
    () => {
      jobs.reload();
      usage.reload();
    },
    2000,
    anyActive,
  );
  const titleOf = (id: number) => books.data?.find((b) => b.id === id)?.title;
  const h = health.data;
  const navigate = useNavigate();
  const [guideBusy, setGuideBusy] = useState(false);
  const [guideError, setGuideError] = useState<unknown>(null);
  const runGuide = async () => {
    setGuideBusy(true);
    setGuideError(null);
    try {
      await api.setOnboarding({ restart: true });
      navigate("/welcome");
    } catch (e) {
      setGuideError(e);
      setGuideBusy(false);
    }
  };
  const u = usage.data;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>System</h1>
          <p className="muted">Where Crucible is running, how it reaches Claude, your settings, and what the builds have used.</p>
        </div>
      </div>

      <section className="section">
        {health.loading && !h ? (
          <Spinner />
        ) : health.error || !h ? (
          <ErrorNote error={health.error} onRetry={health.reload} />
        ) : (
          <div className="card">
            <div className="card-head">
              <h2>Health</h2>
              <Badge tone={h.ok ? "ok" : "bad"}>{h.ok ? "all checks pass" : "attention needed"}</Badge>
            </div>
            <dl className="kv kv-stack" style={{ marginBottom: 14 }}>
              <dt>Version</dt>
              <dd className="mono">{h.version}</dd>
              <dt>Claude access</dt>
              <dd>
                <Badge tone="info">{h.auth_mode === "subscription" ? "Claude plan (subscription login)" : "API key"}</Badge>{" "}
                <span className="muted small">
                  {h.auth_mode === "subscription"
                    ? "Usage draws on your plan's limits. Any ANTHROPIC_API_KEY in the environment is ignored in this mode."
                    : "Usage is billed per token to your Console account."}
                </span>
              </dd>
              <dt>Data directory</dt>
              <dd className="mono">{h.data_dir}</dd>
              {auth.data && (
                <>
                  <dt>Access token</dt>
                  <dd data-testid="auth-state">
                    {auth.data.required ? "Required. This browser holds it." : "Not set: anyone who can reach this address can use Crucible. Set server.token in the configuration before exposing it beyond your own machine."}
                  </dd>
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

      <section className="section" data-testid="guide-again">
        <div className="card">
          <div className="row row-between">
            <div>
              <h2 style={{ margin: 0 }}>Setup guide</h2>
              <p className="muted small" style={{ margin: "2px 0 0" }}>
                The steps of a first visit: these checks, a book, a little about you, and a plan.
              </p>
            </div>
            <button className="btn" disabled={guideBusy} onClick={() => void runGuide()}>
              Run the setup guide again
            </button>
          </div>
          {guideError !== null && <ErrorNote error={guideError} />}
        </div>
      </section>

      <section className="section" id="settings">
        <h2>Settings</h2>
        <SettingsCard />
      </section>

      <section className="section">
        <h2>Model usage</h2>
        {usage.loading && !u ? (
          <Spinner />
        ) : usage.error || !u ? (
          <ErrorNote error={usage.error} onRetry={usage.reload} />
        ) : (
          <>
            <div className="stats">
              <Stat label="list-price equivalent" value={fmtUsd(u.total_cost_usd)} sub="what this usage would cost on the API" />
              <Stat label="model calls" value={u.calls.toLocaleString()} />
            </div>
            <div className="card">
              {u.by_role.length === 0 ? (
                <p className="muted" style={{ margin: 0 }}>
                  No model calls yet.
                </p>
              ) : (
                <div className="table-scroll">
                  <table className="stack">
                    <thead>
                      <tr>
                        <th>Role</th>
                        <th>Model</th>
                        <th className="num">Calls</th>
                        <th className="num">Input</th>
                        <th className="num">Cached input</th>
                        <th className="num">Output</th>
                        <th className="num">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {u.by_role.map((r) => (
                        <tr key={`${r.role}-${r.model}`}>
                          <td className="stack-head">{r.role}</td>
                          <td className="mono small" data-label="Model">
                            {r.model}
                          </td>
                          <td className="num" data-label="Calls">
                            {r.calls}
                          </td>
                          <td className="num" data-label="Input">
                            {fmtTokens(r.input_tokens)}
                          </td>
                          <td className="num" data-label="Cached input">
                            {fmtTokens(r.cache_read_tokens)}
                          </td>
                          <td className="num" data-label="Output">
                            {fmtTokens(r.output_tokens)}
                          </td>
                          <td className="num" data-label="Cost">
                            {fmtUsd(r.cost_usd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            {u.by_job.length > 0 && (
              <div className="card">
                <h3>By build</h3>
                <div className="table-scroll">
                  <table className="stack">
                    <thead>
                      <tr>
                        <th>Job</th>
                        <th>Kind</th>
                        <th className="num">Calls</th>
                        <th className="num">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {u.by_job.map((j) => (
                        <tr key={j.job_id}>
                          <td className="mono stack-head">#{j.job_id}</td>
                          <td data-label="Kind">{j.kind}</td>
                          <td className="num" data-label="Calls">
                            {j.calls}
                          </td>
                          <td className="num" data-label="Cost">
                            {fmtUsd(j.cost_usd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <section className="section">
        <h2>Builds</h2>
        {jobs.loading && !jobs.data ? (
          <Spinner />
        ) : jobs.error ? (
          <ErrorNote error={jobs.error} onRetry={jobs.reload} />
        ) : (jobs.data ?? []).length === 0 ? (
          <div className="empty">No builds have run yet.</div>
        ) : (
          (jobs.data ?? []).map((j) => <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={jobs.reload} />)
        )}
      </section>
    </>
  );
}
