// "Argue with the apprentice" and "Try a mission", opened from a concept (its panel on the map, or
// its row on the chapter page). The first open writes the material, a short job: the page says so
// and opens it when it is ready. Later opens are instant; "Another one" asks for a fresh one.
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, ApiError, Job, OpenMaterial } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { JobCard } from "../components/JobCard";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { ApprenticeView } from "../session/Apprentice";
import { MissionView } from "../session/Mission";
import "../styles/learn.css";
import "../styles/session.css";

type Kind = "apprentice" | "mission";

const WORDS: Record<Kind, { title: string; writing: string; another: string }> = {
  apprentice: { title: "Argue with the apprentice", writing: "A worked solution for the apprentice is being written and checked.", another: "Another exchange" },
  mission: { title: "Try a mission", writing: "A mission is being written and checked: two situations from your own field, and a question on where the idea stops applying.", another: "Another mission" },
};

/** Opens the concept's episode or mission: {id} once there is one, with the job writing it meanwhile. */
function useOpened(kind: Kind, nodeId: number) {
  const [opened, setOpened] = useState<OpenMaterial | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const open = useCallback(
    async (fresh: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const r = kind === "apprentice" ? await api.openApprentice(nodeId, fresh) : await api.openMission(nodeId, fresh);
        setOpened(r);
        setJob(r.job_id !== null ? await api.job(r.job_id) : null);
      } catch (e) {
        setError(e);
      } finally {
        setBusy(false);
      }
    },
    [kind, nodeId],
  );

  useEffect(() => {
    void open(false);
  }, [open]);

  // While it is being written: follow the job, and open again once it is done.
  const writing = opened !== null && opened.id === null && opened.job_id !== null;
  useInterval(
    () => {
      if (!opened?.job_id) return;
      api.job(opened.job_id).then(
        (j) => {
          setJob(j);
          if (j.status === "done") void open(false);
        },
        () => undefined,
      );
    },
    1500,
    writing && !!job && job.status !== "error" && job.status !== "cancelled",
  );
  return { opened, job, error, busy, open, writing };
}

function ConceptActivity({ kind }: { kind: Kind }) {
  const nodeId = Number(useParams().nodeId);
  const detail = useAsync(() => api.node(nodeId), [nodeId]);
  const { opened, job, error, busy, open, writing } = useOpened(kind, nodeId);
  const [finished, setFinished] = useState(false);
  const words = WORDS[kind];
  const name = detail.data?.node.name ?? null;
  const chapterId = detail.data?.node.chapter_id;

  const another = () => {
    setFinished(false);
    void open(true);
  };

  let body;
  if (error) {
    // 409: none can be had for this concept (no practice problems yet, or none passed the checks).
    body =
      error instanceof ApiError && error.status === 409 ? (
        <div className="card" data-testid="activity-unavailable">
          <p style={{ marginTop: 0 }}>{errText(error)}</p>
          {chapterId !== undefined && (
            <Link className="btn" to={`/chapters/${chapterId}`}>
              Back to the chapter
            </Link>
          )}
        </div>
      ) : (
        <ErrorNote error={error} onRetry={() => void open(false)} />
      );
  } else if (!opened) {
    body = <Spinner />;
  } else if (opened.id === null) {
    const failed = job?.status === "error" || job?.status === "cancelled";
    body = (
      <div className="card" data-testid="activity-writing" aria-live="polite">
        <h2 style={{ marginTop: 0 }}>{failed ? "It could not be written" : "Being written"}</h2>
        <p className="muted">{failed ? "The job stopped before it was done." : `${words.writing} This takes a minute or two; it opens here when it is ready, and later it opens straight away.`}</p>
        {job && <JobCard job={job} onChanged={() => void open(false)} />}
        {failed && (
          <div className="actions">
            <button className="btn btn-primary" disabled={busy} onClick={() => void open(false)}>
              Try again
            </button>
          </div>
        )}
      </div>
    );
  } else if (finished) {
    body = (
      <div className="card" data-testid="activity-done">
        <p style={{ marginTop: 0 }}>Done. What you argued or answered counts towards {name ?? "this concept"} on your map.</p>
        <div className="actions">
          <button className="btn btn-primary" disabled={busy} onClick={another} data-testid="activity-another">
            {words.another}
          </button>
          <Link className="btn" to={`/practice?node=${nodeId}`}>
            Practise this concept
          </Link>
          {chapterId !== undefined && (
            <Link className="btn btn-ghost" to={`/chapters/${chapterId}`}>
              Back to the chapter
            </Link>
          )}
        </div>
      </div>
    );
  } else {
    body =
      kind === "apprentice" ? (
        <ApprenticeView key={opened.id} episodeId={opened.id} nodeName={name} onFinished={() => setFinished(true)} />
      ) : (
        <MissionView key={opened.id} missionId={opened.id} nodeName={name} onFinished={() => setFinished(true)} />
      );
  }

  return (
    <div className="page-narrow activity" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        {chapterId !== undefined ? <Link to={`/chapters/${chapterId}`}>Chapter</Link> : <Link to="/today">Today</Link>} / {name ?? "…"}
      </div>
      <div className="page-head">
        <div>
          <h1>{words.title}</h1>
          {/* The concept is not named above the apprentice's solution: it would point at the error. */}
          {kind === "mission" && name && !writing && <p className="muted">{name}</p>}
        </div>
      </div>
      {kind === "apprentice" ? (
        <ScreenIntro id="apprentice" title="Find the mistake, and argue it">
          <p>
            A student works a problem in numbered steps. The solution may contain mistakes of understanding, or none. Tap the step you think is wrong and say why; a separate checker decides whether your argument holds. See <Term k="spot_mistake">the apprentice</Term>.
          </p>
        </ScreenIntro>
      ) : (
        <ScreenIntro id="mission" title="Use the idea somewhere new">
          <p>
            Two situations that do not name the concept. For each, pick the tool that applies and use it; then say when the idea would not apply. See <Term k="apply">missions</Term>.
          </p>
        </ScreenIntro>
      )}
      {body}
    </div>
  );
}

export const ApprenticePage = () => <ConceptActivity kind="apprentice" />;
export const MissionPage = () => <ConceptActivity kind="mission" />;
