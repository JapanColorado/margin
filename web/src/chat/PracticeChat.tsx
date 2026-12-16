// Chats beside Practice: "Ask Claude" on every card and problem opens the panel on a new chat whose
// messages carry the question on screen (its chip). Until the question has been answered in this
// showing, the server sends Claude only what practice shows of it; after, its answer and yours.
// Unseen-test questions never reach Practice, so they never have the button.
import { useEffect } from "react";
import type { PracticeEntry } from "../api";
import { ChatIcon } from "./ChatPanel";
import { newChat, setPlace } from "./store";
import { stripMarks } from "../lib/noteTemplate";

/** The start of a question, as plain text, for its chip. */
function label(text: string): string {
  const plain = text
    .replace(/<[^>]*>/g, " ")
    .replace(/\$+([^$]*)\$+/g, "$1")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > 70 ? `${plain.slice(0, 69)}…` : plain || "This question";
}

/** Tell the chat panel which question is on screen (none: offline, or nothing left). */
export function usePracticeChat(entry: PracticeEntry | null, answered: boolean, bookId: number | null, offline: boolean): void {
  // A card's version is part of it: an edit (Practice's Edit) shows a new one, which the chat must name.
  const key = !entry || offline ? null : entry.kind === "card" ? `c${entry.card.id}:${entry.card.version}` : `i${entry.item.item_id}`;
  useEffect(() => {
    if (!entry || offline) {
      setPlace(null);
      return;
    }
    if (entry.kind === "card") {
      setPlace({ bookId: entry.card.book_id, question: { card_id: entry.card.id, answered, version: entry.card.version, label: label(stripMarks(entry.card.prompt.question) || "This card") } });
    } else {
      const it = entry.item;
      setPlace({ bookId: entry.book_id ?? it.book_id ?? bookId, question: { item_id: it.item_id, answered, label: label(it.question_md || it.setup_md) } });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, answered, offline]);
  useEffect(() => () => setPlace(null), []);
}

export function PracticeChatButton() {
  return (
    <button type="button" className="btn btn-small btn-ghost chat-open-btn" onClick={() => newChat()} data-testid="practice-chat" title="Ask Claude about this question">
      <ChatIcon /> Ask Claude
    </button>
  );
}
