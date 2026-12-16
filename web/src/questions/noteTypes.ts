// The learner's note types as the card screens need them: one list kept for the page (the browser's
// Type column, the sidebar, the card editor's type picker), read once and again after a change.
import { useEffect, useSyncExternalStore } from "react";
import { api, CardType, NoteTypeRow } from "../api";
import { TYPE_LABELS } from "./cardData";

let rows: NoteTypeRow[] | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

/** Read the list again (after a note type was made, edited or deleted). */
export function reloadNoteTypes(): Promise<void> {
  loading = api.noteTypes().then(
    (r) => {
      rows = r.note_types;
      emit();
    },
    () => {
      loading = null;
    },
  );
  return loading;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Every note type (empty until read); reads the list on first use. */
export function useNoteTypes(): NoteTypeRow[] {
  const list = useSyncExternalStore(subscribe, () => rows);
  useEffect(() => {
    if (rows === null && loading === null) void reloadNoteTypes();
  }, []);
  return list ?? EMPTY;
}
const EMPTY: NoteTypeRow[] = [];

/** A card's type as the screens name it: a note type's own name for its cards. */
export function typeLabel(c: { type: CardType; note_type_id?: number | null }): string {
  if (c.type === "custom") return rows?.find((n) => n.id === c.note_type_id)?.name ?? TYPE_LABELS.custom;
  return TYPE_LABELS[c.type] ?? c.type;
}

/** The search for a note type's cards (Anki's note:; quoted when the name holds a space). */
export function noteSearch(name: string): string {
  const v = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\*/g, "\\*").replace(/_/g, "\\_");
  return /[\s"()]/.test(name) ? `"note:${v}"` : `note:${v}`;
}
