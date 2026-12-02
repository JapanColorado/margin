// The learner's profile: what they typed about themselves, what was derived from Claude's
// memory (each claim with its evidence, each deletable), and the import flow itself, which is
// staged so that nothing leaves the machine before the learner has read it, chosen the files
// and said so.
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, MemoryFile, Profile, ProfileClaim, ProfileImport } from "../api";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { SettingsPage } from "../components/SettingsHead";
import { Hint, ScreenIntro, Term } from "../components/help";
import { AboutCard, ListEditor } from "../components/ProfileAbout";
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
    <SettingsPage className="profile">
      <ScreenIntro id="profile" title="Your profile">
        <p>
          Crucible uses what you say about yourself to choose examples from your own world, for instance in <Term k="apply" /> exercises, and as a weak first guess at what you already know.
        </p>
        <p>Everything here is optional. An import of Claude's memory is redacted by your Crucible server, and you read every file and choose which to send before anything is sent to Claude.</p>
      </ScreenIntro>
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
    </SettingsPage>
  );
}

// ---------- the import of Claude's memory: choose, review and tick, then send or discard ----------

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

const MEMORY_HINT =
  "Claude's memory is the set of short notes Claude keeps about you across your conversations with it: your projects, what you are studying, how you like answers. Claude can export them as a .zip of Markdown files.";
const REDACTION_HINT =
  "Redacting means replacing personal details with placeholders before anything is sent: names become [name], email addresses [email], and phone numbers, addresses, secrets and keys are replaced the same way.";

const HELD_BACK: Record<NonNullable<MemoryFile["held_back"]>, string> = {
  people: "about someone else",
  sensitive: "private topic",
  cap: "over the limit",
};

function ImportCard({ profile, onChanged }: { profile: Profile; onChanged: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The names list changed after the pending files were redacted: they no longer show what a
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
      setNotice(x ? `Claude has read the files you ticked: ${plural(x.interest + x.competence + x.confusion, "claim")} and ${plural(x.priors, "head start")} were added below. The redacted files have been deleted.` : "Claude has read the files you ticked. They have been deleted.");
      wasExtracting.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extracting?.id, finished.length]);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!/\.(zip|md|txt)$/i.test(file.name)) {
      setError("Choose Claude's memory export (a .zip file), or a single .md or .txt file.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      // A new upload replaces files that were not acted on.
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
      <input ref={input} type="file" accept=".zip,.md,.txt,application/zip,text/markdown,text/plain" hidden onChange={(e) => void upload(e.target.files?.[0])} data-testid="import-file" />
      <button className={`btn${pending ? "" : " btn-primary"}`} disabled={busy} onClick={() => input.current?.click()}>
        {busy && !pending ? "Reading the file…" : pending ? "Upload again" : "Choose a file"}
      </button>
    </>
  );

  return (
    <div className="card" data-testid="import-card" data-stage={stage}>
      <h2>Import from Claude's memory</h2>
      <ol className="stages" aria-label="Steps">
        {["Choose a file", "Choose what to send", "Send it, or discard it"].map((label, i) => (
          <li key={label} className={i + 1 < stage ? "is-done" : i + 1 === stage ? "is-current" : ""} aria-current={i + 1 === stage ? "step" : undefined}>
            <span className="stage-n">{i + 1}</span> {label}
          </li>
        ))}
      </ol>

      {stage === 1 && (
        <>
          <p>
            The export of Claude's memory
            <Hint text={MEMORY_HINT} label="What is Claude's memory?" /> (a <span className="mono">.zip</span> of short notes), or a single <span className="mono">.md</span> / <span className="mono">.txt</span> file of your own notes.
          </p>
          <p className="muted small">
            Every file is read and redacted by your Crucible server
            <Hint text={REDACTION_HINT} label="What does redacted mean?" />. You then see each one in full and tick the ones to send. Nothing is sent to Claude until you press Send in step 3.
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
            You approved sending {plural(extracting.stats.selected_files, "redacted memory file")} from <b>{extracting.filename}</b>. Claude is reading them now; they are deleted from this machine when that is done.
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
        <div className="past-imports">
          <div className="block-label">Earlier imports</div>
          <ul className="subtle-list">
            {finished.map((i) => (
              <li key={i.id} data-import-done={i.id}>
                <b>{i.filename}</b> <span className="muted">· {fmtDate(i.created_at)}</span>
                <div className="muted small">
                  {i.stats.selected_files} of {plural(i.stats.files, "memory file")} sent
                  {i.stats.extracted
                    ? `; gave ${plural(i.stats.extracted.interest, "interest")}, ${plural(i.stats.extracted.competence, "competence")}, ${plural(i.stats.extracted.confusion, "confusion")} and ${plural(i.stats.extracted.priors, "head start")}` +
                      (i.stats.extracted.dropped ? `; ${i.stats.extracted.dropped} dropped for lack of evidence` : "")
                    : ""}
                  . The redacted files have been deleted.
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface FileGroup {
  key: string;
  label: string;
  files: MemoryFile[];
}

/** Files grouped by folder: profile and preferences (the top level), topics, areas, then each
 *  project; most relevant to the books first within a group. */
function groupFiles(files: MemoryFile[]): FileGroup[] {
  const groups = new Map<string, FileGroup>();
  const rank = (key: string) => (key === "" ? 0 : key === "topics" ? 1 : key === "areas" ? 2 : key.startsWith("projects/") ? 3 : 4);
  for (const f of files) {
    const segs = f.path.split("/");
    let key = "";
    let label = "";
    if (segs.length === 1) {
      key = "";
      label = files.some((x) => /^(profile|preferences)\.md$/i.test(x.path)) ? "Profile and preferences" : "Files";
    } else if (segs[0] === "projects" && segs.length > 2) {
      key = `projects/${segs[1]}`;
      label = `Project: ${segs[1]}`;
    } else {
      key = segs[0];
      label = segs[0] === "topics" ? "Topics" : segs[0] === "areas" ? "Areas" : segs[0];
    }
    if (!groups.has(key)) groups.set(key, { key, label, files: [] });
    groups.get(key)!.files.push(f);
  }
  const out = Array.from(groups.values()).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  for (const g of out) g.files.sort((a, b) => b.relevance - a.relevance || a.path.localeCompare(b.path));
  return out;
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
  // The ticks change here, one request at a time; a fresh copy from the parent replaces them.
  const [cur, setCur] = useState(imp);
  const [saving, setSaving] = useState(false);
  const [tickError, setTickError] = useState<string | null>(null);
  useEffect(() => setCur(imp), [imp]);

  const s = cur.stats;
  const files = cur.files ?? [];
  const tallies = Object.entries(s.redactions).sort((a, b) => b[1] - a[1]);
  const unticked = files.length - s.selected_files;
  const over = s.chars_selected > s.max_chars;
  const relevant = files.filter((f) => f.relevant).length;

  const select = async (paths: string[]) => {
    setSaving(true);
    setTickError(null);
    try {
      setCur(await api.setImportSelection(cur.id, paths));
    } catch (e) {
      setTickError(errText(e));
    } finally {
      setSaving(false);
    }
  };
  const ticked = files.filter((f) => f.selected).map((f) => f.path);
  const toggle = (path: string, on: boolean) => void select(on ? [...ticked, path] : ticked.filter((p) => p !== path));

  return (
    <div data-testid="import-review">
      <div className="note note-ok" data-testid="import-local-note">
        <span>
          <b>Processed on your own machine. Nothing has been sent to Claude yet.</b> The upload itself is already deleted; only the redacted files below are kept until you decide.
        </span>
      </div>

      <dl className="kv import-stats">
        <dt>File</dt>
        <dd>{cur.filename}</dd>
        <dt>Found</dt>
        <dd>
          {plural(s.files, "memory file")}
          {s.skipped > 0 ? ` (${plural(s.skipped, "other entry", "other entries")} skipped: not memory files)` : ""}
          {relevant > 0 ? `; ${relevant} of them bear on your books` : ""}
        </dd>
        <dt>Stripped out</dt>
        <dd>
          {tallies.length === 0 ? (
            "nothing matched any redaction rule"
          ) : (
            <ul className="tallies" data-testid="redaction-tallies">
              {tallies.map(([k, n]) => (
                <li key={k}>
                  {REDACTION_LABEL[k] ?? k.replace(/_/g, " ")} <b>{n}</b>
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt>Would be sent</dt>
        <dd data-testid="import-would-send">
          the {plural(s.selected_files, "ticked file")} of {s.files}, redacted, exactly as shown below: {s.chars_selected.toLocaleString()} characters (at most {s.max_chars.toLocaleString()} can be sent at once)
        </dd>
        <dt>Would not be sent</dt>
        <dd data-testid="import-would-not-send">
          {unticked > 0 ? `the ${plural(unticked, "unticked file")}, ` : ""}anything in the export that is not a memory file, and the details stripped out above
        </dd>
      </dl>

      <div className="note note-warn names-warning" data-testid="names-warning">
        <div>
          <p>
            <b>Names are caught only when something marks them as names</b>: your own name from the <span className="mono">Name:</span> line of profile.md, names you list here, and cues such as “Dr …”. A name with no such cue is <b>not</b> caught. Read
            each file you leave ticked and add any name you see.
          </p>
          {s.names_redacted.length > 0 && (
            <p className="small" data-testid="names-redacted">
              <span className="muted">Replaced by [name] wherever they appear:</span> {s.names_redacted.join(", ")}
            </p>
          )}
          <RedactNames onSaved={onNamesSaved} />
          {stale && (
            <p className="names-stale" data-testid="names-stale">
              The list changed after these files were redacted, so they still show the old redaction: <b>upload the file again</b> before sending.
            </p>
          )}
          <div className="actions" style={{ marginTop: 8 }}>
            {filePicker}
          </div>
        </div>
      </div>

      <div className="block">
        <div className="row row-between mem-head">
          <div className="block-label">Your memory files</div>
          <div className="actions mem-bulk">
            <button type="button" className="btn btn-small" disabled={saving || busy} onClick={() => void select(files.filter((f) => !f.held_back).map((f) => f.path))} data-testid="import-tick-default">
              Back to the suggested ticks
            </button>
            <button type="button" className="btn btn-small" disabled={saving || busy || s.selected_files === 0} onClick={() => void select([])} data-testid="import-untick-all">
              Untick all
            </button>
          </div>
        </div>
        <p className="muted small" data-testid="import-selection-note">
          Ticked files are sent, each as its path and description followed by its text, exactly as shown here. Files about other people and files on private topics (health, money, politics, religion, relationships, legal matters) start unticked.
          Files marked “relevant to your books” share words with the concepts in your library.
        </p>
        <div className="mem-files" tabIndex={0} role="region" aria-label="Your memory files, as they would be sent" data-testid="import-files" aria-busy={saving}>
          {groupFiles(files).map((g) => (
            <section key={g.key} className="mem-group" data-group={g.label}>
              <h3>
                {g.label} <span className="muted small">{g.files.filter((f) => f.selected).length} of {g.files.length} ticked</span>
              </h3>
              {g.files.map((f) => (
                <div key={f.path} className={`mem-file${f.selected ? "" : " is-off"}`} data-file={f.path} data-selected={f.selected ? "1" : "0"}>
                  <label className="check-row">
                    <input type="checkbox" checked={f.selected} disabled={saving || busy} onChange={(e) => toggle(f.path, e.target.checked)} />
                    <span className="mem-path mono">{f.path}</span>
                  </label>
                  <div className="mem-meta">
                    {f.description && <span>{f.description}</span>}
                    {f.relevant && <Badge tone="accent">relevant to your books</Badge>}
                    {f.held_back && <Badge tone="warn">{HELD_BACK[f.held_back]}</Badge>}
                    <span className="muted small">
                      {f.chars.toLocaleString()} characters{f.selected ? "" : ", not sent"}
                    </span>
                  </div>
                  {f.text ? <pre className="mem-text">{f.text}</pre> : <p className="muted small mem-text">No text: only the path and description.</p>}
                </div>
              ))}
            </section>
          ))}
        </div>
        {tickError && (
          <div className="field-error" role="alert">
            {tickError}
          </div>
        )}
      </div>

      <div className="actions import-actions">
        <button className="btn btn-primary btn-large" disabled={busy || saving || stale || over || s.selected_files === 0} onClick={onSend} data-testid="import-send">
          Send {plural(s.selected_files, "ticked file")} to Claude
        </button>
        <button className="btn btn-large" disabled={busy} onClick={onDiscard} data-testid="import-discard">
          Discard
        </button>
      </div>
      <p className="muted small" style={{ marginTop: 8 }} data-testid="import-send-note">
        {s.selected_files === 0
          ? "Tick at least one file to send. "
          : over
            ? `The ticked files come to ${s.chars_selected.toLocaleString()} characters, over the limit of ${s.max_chars.toLocaleString()}: untick some before sending. `
            : ""}
        Sending lets Claude read the ticked files once and note your interests, what you can already do and what confuses you, each with a quote from the notes. Discard deletes them and sends nothing.
      </p>
    </div>
  );
}

/** Extra names to strip from a memory import (Settings.redact_names). */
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
      <span>Names to strip from every import</span>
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
      <h2>What Crucible concluded about you</h2>
      <p className="muted small">Each rests on the quote under it. Delete any that is wrong or that you would rather not have used; a head start that rested on it goes too.</p>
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
      <h2>Head starts on the concept map</h2>
      <p className="muted small">
        Where something above matches a <Term k="concept" /> in one of your books, Crucible starts from a guess that you already know it, capped at 60%
        <Hint text="Notes about you are weak evidence, so a head start is never more than a 60% guess. Your first real answer on the concept outweighs it." label="Why capped at 60%?" />.
      </p>
      {profile.priors.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <div data-testid="priors">
          <ul className="subtle-list priors">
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
        </div>
      )}
    </div>
  );
}
