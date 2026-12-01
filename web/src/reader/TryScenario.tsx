// The concept's verified simulation, offered once its passage has been read: predict, see what
// happens, then explore it. The book's passage is not repeated (it was just read), and nothing
// model-written follows the prediction.
import { api } from "../api";
import { ConceptCore } from "../components/concept";
import { ErrorNote, Spinner } from "../components/controls";
import { useAsync } from "../lib/hooks";

export interface TryScenarioProps {
  nodeId: number;
  /** The scenario's item id, as the unit names it. */
  itemId: number;
  /** The daily session's id; omitted when reading outside a session (the prediction is then outside a sitting). */
  sessionId?: number;
  /** A prediction was committed, the simulation ran, and the learner moved on. */
  onDone: () => void;
  onSkip: () => void;
}

export function TryScenario({ nodeId, itemId, sessionId, onDone, onSkip }: TryScenarioProps) {
  const scenario = useAsync(() => api.scenario(nodeId), [nodeId]);
  const skip = (
    <div className="actions">
      <button type="button" className="btn btn-ghost" data-testid="reader-try-skip" onClick={onSkip}>
        Skip the simulation
      </button>
    </div>
  );

  if (scenario.loading && !scenario.data) return <Spinner label="Loading the simulation…" />;
  if (scenario.error || !scenario.data) {
    return (
      <div className="reader-try-body" data-testid="try-scenario">
        <ErrorNote error={scenario.error} onRetry={scenario.reload} />
        {skip}
      </div>
    );
  }
  return (
    <div className="reader-try-body" data-node={nodeId} data-item-id={itemId} data-testid="try-scenario">
      <ConceptCore key={scenario.data.item_id} scenario={scenario.data} sessionId={sessionId} continueLabel="Back to the reading" onContinue={onDone} />
      {skip}
    </div>
  );
}
