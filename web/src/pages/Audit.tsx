import { useEffect, useState } from "react";
import { api, AuditCategory, AuditItem, AuditStats, AuditVerdict, SimSpec } from "../api";
import { Badge, ChoiceList, Citations, ErrorNote, ItemPrompt, Meter, Spinner, Stat } from "../components/controls";
import { Markdown } from "../components/Markdown";
import { CurveView } from "../components/CurveView";
import { SceneView } from "../components/SceneView";
import { SimView } from "../components/SimView";
import { errText, fmtNum, fmtPct } from "../lib/format";
import { useAsync, useKey } from "../lib/hooks";
import { defaultsOf, fillParams, fmtParam } from "../lib/params";
import { pickSweepParam, simKindOfCode } from "../lib/sim";

const CATEGORIES: { value: AuditCategory; label: string }[] = [
  { value: "wrong_answer", label: "Wrong answer" },
  { value: "ambiguous", label: "Ambiguous question" },
  { value: "bad_sim", label: "Simulation does not match" },
  { value: "bad_explanation", label: "Bad explanation" },
  { value: "off_topic", label: "Off topic" },
  { value: "other", label: "Other" },
];

export function AuditPage() {
  const books = useAsync(() => api.books(), []);
  const [bookId, setBookId] = useState<number | undefined>(undefined);
  const next = useAsync(() => api.auditNext(bookId), [bookId]);
  const [stats, setStats] = useState<AuditStats | null>(null);

  useEffect(() => {
    if (next.data) setStats(next.data.stats);
  }, [next.data]);

  const item = next.data?.item ?? null;

  return (
    <div className="page-narrow" style={{ margin: "0 auto", maxWidth: 860 }}>
      <div className="page-head">
        <div>
          <h1>Item audit</h1>
          <p className="muted">
            Check a fixed random sample of generated items by hand. The target is an error rate under 2%. Sealed items are excluded so the tests stay unseen.
          </p>
        </div>
        {books.data && books.data.length > 1 && (
          <select className="input" value={bookId ?? ""} onChange={(e) => setBookId(e.target.value ? Number(e.target.value) : undefined)} aria-label="Book">
            <option value="">All books</option>
            {books.data.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </select>
        )}
      </div>

      {stats && <StatsHeader stats={stats} />}

      {next.loading && !next.data ? (
        <Spinner />
      ) : next.error ? (
        <ErrorNote error={next.error} onRetry={next.reload} />
      ) : !item ? (
        <div className="empty">
          {stats && stats.audited > 0 ? "The audit sample is complete. Nothing left to check." : "No generated items to audit yet. Build a chapter first."}
        </div>
      ) : (
        <AuditCard
          key={item.item_id}
          item={item}
          bookId={bookId ?? null}
          onSubmitted={(s) => {
            setStats(s);
            next.reload();
            window.scrollTo({ top: 0 });
          }}
        />
      )}
    </div>
  );
}

function StatsHeader({ stats }: { stats: AuditStats }) {
  const cats = Object.entries(stats.by_category).filter(([, n]) => n > 0);
  return (
    <div className="section">
      <div className="stats">
        <Stat label={`audited of ${stats.target}`} value={stats.audited} sub={<Meter value={stats.audited} max={stats.target} />} />
        <Stat
          label="error rate"
          value={stats.error_rate === null ? "–" : fmtPct(stats.error_rate, 1)}
          sub={stats.ci_low !== null && stats.ci_high !== null ? `95% CI ${fmtPct(stats.ci_low, 1)} – ${fmtPct(stats.ci_high, 1)}` : "no data yet"}
        />
        <Stat label="correct" value={stats.correct} />
        <Stat label="wrong" value={stats.wrong} />
        <Stat label="unclear" value={stats.unclear} />
      </div>
      {cats.length > 0 && (
        <div className="row small muted">
          Problems found:
          {cats.map(([k, n]) => (
            <Badge key={k} tone="bad">
              {CATEGORIES.find((c) => c.value === k)?.label ?? k} · {n}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

function AuditCard({ item, bookId, onSubmitted }: { item: AuditItem; bookId: number | null; onSubmitted: (s: AuditStats) => void }) {
  const [verdict, setVerdict] = useState<AuditVerdict | null>(null);
  const [category, setCategory] = useState<AuditCategory>("wrong_answer");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runSim, setRunSim] = useState(0);
  const defaults = defaultsOf(item.params);
  const prompt = { title: item.title, setup_md: fillParams(item.setup_md, defaults), question_md: fillParams(item.question_md, defaults) };
  const failing = item.verification.checks.filter((c) => !c.ok).length;
  // Older servers send only `sim_js`; newer ones add the sim spec and the item's book.
  const citeBook = item.book_id ?? bookId;
  const spec = item.sim_js ? simSpec(item, item.sim_js) : null;
  const isModel = spec?.kind === "model";
  const isScene = spec?.kind === "scene";
  const sweepParam = spec && isModel ? pickSweepParam(spec, item.params) : null;

  const submit = async (v: AuditVerdict | null = verdict) => {
    if (!v || busy) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api.auditSubmit(item.item_id, { verdict: v, category: v === "wrong" ? category : undefined, note: note.trim() || undefined });
      onSubmitted(s);
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  // c = correct (submits at once), w = wrong, u = unclear; Enter submits the chosen verdict.
  useKey(
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "c") void submit("correct");
      else if (e.key === "w") setVerdict("wrong");
      else if (e.key === "u") setVerdict("unclear");
      else if (e.key === "Enter") void submit();
    },
    [verdict, category, note, busy],
  );

  return (
    <div className="card" data-audit-item={item.item_id}>
      <div className="row row-between" style={{ marginBottom: 10 }}>
        <div className="row">
          <Badge tone="accent">{item.role}</Badge>
          <Badge>{item.kind}</Badge>
          <span className="muted small">
            {item.chapter_title}
            {item.concept ? ` · ${item.concept}` : ""}
          </span>
        </div>
        <span className="muted small mono">item {item.item_id}</span>
      </div>

      <ItemPrompt item={prompt} />

      <div className="block">
        <div className="block-label">Stored answer</div>
        {item.kind === "choice" && item.options_md ? (
          <ChoiceList options={item.options_md} value={item.correct_index} onChange={() => undefined} disabled correctIndex={item.correct_index} />
        ) : (
          <dl className="kv">
            <dt>Exact value</dt>
            <dd className="mono">
              <b>{fmtNum(item.exact, 8)}</b>
              {item.answer?.unit ? ` ${item.answer.unit}` : ""}
              {item.answer?.kind === "probability" && item.exact !== null ? <span className="muted"> ({fmtPct(item.exact, 2)})</span> : null}
            </dd>
            {item.params.length > 0 && (
              <>
                <dt>Parameters</dt>
                <dd>
                  {item.params.map((p) => (
                    <span key={p.name} className="nowrap" style={{ marginRight: 14 }}>
                      {p.label} = <span className="mono">{fmtParam(p.default)}</span> <span className="muted">[{fmtParam(p.min)}–{fmtParam(p.max)}]</span>
                    </span>
                  ))}
                </dd>
              </>
            )}
          </dl>
        )}
      </div>

      <div className="block">
        <div className="block-label">
          Verification {failing > 0 ? <Badge tone="bad">{failing} failing</Badge> : <Badge tone="ok">all checks passed</Badge>}
        </div>
        <ul className="checks">
          {item.verification.checks.map((c, i) => (
            <li key={i}>
              <span className={c.ok ? "check-ok" : "check-bad"}>{c.ok ? "✓" : "✗"}</span>
              <span>{c.name}</span>
              <span className="muted">{c.detail}</span>
            </li>
          ))}
        </ul>
      </div>

      {item.sim_js && spec && (
        <div className="block">
          <div className="row row-between">
            <div className="block-label" style={{ margin: 0 }}>
              {isScene ? "Scene" : isModel ? "Model" : "Simulation"}
            </div>
            <button className="btn btn-small" onClick={() => setRunSim((n) => n + 1)}>
              {isScene ? (runSim ? "Draw again" : "Draw the scene") : isModel ? (runSim ? "Draw again" : "Draw the response curve") : runSim ? "Run again" : "Run the simulation"}
            </button>
          </div>
          {runSim > 0 &&
            (isScene ? (
              // An auditor sees the whole drawing at once, answer included.
              <SceneView key={`audit-${runSim}`} sim={spec} params={item.params} values={defaults} mode="plain" exact={item.exact} />
            ) : isModel ? (
              <CurveView
                sim={spec}
                params={item.params}
                values={defaults}
                runKey={`audit-${runSim}`}
                prediction={null}
                predictionAt={sweepParam ? defaults[sweepParam.name] : null}
                exact={item.exact}
                animate
              />
            ) : (
              <SimView sim={spec} params={defaults} runKey={`audit-${runSim}`} prediction={null} exact={item.exact} totalTrials={100_000} />
            ))}
          <details style={{ marginTop: 8 }}>
            <summary>{isScene ? "Scene code (JavaScript, returns a drawing)" : isModel ? "Model code (JavaScript, deterministic)" : "Simulation code (JavaScript, one trial)"}</summary>
            <pre>{item.sim_js}</pre>
          </details>
        </div>
      )}
      {item.exact_py && (
        <div className="block">
          <details>
            <summary>Exact-answer code (Python)</summary>
            <pre>{item.exact_py}</pre>
          </details>
        </div>
      )}

      {item.explanation_md && (
        <div className="block">
          <div className="block-label">Explanation</div>
          <Markdown>{item.explanation_md}</Markdown>
        </div>
      )}
      {item.worked_example_md && (
        <div className="block">
          <div className="block-label">Worked example</div>
          <div className="callout">
            <Markdown>{item.worked_example_md}</Markdown>
          </div>
        </div>
      )}
      {item.solution_md && (
        <div className="block">
          <div className="block-label">Solution</div>
          <Markdown>{item.solution_md}</Markdown>
        </div>
      )}
      <Citations citations={item.citations} bookId={citeBook} />

      <div className="commit">
        <div className="block-label">Your verdict</div>
        <div className="verdict-buttons">
          <button className={`btn btn-ok${verdict === "correct" ? " is-on" : ""}`} disabled={busy} onClick={() => void submit("correct")}>
            <kbd>c</kbd> Correct
          </button>
          <button className={`btn btn-bad${verdict === "wrong" ? " is-on" : ""}`} disabled={busy} onClick={() => setVerdict("wrong")}>
            <kbd>w</kbd> Wrong
          </button>
          <button className={`btn${verdict === "unclear" ? " is-on" : ""}`} disabled={busy} onClick={() => setVerdict("unclear")}>
            <kbd>u</kbd> Unclear
          </button>
        </div>
        {verdict && verdict !== "correct" && (
          <div style={{ marginTop: 14 }}>
            {verdict === "wrong" && (
              <label className="field">
                <span>What is wrong?</span>
                <select className="input" value={category} onChange={(e) => setCategory(e.target.value as AuditCategory)}>
                  {CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              <span>Note (optional)</span>
              <textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <div className="actions">
              <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
                {verdict === "wrong" ? "Record as wrong and retire the item" : "Record as unclear"}
              </button>
            </div>
          </div>
        )}
        {error && <div className="field-error">{error}</div>}
      </div>
    </div>
  );
}

// How to run an audit item's sim code. Use the `sim` object when the server sends one; an older
// server sends only the code, so infer: the code itself says which contract it follows, the
// verifier records the estimand in its check details ("estimand=variance"), and a probability
// answer means 0/1 outcomes.
function simSpec(item: AuditItem, js: string): SimSpec {
  const sent = item.sim;
  const kind = sent?.kind ?? simKindOfCode(js);
  const inferredEstimand = item.verification.checks.some((c) => /estimand\s*[=:]\s*variance/i.test(c.detail)) ? "variance" : "mean";
  return {
    js,
    kind,
    estimand: sent?.estimand ?? inferredEstimand,
    outcome: kind === "model" || kind === "scene" ? "deterministic" : (sent?.outcome ?? (item.answer?.kind === "probability" ? "bernoulli" : "numeric")),
    sweep_param: sent?.sweep_param ?? null,
  };
}
