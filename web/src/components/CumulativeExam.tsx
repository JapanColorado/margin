// "Write a cumulative exam": new sealed far-transfer items across everything studied so far,
// collected into a sealed test of kind "cumulative". Writing it is a background job.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { isActive, JobCard } from "./JobCard";

const SIZES = [8, 12, 16, 24];

export function CumulativeExam({ bookId, onReady }: { bookId: number; onReady?: () => void }) {
  const [n, setN] = useState(12);
  const [jobId, setJobId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = useAsync(() => (jobId !== null ? api.job(jobId) : Promise.resolve(null)), [jobId]);
  const running = !!job.data && isActive(job.data);
  useInterval(() => job.reload(), 2000, running);
  const status = job.data?.status;
  useEffect(() => {
    if (status === "done") onReady?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const write = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setJobId((await api.cumulativeExam(bookId, { n_items: n })).job_id);
    } catch (e) {
      setError(errText(e)); // 409: fewer than four studied concepts
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cumulative" data-testid="cumulative-exam">
      <p className="muted small" style={{ marginTop: 0 }}>
        A cumulative exam is a sealed test across everything you have studied in this book so far: new questions in unfamiliar settings, written now and never used for practice. Writing it uses your Claude access and takes a few minutes.
      </p>
      {job.data && <JobCard job={job.data} onChanged={() => job.reload()} />}
      {status === "done" && (
        <div className="note note-ok" data-testid="cumulative-ready">
          <span>The cumulative exam is written and sealed. It is listed with the sealed tests.</span>
          <Link className="btn btn-small" to="/tests">
            Sealed tests
          </Link>
        </div>
      )}
      {error && (
        <div className="field-error" role="alert" data-testid="cumulative-error">
          {error}
        </div>
      )}
      {!running && (
        <div className="actions" style={{ marginTop: 6 }}>
          <label className="row cumulative-size">
            <span className="muted small">Questions</span>
            <select className="input" value={n} disabled={busy} onChange={(e) => setN(Number(e.target.value))} aria-label="Number of questions">
              {SIZES.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <button className="btn" disabled={busy} onClick={() => void write()} data-testid="cumulative-write">
            {status === "done" ? "Write another cumulative exam" : "Write a cumulative exam"}
          </button>
        </div>
      )}
    </div>
  );
}
