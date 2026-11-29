// The chapter's capstone: one larger piece of work at the end of a chapter. Either a model to
// write (`sim`: the learner's code is run on the server against the exact answer at several
// slider settings) or a text to write (`memo`, `derivation`: graded against a rubric).
import { KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, ApiError, Capstone, CapstoneResult } from "../api";
import { errText, fmtDate, fmtNum, fmtPct, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { fmtParam } from "../lib/params";
import { RubricMarks } from "./answer";
import { Badge, Citations, ErrorNote, Spinner } from "./controls";
import { isActive, JobCard } from "./JobCard";
import { Markdown } from "./Markdown";
import "../styles/learn.css";
import "../styles/capstone.css";

const KIND_NAME: Record<Capstone["kind"], string> = { sim: "write a model", memo: "write a memo", derivation: "write a derivation" };

export function CapstoneCard({ chapterId, bookId }: { chapterId: number; bookId: number | null }) {
  const cap = useAsync(() => api.capstone(chapterId), [chapterId]);
  const [jobId, setJobId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = useAsync(() => (jobId !== null ? api.job(jobId) : Promise.resolve(null)), [jobId]);
  const running = !!job.data && isActive(job.data);
  useInterval(() => job.reload(), 2000, running);

  // A capstone that is being written (started here or elsewhere) shows its job.
  useEffect(() => {
    if (cap.data?.job_id != null) setJobId(cap.data.job_id);
  }, [cap.data?.job_id]);
  const status = job.data?.status;
  useEffect(() => {
    if (status === "done") cap.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const write = async () => {
    setBusy(true);
    setError(null);
    try {
      setJobId((await api.buildCapstone(chapterId)).job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const c = cap.data?.capstone ?? null;
  const showJob = job.data && (running || job.data.status === "error" || job.data.status === "cancelled" || job.data.status === "paused");
  return (
    <div className="card capstone" data-testid="capstone-card" data-capstone-kind={!cap.data ? "loading" : (c?.kind ?? "none")}>
      <div className="card-head">
        <div>
          <h2>Capstone</h2>
          <div className="muted small">{c ? `One larger piece of work for this chapter: ${KIND_NAME[c.kind]}.` : "One larger piece of work that uses the whole chapter."}</div>
        </div>
        {c && c.best_score !== null && <Badge tone={c.submissions.some((s) => s.passed) ? "ok" : "neutral"}>best {fmtPct(c.best_score)}</Badge>}
      </div>

      {cap.loading && !cap.data ? (
        <Spinner />
      ) : cap.error ? (
        <ErrorNote error={cap.error} onRetry={cap.reload} />
      ) : (
        <>
          {showJob && job.data && <JobCard job={job.data} onChanged={() => job.reload()} />}
          {!c && !running && (
            <>
              <p className="muted">
                No capstone has been written for this chapter yet. Writing one takes a few minutes and uses your Claude access: a task is chosen, and for a model-writing task its checks are verified before you see it.
              </p>
              {error && <div className="field-error">{error}</div>}
              <div className="actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => void write()} data-testid="capstone-write">
                  Write the capstone
                </button>
              </div>
            </>
          )}
          {c && <CapstoneBody key={c.id} capstone={c} bookId={bookId} onSubmitted={cap.reload} />}
          {c && !running && (
            <div className="capstone-rewrite">
              {error && <div className="field-error">{error}</div>}
              <button className="btn btn-ghost btn-small" disabled={busy} onClick={() => void write()} data-testid="capstone-rewrite">
                Write a different capstone
              </button>
              <span className="muted small">Replaces this one. Uses your Claude access.</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CapstoneBody({ capstone: c, bookId, onSubmitted }: { capstone: Capstone; bookId: number | null; onSubmitted: () => void }) {
  return (
    <>
      {c.title && <h3 className="capstone-title">{c.title}</h3>}
      <div className="capstone-brief">
        <Markdown>{c.brief_md}</Markdown>
      </div>
      {c.kind === "sim" ? <SimCapstone capstone={c} onSubmitted={onSubmitted} /> : <WrittenCapstone capstone={c} bookId={bookId} onSubmitted={onSubmitted} />}
      <History capstone={c} />
    </>
  );
}

/** A draft that survives a reload: kept in localStorage, per capstone. */
function useDraft(key: string, initial: string): [string, (v: string) => void, () => void] {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) ?? initial;
    } catch {
      return initial;
    }
  });
  const set = (v: string) => {
    setValue(v);
    try {
      localStorage.setItem(key, v);
    } catch {
      /* no storage: the draft lasts as long as the page */
    }
  };
  const clear = () => {
    setValue(initial);
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  };
  return [value, set, clear];
}

// ---------- sim: a model to write ----------

function SimCapstone({ capstone: c, onSubmitted }: { capstone: Capstone; onSubmitted: () => void }) {
  const starter = c.starter_js ?? "function model(params) {\n  return 0;\n}";
  const [code, setCode, reset] = useDraft(`crucible.capstone.${c.id}.js`, starter);
  const [result, setResult] = useState<Extract<CapstoneResult, { kind: "sim" }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const escaped = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.submitCapstone(c.id, { js: code });
      if (r.kind === "sim") setResult(r);
      onSubmitted();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // Tab indents by two spaces. Esc, then Tab, leaves the field (so the keyboard is not trapped).
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      escaped.current = true;
      return;
    }
    if (e.key === "Tab" && !e.shiftKey && !escaped.current) {
      e.preventDefault();
      const el = e.currentTarget;
      const { selectionStart: a, selectionEnd: b } = el;
      setCode(code.slice(0, a) + "  " + code.slice(b));
      requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
    } else if ((e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      void run();
    }
    if (e.key !== "Shift") escaped.current = false;
  };

  const passed = result?.checks.filter((x) => x.ok).length ?? 0;
  return (
    <div className="commit">
      {c.params.length > 0 && (
        <div className="block" style={{ marginTop: 0 }}>
          <div className="block-label">The sliders your model must be right across</div>
          <ul className="capstone-params" data-testid="capstone-params">
            {c.params.map((p) => (
              <li key={p.name}>
                <span className="mono">params.{p.name}</span> <span>{p.label}</span>{" "}
                <span className="muted">
                  {fmtParam(p.min)} to {fmtParam(p.max)}, starts at {fmtParam(p.default)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <label className="block-label" htmlFor={`capstone-code-${c.id}`}>
        Your model
      </label>
      <textarea
        id={`capstone-code-${c.id}`}
        ref={area}
        className="input code-editor"
        value={code}
        rows={Math.min(26, Math.max(12, code.split("\n").length + 1))}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        wrap="off"
        disabled={busy}
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={onKey}
        data-testid="capstone-code"
      />
      <div className="field-hint">
        It must define <span className="mono">function model(params)</span> and return one number. Tab indents; press Esc, then Tab, to leave the editor. Your code is kept on this device.
      </div>
      {error && (
        <div className="field-error" role="alert" data-testid="capstone-error">
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={busy} onClick={() => void run()} data-testid="capstone-run">
          {busy ? "Running…" : "Run against the checks"}
        </button>
        <button
          className="btn btn-ghost"
          disabled={busy || code === starter}
          onClick={() => {
            reset();
            setResult(null);
          }}
        >
          Reset to the starter
        </button>
      </div>

      {result && (
        <div className="block" data-testid="capstone-result" data-passed={result.passed}>
          <div className={`result-line ${result.passed ? "is-right" : "is-wrong"}`}>
            {result.passed ? "Every check passes" : `${passed} of ${plural(result.checks.length, "check")} pass`}
            <span className="muted">score {fmtPct(result.score)}</span>
          </div>
          <div className="table-scroll">
            <table className="checks-table stack">
              <thead>
                <tr>
                  <th>Setting</th>
                  <th className="num">Expected</th>
                  <th className="num">Your model</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {result.checks.map((k, i) => (
                  <tr key={i} className={k.ok ? "is-ok" : "is-bad"}>
                    <td className="mono stack-head">
                      {Object.entries(k.params)
                        .map(([n, v]) => `${n} = ${fmtParam(v)}`)
                        .join(", ")}
                    </td>
                    <td className="num" data-label="Expected">
                      {fmtNum(k.expected, 6)}
                    </td>
                    <td className="num" data-label="Your model">
                      {k.got === null ? "–" : fmtNum(k.got, 6)}
                    </td>
                    <td data-label="Result">{k.ok ? <span className="check-ok">✓ matches</span> : <span className="check-bad">✗ {k.error ?? "differs"}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!result.passed && result.hint_md && (
            <div className="block">
              <div className="block-label">A hint</div>
              <div className="callout" data-testid="capstone-hint">
                <Markdown>{result.hint_md}</Markdown>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- memo / derivation: a text to write ----------

function WrittenCapstone({ capstone: c, bookId, onSubmitted }: { capstone: Capstone; bookId: number | null; onSubmitted: () => void }) {
  const [text, setText] = useDraft(`crucible.capstone.${c.id}.text`, "");
  const [result, setResult] = useState<Extract<CapstoneResult, { kind: "memo" | "derivation" }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const words = text.trim().split(/\s+/).filter(Boolean).length;

  const submit = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.submitCapstone(c.id, { text: text.trim() });
      if (r.kind !== "sim") setResult(r);
      onSubmitted();
    } catch (e) {
      // 503: the examiner model could not be reached. Nothing was recorded; the text stays.
      setError(e instanceof ApiError && e.status === 503 ? "The examiner is unavailable, so your text was not submitted. It is still here: try again in a moment." : errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="commit">
      <div className="row row-between">
        <label className="block-label" style={{ margin: 0 }} htmlFor={`capstone-text-${c.id}`}>
          Your {c.kind}
        </label>
        <span className="muted small" data-testid="capstone-words">
          {plural(words, "word")}
        </span>
      </div>
      <textarea
        id={`capstone-text-${c.id}`}
        className="input capstone-text"
        rows={12}
        value={text}
        disabled={busy}
        placeholder={c.kind === "memo" ? "Write the memo here…" : "Write the derivation here, one step at a time…"}
        onChange={(e) => setText(e.target.value)}
        data-testid="capstone-text"
      />
      <div className="field-hint">
        Graded by a separate model against {c.n_points ? plural(c.n_points, "key point") : "a rubric of key points"}. Your draft is kept on this device.
      </div>
      {error && (
        <div className="field-error" role="alert" data-testid="capstone-error">
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn btn-primary btn-large" disabled={busy || !text.trim()} onClick={() => void submit()} data-testid="capstone-submit">
          {busy ? "Being read…" : result ? "Hand in again" : "Hand it in"}
        </button>
        {busy && <span className="muted small">The examiner is reading it against the key points. This takes a few seconds.</span>}
      </div>

      {result && (
        <div className="block free-grade" data-testid="capstone-result" data-passed={result.passed}>
          <div className={`result-line ${result.passed ? "is-right" : "is-wrong"}`}>
            Score {fmtPct(result.score)}
            <span className="muted">{result.passed ? "passes" : "below the 60% pass mark"}</span>
          </div>
          <RubricMarks points={result.points} wrongClaims={result.wrong_claims} feedback={result.feedback_md} />
          {result.model_answer_md && (
            <div className="block">
              <div className="block-label">Model answer</div>
              <div className="callout">
                <Markdown>{result.model_answer_md}</Markdown>
              </div>
            </div>
          )}
          <Citations citations={result.citations} bookId={bookId} />
        </div>
      )}
    </div>
  );
}

// ---------- what has been handed in ----------

function History({ capstone: c }: { capstone: Capstone }) {
  if (c.submissions.length === 0) return null;
  const rows = [...c.submissions].reverse();
  return (
    <details className="block capstone-history" open={rows.length <= 4}>
      <summary>Handed in so far: {rows.length}</summary>
      <ol className="subtle-list" data-testid="capstone-history">
        {rows.map((s) => (
          <li key={s.id}>
            <span>{fmtDate(s.ts)}</span>
            <span className="history-score">{s.score === null ? "–" : fmtPct(s.score)}</span>
            <Badge tone={s.passed ? "ok" : "neutral"}>{s.passed ? "passed" : "not passed"}</Badge>
          </li>
        ))}
      </ol>
    </details>
  );
}
