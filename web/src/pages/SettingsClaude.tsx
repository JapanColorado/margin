// Settings, the Claude tab (/settings/claude): whether Margin's builds draw on your Claude plan or
// on an API key (one switch), the API key (which chats always use), what chats may spend a month,
// what preparing may spend and how it runs in the background, which model does which job, and what
// has been used so far. Every change is written to config.toml and applies at once, without a
// restart.
import { useEffect, useRef, useState } from "react";
import { api, ChatUsage, ConfigView, RoleConfig } from "../api";
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { ErrorNote, Spinner, Stat } from "../components/controls";
import { SettingsPage } from "../components/SettingsHead";
import { errText, fmtTokens, fmtUsd } from "../lib/format";
import { useAsync } from "../lib/hooks";

const SPENDING: FieldSpec[] = [
  { key: "limits.max_job_usd", label: "Most one job may spend", as: "usd", hint: "Past this the job stops; raise it and resume to go on." },
  { key: "prepare.auto", label: "Prepare ahead automatically", hint: "Off: use Prepare now on a book's page." },
  { key: "prepare.ahead_units", label: "Prepare ahead of your reading", unit: "sections" },
  { key: "prepare.max_usd_per_day", label: "Most background preparing may spend a day", as: "usd" },
  { key: "prepare.lookahead_days", label: "Write review problems for concepts due within", unit: "days" },
  { key: "prepare.formula_cards", label: "Write formula cards for concepts you read", hint: "In the deck Formulas, one per key formula." },
  { key: "limits.concurrency", label: "Model calls at once", hint: "More is faster, and reaches your plan's limits sooner." },
];

/** What each role does, in plain words. */
const ROLES: Record<string, [string, string]> = {
  structure: ["Finding chapters", "In a PDF without bookmarks."],
  transcribe: ["Reading pages", "Pages with formulas or tables, into text."],
  cartographer: ["Mapping concepts", "A chapter's concepts and their links."],
  smith: ["Writing material", "Questions, problems, the apprentice's solutions, missions."],
  solver: ["Checking answers", "Solves each problem blind. Must differ from Writing material."],
  grader: ["Marking written answers", "Against the book."],
  examiner: ["Judging arguments", "Whether your argument to the apprentice holds."],
  apprentice: ["The apprentice", "The learner whose mistakes you find."],
  varier: ["New versions of cards", "New numbers or choices for a card."],
  maker: ["Making and improving decks", "Make a deck and Improve with Claude."],
  chat: ["Chats", "Always on the API key."],
  titler: ["Naming chats", "Always on the API key."],
  narrator: ["Reading tables aloud", "Tables and dense formulas, into words."],
};

export function SettingsClaudePage() {
  const config = useConfig();
  return (
    <SettingsPage>
      <ConfigGate state={config}>
        {(c) => (
          <>
            <AccessCard config={c} onSaved={config.setData} />
            <ChatsCard config={c} onSaved={config.setData} />
            <ConfigCard
              title="Spending and preparing"
              intro="Amounts are at API list prices; on a Claude plan they only cap use."
              config={c}
              specs={SPENDING}
              onSaved={config.setData}
              testid="config-spending"
            />
            <ModelsCard config={c} onSaved={config.setData} />
          </>
        )}
      </ConfigGate>
      <UsageSection />
    </SettingsPage>
  );
}

/** The one switch between the Claude plan and an API key, and the key itself. */
function AccessCard({ config, onSaved }: { config: ConfigView; onSaved: (c: ConfigView) => void }) {
  const mode = config.fields["auth.mode"];
  const api_ = mode.value === "api_key";
  const key = config.api_key;
  const [typed, setTyped] = useState("");
  const [wantSwitch, setWantSwitch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (wantSwitch) input.current?.focus();
  }, [wantSwitch]);

  const save = async (body: Parameters<typeof api.saveConfig>[0], done: string) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      onSaved(await api.saveConfig(body));
      setTyped("");
      setWantSwitch(false);
      setNote(done);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (toApi: boolean) => {
    if (!toApi) return void save({ values: { "auth.mode": "subscription" } }, "Switched to your Claude plan.");
    if (key.source || typed.trim()) return void save({ values: { "auth.mode": "api_key" }, ...(typed.trim() ? { api_key: typed.trim() } : {}) }, "Switched to the API key.");
    setWantSwitch(true);
    setError(null);
  };

  return (
    <div className="card" data-testid="claude-access" data-mode={mode.value}>
      <div className="card-head">
        <h2>Claude access</h2>
      </div>
      <div className="access-switch" role="group" aria-label="Claude access">
        <span className={api_ ? "muted" : "access-on"}>Claude plan</span>
        <label className="switch-label">
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={api_ || wantSwitch}
            disabled={busy || !!mode.locked}
            onChange={(e) => (wantSwitch && !e.target.checked ? setWantSwitch(false) : toggle(e.target.checked))}
            aria-label="Use an API key instead of the Claude plan"
            data-testid="auth-switch"
          />
        </label>
        <span className={api_ ? "access-on" : "muted"}>API key</span>
      </div>
      <p className="muted small" data-testid="auth-explain">
        {api_ ? "Preparing and marking are billed per token to the key's organization." : "Preparing and marking draw on the Claude plan you are signed in to on the server, within its usage limits."}
      </p>
      {mode.locked && (
        <div className="field-hint config-locked" data-testid="config-locked">
          Set by <span className="mono">{mode.locked}</span> where Margin was started; change it there.
        </div>
      )}

      <div className="field api-key" data-testid="api-key">
        <span>API key</span>
        <div className="muted small" data-testid="api-key-state">
          {key.source === "env" ? (
            <>
              From <span className="mono">ANTHROPIC_API_KEY</span>, ending <span className="mono">{key.hint}</span>.
            </>
          ) : key.source === "stored" ? (
            <>
              Saved, ending <span className="mono">{key.hint}</span>.
            </>
          ) : (
            "None yet."
          )}
        </div>
        <p className="muted small" data-testid="api-key-uses">
          Chats always use this key.{!key.source && " Create it in the Claude Console, in the organization linked to your Claude plan, so chats draw on the plan's monthly API credits."}
        </p>
        {key.source !== "env" && (
          <div className="row api-key-row">
            <input
              ref={input}
              className="input mono"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={key.source === "stored" ? "Paste a new key to replace it" : "sk-ant-…"}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-label="API key"
              data-testid="api-key-input"
            />
            <button
              className="btn btn-primary"
              disabled={busy || !typed.trim()}
              onClick={() => void (wantSwitch ? save({ values: { "auth.mode": "api_key" }, api_key: typed.trim() }, "Key saved. Switched to the API key.") : save({ api_key: typed.trim() }, "Key saved."))}
              data-testid="api-key-save"
            >
              {wantSwitch ? "Save and switch" : "Save key"}
            </button>
            {key.source === "stored" && (
              <button className="btn btn-ghost btn-danger" disabled={busy || api_} title={api_ ? "Switch to the Claude plan first" : undefined} onClick={() => void save({ api_key: "" }, "Key forgotten.")}>
                Forget key
              </button>
            )}
          </div>
        )}
        {wantSwitch && (
          <div className="note note-warn" data-testid="api-key-needed" style={{ marginTop: 8 }}>
            <span>Paste a key, then save it to switch.</span>
          </div>
        )}
      </div>
      {busy && <Spinner label="Saving…" />}
      {note && !busy && (
        <div className="note note-ok" data-testid="access-note">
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

/** What chats may spend in a calendar month, and what they have spent in this one. */
function ChatsCard({ config, onSaved }: { config: ConfigView; onSaved: (c: ConfigView) => void }) {
  const [usage, setUsage] = useState<ChatUsage | null>(null);
  const limit = config.fields["chat.monthly_usd"]?.value;
  useEffect(() => {
    api.chatUsage().then(setUsage, () => undefined);
  }, [limit, config.api_key.source]);
  if (!config.fields["chat.monthly_usd"]) return null;
  const day = usage ? new Date(usage.resets_at).toLocaleDateString(undefined, { day: "numeric", month: "long" }) : "";
  return (
    <ConfigCard
      title="Chats"
      intro={
        usage?.has_key ? (
          <span data-testid="chats-month">
            Spent this month: {fmtUsd(usage.spent_usd)}
            {usage.over ? `, the limit. New messages wait until ${day}.` : `. Resets ${day}.`}
          </span>
        ) : undefined
      }
      config={config}
      specs={[{ key: "chat.monthly_usd", label: "Most chats may spend a month", as: "usd" }]}
      onSaved={onSaved}
      testid="config-chats"
    />
  );
}

/** Which model does which job, and how hard it thinks. */
function ModelsCard({ config, onSaved }: { config: ConfigView; onSaved: (c: ConfigView) => void }) {
  const [draft, setDraft] = useState<Record<string, string | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const val = (r: RoleConfig, what: "model" | "effort") => {
    const d = draft[`${what === "model" ? "models" : "effort"}.${r.role}`];
    return d === undefined ? r[what] : d === null ? (what === "model" ? r.default_model : r.default_effort) : d;
  };
  const changes: Record<string, string | null> = {};
  for (const r of config.roles) {
    for (const what of ["model", "effort"] as const) {
      const k = `${what === "model" ? "models" : "effort"}.${r.role}`;
      if (draft[k] === undefined) continue;
      const def = what === "model" ? r.default_model : r.default_effort;
      const next = val(r, what);
      if (next !== r[what]) changes[k] = next === def ? null : next;
    }
  }
  const dirty = Object.keys(changes).length > 0;
  const smith = config.roles.find((r) => r.role === "smith");
  const solver = config.roles.find((r) => r.role === "solver");
  const clash = smith && solver && val(smith, "model") === val(solver, "model");
  const anyChanged = config.roles.some((r) => val(r, "model") !== r.default_model || val(r, "effort") !== r.default_effort);
  const set = (k: string, v: string | null) => {
    setDraft((d) => ({ ...d, [k]: v }));
    setSaved(false);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.saveConfig({ values: changes }));
      setDraft({});
      setSaved(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const resetAll = () => {
    const next: Record<string, string | null> = {};
    for (const r of config.roles) {
      next[`models.${r.role}`] = null;
      next[`effort.${r.role}`] = null;
    }
    setDraft(next);
    setSaved(false);
  };
  const short = (model: string) => model.replace(/^claude-/, "");
  const models = (current: string) => (config.models.includes(current) ? config.models : [...config.models, current]);

  return (
    <div className="card" data-testid="config-models">
      <h2>Models</h2>
      <p className="muted small config-intro">Higher effort is slower and uses more.</p>
      <ul className="role-list">
        {config.roles.map((r) => {
          const [name, what] = ROLES[r.role] ?? [r.role, ""];
          const m = val(r, "model");
          const e = val(r, "effort");
          return (
            <li key={r.role} className="role-row" data-role={r.role}>
              <div className="role-name">
                <b>{name}</b>
                <span className="muted small">{what}</span>
              </div>
              <div className="role-picks">
                <select className="input" value={m} disabled={busy || !!r.model_locked} onChange={(ev) => set(`models.${r.role}`, ev.target.value)} aria-label={`${name}: model`}>
                  {models(m).map((x) => (
                    <option key={x} value={x}>
                      {short(x)}
                    </option>
                  ))}
                </select>
                <select className="input" value={e} disabled={busy || !!r.effort_locked} onChange={(ev) => set(`effort.${r.role}`, ev.target.value)} aria-label={`${name}: effort`}>
                  {config.efforts.map((x) => (
                    <option key={x} value={x}>
                      {x} effort
                    </option>
                  ))}
                </select>
              </div>
              {r.model_locked || r.effort_locked ? (
                <div className="field-hint config-locked">
                  Set by <span className="mono">{[r.model_locked, r.effort_locked].filter(Boolean).join(" and ")}</span> where Margin was started.
                </div>
              ) : (
                (m !== r.default_model || e !== r.default_effort) && (
                  <div className="role-default">
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      disabled={busy}
                      onClick={() => {
                        set(`models.${r.role}`, null);
                        set(`effort.${r.role}`, null);
                      }}
                    >
                      Back to the default ({short(r.default_model)}, {r.default_effort} effort)
                    </button>
                  </div>
                )
              )}
            </li>
          );
        })}
      </ul>
      {clash && (
        <div className="note note-warn" role="alert" data-testid="solver-clash">
          <span>Checking answers must use a different model from Writing material.</span>
        </div>
      )}
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn btn-primary" disabled={busy || !dirty || !!clash} onClick={() => void save()}>
          Save
        </button>
        {dirty && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setDraft({})}>
            Undo
          </button>
        )}
        {anyChanged && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={resetAll}>
            Reset all
          </button>
        )}
        {saved && !dirty && <span className="muted small">Saved.</span>}
      </div>
    </div>
  );
}

function UsageSection() {
  const usage = useAsync(() => api.usage(), []);
  const u = usage.data;
  return (
    <section className="section" data-testid="usage-details">
      <h2 className="settings-title">Usage so far</h2>
      {usage.loading && !u ? (
        <Spinner />
      ) : usage.error || !u ? (
        <ErrorNote error={usage.error} onRetry={usage.reload} />
      ) : (
        <>
          <div className="stats">
            <Stat label="at API list prices" value={fmtUsd(u.total_cost_usd)} />
            <Stat label="model calls" value={u.calls.toLocaleString()} />
          </div>
          {u.by_role.length > 0 && (
            <div className="card">
              <div className="table-scroll">
                <table className="stack">
                  <thead>
                    <tr>
                      <th>Job</th>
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
                        <td className="stack-head">{ROLES[r.role]?.[0] ?? r.role}</td>
                        <td className="mono small" data-label="Model">
                          {r.model.replace(/^claude-/, "")}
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
            </div>
          )}
        </>
      )}
    </section>
  );
}
