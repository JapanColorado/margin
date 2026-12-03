// More practice (POST /api/concepts/{id}/more, POST /api/reader/units/{id}/more): one more round
// of verified problems on a concept, or on the concepts of the section just read, written by a
// small background job. The control asks for it, says while it is being written, and offers to
// practise once it is ready. Used on a concept in the map and at a section's end in the Reader.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, MoreStarted } from "../api";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { practiceUrl } from "../pages/Practice";
import { Term } from "./help";
import { isActive } from "./JobCard";

export function MorePractice({ start, jobId, nodeIds, compact }: { start: () => Promise<MoreStarted>; jobId: number | null; nodeIds: number[]; compact?: boolean }) {
  const [id, setId] = useState<number | null>(jobId);
  const [nodes, setNodes] = useState<number[]>(nodeIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = useAsync(() => (id !== null ? api.job(id) : Promise.resolve(null)), [id]);
  const running = id !== null && (job.data ? isActive(job.data) : job.loading);
  useInterval(() => job.reload(), 2000, running);
  const ask = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await start();
      setNodes(r.node_ids);
      setId(r.job_id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const status = job.data?.status;
  const practise = practiceUrl({ nodes });
  return (
    <div className={`more-practice${compact ? " is-compact" : ""}`} style={{ marginTop: 12 }} data-testid="more-practice" data-state={running ? "writing" : status ?? "idle"}>
      {running ? (
        <p className="muted small" role="status">
          More practice is being written and checked. It takes a minute or two; you can leave this page.
        </p>
      ) : status === "done" ? (
        <p className="small" role="status">
          More practice is ready.{" "}
          <Link className="btn btn-small" to={practise} data-testid="more-practise">
            Practise it
          </Link>
        </p>
      ) : (
        <>
          {status === "error" && <p className="field-error">Writing it failed{job.data?.error ? `: ${job.data.error}` : ""}. You can ask again.</p>}
          <button className="btn btn-small" disabled={busy} onClick={() => void ask()} data-testid="more-ask">
            More practice
          </button>
          {!compact && (
            <span className="muted small">
              {" "}
              One more round of <Term k="more_practice">problems</Term>, written for you now.
            </span>
          )}
        </>
      )}
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}
