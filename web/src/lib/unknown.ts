// The concept most recently marked as not known on this screen, so the screen can offer to take
// the mark back at once (components/controls.tsx: MarkUnknownButton sets it, UnknownUndoNote
// shows it). It is dropped when the learner answers the next question or leaves the screen; after
// that the mark can still be undone on the concept in the map.
import { useSyncExternalStore } from "react";

let last: number | null = null;
const listeners = new Set<() => void>();

export function setLastMarked(nodeId: number | null): void {
  if (last === nodeId) return;
  last = nodeId;
  for (const l of listeners) l();
}

export function useLastMarked(): number | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => last,
  );
}
