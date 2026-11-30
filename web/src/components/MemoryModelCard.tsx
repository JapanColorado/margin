// The memory model's parameters, on the System page: whether FSRS runs on its defaults or on
// parameters fitted to the learner's own reviews, how much history there is to fit from, and
// the two actions (fit, back to the defaults). Fitting is manual only; see learner/fit.py.
import { useState } from "react";
import { api, MemoryModelChange } from "../api";
import { fmtDate, plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { Badge, ErrorNote, Meter, Spinner } from "./controls";

export function MemoryModelCard() {
  const status = useAsync(() => api.memoryModel(), []);
  const [busy, setBusy] = useState<"fit" | "reset" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const m = status.data;

  const act = async (kind: "fit" | "reset") => {
    setBusy(kind);
    setError(null);
    setDone(null);
    try {
      const out: MemoryModelChange = kind === "fit" ? await api.fitMemoryModel() : await api.resetMemoryModel();
      setDone(
        kind === "fit"
          ? `Fitted to ${plural(out.fitted_reviews ?? out.reviews, "review")}. ${plural(out.replayed, "concept")} replayed through the new parameters.`
          : `Back on the default parameters. ${plural(out.replayed, "concept")} replayed through them.`,
      );
      status.reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  if (status.loading && !m) return <Spinner />;
  if (status.error || !m) return <ErrorNote error={status.error} onRetry={status.reload} />;

  const enough = m.reviews >= m.min_reviews;
  const running = busy !== null || m.running;
  return (
    <div className="card" data-testid="memory-model">
      <div className="card-head">
        <h2>Memory model</h2>
        <Badge tone={m.fitted ? "ok" : "neutral"}>{m.fitted ? "fitted to your reviews" : "default parameters"}</Badge>
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>
        FSRS predicts how well you remember each concept and decides when it comes back for review. Its parameters start at defaults fitted to many other
        learners. With enough reviews of your own, fitting them to your history makes the intervals yours. Your whole history is then replayed through the
        parameters in use.
      </p>
      <dl className="kv kv-stack" style={{ marginBottom: 12 }}>
        <dt>In use</dt>
        <dd>{m.fitted ? `Fitted ${fmtDate(m.fitted_at)} to ${plural(m.fitted_reviews ?? 0, "review")}` : "The defaults"}</dd>
        <dt>Reviews to learn from</dt>
        <dd>
          {enough
            ? `${m.reviews.toLocaleString()}, enough to fit (a fit needs ${m.min_reviews.toLocaleString()})`
            : `${m.reviews.toLocaleString()} of the ${m.min_reviews.toLocaleString()} a fit needs`}
          <span className="muted small"> (only reviews a day or more after the previous one on the same concept count)</span>
        </dd>
      </dl>
      {!enough && <Meter value={m.reviews} max={m.min_reviews} tone="info" />}
      {!m.optimizer_available && (
        <div className="note note-warn">PyTorch is not installed on the server, so fitting is not available. Run pixi install in the repository.</div>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn btn-primary" disabled={running || !enough || !m.optimizer_available} onClick={() => void act("fit")}>
          Fit memory model
        </button>
        {m.fitted && (
          <button className="btn" disabled={running} onClick={() => void act("reset")}>
            Back to defaults
          </button>
        )}
      </div>
      {(running || done || error !== null) && (
        <div className="stack" style={{ marginTop: 12 }}>
          {running && <Spinner label={busy === "reset" ? "Replaying your history through the defaults…" : "Fitting to your reviews. This can take a few minutes…"} />}
          {done && !running && <div className="note note-ok">{done}</div>}
          {error !== null && <ErrorNote error={error} />}
        </div>
      )}
    </div>
  );
}
