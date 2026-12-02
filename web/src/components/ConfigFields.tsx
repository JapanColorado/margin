// A card of configuration values (config.toml) on a Settings tab: each value with its plain
// name, what it does, and a way back to the built-in default. A value set by an environment
// variable where Crucible was started wins over the file; it is shown, but cannot be changed here.
import { ReactNode, useState } from "react";
import { api, ConfigField, ConfigValue, ConfigView } from "../api";
import { errText } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { ErrorNote, Spinner } from "./controls";

export interface FieldSpec {
  key: string; // "section.name"
  label: ReactNode;
  hint?: ReactNode;
  /** How the number is shown: a fraction as a percentage, an amount in dollars, or a unit after it. */
  as?: "pct" | "usd";
  unit?: string;
  /** Names for an enum's choices, in the order to offer them. */
  options?: [string, string][];
  /** For a list of three fractions: the name of each. */
  parts?: string[];
}

/** The configuration, loaded once per tab. */
export function useConfig() {
  return useAsync(() => api.config(), []);
}

type Ui = string | boolean | string[];

const pct = (x: number) => String(Math.round(x * 1000) / 10);

function toUi(f: ConfigField, s: FieldSpec, v: ConfigValue): Ui {
  if (f.kind === "bool" || f.kind === "enum") return v as boolean | string;
  if (f.kind === "floats") return (v as number[]).map((x) => (s.as === "pct" ? pct(x) : String(x)));
  if (f.kind === "ints") return (v as number[]).join(", ");
  return s.as === "pct" ? pct(v as number) : String(v);
}

/** The value to send, or a sentence saying what is wrong with what was typed. */
function fromUi(f: ConfigField, s: FieldSpec, ui: Ui): ConfigValue | { error: string } {
  const num = (t: string): number | null => (t.trim() !== "" && isFinite(Number(t)) ? Number(t) : null);
  if (f.kind === "bool" || f.kind === "enum") return ui as boolean | string;
  if (f.kind === "floats") {
    const xs = (ui as string[]).map(num);
    if (xs.some((x) => x === null)) return { error: "Each of them needs a number." };
    return (xs as number[]).map((x) => (s.as === "pct" ? Math.round(x * 10) / 1000 : x));
  }
  if (f.kind === "ints") {
    const xs = String(ui)
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(num);
    if (!xs.length || xs.some((x) => x === null || !Number.isInteger(x))) return { error: "Whole numbers, separated by commas." };
    return xs as number[];
  }
  const x = num(String(ui));
  if (x === null) return { error: "This needs a number." };
  if (f.kind === "int" && !Number.isInteger(x)) return { error: "This needs a whole number." };
  return s.as === "pct" ? Math.round(x * 10) / 1000 : x;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A value as it reads in a sentence: "90%", "$40.00", "7, 28 days", "Rich". */
export function showValue(f: ConfigField, s: FieldSpec, v: ConfigValue): string {
  if (f.kind === "bool") return v ? "on" : "off";
  if (f.kind === "enum") return s.options?.find(([k]) => k === v)?.[1] ?? String(v);
  if (f.kind === "floats") return (v as number[]).map((x) => (s.as === "pct" ? `${pct(x)}%` : String(x))).join(" · ");
  if (f.kind === "ints") return `${(v as number[]).join(", ")}${s.unit ? ` ${s.unit}` : ""}`;
  if (s.as === "pct") return `${pct(v as number)}%`;
  if (s.as === "usd") return `$${(v as number).toFixed(2)}`;
  return `${v}${s.unit ? ` ${s.unit}` : ""}`;
}

export function ConfigCard({
  title,
  intro,
  config,
  specs,
  onSaved,
  testid,
}: {
  title: ReactNode;
  intro?: ReactNode;
  config: ConfigView;
  specs: FieldSpec[];
  onSaved: (c: ConfigView) => void;
  testid?: string;
}) {
  // What has been typed but not saved; "default" stands for "remove the line from config.toml".
  const [draft, setDraft] = useState<Record<string, Ui | "default">>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const shown = specs.filter((s) => config.fields[s.key]);

  const uiOf = (s: FieldSpec): Ui => {
    const f = config.fields[s.key];
    const d = draft[s.key];
    return d === undefined ? toUi(f, s, f.value) : d === "default" ? toUi(f, s, f.default) : d;
  };
  const changes: Record<string, ConfigValue | null> = {};
  const problems: Record<string, string> = {};
  for (const s of shown) {
    const f = config.fields[s.key];
    const d = draft[s.key];
    if (d === undefined) continue;
    if (d === "default") {
      if (!same(f.value, f.default)) changes[s.key] = null;
      continue;
    }
    const v = fromUi(f, s, d);
    if (typeof v === "object" && !Array.isArray(v)) problems[s.key] = v.error;
    else if (!same(v, f.value)) changes[s.key] = v;
  }
  const dirty = Object.keys(changes).length > 0;
  const set = (key: string, v: Ui | "default") => {
    setDraft((d) => ({ ...d, [key]: v }));
    setSaved(false);
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const c = await api.saveConfig({ values: changes });
      setDraft({});
      setSaved(true);
      onSaved(c);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card config-card" data-testid={testid}>
      <h2>{title}</h2>
      {intro && <div className="muted small config-intro">{intro}</div>}
      <div className="config-fields">
        {shown.map((s) => {
          const f = config.fields[s.key];
          const ui = uiOf(s);
          const current = draft[s.key] === "default" ? f.default : f.value;
          const atDefault = draft[s.key] === "default" || (draft[s.key] === undefined ? same(f.value, f.default) : same(fromUi(f, s, ui), f.default));
          return (
            <div className="field config-field" key={s.key} data-key={s.key}>
              <span>{s.label}</span>
              <FieldInput f={f} s={s} ui={ui} onChange={(v) => set(s.key, v)} disabled={!!f.locked || busy} />
              {problems[s.key] && <div className="field-error">{problems[s.key]}</div>}
              {s.hint && <div className="field-hint">{s.hint}</div>}
              {f.locked ? (
                <div className="field-hint config-locked" data-testid="config-locked">
                  Set by <span className="mono">{f.locked}</span> where Crucible was started, which wins over the configuration file. Unset it there to change this here.
                </div>
              ) : (
                !atDefault && (
                  <button type="button" className="btn btn-ghost btn-small config-default" onClick={() => set(s.key, "default")} disabled={busy}>
                    Back to the default ({showValue(f, s, f.default)})
                  </button>
                )
              )}
              {draft[s.key] === "default" && !same(current, f.value) && <div className="field-hint">The default applies once saved.</div>}
            </div>
          );
        })}
      </div>
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn btn-primary" disabled={busy || !dirty || Object.keys(problems).length > 0} onClick={() => void save()}>
          Save
        </button>
        {dirty && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setDraft({})}>
            Undo changes
          </button>
        )}
        {saved && !dirty && <span className="muted small">Saved. It applies from now on.</span>}
      </div>
    </div>
  );
}

function FieldInput({ f, s, ui, onChange, disabled }: { f: ConfigField; s: FieldSpec; ui: Ui; onChange: (v: Ui) => void; disabled: boolean }) {
  const name = typeof s.label === "string" ? s.label : s.key;
  if (f.kind === "bool")
    return (
      <label className={`check-row switch-row${disabled ? " is-disabled" : ""}`}>
        <input type="checkbox" role="switch" className="switch" checked={ui as boolean} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={name} />
        <span>{ui ? "On" : "Off"}</span>
      </label>
    );
  if (f.kind === "enum")
    return (
      <select className="input" value={ui as string} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={name}>
        {(s.options ?? (f.choices ?? []).map((c) => [c, c] as [string, string])).map(([k, label]) => (
          <option key={k} value={k}>
            {label}
          </option>
        ))}
      </select>
    );
  if (f.kind === "floats") {
    const parts = ui as string[];
    return (
      <div className="config-parts">
        {parts.map((p, i) => (
          <label key={i} className="config-part">
            <span className="muted small">{s.parts?.[i] ?? `#${i + 1}`}</span>
            <NumberBox value={p} disabled={disabled} label={`${name}: ${s.parts?.[i] ?? i + 1}`} onChange={(v) => onChange(parts.map((x, k) => (k === i ? v : x)))} suffix={s.as === "pct" ? "%" : undefined} />
          </label>
        ))}
      </div>
    );
  }
  if (f.kind === "ints")
    return (
      <span className="config-num">
        <input className="input" value={ui as string} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={name} inputMode="numeric" spellCheck={false} />
        {s.unit && <span className="muted">{s.unit}</span>}
      </span>
    );
  return (
    <NumberBox
      value={ui as string}
      disabled={disabled}
      label={name}
      onChange={onChange}
      prefix={s.as === "usd" ? "$" : undefined}
      suffix={s.as === "pct" ? "%" : s.unit}
      step={f.kind === "int" ? 1 : s.as === "pct" ? 1 : s.as === "usd" ? 0.5 : 0.05}
      min={f.min === null ? undefined : s.as === "pct" ? f.min * 100 : f.min}
      max={f.max === null ? undefined : s.as === "pct" ? f.max * 100 : f.max}
    />
  );
}

function NumberBox({ value, onChange, disabled, label, prefix, suffix, step, min, max }: { value: string; onChange: (v: string) => void; disabled: boolean; label: string; prefix?: string; suffix?: string; step?: number; min?: number; max?: number }) {
  return (
    <span className="config-num">
      {prefix && <span className="muted">{prefix}</span>}
      <input className="input" type="number" inputMode="decimal" value={value} step={step} min={min} max={max} disabled={disabled} aria-label={label} onChange={(e) => onChange(e.target.value)} />
      {suffix && <span className="muted">{suffix}</span>}
    </span>
  );
}

/** The configuration's loading and error states, for a tab that needs it. */
export function ConfigGate({ state, children }: { state: ReturnType<typeof useConfig>; children: (c: ConfigView) => ReactNode }) {
  if (state.loading && !state.data) return <Spinner />;
  if (state.error || !state.data) return <ErrorNote error={state.error ?? "The configuration could not be loaded."} onRetry={state.reload} />;
  return <>{children(state.data)}</>;
}
