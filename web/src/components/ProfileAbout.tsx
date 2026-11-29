// What the learner types about themselves (interests, projects, background): the Profile page's
// first card, and the guide's "About you" step.
import { useState } from "react";
import { api, Profile } from "../api";
import { errText } from "../lib/format";
import "../styles/profile.css";

// ---------- a small editable list ----------

export function ListEditor({ items, onChange, placeholder, label }: { items: string[]; onChange: (next: string[]) => void; placeholder: string; label: string }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const v = draft.trim();
    if (!v) return;
    if (!items.some((x) => x.toLowerCase() === v.toLowerCase())) onChange([...items, v]);
    setDraft("");
  };
  return (
    <div className="list-editor" data-list={label}>
      {items.length > 0 && (
        <ul className="chips">
          {items.map((it, i) => (
            <li key={`${it}-${i}`}>
              <span>{it}</span>
              <button type="button" aria-label={`Remove ${it}`} onClick={() => onChange(items.filter((_x, k) => k !== i))}>
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="list-add">
        <input
          className="input"
          value={draft}
          placeholder={placeholder}
          aria-label={label}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="btn" disabled={!draft.trim()} onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

// ---------- typed by the learner ----------

/**
 * `saveLabel` and `alwaysSave` are for the guide: there the button moves on as well, so it is
 * enabled even when nothing changed (and then saves nothing).
 */
export function AboutCard({ profile, onSaved, title = "About you", saveLabel = "Save", alwaysSave = false }: { profile: Profile; onSaved: (p: Profile) => void; title?: string | null; saveLabel?: string; alwaysSave?: boolean }) {
  const [interests, setInterests] = useState(profile.interests);
  const [projects, setProjects] = useState(profile.projects);
  const [background, setBackground] = useState(profile.background_md);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const dirty = interests.join("\n") !== profile.interests.join("\n") || projects.join("\n") !== profile.projects.join("\n") || background !== profile.background_md;

  const save = async () => {
    if (!dirty) {
      onSaved(profile);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await api.saveProfile({ interests, projects, background_md: background });
      // Show what the server kept (it trims and drops empty entries).
      setInterests(next.interests);
      setProjects(next.projects);
      setBackground(next.background_md);
      onSaved(next);
      setSaved(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" data-testid="about-card">
      {title && <h2>{title}</h2>}
      <div className="field">
        <span>Interests</span>
        <ListEditor
          items={interests}
          onChange={(v) => {
            setInterests(v);
            setSaved(false);
          }}
          placeholder="e.g. Android development"
          label="Interests"
        />
      </div>
      <div className="field">
        <span>Projects</span>
        <ListEditor
          items={projects}
          onChange={(v) => {
            setProjects(v);
            setSaved(false);
          }}
          placeholder="e.g. a transit app, a course you are taking"
          label="Projects"
        />
      </div>
      <label className="field">
        <span>Background</span>
        <textarea
          className="input"
          rows={4}
          value={background}
          placeholder="What you have studied, what you do, what you are comfortable with."
          onChange={(e) => {
            setBackground(e.target.value);
            setSaved(false);
          }}
        />
      </label>
      {error && <div className="field-error">{error}</div>}
      <div className="actions">
        <button className="btn btn-primary" disabled={busy || (!dirty && !alwaysSave)} onClick={() => void save()}>
          {saveLabel}
        </button>
        {saved && !dirty && <span className="muted small">Saved.</span>}
      </div>
    </div>
  );
}
