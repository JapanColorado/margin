// The concept's verified simulation, offered once its passage has been read: predict, see what
// happens, then explore it. It is the study flow's core in its "try" mode: the book's passage
// is not repeated (it was just read), and nothing model-written follows the prediction.
import { api } from "../api";
import { ConceptCore } from "../components/concept";
import { ErrorNote, Spinner } from "../components/controls";
import { useAsync } from "../lib/hooks";

export interface TryScenarioProps {
  nodeId: number;
  /** The scenario's item id, as the unit names it. */
  itemId: number;
  /** The daily session's id; omitted when reading outside a session. */
  sessionId?: number;
  /** For a study session of its own when there is no daily session (a prediction needs one). */
  chapterId: number;
  bookId: number | null;
  /** A prediction was committed, the simulation ran, and the learner moved on. */
  onDone: () => void;
  onSkip: () => void;
}

export function TryScenario({ nodeId, itemId, sessionId, chapterId, bookId, onDone, onSkip }: TryScenarioProps) {
  const scenario = useAsync(() => api.scenario(nodeId), [nodeId]);
  // Read on a page of its own there is no daily session: the prediction goes into a study session.
  const session = useAsync(
    () => (sessionId !== undefined ? Promise.resolve(sessionId) : api.startSession({ kind: "study", chapter_id: chapterId, node_ids: [nodeId] }).then((r) => r.session_id)),
    [sessionId, chapterId, nodeId],
  );
  const skip = (
    <div className="actions">
      <button type="button" className="btn btn-ghost" data-testid="reader-try-skip" onClick={onSkip}>
        Skip the simulation
      </button>
    </div>
  );

  if ((scenario.loading && !scenario.data) || (session.loading && session.data === undefined)) return <Spinner label="Loading the simulation…" />;
  if (scenario.error || !scenario.data || session.error || session.data === undefined) {
    return (
      <div className="reader-try-body" data-testid="try-scenario">
        <ErrorNote error={scenario.error ?? session.error} onRetry={() => (scenario.error ? scenario.reload() : session.reload())} />
        {skip}
      </div>
    );
  }
  return (
    <div className="reader-try-body" data-node={nodeId} data-item-id={itemId} data-testid="try-scenario">
      <ConceptCore key={scenario.data.item_id} scenario={scenario.data} sessionId={session.data} bookId={bookId} mode="try" continueLabel="Back to the reading" onContinue={onDone} />
      {skip}
    </div>
  );
}
