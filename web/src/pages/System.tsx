// Settings (the /system page): what a learner changes first (reminder times, bedtime,
// notifications, time zone), then the setup guide, then folded away the system itself (health
// checks, version, data directory, access token) and model usage. A failing health check is never
// folded away: it is shown at the top in plain words, with its fix.
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, HealthCheck } from "../api";
import { Badge, ErrorNote, Spinner, Stat } from "../components/controls";
import { SettingsHead, ThemePick } from "../components/SettingsHead";
import { Hint, MoreDetails, ScreenIntro, Term } from "../components/help";
import { isActive, JobCard } from "../components/JobCard";
import { MemoryModelCard } from "../components/MemoryModelCard";
import { SettingsCard } from "../components/SettingsCard";
import { fmtTokens, fmtUsd, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import "../styles/settings.css";

/** A failing check in plain words: what it means for you, and how to fix it. */
function plainProblem(c: HealthCheck): { what: string; fix: string } {
  const name = c.name.toLowerCase();
  if (/claude|login|sdk/.test(name))
    return { what: "Crucible cannot reach Claude, so no new material can be prepared. Studying what is already prepared still works.", fix: "On the machine Crucible runs on, run claude in a terminal and sign in, then reload this page." };
  if (name === "auth")
    return { what: "Crucible is set to use an API key, but none was found, so no new material can be prepared.", fix: "Set ANTHROPIC_API_KEY where Crucible is started, or set auth mode to subscription in config.toml, then restart Crucible." };
  if (name === "node")
    return { what: "Node is missing, so simulations cannot be checked and no new simulation questions can be prepared.", fix: "Run pixi install in the Crucible folder (it brings Node), then restart Crucible." };
  if (/sandbox/.test(name))
    return { what: "Code written by the model is not fully isolated: it runs with resource limits only.", fix: "Install bubblewrap on the machine Crucible runs on (for example sudo apt install bubblewrap), then restart Crucible." };
  if (name === "pdf") return { what: "PDF books cannot be read.", fix: "Run pixi install in the Crucible folder to restore PyMuPDF, then restart Crucible." };
  if (/memory/.test(name)) return { what: "The memory model could not be loaded, so reviews may not be scheduled correctly.", fix: "Run pixi install in the Crucible folder, then crucible doctor for the details." };
  return { what: `The ${c.name} check fails: ${c.detail}`, fix: "Run crucible doctor on the machine Crucible runs on for the details." };
}

function HealthProblems({ checks }: { checks: HealthCheck[] }) {
  return (
    <div className="note note-bad health-problems" role="alert" data-testid="health-problem">
      <div>
        {checks.map((c) => {
          const p = plainProblem(c);
          return (
            <div key={c.name} className="health-problem" data-check={c.name}>
              <div>
                <b>{p.what}</b>
              </div>
              <div>To fix it: {p.fix}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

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
  const failing = h ? h.checks.filter((c) => !c.ok) : [];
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
      <SettingsHead />
      <ScreenIntro id="settings" title="Your settings">
        <p>
          Choose when <Term k="quick_questions" /> and the <Term k="bedtime_five" /> are offered, whether this device gets a notification, and your time zone.
        </p>
        <p>Health checks and model usage are folded away at the bottom. If something is wrong with the system, it is shown at the top of this page.</p>
      </ScreenIntro>

      {health.error ? <ErrorNote error={health.error} onRetry={health.reload} /> : failing.length > 0 && <HealthProblems checks={failing} />}

      <section className="section" id="settings">
        <ThemePick />
        <SettingsCard />
      </section>

      <section className="section" data-testid="guide-again">
        <div className="card">
          <div className="row row-between guide-row">
            <div>
              <h2 style={{ margin: 0 }}>Setup guide</h2>
              <p className="muted small" style={{ margin: "2px 0 0" }}>
                The first-visit steps: checks, a book, a little about you, and a plan.
              </p>
            </div>
            <div className="row guide-actions">
              <Link className="btn btn-ghost" to="/help">
                How Crucible works
              </Link>
              <button className="btn" disabled={guideBusy} onClick={() => void runGuide()}>
                Run the setup guide again
              </button>
            </div>
          </div>
          {guideError !== null && <ErrorNote error={guideError} />}
        </div>
      </section>

      <section className="section">
        <MemoryModelCard />
      </section>

      <section className="section">
        <MoreDetails label={h ? `System ·${h.ok && failing.length === 0 ? "all checks pass" : plural(failing.length, "problem")}` : "System"} testid="system-details">
          {health.loading && !h ? (
            <Spinner />
          ) : !h ? (
            <p className="muted small">The health checks could not be loaded.</p>
          ) : (
            <div className="card" data-testid="health-card">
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
                    {h.auth_mode === "subscription" ? "Usage draws on your plan's limits. Any ANTHROPIC_API_KEY in the environment is ignored in this mode." : "Usage is billed per token to your Console account."}
                  </span>
                </dd>
                <dt>Data directory</dt>
                <dd className="mono">{h.data_dir}</dd>
                {auth.data && (
                  <>
                    <dt>
                      Access token
                      <Hint text="A password for this Crucible server, set as server.token in config.toml. With one set, a browser has to enter it once before it can use Crucible." />
                    </dt>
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
        </MoreDetails>

        <MoreDetails label="Model usage" testid="usage-details">
          {usage.loading && !u ? (
            <Spinner />
          ) : usage.error || !u ? (
            <ErrorNote error={usage.error} onRetry={usage.reload} />
          ) : (
            <>
              <p className="muted small" style={{ marginTop: 0 }}>
                How much model time Crucible has used
                <Hint k="usage" />
              </p>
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
                  <h3>By background job</h3>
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
          <h3 className="settings-jobs-title">
            <Term k="job">Background jobs</Term>
          </h3>
          {jobs.loading && !jobs.data ? (
            <Spinner />
          ) : jobs.error ? (
            <ErrorNote error={jobs.error} onRetry={jobs.reload} />
          ) : (jobs.data ?? []).length === 0 ? (
            <div className="empty">No background jobs have run yet.</div>
          ) : (
            (jobs.data ?? []).map((j) => <JobCard key={j.id} job={j} bookTitle={titleOf(j.book_id)} onChanged={jobs.reload} />)
          )}
        </MoreDetails>
      </section>
    </>
  );
}
