// The self-experiment proper, for one book: matched pairs of untouched chapters, a
// pre-registration that is frozen before anything is assigned, a random assignment within each
// pair, and a report by delay (+1, +7, +28 days). The pilot report lives at /experiment.
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, Book, ChapterSummary, Experiment, ExperimentUnitView, Job, SealedTestSummary } from "../api";
import { Badge, ErrorNote, Modal, Spinner, Stat } from "../components/controls";
import { Hint, MoreDetails, Term } from "../components/help";
import { BuildBadge, isActive, JobCard } from "../components/JobCard";
import { Markdown } from "../components/Markdown";
import { ARM_NAME, ExperimentIntro } from "./Experiment";
import { rememberBook } from "../lib/book";
import { errText, fmtDate, fmtDay, fmtDuration, fmtNum, fmtPct, fmtUntil, plural } from "../lib/format";
import { useAsync, useInterval, useNow } from "../lib/hooks";
import "../styles/learn.css";
import "../styles/experiment.css";

const times = (x: number | null | undefined) => (x === null || x === undefined ? "–" : `${fmtNum(x, 3)}×`);

/** A chapter can be an experimental unit only if nothing has been built for it or studied in it. */
const untouched = (c: ChapterSummary) => !c.matter && c.stage0.status === "none" && c.study.total_seconds === 0 && !c.study.completed_at && !c.study.running_since;

export function ExperimentProperPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const exp = useAsync(() => api.experiment(bookId), [bookId]);
  // Jobs started by registering (the response names them); kept so their progress can be shown.
  const [jobIds, setJobIds] = useState<number[]>([]);
  useEffect(() => rememberBook(bookId), [bookId]);

  const e = exp.data ?? null;
  return (
    <div className="page-narrow experiment" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${bookId}/today`}>{book.data?.title ?? "…"}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Self-experiment</h1>
        </div>
        <div className="linkrow">
          <Link className="btn btn-small" to="/experiment">
            Pilot report
          </Link>
          <Hint k="pilot" />
        </div>
      </div>
      <ExperimentIntro id="experiment-proper" />

      {(exp.loading && exp.data === undefined) || (book.loading && !book.data) ? (
        <Spinner />
      ) : exp.error || book.error || !book.data ? (
        <ErrorNote
          error={exp.error ?? book.error ?? "Not found"}
          onRetry={() => {
            exp.reload();
            book.reload();
          }}
        />
      ) : e === null ? (
        <NoExperiment book={book.data} onCreated={(x) => exp.setData(x)} />
      ) : e.status === "draft" ? (
        <Draft
          book={book.data}
          exp={e}
          onChanged={(x) => exp.setData(x)}
          onDeleted={() => {
            exp.setData(null);
            book.reload();
          }}
          onRegistered={(x) => {
            setJobIds(x.job_ids ?? []);
            exp.setData(x);
            book.reload();
          }}
        />
      ) : (
        <Registered exp={e} jobIds={jobIds} onReload={exp.reload} />
      )}
    </div>
  );
}

// ---------- the protocol, in plain words ----------

function Protocol() {
  return (
    <ol className="protocol" data-testid="protocol">
      <li>
        <b>
          Pick <Term k="pair">pairs</Term>.
        </b>{" "}
        Choose chapters you have not touched, two at a time, that you judge about equally hard and equally long.
      </li>
      <li>
        <b>Write down what you expect.</b> A <Term k="prereg" /> says in advance what is measured and how the result will be read. A draft is written for you to edit.
      </li>
      <li>
        <b>Register.</b> The text is frozen. Only then is one chapter of each pair assigned by chance to Crucible and the other to the textbook alone (its <Term k="arm" />), so the assignment cannot be chosen.
      </li>
      <li>
        <b>Study as assigned.</b> Crucible chapters through the daily sessions; textbook-only chapters from the book, with the timer on the chapter page running. Mark each complete when you feel ready.
      </li>
      <li>
        <b>
          Take the <Term k="unseen_test">unseen tests</Term>
        </b>{" "}
        1, 7 and 28 days after each chapter is complete. They were written before you studied and are marked by code.
      </li>
      <li>
        <b>Read the result.</b> Unseen-test score per study hour, Crucible against textbook only within each pair, combined over the pairs: the <Term k="speedup" />. The 28-day figure is the one that counts.
      </li>
    </ol>
  );
}

// ---------- choosing pairs ----------

type Pair = [number | null, number | null];

function PairBuilder({ chapters, pairs, onChange, disabled }: { chapters: ChapterSummary[]; pairs: Pair[]; onChange: (p: Pair[]) => void; disabled?: boolean }) {
  const used = new Set(pairs.flat().filter((x): x is number => x !== null));
  const label = (c: ChapterSummary) => `${c.number !== null ? `${c.number}. ` : ""}${c.title}`;
  const set = (i: number, side: 0 | 1, value: number | null) => onChange(pairs.map((p, k) => (k === i ? ((side === 0 ? [value, p[1]] : [p[0], value]) as Pair) : p)));
  return (
    <div className="pairs" data-testid="pair-builder">
      {pairs.map((p, i) => (
        <div className="pair-row" key={i} data-pair={i + 1}>
          <span className="pair-no">Pair {i + 1}</span>
          {([0, 1] as const).map((side) => (
            <select key={side} className="input" value={p[side] ?? ""} disabled={disabled} aria-label={`Pair ${i + 1}, ${side === 0 ? "first" : "second"} chapter`} onChange={(ev) => set(i, side, ev.target.value ? Number(ev.target.value) : null)}>
              <option value="">Choose a chapter…</option>
              {chapters
                .filter((c) => c.id === p[side] || !used.has(c.id))
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {label(c)}
                  </option>
                ))}
            </select>
          ))}
          <button type="button" className="btn btn-ghost btn-small" disabled={disabled || pairs.length === 1} onClick={() => onChange(pairs.filter((_p, k) => k !== i))} aria-label={`Remove pair ${i + 1}`}>
            Remove
          </button>
        </div>
      ))}
      <div className="actions" style={{ marginTop: 6 }}>
        <button type="button" className="btn btn-small" disabled={disabled || chapters.length - used.size < 2} onClick={() => onChange([...pairs, [null, null]])}>
          Add a pair
        </button>
        <span className="muted small">{plural(chapters.length - used.size, "untouched chapter")} not in a pair.</span>
      </div>
    </div>
  );
}

const complete = (pairs: Pair[]): pairs is [number, number][] => pairs.length > 0 && pairs.every((p) => p[0] !== null && p[1] !== null);

function NoExperiment({ book, onCreated }: { book: Book; onCreated: (e: Experiment) => void }) {
  const free = book.chapters.filter(untouched);
  const [pairs, setPairs] = useState<Pair[]>([[null, null]]);
  const [name, setName] = useState("Crucible against the textbook");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (busy || !complete(pairs)) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.createExperiment(book.id, { name: name.trim() || "Self-experiment", pairs }));
    } catch (e) {
      setError(errText(e)); // 422: a unit is not untouched; 409: a draft already exists
      setBusy(false);
    }
  };

  return (
    <>
      <div className="card" data-testid="experiment-none">
        <h2>How it works</h2>
        <Protocol />
        <p className="muted small" style={{ marginBottom: 0 }}>
          Nothing is assigned or prepared until you register, and until then everything here can be changed or thrown away.
        </p>
      </div>
      <div className="card">
        <h2>Set one up</h2>
        {free.length < 2 ? (
          <p className="muted" data-testid="experiment-no-units">
            A chapter in the experiment must never have been prepared or studied, and this book has {free.length === 0 ? "none" : "only one"} left. An experiment needs at least one pair.
          </p>
        ) : (
          <>
            <label className="field">
              <span>Name</span>
              <input className="input" value={name} maxLength={120} disabled={busy} onChange={(ev) => setName(ev.target.value)} aria-label="Name of the experiment" />
            </label>
            <div className="block-label">Pairs of untouched chapters</div>
            <p className="muted small" style={{ marginTop: 0 }}>
              {plural(free.length, "chapter")} of this book {free.length === 1 ? "has" : "have"} not been prepared or studied. Pair the ones you want to compare by difficulty and length; chance decides at registration which of a pair goes to Crucible.
            </p>
            <PairBuilder chapters={free} pairs={pairs} onChange={setPairs} disabled={busy} />
            {error && (
              <div className="field-error" role="alert" data-testid="experiment-error">
                {error}
              </div>
            )}
            <div className="actions">
              <button className="btn btn-primary btn-large" disabled={busy || !complete(pairs)} onClick={() => void create()} data-testid="experiment-create">
                Create the draft
              </button>
              {!complete(pairs) && <span className="muted small">Fill both chapters of every pair.</span>}
            </div>
          </>
        )}
      </div>
    </>
  );
}

// ---------- draft ----------

function Draft({ book, exp, onChanged, onDeleted, onRegistered }: { book: Book; exp: Experiment; onChanged: (e: Experiment) => void; onDeleted: () => void; onRegistered: (e: Experiment) => void }) {
  const [text, setText] = useState(exp.prereg_md);
  const [name, setName] = useState(exp.name);
  const [view, setView] = useState<"write" | "preview">("write");
  const [editPairs, setEditPairs] = useState<Pair[] | null>(null);
  const [confirm, setConfirm] = useState<null | "register" | "delete">(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const dirty = text !== exp.prereg_md || name.trim() !== exp.name;
  const byPair = useMemo(() => groupByPair(exp.units), [exp.units]);
  // Chapters that may be chosen while editing: the untouched ones (this draft's own included).
  const free = book.chapters.filter(untouched);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      const x = await api.editExperiment(exp.id, { prereg_md: text, ...(name.trim() && name.trim() !== exp.name ? { name: name.trim() } : {}) });
      onChanged(x);
      setText(x.prereg_md);
      setName(x.name);
      setSaved(true);
    });
  const savePairs = () =>
    run(async () => {
      if (!editPairs || !complete(editPairs)) return;
      onChanged(await api.editExperiment(exp.id, { pairs: editPairs }));
      setEditPairs(null);
    });
  const register = () =>
    run(async () => {
      try {
        onRegistered(await api.registerExperiment(exp.id));
      } finally {
        setConfirm(null);
      }
    });
  const remove = () =>
    run(async () => {
      try {
        await api.deleteExperiment(exp.id);
        onDeleted();
      } finally {
        setConfirm(null);
      }
    });

  return (
    <div data-testid="experiment-draft">
      <div className="note note-info">
        <span>
          <b>Draft.</b> Nothing has been assigned or prepared. Edit the pairs and the text until they say what you mean; registering freezes them.
        </span>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>Chapters, by pair</h2>
          {editPairs === null && (
            <button className="btn btn-small" disabled={busy} onClick={() => setEditPairs(byPair.map((p) => [p.units[0]?.chapter_id ?? null, p.units[1]?.chapter_id ?? null] as Pair))}>
              Edit pairs
            </button>
          )}
        </div>
        {editPairs === null ? (
          <ol className="pair-list" data-testid="draft-pairs">
            {byPair.map((p) => (
              <li key={p.pair_no}>
                <span className="pair-no">Pair {p.pair_no}</span>
                <span>
                  {p.units.map((u, i) => (
                    <span key={u.chapter_id}>
                      {i > 0 && <span className="muted"> and </span>}
                      <Link to={`/chapters/${u.chapter_id}`}>{unitTitle(u)}</Link>
                    </span>
                  ))}
                </span>
                <span className="muted small">not assigned yet</span>
              </li>
            ))}
          </ol>
        ) : (
          <>
            <PairBuilder chapters={free} pairs={editPairs} onChange={setEditPairs} disabled={busy} />
            <div className="actions">
              <button className="btn btn-primary" disabled={busy || !complete(editPairs)} onClick={() => void savePairs()}>
                Save pairs
              </button>
              <button className="btn btn-ghost" disabled={busy} onClick={() => setEditPairs(null)}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <label className="field">
          <span>Name</span>
          <input className="input" value={name} maxLength={120} disabled={busy} onChange={(ev) => setName(ev.target.value)} aria-label="Name of the experiment" />
        </label>
        <div className="row row-between prereg-head">
          <div className="block-label" style={{ margin: 0 }}>
            Pre-registration
            <Hint k="prereg" />
          </div>
          <div className="tabs" role="tablist" aria-label="Pre-registration text">
            <button type="button" role="tab" aria-selected={view === "write"} className={view === "write" ? "is-on" : ""} onClick={() => setView("write")}>
              Write
            </button>
            <button type="button" role="tab" aria-selected={view === "preview"} className={view === "preview" ? "is-on" : ""} onClick={() => setView("preview")}>
              Preview
            </button>
          </div>
        </div>
        <p className="muted small">Markdown. Say what you expect, what is measured and how the result will be read. It cannot be changed after registration, and the chapters are assigned only once it is frozen.</p>
        {view === "write" ? (
          <textarea className="input prereg-edit" rows={18} value={text} disabled={busy} spellCheck onChange={(ev) => setText(ev.target.value)} aria-label="Pre-registration text (Markdown)" data-testid="prereg-edit" />
        ) : (
          <div className="prereg-view" data-testid="prereg-preview">
            <Markdown>{text}</Markdown>
          </div>
        )}
        {error && (
          <div className="field-error" role="alert" data-testid="experiment-error">
            {error}
          </div>
        )}
        <div className="actions">
          <button className="btn" disabled={busy || !dirty} onClick={() => void save()} data-testid="prereg-save">
            Save the text
          </button>
          {saved && !dirty && <span className="muted small">Saved.</span>}
          {dirty && <span className="muted small">Unsaved changes.</span>}
        </div>
      </div>

      <div className="card card-flat">
        <h3>Register</h3>
        <p className="muted">Registering starts the experiment and cannot be undone. Do it when the pairs and the text are what you want to be held to.</p>
        <div className="actions">
          <button className="btn btn-primary btn-large" disabled={busy || dirty || editPairs !== null} onClick={() => setConfirm("register")} data-testid="experiment-register">
            Register…
          </button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => setConfirm("delete")}>
            Delete this draft
          </button>
          {(dirty || editPairs !== null) && <span className="muted small">Save or discard your changes first.</span>}
        </div>
      </div>

      {confirm === "register" && (
        <Modal title="Register this experiment?" onClose={() => !busy && setConfirm(null)}>
          <div data-testid="register-confirm">
            <p>
              <b>This cannot be undone.</b> Three things happen, in this order:
            </p>
            <ol className="confirm-steps">
              <li>
                <b>The text is frozen</b> exactly as it stands now. Its hash and the time are recorded with it.
              </li>
              <li>
                <b>Then each pair is randomised:</b> one chapter goes to Crucible, the other to the textbook only. You do not choose and cannot redo it.
              </li>
              <li>
                <b>Then every chapter is prepared</b>, each with unseen tests for 1, 7 and 28 days after study. This uses model calls (your Claude access) for all {plural(exp.units.length, "chapter")} and takes a while.
              </li>
            </ol>
            <p className="muted small">Afterwards the text, the pairs and the assignment are fixed, and the experiment cannot be deleted.</p>
            <div className="actions actions-end">
              <button className="btn" disabled={busy} onClick={() => setConfirm(null)}>
                Keep editing
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={() => void register()} data-testid="register-go">
                {busy ? "Registering…" : "Freeze, randomise and prepare"}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {confirm === "delete" && (
        <Modal title="Delete this draft?" onClose={() => !busy && setConfirm(null)}>
          <p>The pairs and the text of this draft are thrown away. Nothing has been prepared for it, so nothing else changes.</p>
          <div className="actions actions-end">
            <button className="btn btn-primary" disabled={busy} onClick={() => setConfirm(null)}>
              Keep the draft
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void remove()}>
              Delete it
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- registered: the frozen text, the builds, the units, the report ----------

const unitTitle = (u: ExperimentUnitView) => `${u.number !== null ? `${u.number}. ` : ""}${u.title}`;

function groupByPair(units: ExperimentUnitView[]): { pair_no: number; units: ExperimentUnitView[] }[] {
  const out = new Map<number, ExperimentUnitView[]>();
  for (const u of units) out.set(u.pair_no, [...(out.get(u.pair_no) ?? []), u]);
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([pair_no, us]) => ({ pair_no, units: us }));
}

const KILL_TONE: Record<Experiment["summary"]["kill_rule"]["status"], "" | "info" | "ok" | "bad"> = { not_registered: "", pending: "", too_early: "info", met: "ok", not_met: "bad" };
const KILL_WORD: Record<Experiment["summary"]["kill_rule"]["status"], string> = {
  not_registered: "Not registered",
  pending: "Waiting for results",
  too_early: "Too early to read",
  met: "Met",
  not_met: "Not met",
};

function Registered({ exp, jobIds, onReload }: { exp: Experiment; jobIds: number[]; onReload: () => void }) {
  const chapterIds = useMemo(() => new Set(exp.units.map((u) => u.chapter_id)), [exp.units]);
  const jobs = useAsync(() => api.jobs(), []);
  // The builds of this experiment's units: the ones registering named, or any chapter build
  // of one of its chapters that is still going (after a reload the response is gone).
  const mine = (jobs.data ?? []).filter((j: Job) => jobIds.includes(j.id) || (j.kind === "chapter" && j.chapter_ids.some((c) => chapterIds.has(c)) && (isActive(j) || j.status === "error")));
  const building = mine.some(isActive) || exp.units.some((u) => u.stage0_status === "building");
  useInterval(
    () => {
      jobs.reload();
      onReload();
    },
    2500,
    building,
  );

  const byPair = useMemo(() => groupByPair(exp.units), [exp.units]);
  const kill = exp.summary.kill_rule;
  const tests = exp.units.flatMap((u) => u.tests);
  const taken = tests.filter((t) => t.status === "taken").length;
  const tone = KILL_TONE[kill.status];

  return (
    <div data-testid="experiment-registered" data-status={exp.status}>
      <div className="card">
        <div className="card-head">
          <div>
            <h2>{exp.name}</h2>
            <div className="muted small">
              Registered {fmtDate(exp.registered_at)}
              {kill.weeks_elapsed !== null ? ` · ${fmtNum(kill.weeks_elapsed, 3)} weeks ago` : ""} · {plural(byPair.length, "pair")} · {taken} of {plural(tests.length, "unseen test")} taken
            </div>
          </div>
          <Badge tone={exp.status === "finished" ? "ok" : "info"}>{exp.status === "registered" ? "running" : exp.status}</Badge>
        </div>
        <div className={`note${tone ? ` note-${tone}` : ""} kill-rule`} data-testid="kill-rule" data-kill={kill.status}>
          <div>
            <div className="kill-head">
              Decision rule
              <Hint k="kill_rule" />: <b>{KILL_WORD[kill.status]}</b>
            </div>
            <div>{kill.text}</div>
            <div className="muted small">
              The rule: a +{exp.primary_delay}-day speed-up of at least {fmtNum(kill.threshold, 3)}×, read {kill.weeks} weeks after registration.
            </div>
          </div>
        </div>
      </div>

      {mine.length > 0 && (
        <div className="card" data-testid="experiment-builds">
          <h2>Preparing the chapters</h2>
          <p className="muted small">Each chapter gets its unseen tests now, before any of it is studied. Chapters studied with Crucible also get their study material.</p>
          {mine.map((j) => (
            <JobCard key={j.id} job={j} onChanged={jobs.reload} />
          ))}
        </div>
      )}

      <h2 className="section-title">
        Speed-up by delay
        <Hint k="speedup" />
      </h2>
      <div className="stats" data-testid="by-delay">
        {exp.delays.map((d) => {
          const s = exp.summary.by_delay[String(d)] ?? { n_pairs: 0, speedup: null, ci_low: null, ci_high: null };
          return (
            <Stat
              key={d}
              label={`+${d} ${d === 1 ? "day" : "days"}${d === exp.primary_delay ? " · primary" : ""}`}
              value={<span data-delay={d}>{times(s.speedup)}</span>}
              sub={
                s.n_pairs === 0
                  ? "no pair has both tests yet"
                  : s.ci_low === null || s.ci_high === null
                    ? `${plural(s.n_pairs, "pair")}: too few for an interval`
                    : `95% interval ${times(s.ci_low)} to ${times(s.ci_high)} · ${plural(s.n_pairs, "pair")}`
              }
            />
          );
        })}
      </div>
      <p className="muted small">Above 1× favours Crucible. The +{exp.primary_delay}-day figure is the one the decision rule reads.</p>
      <MoreDetails label="How the speed-up is worked out">
        <p className="muted small" style={{ margin: 0 }}>
          Speed-up = unseen-test score per study hour with Crucible, divided by the same for the textbook-only chapter of the pair. Pairs are combined by their geometric mean; the 95% interval comes from resampling the pairs (a bootstrap).
        </p>
      </MoreDetails>

      <h2 className="section-title">Chapters, by pair</h2>
      {byPair.map((p) => {
        const sp = exp.pairs.find((x) => x.pair_no === p.pair_no)?.speedup ?? {};
        return (
          <div className="card pair-card" key={p.pair_no} data-pair={p.pair_no}>
            <div className="pair-head">
              <h3>Pair {p.pair_no}</h3>
              <dl className="pair-speedups" data-testid="pair-speedups">
                {exp.delays.map((d) => (
                  <div key={d}>
                    <dt>+{d}d</dt>
                    <dd>{times(sp[String(d)])}</dd>
                  </div>
                ))}
              </dl>
            </div>
            {p.units.map((u) => (
              <UnitRow key={u.chapter_id} unit={u} />
            ))}
          </div>
        );
      })}

      <div className="card card-flat" data-testid="exclusions">
        <h3>
          Exclusions
          <Hint k="exclusion" />
        </h3>
        {exp.summary.excluded.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            None. A test is left out only for a reason fixed in advance (an unseen test with fewer than five checked questions), and it is listed here when that happens.
          </p>
        ) : (
          <ul className="exclusion-list">
            {exp.summary.excluded.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="card card-flat" data-testid="prereg-frozen">
        <h3>The pre-registration, as frozen</h3>
        <dl className="kv kv-stack frozen-facts">
          <dt>Frozen</dt>
          <dd>{fmtDate(exp.registered_at)}</dd>
        </dl>
        <MoreDetails label="Read the text" testid="prereg-text">
          <div className="prereg-view">
            <Markdown>{exp.prereg_md}</Markdown>
          </div>
        </MoreDetails>
        <MoreDetails label="Hash and seed" testid="prereg-proof">
          <dl className="kv kv-stack frozen-facts">
            <dt>
              SHA-256 of the text
              <Hint text="A fingerprint of the text. Changing a single character changes it completely, so it shows the text was not edited after registration." />
            </dt>
            <dd className="mono hash">{exp.prereg_sha ?? "–"}</dd>
            <dt>
              Seed of the assignment
              <Hint text="The number the random assignment was drawn from. With it, anyone can redo the draw and get the same chapters for each arm." />
            </dt>
            <dd className="mono">{exp.seed ?? "–"}</dd>
          </dl>
        </MoreDetails>
      </div>
    </div>
  );
}

function UnitRow({ unit: u }: { unit: ExperimentUnitView }) {
  const eff = Object.entries(u.efficiency);
  const next = u.stage0_status !== "ready" ? null : !u.completed_at ? (u.condition === "baseline" ? "Study it from the book with the timer running, then mark it complete." : "Study it in the daily sessions, then mark it complete.") : null;
  return (
    <div className="unit" data-unit={u.chapter_id} data-condition={u.condition ?? "none"}>
      <div className="unit-head">
        <Link className="unit-title" to={`/chapters/${u.chapter_id}`}>
          {unitTitle(u)}
        </Link>
        {u.condition ? <Badge tone={u.condition === "crucible" ? "accent" : "neutral"}>{ARM_NAME[u.condition]}</Badge> : <span className="muted small">not assigned</span>}
        {u.stage0_status !== "ready" && <BuildBadge status={u.stage0_status} />}
      </div>
      <div className="unit-facts muted small">
        {u.study_seconds > 0 ? `${fmtDuration(u.study_seconds)} of study` : "not studied yet"}
        {u.completed_at ? ` · complete ${fmtDay(u.completed_at, false)}` : u.study_seconds > 0 ? " · not marked complete" : ""}
        {u.minutes_per_concept !== null ? ` · ${fmtNum(u.minutes_per_concept, 3)} min per concept` : ""}
        {eff.length > 0 ? ` · score per hour ${eff.map(([d, v]) => `+${d}d ${fmtNum(v, 3)}`).join(", ")}` : ""}
      </div>
      {u.tests.length === 0 ? (
        <p className="muted small unit-none">{u.stage0_status === "ready" ? "No unseen test was prepared for this chapter." : "Its unseen tests appear here once it is prepared."}</p>
      ) : (
        <ul className="unit-tests">
          {u.tests.map((t) => (
            <TestChip key={t.id} test={t} />
          ))}
        </ul>
      )}
      {next && (
        <div className="unit-next">
          <span className="muted small">{next}</span>
          <Link className="btn btn-small" to={`/chapters/${u.chapter_id}`}>
            Open the chapter
          </Link>
        </div>
      )}
    </div>
  );
}

function TestChip({ test: t }: { test: SealedTestSummary & { delay_days: number } }) {
  const now = useNow(t.status === "locked" && !!t.available_at, 60_000);
  const until = fmtUntil(t.available_at, now);
  return (
    <li className={`test-chip is-${t.status}`} data-test={t.id} data-test-status={t.status}>
      <span className="test-delay">+{t.delay_days}d</span>
      {t.status === "taken" ? (
        <span>
          <b>{fmtPct(t.score)}</b>{" "}
          <span className="muted">
            {t.n_correct}/{t.n_items} · {fmtDay(t.taken_at, false)}
          </span>
        </span>
      ) : t.status === "available" ? (
        <Link className="btn btn-small btn-primary" to={`/tests/${t.id}`}>
          Take it
        </Link>
      ) : (
        <span className="muted">{t.available_at ? `opens ${fmtDay(t.available_at, false)}${until ? ` (${until})` : ""}` : "after study is complete"}</span>
      )}
    </li>
  );
}
