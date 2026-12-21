// The chat panel's state: whether it is open, what it shows (a chat, the list of chats, the
// book's notes), and what the page it is opened beside has handed it. The Reader and Practice set
// their "place" while they are on screen (the book, the Reader's unit, the practice question);
// the panel closes when no page offers it.
//
// A throwaway chat is deleted as soon as it is left (another chat opened, a new one started, the
// panel closed, the page left), unless it was saved meanwhile.
import { useSyncExternalStore } from "react";
import { api, type ChatPassageIn } from "../api";

/** The practice question on screen, as the panel's chip shows it. */
export interface PlaceQuestion {
  card_id?: number;
  item_id?: number;
  /** An answer to it has been recorded in this showing. */
  answered: boolean;
  /** A card: the version shown. */
  version?: string;
  /** What the chip calls it: the start of the question. */
  label: string;
}

export interface ChatPlace {
  /** The book the page is about: the panel lists its chats and notes. */
  bookId: number | null;
  /** The Reader's unit on screen: a new chat is on its chapter. */
  unitId?: number | null;
  /** Practice: the question on screen. */
  question?: PlaceQuestion | null;
  /** The Reader on a section kept for offline reading: no chats, only notes. */
  offline?: boolean;
}

/** A passage waiting in the composer, with what the chip shows. */
export type DraftPassage = ChatPassageIn & { label: string; image_url?: string | null };

/** A note being written on a selection (the notes view's form). */
export interface NoteDraft {
  unit_id: number;
  quote: string;
  context_before: string;
  context_after: string;
  page: number | null;
  /** The blocks the passage starts and ends in: offline, the note is highlighted by them until the server places it. */
  start_block?: number | null;
  end_block?: number | null;
}

export type ChatView = "chat" | "list" | "notes";

interface State {
  open: boolean;
  view: ChatView;
  /** The chat shown (view "chat"); null: a new chat, made when its first message is sent. */
  chatId: number | null;
  /** The new chat (chatId null) is to be a throwaway one. */
  throwaway: boolean;
  place: ChatPlace | null;
  draft: DraftPassage[];
  /** The notes view opens this note. */
  focusNote: number | null;
  noteDraft: NoteDraft | null;
  /** Goes up whenever the Reader's highlights may have changed. */
  marks: number;
  /** Goes up to ask the composer for focus. */
  focus: number;
  /** Goes up whenever another chat (or a new one) is put on screen; not when a new chat is made. */
  showing: number;
}

let state: State = { open: false, view: "chat", chatId: null, throwaway: false, place: null, draft: [], focusNote: null, noteDraft: null, marks: 0, focus: 0, showing: 0 };
const listeners = new Set<() => void>();
/** The throwaway chat on screen, once it exists. */
let throwawayId: number | null = null;

function set(next: Partial<State>): void {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
  document.documentElement.classList.toggle("chat-open", state.open && state.place !== null);
}

export function useChatState(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export const chatState = (): State => state;

/** Leaving the chat on screen: a throwaway one is deleted. */
function leave(): void {
  if (throwawayId === null) return;
  const id = throwawayId;
  throwawayId = null;
  chatGone(id);
  void api.deleteChat(id).then(
    () => set({ marks: state.marks + 1 }),
    () => undefined,
  );
}

/** The panel's chat is `id` (just made, or loaded); `throwaway`: it is one. */
export function nowShowing(id: number, throwaway: boolean): void {
  throwawayId = throwaway ? id : null;
  if (state.chatId !== id) set({ chatId: id });
}

/** The throwaway chat on screen was saved. */
export function kept(): void {
  throwawayId = null;
}

export function setPlace(place: ChatPlace | null): void {
  if (place === null) {
    leave();
    set({ place: null, open: false, draft: [], noteDraft: null });
    return;
  }
  set({ place });
}

export function openPanel(view: ChatView = state.view): void {
  set({ open: true, view });
}

export function closePanel(): void {
  leave();
  set({ open: false, noteDraft: null });
}

/** A chat was deleted: if it is the panel's, the panel's chat is a new one. */
export function chatGone(id: number): void {
  if (state.chatId === id) set({ chatId: null, throwaway: false, showing: state.showing + 1 });
}

export function showView(view: ChatView): void {
  set({ view, open: true });
}

export function openChat(id: number): void {
  if (id === state.chatId) {
    set({ open: true, view: "chat" });
    return;
  }
  leave();
  set({ open: true, view: "chat", chatId: id, throwaway: false, draft: [], showing: state.showing + 1 });
}

/** A new chat in the panel, made when its first message is sent. */
export function newChat(opts: { passages?: DraftPassage[]; throwaway?: boolean } = {}): void {
  leave();
  set({ open: true, view: "chat", chatId: null, throwaway: !!opts.throwaway, draft: opts.passages ?? [], focus: state.focus + 1, showing: state.showing + 1 });
}

/** Add a passage to the chat on screen (a new one if none is). */
export function addToChat(p: DraftPassage): void {
  if (!state.open || state.view !== "chat") {
    set({ open: true, view: "chat" });
  }
  set({ draft: [...state.draft, p], focus: state.focus + 1 });
}

export function dropDraft(k: number): void {
  set({ draft: state.draft.filter((_p, i) => i !== k) });
}

export function clearDraft(): void {
  set({ draft: [] });
}

export function setDraft(draft: DraftPassage[]): void {
  set({ draft });
}

export function openNotes(focusNote: number | null = null): void {
  leave();
  set({ open: true, view: "notes", focusNote, noteDraft: null });
}

export function writeNote(draft: NoteDraft): void {
  leave();
  set({ open: true, view: "notes", noteDraft: draft, focusNote: null });
}

export function noteDone(): void {
  set({ noteDraft: null });
}

export function marksChanged(): void {
  set({ marks: state.marks + 1 });
}

/** Is there a chat (or a new one) on screen that a passage can be added to? */
export const hasCurrentChat = (s: State): boolean => s.open && s.view === "chat";
