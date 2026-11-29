// The learner's profile: what they typed about themselves, what was derived from a chat
// export (each claim with its evidence, each deletable), and the import flow itself, which is
// staged so that nothing leaves the machine before the learner has seen it and said so.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, Profile, ProfileClaim, ProfileImport } from "../api";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { isActive, JobCard } from "../components/JobCard";
import { errText, fmtDate, fmtPct, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { setSettings, useSettings } from "../lib/settings";
import "../styles/learn.css";
import "../styles/profile.css";

export function ProfilePage() {
  const profile = useAsync(() => api.profile(), []);
  const p = profile.data;
  return (
    <div className="page-narrow profile" style={{ margin: "0 auto" }}>
      <div className="page-head">
        <div>
          <h1>Profile</h1>
          <p className="muted">What Crucible knows about you. It is used to set transfer missions in your own world, and as a weak starting guess about what you already know.</p>
        </div>
      </div>
      {profile.loading && !p ? (
        <Spinner />
      ) : profile.error || !p ? (
        <ErrorNote error={profile.error ?? "Not found"} onRetry={profile.reload} />
      ) : (
        <>
          <AboutCard profile={p} onSaved={profile.setData} />
          <ImportCard profile={p} onChanged={profile.reload} />
          <ClaimsCard profile={p} onChanged={profile.setData} />
          <PriorsCard profile={p} />
        </>
      )}
    </div>
  );
}

// ---------- a small editable list ----------

function ListEditor({ items, onChange, placeholder, label }: { items: string[]; onChange: (next: string[]) => void; placeholder: string; label: string }) {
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

function AboutCard({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const [interests, setInterests] = useState(profile.interests);
  const [projects, setProjects] = useState(profile.projects);
  const [background, setBackground] = useState(profile.background_md);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const dirty = interests.join("\n") !== profile.interests.join("\n") || projects.join("\n") !== profile.projects.join("\n") || background !== profile.background_md;

  const save = async () => {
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
      <h2>About you</h2>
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
        <button className="btn btn-primary" disabled={busy || !dirty} onClick={() => void save()}>
          Save
        </button>
        {saved && !dirty && <span className="muted small">Saved.</span>}
      </div>
    </div>
  );
}

// ---------- chat-export import: choose, review, then send or discard ----------

const REDACTION_LABEL: Record<string, string> = {
  name: "names",
  email: "email addresses",
  url: "URLs (the host is kept)",
  phone: "phone numbers",
  secret: "secrets and API keys",
  private_key: "private keys",
  ip: "IP addresses",
  card: "card-like numbers",
  iban: "IBANs",
  home_dir: "home-directory user names",
  handle: "@handles",
  long_token: "long tokens",
};

function ImportCard({ profile, onChanged }: { profile: Profile; onChanged: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The names list changed after the pending preview was made: it no longer shows what a
  // fresh upload would produce.
  const [stale, setStale] = useState(false);
  const jobs = useAsync(() => api.jobs(), []);

  const pending = profile.imports.find((i) => i.status === "redacted") ?? null;
  const extracting = profile.imports.find((i) => i.status === "extracting") ?? null;
  const finished = profile.imports.filter((i) => i.status === "done");
  // The import names its extraction job; an older server does not, so fall back to the kind.
  const named = extracting?.job_id != null ? ((jobs.data ?? []).find((j) => j.id === extracting.job_id) ?? null) : null;
  const job = named && isActive(named) ? named : ((jobs.data ?? []).find((j) => j.kind === "profile" && isActive(j)) ?? null);
  const failed = !job && extracting ? (named && named.status === "error" ? named : ((jobs.data ?? []).find((j) => j.kind === "profile" && j.status === "error") ?? null)) : null;

  useInterval(
    () => {
      jobs.reload();
      onChanged();
    },
    2000,
    !!extracting,
  );
  // When the import being read turns up as done, say what it gave.
  const wasExtracting = useRef<number | null>(null);
  useEffect(() => {
    if (extracting) {
      wasExtracting.current = extracting.id;
      return;
    }
    const done = finished.find((i) => i.id === wasExtracting.current);
    if (done) {
      const x = done.stats.extracted;
      setNotice(x ? `Claude has read the selection: ${plural(x.interest + x.competence + x.confusion, "claim")} and ${plural(x.priors, "starting belief")} were added below. The selection has been deleted.` : "Claude has read the selection. It has been deleted.");
      wasExtracting.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extracting?.id, finished.length]);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!/\.(zip|json|txt|md)$/i.test(file.name)) {
      setError("Choose a .zip or .json chat export, or a .txt / .md file of notes.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      // A new upload replaces a preview that was not acted on.
      if (pending) await api.deleteImport(pending.id);
      await api.importProfile(file);
      setStale(false);
      onChanged();
    } catch (e) {
      setError(errText(e));
      onChanged();
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      jobs.reload();
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const stage = extracting ? 3 : pending ? 2 : 1;
  const filePicker = (
    <>
      <input ref={input} type="file" accept=".zip,.json,.txt,.md,application/zip,application/json,text/plain,text/markdown" hidden onChange={(e) => void upload(e.target.files?.[0])} data-testid="import-file" />
      <button className={`btn${pending ? "" : " btn-primary"}`} disabled={busy} onClick={() => input.current?.click()}>
        {busy && !pending ? "Reading the file…" : pending ? "Upload again" : "Choose a file"}
      </button>
    </>
  );

  return (
    <div className="card" data-testid="import-card" data-stage={stage}>
      <h2>Import from a chat export</h2>
      <ol className="stages" aria-label="Steps">
        {["Choose a file", "See what would be sent", "Send it, or discard it"].map((label, i) => (
          <li key={label} className={i + 1 < stage ? "is-done" : i + 1 === stage ? "is-current" : ""} aria-current={i + 1 === stage ? "step" : undefined}>
            <span className="stage-n">{i + 1}</span> {label}
          </li>
        ))}
      </ol>

      {stage === 1 && (
        <>
          <p>
            A Claude or ChatGPT data export (<span className="mono">.zip</span> or <span className="mono">.json</span>), or your own notes (<span className="mono">.txt</span> / <span className="mono">.md</span>). Only your side of the conversations
            is read.
          </p>
          <p className="muted small">
            Step 1 happens entirely on the machine Crucible runs on: the file is parsed, the passages relevant to your books are selected, and names, addresses and secrets are stripped. Nothing is sent to Claude until you have seen the result
            and pressed the button in step 3.
          </p>
          <div className="actions">{filePicker}</div>
        </>
      )}

      {stage === 2 && pending && (
        <ImportReview
          imp={pending}
          stale={stale}
          busy={busy}
          filePicker={filePicker}
          onNamesSaved={() => setStale(true)}
          onSend={() => void act(() => api.extractImport(pending.id))}
          onDiscard={() => void act(() => api.deleteImport(pending.id), "Discarded. Nothing was sent.")}
        />
      )}

      {stage === 3 && extracting && (
        <div data-testid="import-extracting">
          <p>
            You approved sending the redacted selection from <b>{extracting.filename}</b>. Claude is reading it now; the selection is deleted from this machine when that is done.
          </p>
          {job ? <JobCard job={job} onChanged={jobs.reload} /> : failed ? <JobCard job={failed} onChanged={jobs.reload} /> : <Spinner label="Waiting for the job to start…" />}
        </div>
      )}

      {notice && (
        <div className="note" style={{ marginTop: 12 }} data-testid="import-notice">
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}

      {finished.length > 0 && (
        <details className="past-imports" open={stage === 1 && finished.length <= 2}>
          <summary>Earlier imports</summary>
          <ul className="subtle-list">
            {finished.map((i) => (
              <li key={i.id} data-import-done={i.id}>
                <b>{i.filename}</b> <span className="muted">· {fmtDate(i.created_at)}</span>
                <div className="muted small">
                  {plural(i.stats.selected_conversations, "conversation")} sent of {i.stats.conversations}
                  {i.stats.extracted
                    ? ` · gave ${plural(i.stats.extracted.interest, "interest")}, ${plural(i.stats.extracted.competence, "competence")}, ${plural(i.stats.extracted.confusion, "confusion")} and ${plural(i.stats.extracted.priors, "starting belief")}` +
                      (i.stats.extracted.dropped ? `; ${i.stats.extracted.dropped} dropped for lack of evidence` : "")
                    : ""}
                  . The redacted selection has been deleted.
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function ImportReview({
  imp,
  stale,
  busy,
  filePicker,
  onNamesSaved,
  onSend,
  onDiscard,
}: {
  imp: ProfileImport;
  stale: boolean;
  busy: boolean;
  filePicker: ReactNode;
  onNamesSaved: () => void;
  onSend: () => void;
  onDiscard: () => void;
}) {
  const s = imp.stats;
  const preview = imp.preview ?? [];
  const shownChars = preview.reduce((n, p) => n + p.text.length, 0);
  // The preview may be a sample of the selection, not all of it. Say exactly which.
  const partial = preview.length < s.selected_conversations || shownChars < s.chars_selected;
  const tallies = Object.entries(s.redactions).sort((a, b) => b[1] - a[1]);
  const totalRedactions = tallies.reduce((n, [, v]) => n + v, 0);

  return (
    <div data-testid="import-review">
      <div className="note note-ok" data-testid="import-local-note">
        <span>
          <b>Processed on your own machine. Nothing has been sent to Claude yet.</b> The upload itself is already deleted; only the redacted selection below is kept, until you send or discard it.
        </span>
      </div>

      <dl className="kv import-stats">
        <dt>File</dt>
        <dd>{imp.filename}</dd>
        <dt>Found</dt>
        <dd>
          {plural(s.conversations, "conversation")}, {s.messages.toLocaleString()} of your messages
        </dd>
        <dt>Would be sent</dt>
        <dd data-testid="import-would-send">
          the text of {plural(s.selected_conversations, "conversation")} most relevant to your books ({s.chars_selected.toLocaleString()} characters, redacted)
          {s.other_titles > 0 ? `, and the redacted titles alone of ${s.other_titles.toLocaleString()} others` : ""}
        </dd>
        <dt>Would not be sent</dt>
        <dd>everything else in the file, and anything the other side of a conversation wrote</dd>
      </dl>

      <div className="block">
        <div className="block-label">Stripped out · {totalRedactions.toLocaleString()} replacements</div>
        {tallies.length === 0 ? (
          <p className="muted small">Nothing matched any redaction rule.</p>
        ) : (
          <ul className="tallies" data-testid="redaction-tallies">
            {tallies.map(([k, n]) => (
              <li key={k}>
                {REDACTION_LABEL[k] ?? k.replace(/_/g, " ")} <b>{n}</b>
              </li>
            ))}
          </ul>
        )}
        {s.names_redacted.length > 0 && (
          <p className="small" data-testid="names-redacted">
            <span className="muted">Names removed wherever they appear:</span> {s.names_redacted.join(", ")}
          </p>
        )}
      </div>

      <div className="note note-warn names-warning" data-testid="names-warning">
        <div>
          <p>
            <b>Names are only caught when something marks them as names.</b> The account holder's name from the export, names you list here, and names given away by context (“my name is…”, “Dr …”, a signature, “my friend …”) are replaced by
            <span className="mono"> [name]</span>. A name that appears with no such cue is <b>not</b> caught. Read what would be sent (the sample below shows only its opening; the full text is under it), and add any name you see.
          </p>
          <RedactNames onSaved={onNamesSaved} />
          {stale && (
            <p className="names-stale" data-testid="names-stale">
              The list changed after this preview was made. It still shows the old redaction: <b>upload the file again</b> to apply the new names before sending.
            </p>
          )}
          <div className="actions" style={{ marginTop: 8 }}>
            {filePicker}
          </div>
        </div>
      </div>

      <div className="block">
        <div className="block-label">A sample of what would be sent</div>
        <p className="muted small" data-testid="import-sample-note">
          {partial
            ? `This is a sample, not the whole: the opening of ${preview.length} of the ${s.selected_conversations} selected conversations (${shownChars.toLocaleString()} of ${s.chars_selected.toLocaleString()} characters).`
            : "This is a sample. For this file it happens to cover the whole selection."}
          {s.other_titles > 0 ? ` The ${s.other_titles.toLocaleString()} other titles are not in the sample.` : ""} Everything has been through the same redaction, and you can read all of it below before deciding.
        </p>
        {preview.length === 0 ? (
          <p className="muted">The server sent no excerpts for this import.</p>
        ) : (
          <div className="excerpts" data-testid="import-preview">
            {preview.map((p, i) => (
              <figure key={i} className="excerpt">
                <figcaption>{p.title}</figcaption>
                <pre>{p.text}</pre>
              </figure>
            ))}
          </div>
        )}
      </div>

      <FullSelection imp={imp} stale={stale} />

      <div className="actions import-actions">
        <button className="btn btn-primary btn-large" disabled={busy || stale} onClick={onSend} data-testid="import-send">
          Send the redacted excerpts to Claude
        </button>
        <button className="btn btn-large" disabled={busy} onClick={onDiscard} data-testid="import-discard">
          Discard
        </button>
      </div>
      <p className="muted small" style={{ marginTop: 8 }}>
        Sending lets a Claude model read the redacted selection once, to extract interests, things you can already do, and recurring confusions, each with a quote as evidence. Discarding deletes the selection; nothing is sent.
      </p>
    </div>
  );
}

/**
 * Every character that would be sent: all the selected conversations in full, then the titles
 * of the others. Fetched only when asked for (it can be long), shown in its own scrolling box.
 */
function FullSelection({ imp, stale }: { imp: ProfileImport; stale: boolean }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<ProfileImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A new upload is a new import: what was fetched for the old one no longer applies.
  useEffect(() => {
    setOpen(false);
    setFull(null);
    setError(null);
  }, [imp.id]);

  const show = async () => {
    setOpen(true);
    if (full || busy) return;
    setBusy(true);
    setError(null);
    try {
      setFull(await api.importDetail(imp.id));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const conversations = full?.conversations ?? [];
  const titles = full?.other_titles ?? [];
  const chars = conversations.reduce((n, c) => n + c.text.length, 0);
  return (
    <div className="block full-selection" data-testid="import-full">
      <div className="block-label">Everything that would be sent</div>
      {!open ? (
        <div className="actions" style={{ marginTop: 0 }}>
          <button type="button" className="btn" onClick={() => void show()} data-testid="import-read-all">
            Read everything that would be sent
          </button>
          <span className="muted small">
            All {plural(imp.stats.selected_conversations, "conversation")} in full{imp.stats.other_titles > 0 ? `, then the ${imp.stats.other_titles.toLocaleString()} other titles` : ""}.
          </span>
        </div>
      ) : (
        <>
          {busy && <Spinner label="Loading the whole selection…" />}
          {error && <ErrorNote error={error} onRetry={() => void show()} />}
          {full && (
            <>
              <p className="muted small" data-testid="import-full-count">
                {plural(conversations.length, "conversation")}, {chars.toLocaleString()} characters{titles.length > 0 ? `, and ${plural(titles.length, "other title")}` : ""}. This is exactly and completely what the model would read.
                {stale ? " It was made before the list of names changed." : ""}
              </p>
              <div className="full-scroll" tabIndex={0} role="region" aria-label="Everything that would be sent" data-testid="import-full-text">
                {conversations.map((c, i) => (
                  <figure key={i} className="excerpt">
                    <figcaption>
                      {i + 1}. {c.title}
                    </figcaption>
                    <pre>{c.text}</pre>
                  </figure>
                ))}
                {titles.length > 0 && (
                  <div className="other-titles">
                    <div className="block-label">The other titles (titles only, no text)</div>
                    <ol>
                      {titles.map((t, i) => (
                        <li key={i}>{t}</li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            </>
          )}
          <div className="actions">
            <button type="button" className="btn btn-small" onClick={() => setOpen(false)}>
              Fold it away
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Extra names to strip from chat exports (Settings.redact_names). */
function RedactNames({ onSaved }: { onSaved: () => void }) {
  const settings = useSettings();
  const [names, setNames] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (settings && names === null) setNames(settings.redact_names);
  }, [settings, names]);
  if (!settings || names === null) return <Spinner label="Loading the names list…" />;

  const save = async (next: string[]) => {
    setNames(next);
    setBusy(true);
    setError(null);
    try {
      setSettings(await api.saveSettings({ redact_names: next }));
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field" style={{ marginBottom: 0 }} data-testid="redact-names" aria-busy={busy}>
      <span>Names to strip from every export</span>
      <ListEditor items={names} onChange={(n) => void save(n)} placeholder="A name that should never be sent" label="Names to strip" />
      {error && <div className="field-error">{error}</div>}
    </div>
  );
}

// ---------- what was derived ----------

const CLAIM_GROUPS: { kind: ProfileClaim["kind"]; title: string; empty: string }[] = [
  { kind: "interest", title: "Interests", empty: "None yet." },
  { kind: "competence", title: "Things you can already do", empty: "None yet." },
  { kind: "confusion", title: "Recurring confusions", empty: "None yet." },
];

function ClaimsCard({ profile, onChanged }: { profile: Profile; onChanged: (p: Profile) => void }) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const remove = async (id: number) => {
    setBusyId(id);
    setError(null);
    try {
      onChanged(await api.deleteClaim(id));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyId(null);
    }
  };
  return (
    <div className="card" data-testid="claims-card">
      <h2>What has been derived about you</h2>
      <p className="muted small">Each claim rests on the quote under it. Delete any that is wrong or that you would rather Crucible did not use; a starting belief that rested on it goes with it.</p>
      {error && <div className="field-error">{error}</div>}
      {profile.claims.length === 0 ? (
        <p className="muted">Nothing yet. Claims appear after you send an import.</p>
      ) : (
        CLAIM_GROUPS.map((g) => {
          const list = profile.claims.filter((c) => c.kind === g.kind);
          return (
            <div className="block" key={g.kind}>
              <div className="block-label">{g.title}</div>
              {list.length === 0 ? (
                <p className="muted small">{g.empty}</p>
              ) : (
                <ul className="claims">
                  {list.map((c) => (
                    <li key={c.id} data-claim={c.id}>
                      <div>
                        <div>
                          {c.text} {c.source === "manual" && <Badge>typed by you</Badge>}
                        </div>
                        {c.evidence && <blockquote className="evidence">{c.evidence}</blockquote>}
                      </div>
                      <button className="btn btn-ghost btn-small btn-danger" disabled={busyId === c.id} onClick={() => void remove(c.id)} aria-label={`Delete: ${c.text}`}>
                        Delete
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

function PriorsCard({ profile }: { profile: Profile }) {
  return (
    <div className="card" data-testid="priors-card">
      <h2>Starting beliefs on the knowledge map</h2>
      <p className="muted small">
        Where a claim matches a concept in one of your books, it sets the model's starting belief that you already have it. These are capped at 60%: chat history is weak evidence, and the first real answer on the concept outweighs it.
      </p>
      {profile.priors.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul className="subtle-list priors" data-testid="priors">
          {profile.priors.map((pr) => (
            <li key={`${pr.book_id}-${pr.node_id}`}>
              <div className="row row-between">
                <Link to={`/books/${pr.book_id}/graph`}>{pr.node_name}</Link>
                <b className="prior-value">{fmtPct(pr.prior)}</b>
              </div>
              {pr.evidence && <div className="muted small">{pr.evidence}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
