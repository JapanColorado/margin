// The self-experiment, for any book: matched pairs of unread chapters, a pre-registration
// frozen before anything is assigned, a random assignment within each pair (read with Margin, or
// reading only), and a report by delay (+1, +7, +28 days). A registered experiment can be
// withdrawn: it is kept as the record and its chapters become ordinary ones. A chapter of a
// registered one and a withdrawn one in the list have right-click menus (a long press on a phone).
//
// /books/:id/experiment   a book's experiment: set one up, the draft, the running one, past ones
// /experiments/:id        one experiment, also a withdrawn one (the record)
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, BookExperiments, Experiment, ExperimentUnitView, Job, SealedTestSummary } from "../api";
import { PastExperiment, WithdrawModal } from "../components/BookExperiment";
import { useContextMenu } from "../components/ContextMenu";
import { Badge, ErrorNote, Modal, Spinner, Stat } from "../components/controls";
import { Hint, MoreDetails, Term } from "../components/help";
import { BuildBadge, isActive, JobCard } from "../components/JobCard";
import { Markdown } from "../components/Markdown";
import { rememberBook } from "../lib/book";
import { errText, fmtDate, fmtDay, fmtDuration, fmtNum, fmtPct, fmtUntil, plural } from "../lib/format";
import { useAsync, useInterval, useNow } from "../lib/hooks";
import "../styles/learn.css";
import "../styles/experiment.css";

/** The plain name of an arm (the API's condition). */
export const ARM_NAME = { margin: "with Margin", baseline: "reading only" } as const;

const times = (x: number | null | undefined) => (x === null || x === undefined ? "–" : `${fmtNum(x, 3)}×`);


// ================================================================ a book's experiment

export function BookExperimentPage() {
  const bookId = Number(useParams().id);
  const data = useAsync(() => api.bookExperiments(bookId), [bookId]);
  // Jobs started by registering (the response names them); kept so their progress can be shown.
  const [jobIds, setJobIds] = useState<number[]>([]);
  useEffect(() => rememberBook(bookId), [bookId]);

  const d = data.data;
  const e = d?.current ?? null;
  const set = (x: Experiment | null) => d && data.setData({ ...d, current: x });
  return (
    <div className="page-narrow experiment" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${bookId}`}>{d?.book_title ?? "…"}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Self-experiment</h1>
        </div>
      </div>

      {data.loading && !d ? (
        <Spinner />
      ) : data.error || !d ? (
        <ErrorNote error={data.error ?? "Not found"} onRetry={data.reload} />
      ) : (
        <>
          {d.mode === "read" && <ReadOnlyNote />}
          {e === null ? (
            <NoExperiment book={d} onCreated={set} />
          ) : e.status === "draft" ? (
            <Draft
              book={d}
              exp={e}
              onChanged={set}
              onDeleted={data.reload}
              onRegistered={(x) => {
                setJobIds(x.job_ids ?? []);
                set(x);
              }}
            />
          ) : (
            <Report exp={e} mode={d.mode} jobIds={jobIds} onReload={data.reload} onWithdrawn={data.reload} />
          )}
          {d.past.length > 0 && (
            <div className="card card-flat" data-testid="experiments-past">
              <h3>Withdrawn</h3>
              <ul className="past-list">
                {d.past.map((p) => (
                  <PastExperiment key={p.id} id={p.id} name={p.name}>
                    <span className="muted small">
                      {plural(p.n_pairs, "pair")} · registered {fmtDay(p.registered_at, false)} · withdrawn {fmtDay(p.withdrawn_at, false)}
                    </span>
                  </PastExperiment>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** One experiment by its id: a withdrawn one is read here (its record), a running one too. */
export function ExperimentRecordPage() {
  const id = Number(useParams().id);
  const exp = useAsync(() => api.experimentById(id), [id]);
  const book = useAsync(() => (exp.data ? api.book(exp.data.book_id) : Promise.resolve(null)), [exp.data?.book_id]);
  const e = exp.data;
  return (
    <div className="page-narrow experiment" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link>
        {e && (
          <>
            {" "}
            / <Link to={`/books/${e.book_id}`}>{e.book_title}</Link> / <Link to={`/books/${e.book_id}/experiment`}>Self-experiment</Link>
          </>
        )}
      </div>
      <div className="page-head">
        <div>
          <h1>{e?.status === "withdrawn" ? "A withdrawn experiment" : "Self-experiment"}</h1>
        </div>
      </div>
      {exp.loading && !e ? (
        <Spinner />
      ) : exp.error || !e ? (
        <ErrorNote error={exp.error ?? "Not found"} onRetry={exp.reload} />
      ) : e.status === "draft" ? (
        <div className="note note-info">
          <span>
            This experiment is a draft: <Link to={`/books/${e.book_id}/experiment`}>edit it on its book's page</Link>.
          </span>
        </div>
      ) : (
        <Report exp={e} mode={book.data?.mode ?? "study"} jobIds={[]} onReload={exp.reload} onWithdrawn={exp.reload} />
      )}
    </div>
  );
}

function ReadOnlyNote() {
  return (
    <div className="note note-info" data-testid="experiment-read-only">
      <span>
        This book is read only. In the experiment its chapters with Margin are studied (questions, then practice); withdrawn, they go back to read only.
      </span>
    </div>
  );
}

// ---------- the protocol, in plain words ----------

function Protocol() {
  return (
    <ol className="protocol" data-testid="protocol">
      <li>
        <b>Pick pairs</b> of unread chapters, about equally hard and long.
      </li>
      <li>
        <b>Write down what you expect.</b> A <Term k="prereg" /> says in advance what is measured and how the result is read. A draft is written for you.
      </li>
      <li>
        <b>Register.</b> Nothing is assigned or prepared until you register. Then the text is frozen, and one chapter of each pair is assigned by chance to Margin, the other to <Term k="reading_only" />.
      </li>
      <li>
        <b>Read as assigned.</b> Both in the Reader, which counts your time: chapters with Margin with their questions, then practice; reading-only chapters with the questions and practice turned off. Mark each complete.
      </li>
      <li>
        <b>Take the unseen tests</b> 1, 7 and 28 days after each chapter is complete.
      </li>
      <li>
        <b>Read the result:</b> the <Term k="speedup" />, unseen-test score per study hour with Margin over reading only, combined over the pairs. The 28-day figure counts.
      </li>
    </ol>
  );
}

// ---------- choosing pairs ----------

type Pair = [number | null, number | null];
type Choice = BookExperiments["chapters"][number];

const chapterLabel = (c: { number: number | null; title: string }) => `${c.number !== null ? `${c.number}. ` : ""}${c.title}`;

function PairBuilder({ chapters, pairs, onChange, disabled }: { chapters: Choice[]; pairs: Pair[]; onChange: (p: Pair[]) => void; disabled?: boolean }) {
  const used = new Set(pairs.flat().filter((x): x is number => x !== null));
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
                    {chapterLabel(c)}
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
        <span className="muted small">{plural(chapters.length - used.size, "chapter")} free to pair.</span>
      </div>
    </div>
  );
}

/** The chapters that cannot join, and why: folded, since there can be many. */
function Unavailable({ chapters }: { chapters: Choice[] }) {
  const out = chapters.filter((c) => c.problem !== null);
  if (!out.length) return null;
  return (
    <MoreDetails label={`Why ${plural(out.length, "chapter")} cannot join`} testid="experiment-unavailable">
      <ul className="exclusion-list small">
        {out.map((c) => (
          <li key={c.id}>{c.problem}</li>
        ))}
      </ul>
    </MoreDetails>
  );
}

const complete = (pairs: Pair[]): pairs is [number, number][] => pairs.length > 0 && pairs.every((p) => p[0] !== null && p[1] !== null);

function NoExperiment({ book, onCreated }: { book: BookExperiments; onCreated: (e: Experiment) => void }) {
  const free = book.chapters.filter((c) => c.problem === null);
  const [pairs, setPairs] = useState<Pair[]>([[null, null]]);
  const [name, setName] = useState("Questions and practice against reading alone");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (busy || !complete(pairs)) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.createExperiment(book.book_id, { name: name.trim() || "Self-experiment", pairs }));
    } catch (e) {
      setError(errText(e)); // 422: a chapter cannot join; 409: an experiment already exists
      setBusy(false);
    }
  };

  return (
    <>
      <div className="card" data-testid="experiment-none">
        <h2>Protocol</h2>
        <Protocol />
      </div>
      <div className="card">
        <h2>Set one up</h2>
        {free.length < 2 ? (
          <p className="muted" data-testid="experiment-no-units">
            {free.length === 0 ? "No chapter of this book can join." : "Only one chapter of this book can join; a pair needs two."}
          </p>
        ) : (
          <>
            <label className="field">
              <span>Name</span>
              <input className="input" value={name} maxLength={120} disabled={busy} onChange={(ev) => setName(ev.target.value)} aria-label="Name of the experiment" />
            </label>
            <div className="block-label">Pairs</div>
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
        <Unavailable chapters={book.chapters} />
      </div>
    </>
  );
}

// ---------- draft ----------

function Draft({ book, exp, onChanged, onDeleted, onRegistered }: { book: BookExperiments; exp: Experiment; onChanged: (e: Experiment) => void; onDeleted: () => void; onRegistered: (e: Experiment) => void }) {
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
  // Chapters that may be chosen while editing (this draft's own included).
  const free = book.chapters.filter((c) => c.problem === null);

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
      const x = await api.editExperiment(exp.id, { pairs: editPairs });
      onChanged(x);
      setText(x.prereg_md);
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
          <b>Draft.</b> Nothing has been assigned or prepared.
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
                      {chapterLabel(u)}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <>
            <PairBuilder chapters={free} pairs={editPairs} onChange={setEditPairs} disabled={busy} />
            <p className="muted small">Saving new pairs rewrites the pre-registration text.</p>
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
            Save
          </button>
          {saved && !dirty && <span className="muted small">Saved.</span>}
          {dirty && <span className="muted small">Unsaved changes.</span>}
        </div>
      </div>

      <div className="actions register-actions">
        <button className="btn btn-primary btn-large" disabled={busy || dirty || editPairs !== null} onClick={() => setConfirm("register")} data-testid="experiment-register">
          Register…
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={() => setConfirm("delete")}>
          Delete this draft
        </button>
        {(dirty || editPairs !== null) && <span className="muted small">Save or discard your changes first.</span>}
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
                <b>Then each pair is randomised:</b> one chapter is read with Margin, the other is reading only. You do not choose and cannot redo it.
              </li>
              <li>
                <b>Then every chapter is prepared</b>, the same way for both: its text, cut into sections for the Reader, and unseen tests for 1, 7 and 28 days after you finish it. This uses model calls (your Claude access) for all{" "}
                {plural(exp.units.length, "chapter")} and takes a while.
              </li>
            </ol>
            <p className="muted small">It cannot be deleted afterwards; it can be withdrawn, which keeps it as a record.</p>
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
          <p>Its pairs and text are thrown away. Nothing else changes.</p>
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

// ---------- registered or withdrawn: the frozen text, the preparing, the chapters, the report ----------

function groupByPair(units: ExperimentUnitView[]): { pair_no: number; units: ExperimentUnitView[] }[] {
  const out = new Map<number, ExperimentUnitView[]>();
  for (const u of units) out.set(u.pair_no, [...(out.get(u.pair_no) ?? []), u]);
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([pair_no, us]) => ({ pair_no, units: us }));
}

type KillStatus = Experiment["summary"]["kill_rule"]["status"];
const KILL_TONE: Record<KillStatus, "" | "info" | "ok" | "bad"> = { not_registered: "", pending: "", too_early: "info", met: "ok", not_met: "bad", withdrawn: "" };
const KILL_WORD: Record<KillStatus, string> = {
  not_registered: "Not registered",
  pending: "Waiting for results",
  too_early: "Too early to read",
  met: "Met",
  not_met: "Not met",
  withdrawn: "Withdrawn",
};

function Report({ exp, mode, jobIds, onReload, onWithdrawn }: { exp: Experiment; mode: "study" | "read"; jobIds: number[]; onReload: () => void; onWithdrawn: () => void }) {
  const withdrawn = exp.status === "withdrawn";
  const jobs = useAsync(() => api.jobs(), []);
  // The job that prepares the chapters: the one registering named, or this book's experiment job
  // that is still going or failed (after a reload the response is gone).
  const mine = withdrawn ? [] : (jobs.data ?? []).filter((j: Job) => jobIds.includes(j.id) || (j.kind === "experiment" && j.book_id === exp.book_id && (isActive(j) || j.status === "error")));
  const building = !withdrawn && (mine.some(isActive) || exp.units.some((u) => u.stage0_status === "building"));
  useInterval(
    () => {
      jobs.reload();
      onReload();
    },
    2500,
    building,
  );
  const [confirm, setConfirm] = useState(false);

  const byPair = useMemo(() => groupByPair(exp.units), [exp.units]);
  const kill = exp.summary.kill_rule;
  const tests = exp.units.flatMap((u) => u.tests);
  const taken = tests.filter((t) => t.status === "taken").length;
  const tone = KILL_TONE[kill.status];

  return (
    <div data-testid={withdrawn ? "experiment-withdrawn" : "experiment-registered"} data-status={exp.status}>
      <div className="card">
        <div className="card-head">
          <div>
            <h2>{exp.name}</h2>
            <div className="muted small">
              Registered {fmtDate(exp.registered_at)}
              {withdrawn ? ` · withdrawn ${fmtDate(exp.withdrawn_at)}` : kill.weeks_elapsed !== null ? ` · ${fmtNum(kill.weeks_elapsed, 3)} weeks ago` : ""} · {plural(byPair.length, "pair")} ·{" "}
              {withdrawn ? `${plural(taken, "unseen test")} taken` : `${taken} of ${plural(tests.length, "unseen test")} taken`}
            </div>
          </div>
          <Badge tone={withdrawn ? "neutral" : "info"}>{withdrawn ? "withdrawn" : "running"}</Badge>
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
        <div className="experiment-builds" data-testid="experiment-builds">
          {mine.map((j) => (
            <JobCard key={j.id} job={j} onChanged={jobs.reload} />
          ))}
        </div>
      )}

      <h2 className="section-title">
        {withdrawn ? "Speed-up by delay, when withdrawn" : "Speed-up by delay"}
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
                  ? "no pair has both tests"
                  : s.ci_low === null || s.ci_high === null
                    ? `${plural(s.n_pairs, "pair")}: too few for an interval`
                    : `95% interval ${times(s.ci_low)} to ${times(s.ci_high)} · ${plural(s.n_pairs, "pair")}`
              }
            />
          );
        })}
      </div>
      <p className="muted small">Above 1× favours Margin.</p>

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
              <UnitRow key={u.chapter_id} unit={u} withdrawn={withdrawn} />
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
            None.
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
        <dl className="kv kv-stack frozen-facts" data-testid="prereg-proof">
          <dt>Frozen</dt>
          <dd>{fmtDate(exp.registered_at)}</dd>
          <dt>SHA-256 of the text</dt>
          <dd className="mono hash">{exp.prereg_sha ?? "–"}</dd>
          <dt>Seed of the assignment</dt>
          <dd className="mono">{exp.seed ?? "–"}</dd>
        </dl>
        <MoreDetails label="Read the text" testid="prereg-text">
          <div className="prereg-view">
            <Markdown>{exp.prereg_md}</Markdown>
          </div>
        </MoreDetails>
      </div>

      {!withdrawn && (
        <div className="actions" data-testid="experiment-withdraw">
          <button className="btn btn-danger" onClick={() => setConfirm(true)} data-testid="experiment-withdraw-open">
            Withdraw…
          </button>
        </div>
      )}
      {confirm && <WithdrawModal exp={exp} mode={mode} preparing={building} onClose={() => setConfirm(false)} onDone={onWithdrawn} />}
    </div>
  );
}

/** A chapter of the experiment: its arm, study, unseen tests and next step. Its menu has Open, Read and the tests that can be taken. */
function UnitRow({ unit: u, withdrawn }: { unit: ExperimentUnitView; withdrawn: boolean }) {
  const navigate = useNavigate();
  const menu = useContextMenu(
    () => [
      { label: "Open", onSelect: () => navigate(`/chapters/${u.chapter_id}`) },
      { label: "Read", onSelect: () => navigate(`/chapters/${u.chapter_id}/read`) },
      ...u.tests.filter((t) => t.status === "available").map((t) => ({ label: `Take the +${t.delay_days}-day test`, onSelect: () => navigate(`/tests/${t.id}`) })),
    ],
    { title: chapterLabel(u) },
  );
  const eff = Object.entries(u.efficiency);
  // Every test still waiting for the chapter to be marked complete: the delays, and that once.
  const waiting = u.tests.length > 0 && u.tests.every((t) => t.status === "locked" && !t.available_at);
  const next =
    withdrawn || !u.prepared || u.completed_at
      ? null
      : u.condition === "baseline"
        ? "Read it in the Reader (its questions and practice are off), then mark it complete. Make no cards on it, and do not study it elsewhere, until its last test."
        : "Read it in the Reader with its questions, practise what it teaches, then mark it complete.";
  return (
    <div className="unit" data-unit={u.chapter_id} data-condition={u.condition ?? "none"} {...menu}>
      <div className="unit-head">
        <Link className="unit-title" to={`/chapters/${u.chapter_id}`}>
          {chapterLabel(u)}
        </Link>
        {u.condition ? <Badge tone={u.condition === "margin" ? "accent" : "neutral"}>{ARM_NAME[u.condition]}</Badge> : <span className="muted small">not assigned</span>}
        {!withdrawn && u.stage0_status !== "ready" && <BuildBadge status={u.stage0_status} />}
      </div>
      <div className="unit-facts muted small">
        {u.study_seconds > 0 ? `${fmtDuration(u.study_seconds)} of study` : "not studied yet"}
        {u.completed_at ? ` · complete ${fmtDay(u.completed_at, false)}` : u.study_seconds > 0 ? " · not marked complete" : ""}
        {u.minutes_per_concept !== null ? ` · ${fmtNum(u.minutes_per_concept, 3)} min per concept` : ""}
        {eff.length > 0 ? ` · score per hour ${eff.map(([d, v]) => `+${d}d ${fmtNum(v, 3)}`).join(", ")}` : ""}
      </div>
      {u.tests.length === 0 ? (
        <p className="muted small unit-none">{withdrawn ? "No unseen test was taken before it was withdrawn." : u.prepared ? "No unseen test was prepared for this chapter." : "Its unseen tests appear here once it is prepared."}</p>
      ) : (
        <ul className={`unit-tests${waiting ? " is-waiting" : ""}`}>
          {u.tests.map((t) => (
            <TestChip key={t.id} test={t} compact={waiting} />
          ))}
          {waiting && <li className="unit-tests-note muted small">open after you mark it complete</li>}
        </ul>
      )}
      {next && (
        <div className="unit-next">
          <span className="muted small">{next}</span>
          <Link className="btn btn-small" to={`/chapters/${u.chapter_id}/read`}>
            Read it
          </Link>
        </div>
      )}
    </div>
  );
}

function TestChip({ test: t, compact }: { test: SealedTestSummary & { delay_days: number }; compact?: boolean }) {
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
        !compact && <span className="muted">{t.available_at ? `opens ${fmtDay(t.available_at, false)}${until ? ` (${until})` : ""}` : "after you mark it complete"}</span>
      )}
    </li>
  );
}
