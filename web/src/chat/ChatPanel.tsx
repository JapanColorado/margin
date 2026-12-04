// The chat panel (docs/margin-plan.md 5.3): beside the page on a wide screen, a sheet from the
// bottom on a phone. It shows one chat (its messages, the reply as it streams, the box to write
// in), the list of the book's chats, or the book's notes (NotesPanel). The Reader and Practice
// open it (chat/store.ts); it lives in the app shell so a reply keeps arriving while the reader
// moves on, and it closes when the page that offered it is left.
import { FormEvent, KeyboardEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, type ChatDetail, type ChatEvent, type ChatMessage, type ChatPassage, type ChatQuestion, type ChatSummary, type ChatUsage } from "../api";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { Hint } from "../components/help";
import { Markdown } from "../components/Markdown";
import { fmtDate, fmtUsd } from "../lib/format";
import { NotesPanel } from "./NotesPanel";
import {
  type ChatPlace, type ChatView as View, type DraftPassage, chatGone, clearDraft, closePanel, dropDraft, kept, marksChanged, newChat, nowShowing, openChat, setDraft, showView, useChatState,
} from "./store"; // prettier-ignore
import { splitViz, Viz } from "./Viz";
import "../styles/chat.css";

export function ChatDock() {
  const s = useChatState();
  useEffect(() => {
    if (!s.open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".modal-backdrop")) closePanel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.open]);
  if (!s.open || !s.place) return null;
  return (
    <aside className="chat-dock" aria-label="Chats with Claude" data-testid="chat-panel" data-view={s.view}>
      <header className="chat-dock-head">
        <div className="chat-tabs" role="tablist" aria-label="Show">
          <Tab view="chat" current={s.view} label="Chat" />
          <Tab view="list" current={s.view} label="All chats" />
          {s.place.bookId !== null && <Tab view="notes" current={s.view} label="Notes" />}
        </div>
        <button type="button" className="chat-icon" onClick={closePanel} aria-label="Close the panel" title="Close (Esc)" data-testid="chat-close">
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>
      {s.view === "list" ? (
        <ChatList place={s.place} />
      ) : s.view === "notes" && s.place.bookId !== null ? (
        <NotesPanel bookId={s.place.bookId} unitId={s.place.unitId ?? null} focus={s.focusNote} draft={s.noteDraft} />
      ) : (
        <ChatView key={s.showing} place={s.place} chatId={s.chatId} throwaway={s.throwaway} />
      )}
    </aside>
  );
}

function Tab({ view, current, label }: { view: View; current: View; label: string }) {
  return (
    <button type="button" role="tab" aria-selected={view === current} className={`chat-tab${view === current ? " is-on" : ""}`} onClick={() => showView(view)} data-testid={`chat-tab-${view}`}>
      {label}
    </button>
  );
}

// ---------- the list ----------

function ChatList({ place }: { place: ChatPlace }) {
  const [list, setList] = useState<ChatSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => {
    setError(null);
    api.chats(place.bookId !== null ? { book_id: place.bookId } : {}).then((r) => setList(r.chats), setError);
  }, [place.bookId]);
  useEffect(load, [load]);
  return (
    <div className="chat-body" data-testid="chat-list">
      <div className="chat-list-actions">
        <button type="button" className="btn btn-primary btn-small" onClick={() => newChat()} data-testid="chat-new">
          New chat
        </button>
        <button type="button" className="btn btn-small" onClick={() => newChat({ throwaway: true })} data-testid="chat-new-throwaway">
          New throwaway chat
        </button>
        <Hint text="A throwaway chat is deleted as soon as you leave it, unless you save it. Use it for a quick question you will not want to find again." label="What is a throwaway chat?" />
      </div>
      {error ? (
        <ErrorNote error={error} onRetry={load} />
      ) : !list ? (
        <Spinner />
      ) : !list.length ? (
        <p className="muted small">No chats {place.bookId !== null ? "about this book" : ""} yet. Select a passage in the Reader and choose "Ask in new chat", or start one here.</p>
      ) : (
        <ul className="chat-list">
          {list.map((c) => (
            <li key={c.id}>
              <button type="button" className="chat-list-item" onClick={() => openChat(c.id)} data-testid="chat-list-item" data-chat={c.id}>
                <span className="chat-list-title">
                  {(c.card_id !== null || c.item_id !== null) && <QuestionIcon />}
                  {c.title}
                </span>
                <span className="chat-list-meta muted small">
                  {[c.chapter_title ?? (c.card_id !== null || c.item_id !== null ? "Practice question" : c.book_title), fmtDate(c.updated_at), `${c.n_messages} messages`].filter(Boolean).join(" · ")}
                  {c.imported && (
                    <>
                      {" "}
                      <Badge>from Study Reader</Badge>
                    </>
                  )}
                  {c.streaming && (
                    <>
                      {" "}
                      <Badge tone="info">replying</Badge>
                    </>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function QuestionIcon() {
  return (
    <svg className="chat-q-icon" viewBox="0 0 16 16" width="14" height="14" aria-label="About a practice question" role="img" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <circle cx="8" cy="8" r="6.5" />
      <path d="M6.2 6.2a1.9 1.9 0 0 1 3.6.8c0 1.2-1.8 1.5-1.8 2.6M8 11.6h.01" />
    </svg>
  );
}

// ---------- one chat ----------

interface Live {
  text: string;
}

const CONTEXT_HINT: Record<ChatSummary["context"], string> = {
  chapter: "Claude has been given this chapter's text, without the passages still held back, and the book's concept map in brief.",
  book: "Claude has the book's contents and concept map, not its text: what you select is sent with your message.",
  none: "This chat is not about a book: Claude sees only what you send.",
};

function ChatView({ place, chatId, throwaway }: { place: ChatPlace; chatId: number | null; throwaway: boolean }) {
  const s = useChatState();
  const [chat, setChat] = useState<ChatDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [usage, setUsage] = useState<ChatUsage | null>(null);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  const [withQuestion, setWithQuestion] = useState(true);
  const [editing, setEditing] = useState<number | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const shown = useRef<number | null>(chatId);
  const bottom = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const question = place.question ?? null;

  // Whether chats can be sent at all: a key, and this month's limit not reached. Read again after
  // each reply (it may have reached the limit) and after one refused for either reason.
  const checkUsage = useCallback(() => {
    api.chatUsage().then(setUsage, () => undefined);
  }, []);
  useEffect(checkUsage, [checkUsage]);

  // What a reply sends, for the chat it belongs to (ignored once another chat is shown).
  const handle = useCallback((id: number, e: ChatEvent) => {
    if (shown.current !== id) return;
    switch (e.type) {
      case "user":
        setLive({ text: "" });
        setChat((c) => {
          if (!c) return c;
          const k = c.messages.findIndex((m) => m.id === e.message.id);
          return { ...c, messages: k === -1 ? [...c.messages, e.message] : [...c.messages.slice(0, k), e.message] };
        });
        break;
      case "delta":
        setLive((l) => ({ text: (l?.text ?? "") + e.text }));
        break;
      case "done":
      case "stopped":
      case "error":
        setLive(null);
        setChat((c) => (c ? { ...c, messages: [...c.messages.filter((m) => m.id !== e.message.id), e.message] } : c));
        break;
      case "title":
        setChat((c) => (c ? { ...c, title: e.title } : c));
        break;
      case "end":
        setLive(null);
        setBusy(false);
        marksChanged();
        checkUsage();
        break;
    }
  }, [checkUsage]);

  const follow = useCallback(
    (id: number) => {
      setBusy(true);
      api.followChat(id, (e) => handle(id, e)).then(
        () => undefined,
        (e) => {
          setError(e);
          setBusy(false);
        },
      );
    },
    [handle],
  );

  useEffect(() => {
    if (chatId === null || chat?.id === chatId) return;
    let alive = true;
    api.chat(chatId).then(
      (c) => {
        if (!alive) return;
        setChat(c);
        nowShowing(c.id, c.throwaway);
        if (c.reply) {
          setLive({ text: c.reply.text });
          follow(c.id);
        }
      },
      (e) => alive && setError(e),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId]);

  useEffect(() => {
    if (s.focus) box.current?.focus();
  }, [s.focus]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [chat?.messages.length, live?.text]);

  /** Run a reply-starting call; its events are handled as they come. False: it was refused or failed. */
  const run = async (id: number, call: (on: (e: ChatEvent) => void) => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await call((e) => handle(id, e));
      return true;
    } catch (e) {
      setError(e);
      setLive(null);
      setBusy(false);
      // What was sent may have been stored before the failure: show the chat as the server has it.
      api.chat(id).then((c) => shown.current === id && setChat(c), () => undefined);
      return false;
    }
  };

  const questionBody = (): ChatQuestion | null =>
    question && withQuestion
      ? question.card_id !== undefined
        ? { card_id: question.card_id, answered: question.answered, ...(question.version ? { version: question.version } : {}) }
        : { item_id: question.item_id, answered: question.answered }
      : null;
  const blocked = !!usage && (!usage.has_key || usage.over);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (busy || blocked || (!text && !s.draft.length)) return;
    let id = chat?.id ?? null;
    if (id === null) {
      setBusy(true);
      try {
        const q = questionBody();
        const made = await api.createChat({
          unit_id: place.unitId ?? undefined,
          book_id: place.unitId ? undefined : place.bookId,
          card_id: q?.card_id,
          item_id: q?.item_id,
          throwaway,
        });
        shown.current = made.id;
        setChat(made);
        nowShowing(made.id, made.throwaway);
        id = made.id;
      } catch (err) {
        setError(err);
        setBusy(false);
        return;
      }
    }
    const passages = s.draft.map(({ label: _l, image_url: _i, ...p }) => p);
    const body = { text, passages, question: questionBody(), ...(place.unitId ? { unit_id: place.unitId } : {}) };
    const sent = { input, draft: s.draft };
    setInput("");
    clearDraft();
    const ok = await run(id, (on) => api.sendChat(id as number, body, on));
    if (!ok && shown.current === id) {
      // Refused (or never sent): give the message back to be sent again.
      setInput(sent.input);
      setDraft(sent.draft);
    }
  };

  const stop = () => {
    if (chat) void api.stopChat(chat.id).catch(setError);
  };

  const regenerate = (m: ChatMessage) => {
    if (!chat || busy) return;
    const k = chat.messages.findIndex((x) => x.id === m.id);
    setChat({ ...chat, messages: chat.messages.slice(0, k) });
    void run(chat.id, (on) => api.regenerateChat(chat.id, m.id, on));
  };

  const saveEdit = (m: ChatMessage, text: string, remove: number[]) => {
    if (!chat || busy) return;
    setEditing(null);
    void run(chat.id, (on) => api.editChatMessage(chat.id, m.id, { text, remove_passages: remove }, on));
  };

  const rename = async (title: string) => {
    if (!chat) return;
    setRenaming(false);
    try {
      setChat({ ...(await api.patchChat(chat.id, { title })), messages: chat.messages, reply: chat.reply });
    } catch (e) {
      setError(e);
    }
  };

  const save = async () => {
    if (!chat) return;
    try {
      const c = await api.patchChat(chat.id, { throwaway: false });
      kept();
      setChat({ ...c, messages: chat.messages, reply: chat.reply });
    } catch (e) {
      setError(e);
    }
  };

  const remove = async () => {
    if (!chat) return;
    try {
      await api.deleteChat(chat.id);
      kept(); // nothing left to delete on leaving
      chatGone(chat.id);
      marksChanged();
      showView("list");
    } catch (e) {
      setError(e);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(hover: hover)").matches) {
      e.preventDefault();
      void send();
    }
  };

  if (chatId !== null && !chat) return <div className="chat-body">{error ? <ErrorNote error={error} /> : <Spinner />}</div>;
  const isThrowaway = chat ? chat.throwaway : throwaway;
  const messages = chat?.messages ?? [];
  const lastReply = [...messages].reverse().find((m) => m.role !== "user");

  return (
    <div className="chat-body chat-view" data-testid="chat-view" data-chat={chat?.id ?? ""}>
      <div className="chat-title-row">
        {renaming && chat ? (
          <RenameForm title={chat.title} onSave={rename} onCancel={() => setRenaming(false)} />
        ) : (
          <>
            <h2 className="chat-title" data-testid="chat-title">
              {chat ? chat.title : isThrowaway ? "New throwaway chat" : "New chat"}
            </h2>
            {chat && (
              <div className="chat-title-actions">
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setRenaming(true)} data-testid="chat-rename">
                  Rename
                </button>
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setConfirmDelete(true)} data-testid="chat-delete">
                  Delete
                </button>
              </div>
            )}
          </>
        )}
      </div>
      <div className="chat-facts muted small">
        {isThrowaway && (
          <>
            <Badge tone="warn">throwaway</Badge>{" "}
          </>
        )}
        {chat?.imported && (
          <>
            <Badge>from Study Reader</Badge>{" "}
          </>
        )}
        {chat ? (chat.chapter_title ?? chat.book_title ?? "Not about a book") : place.unitId ? "About this chapter" : question ? "About this question" : "About this book"}
        <Hint text={CONTEXT_HINT[chat?.context ?? (place.unitId ? "chapter" : place.bookId !== null || question ? "book" : "none")]} label="What does Claude see?" />
        {isThrowaway && chat && (
          <button type="button" className="btn btn-small" onClick={() => void save()} data-testid="chat-save">
            Save chat
          </button>
        )}
      </div>
      {confirmDelete && (
        <div className="note note-warn chat-confirm" role="alert">
          <span>Delete this chat and its messages?</span>
          <button type="button" className="btn btn-small btn-danger" onClick={() => void remove()} data-testid="chat-delete-yes">
            Delete
          </button>
          <button type="button" className="btn btn-small" onClick={() => setConfirmDelete(false)}>
            Keep it
          </button>
        </div>
      )}
      <div className="chat-messages" aria-live="polite">
        {!messages.length && !live && (
          <p className="muted small chat-empty">
            {question ? "Ask about the question on screen: until you have answered it, Claude helps you get there without giving the answer away." : "Ask about the passage you chose, or anything in the book. Claude can also draw an interactive picture: ask it to."}
          </p>
        )}
        {messages.map((m) =>
          editing === m.id ? (
            <EditForm key={m.id} message={m} onSave={(t, r) => saveEdit(m, t, r)} onCancel={() => setEditing(null)} />
          ) : (
            <Message key={m.id} m={m} unitId={place.unitId ?? null} busy={busy} last={m === lastReply} onEdit={() => setEditing(m.id)} onRegenerate={() => regenerate(m)} />
          ),
        )}
        {live && (
          <div className="chat-msg chat-msg-assistant is-live" data-testid="chat-live">
            {live.text ? <ReplyBody text={live.text} /> : <span className="chat-typing muted small">Claude is writing…</span>}
          </div>
        )}
        <div ref={bottom} />
      </div>
      {error ? <div className="chat-error">{error instanceof ApiError && error.status === 409 ? "Claude is still replying in this chat." : <ErrorNote error={error} />}</div> : null}
      {usage && <ChatGate usage={usage} />}
      <form className="chat-composer" onSubmit={(e) => void send(e)}>
        {(s.draft.length > 0 || (question && withQuestion)) && (
          <div className="chat-chips">
            {question && withQuestion && (
              <span className="chat-chip chat-chip-q" data-testid="chat-question-chip">
                <QuestionIcon />
                <span className="chat-chip-text">
                  {question.label}
                  {question.answered ? "" : " (not answered yet)"}
                </span>
                <button type="button" className="chat-chip-x" onClick={() => setWithQuestion(false)} aria-label="Send without the question">
                  ×
                </button>
              </span>
            )}
            {s.draft.map((p, k) => (
              <span className="chat-chip" key={k} data-testid="chat-draft-chip">
                {p.kind === "figure" ? <span className="chat-chip-kind">Figure</span> : <span className="chat-chip-kind">Passage</span>}
                <span className="chat-chip-text">{p.label}</span>
                <button type="button" className="chat-chip-x" onClick={() => dropDraft(k)} aria-label="Remove this passage">
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        {question && !withQuestion && (
          <button type="button" className="btn btn-small btn-ghost chat-add-q" onClick={() => setWithQuestion(true)} data-testid="chat-question-add">
            <QuestionIcon /> Send with the question
          </button>
        )}
        <div className="chat-input-row">
          <textarea
            ref={box}
            className="chat-input"
            rows={2}
            value={input}
            placeholder={s.draft.length ? "Ask about it, or send to have it explained" : "Ask Claude"}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKey}
            aria-label="Your message"
            data-testid="chat-input"
          />
          {busy && chat ? (
            <button type="button" className="btn chat-send" onClick={stop} data-testid="chat-stop">
              Stop
            </button>
          ) : (
            <button type="submit" className="btn btn-primary chat-send" disabled={busy || blocked || (!input.trim() && !s.draft.length)} data-testid="chat-send">
              Send
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

/** Why nothing can be sent just now: no API key, or this month's limit reached (chat.check_limit). */
function ChatGate({ usage }: { usage: ChatUsage }) {
  if (!usage.has_key)
    return (
      <div className="note note-warn chat-gate" role="status" data-testid="chat-needs-key">
        <span>
          Chats need an API key, and Margin has none yet. Add one on the <Link to="/settings/claude">Claude tab of Settings</Link>: a key from the Claude Console organization linked to your plan,
          whose monthly API credits pay for chats. Everything else works without it.
        </span>
      </div>
    );
  if (!usage.over) return null;
  const day = new Date(usage.resets_at).toLocaleDateString(undefined, { day: "numeric", month: "long" });
  return (
    <div className="note note-warn chat-gate" role="status" data-testid="chat-limit">
      <span>
        This month&apos;s chats have cost {fmtUsd(usage.spent_usd)}, which reaches their limit of {fmtUsd(usage.limit_usd)}. They start again on {day}, when the month turns. The limit is on the{" "}
        <Link to="/settings/claude">Claude tab of Settings</Link>.
      </span>
    </div>
  );
}

function RenameForm({ title, onSave, onCancel }: { title: string; onSave: (t: string) => void; onCancel: () => void }) {
  const [t, setT] = useState(title);
  return (
    <form
      className="chat-rename"
      onSubmit={(e) => {
        e.preventDefault();
        if (t.trim()) onSave(t.trim());
      }}
    >
      <input className="input" value={t} onChange={(e) => setT(e.target.value)} aria-label="The chat's title" autoFocus data-testid="chat-rename-input" />
      <button type="submit" className="btn btn-small btn-primary" disabled={!t.trim()}>
        Save
      </button>
      <button type="button" className="btn btn-small" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

// ---------- a message ----------

function Message({ m, unitId, busy, last, onEdit, onRegenerate }: { m: ChatMessage; unitId: number | null; busy: boolean; last: boolean; onEdit: () => void; onRegenerate: () => void }) {
  if (m.role === "user") {
    return (
      <div className="chat-msg chat-msg-user" data-testid="chat-msg" data-role="user">
        {m.question && (
          <div className="chat-msg-q muted small">
            <QuestionIcon /> {m.question.answered ? "With the question, answered" : "With the question, not answered yet"}
          </div>
        )}
        {m.passages.map((p) => (
          <PassageView key={p.id} p={p} unitId={unitId} />
        ))}
        <div className="chat-msg-text">{m.text}</div>
        <div className="chat-msg-actions">
          <button type="button" className="btn btn-small btn-ghost" onClick={onEdit} disabled={busy} data-testid="chat-edit">
            Edit
          </button>
        </div>
      </div>
    );
  }
  const again = () => {
    if (last || window.confirm("Ask again for this reply? The messages after it are removed.")) onRegenerate();
  };
  if (m.role === "error") {
    return (
      <div className="chat-msg chat-msg-error" data-testid="chat-msg" data-role="error">
        <p>{m.text}</p>
        <div className="chat-msg-actions">
          <button type="button" className="btn btn-small" onClick={again} disabled={busy} data-testid="chat-regenerate">
            Try again
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="chat-msg chat-msg-assistant" data-testid="chat-msg" data-role="assistant" data-stopped={m.stopped ? "1" : "0"}>
      {m.text ? <ReplyBody text={m.text} /> : <p className="muted small">Nothing had arrived yet.</p>}
      <div className="chat-msg-actions">
        {m.stopped && <Badge tone="warn">stopped</Badge>}
        <button type="button" className="btn btn-small btn-ghost" onClick={again} disabled={busy} data-testid="chat-regenerate">
          Regenerate
        </button>
      </div>
    </div>
  );
}

/** A reply: Markdown with maths, and any visualisation it drew. */
export function ReplyBody({ text }: { text: string }) {
  const parts = splitViz(text);
  return (
    <div className="chat-reply">
      {parts.map((p, k): ReactNode =>
        p.kind === "md" ? (
          <Markdown key={k}>{p.text}</Markdown>
        ) : p.code === null ? (
          <div key={k} className="viz viz-pending muted small">
            Drawing {p.title ? `"${p.title}"` : "a visualisation"}…
          </div>
        ) : (
          <Viz key={k} code={p.code} title={p.title} />
        ),
      )}
    </div>
  );
}

function PassageView({ p, unitId }: { p: ChatPassage; unitId: number | null }) {
  const where = p.page ? `p. ${p.page}` : null;
  const place =
    p.unit_id !== null && p.start_block !== null ? (
      p.unit_id === unitId ? (
        <button type="button" className="btn btn-small btn-ghost chat-passage-go" onClick={() => showBlock(p.start_block as number)}>
          Show in the text
        </button>
      ) : (
        <Link className="btn btn-small btn-ghost chat-passage-go" to={`/read/${p.unit_id}#b${p.start_block}`}>
          Open in the Reader
        </Link>
      )
    ) : null;
  if (p.kind !== "text") {
    return (
      <figure className="chat-passage chat-passage-figure">
        {p.image_url && <img src={p.image_url} alt={p.quote || "The picture asked about"} loading="lazy" />}
        <figcaption className="muted small">
          {p.quote || "A picture"}
          {where ? ` · ${where}` : ""} {place}
        </figcaption>
      </figure>
    );
  }
  return (
    <blockquote className="chat-passage">
      <Markdown className="chat-passage-text">{p.quote}</Markdown>
      {(where || place) && (
        <div className="muted small chat-passage-meta">
          {where} {place}
        </div>
      )}
    </blockquote>
  );
}

/** Scroll the Reader to one of its blocks and mark it for a moment. */
export function showBlock(i: number): void {
  const el = document.querySelector(`.reader-flow [data-i="${i}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("is-flash");
  window.setTimeout(() => el.classList.remove("is-flash"), 1600);
}

function EditForm({ message, onSave, onCancel }: { message: ChatMessage; onSave: (text: string, remove: number[]) => void; onCancel: () => void }) {
  const [text, setText] = useState(message.text);
  const [removed, setRemoved] = useState<number[]>([]);
  const left = message.passages.filter((p) => !removed.includes(p.id));
  return (
    <form
      className="chat-msg chat-msg-user chat-edit"
      data-testid="chat-edit-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() || left.length) onSave(text.trim(), removed);
      }}
    >
      {left.map((p) => (
        <div key={p.id} className="chat-chip">
          <span className="chat-chip-text">{p.quote || "A picture"}</span>
          <button type="button" className="chat-chip-x" aria-label="Remove this passage" onClick={() => setRemoved([...removed, p.id])}>
            ×
          </button>
        </div>
      ))}
      <textarea className="chat-input" rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label="Your message" autoFocus data-testid="chat-edit-input" />
      <p className="muted small">Sending it again replaces the replies after it.</p>
      <div className="chat-msg-actions">
        <button type="submit" className="btn btn-small btn-primary" disabled={!text.trim() && !left.length} data-testid="chat-edit-save">
          Send again
        </button>
        <button type="button" className="btn btn-small" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** "Ask Claude": opens the panel on a new chat, or the chat list. */
export function ChatOpenButton({ label = "Ask Claude", testid = "chat-open", passages }: { label?: string; testid?: string; passages?: DraftPassage[] }) {
  return (
    <button type="button" className="btn btn-small chat-open-btn" onClick={() => newChat({ passages })} data-testid={testid}>
      <ChatIcon /> {label}
    </button>
  );
}

export function ChatIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />
    </svg>
  );
}
