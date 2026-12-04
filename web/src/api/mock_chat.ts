// Mock of chats and notes (VITE_MOCK=1). Replies are scripted and arrive in pieces, as the
// server's do; Stop keeps what arrived. The fixtures: one chat brought over from Study Reader on
// book 1, chapter 6 (its passage highlighted in unit 601), a note placed in 601 and one that could
// not be placed. What a reply says depends on the message:
//
//   "everything"            a long reply, slow enough to stop partway
//   "visual", "plot", "draw" a reply that starts with an interactive visualisation
//   a figure                a reply about the figure
//   a practice question     a hint before it is answered, the answer after
//   anything else           a short explanation with a formula
//
// A chat still named after its first message gets a title after the first reply, unless it is
// throwaway. Chats have an API key and $3.41 spent this month, unless `?mockchats=nokey` (no key
// until one is saved on the Claude tab of Settings) or `?mockchats=limit` (this month's limit
// reached until it is raised there); the flag is kept in localStorage, `?mockchats=0` clears it.
import type { Api, BookNotes, ChatDetail, ChatEvent, ChatMessage, ChatPassage, ChatPassageIn, ChatQuestion, ChatSummary, ChatUsage, Note, NoteCreate, ReaderBlock, ReaderUnit } from "./types";
import { books, delay, fail, iso, items, newId, pace } from "./mock";
import { mockReader, READER_BOOK, READER_CHAPTER } from "./mock_reader";
import { mockCards } from "./mock_cards";
import { mockApiKeySource, mockChatLimit } from "./mock_learn";

// ---------- state ----------

interface Reply {
  text: string;
  events: ChatEvent[];
  listeners: Set<(e: ChatEvent) => void>;
  timers: number[];
  finished: boolean;
  /** Stop: what arrived is kept. */
  stop: () => void;
}

interface MockChat extends Omit<ChatSummary, "n_messages" | "streaming"> {
  messages: ChatMessage[];
  reply: Reply | null;
  /** Still named after its first message: the "titler" renames it after the first reply. */
  provisional: string | null;
}

const chats: MockChat[] = [];
const notes: Note[] = [];
let replies = 0;

const NEW_TITLE = "New chat";
const DEFAULT_MESSAGE = "Explain this.";

const chapterTitle = (id: number | null) => (id === null ? null : (books.flatMap((b) => b.chapters).find((c) => c.id === id)?.title ?? null));
const bookTitle = (id: number | null) => (id === null ? null : (books.find((b) => b.id === id)?.title ?? null));

function summary(c: MockChat): ChatSummary {
  const { messages, reply, provisional: _p, ...rest } = c;
  return { ...rest, n_messages: messages.length, streaming: !!reply && !reply.finished };
}

function detail(c: MockChat): ChatDetail {
  const live = c.reply && !c.reply.finished ? c.reply : null;
  return { ...summary(c), messages: c.messages, reply: live ? { text: live.text } : null };
}

// ---------- the key and the monthly limit (chat.month_usage, chat.check_limit) ----------

const GATE = "margin.mock.chats";
let gate: string | null = null;
try {
  const q = new URLSearchParams(location.search).get("mockchats");
  if (q === "nokey" || q === "limit") localStorage.setItem(GATE, q);
  if (q === "0") localStorage.removeItem(GATE);
  gate = localStorage.getItem(GATE);
} catch {
  /* no storage: the default */
}
let spent = gate === "limit" ? 50.18 : 3.41;

function usage(): ChatUsage {
  const source = mockApiKeySource();
  const hasKey = gate !== "nokey" || source !== null;
  const now = new Date();
  const limit = mockChatLimit();
  return {
    has_key: hasKey, key_source: hasKey ? (source ?? "env") : null, spent_usd: Math.round(spent * 1e4) / 1e4, limit_usd: limit,
    resets_at: new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString(), over: spent >= limit,
  }; // prettier-ignore
}

/** Why a reply cannot be asked for (the server's saved messages), or null. */
function refused(): { text: string; reason: "key" | "limit"; resets_at: string | null } | null {
  const u = usage();
  if (!u.has_key)
    return {
      reason: "key", resets_at: null,
      text: "Chats need an API key, and Margin has none. Paste one in Settings, on the Claude tab, or set ANTHROPIC_API_KEY where Margin is started. Use a key from the Claude Console organization linked to your Claude plan.",
    }; // prettier-ignore
  if (!u.over) return null;
  const day = new Date(u.resets_at).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  return {
    reason: "limit", resets_at: u.resets_at,
    text: `This month's chats have cost $${u.spent_usd.toFixed(2)}, which reaches their limit of $${u.limit_usd.toFixed(2)}, so this message was not sent. Chats work again on ${day}, when the month turns. To change the limit, see "Most chats may spend a month" in Settings, on the Claude tab.`,
  }; // prettier-ignore
}

const chatOr404 = (id: number): MockChat => chats.find((c) => c.id === id) ?? fail(404, "chat not found");

// ---------- placing passages (anchors.place, in brief) ----------

/** Lower-case letters and digits only, as the server compares quotes with the book's text. */
const reduce = (s: string) =>
  s
    .replace(/\\[a-zA-Z]+/g, "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

async function unitOf(unitId: number): Promise<ReaderUnit> {
  return (await mockReader.readerUnit(unitId)) as ReaderUnit;
}

function placeIn(unit: ReaderUnit, quote: string): { start_block: number; end_block: number } | null {
  const q = reduce(quote);
  if (q.length < 3) return null;
  const shown = unit.blocks.filter((b): b is Exclude<ReaderBlock, { type: "hidden" }> => b.type !== "hidden");
  for (let a = 0; a < shown.length; a++) {
    let text = "";
    for (let z = a; z < shown.length && z < a + 4; z++) {
      text += reduce(shown[z].md);
      if (text.includes(q)) {
        // the quote starts in block a only if it is not found from a+1 on
        return { start_block: shown[a].i, end_block: shown[z].i };
      }
    }
  }
  return null;
}

async function passageOf(p: ChatPassageIn): Promise<ChatPassage> {
  const unit = await unitOf(p.unit_id);
  if (p.kind === "figure") {
    const b = unit.blocks.find((x) => x.i === p.block);
    if (!b) return fail(404, "figure not found");
    if (b.type === "hidden") return fail(403, "That figure is in a passage still held back: answer the question before it first.");
    if (b.type !== "figure") return fail(404, "figure not found");
    return {
      id: newId(), kind: "figure", quote: b.label ?? "Figure", page: b.page, unit_id: p.unit_id, start_block: b.i, start_offset: null, end_block: b.i, end_offset: null,
      image_url: b.image ? mockReader.readerFigureUrl(p.unit_id, b.i) : null,
    }; // prettier-ignore
  }
  const quote = p.quote ?? "";
  if (reduce(quote).length < 3) return fail(422, "Select a longer passage.");
  const at = placeIn(unit, quote);
  return {
    id: newId(), kind: "text", quote, page: p.page ?? null, unit_id: at ? p.unit_id : null, start_block: at?.start_block ?? null, start_offset: at ? 0 : null,
    end_block: at?.end_block ?? null, end_offset: at ? 0 : null, image_url: null,
  }; // prettier-ignore
}

// ---------- fixtures ----------

const IMPORTED_QUOTE = "The idea is to restrict attention to the cases where $B$ is true";

function seed(): void {
  const at = iso(-3 * 86_400_000);
  chats.push({
    id: 9001, book_id: READER_BOOK, book_title: bookTitle(READER_BOOK), chapter_id: READER_CHAPTER, chapter_title: chapterTitle(READER_CHAPTER), card_id: null, item_id: null,
    title: "Why divide by the probability of B", model: "", throwaway: false, imported: true, context: "chapter", created_at: at, updated_at: at, provisional: null, reply: null,
    messages: [
      {
        id: 90011, role: "user", text: "Why do we divide here?", stopped: false, created_at: at, question: null,
        passages: [{ id: 90012, kind: "text", quote: IMPORTED_QUOTE, page: 59, unit_id: 601, start_block: 4, start_offset: 0, end_block: 4, end_offset: 0, image_url: null }],
      },
      {
        id: 90013, role: "assistant", stopped: false, created_at: at, passages: [], question: null,
        text: "Dividing by $\\Pr(B)$ rescales the cases where $B$ holds so that they add up to one. Among those cases, the share where $A$ also holds is\n\n$$\\frac{\\Pr(A \\,\\&\\, B)}{\\Pr(B)}.$$\n\nWithout the division you would have the probability of both, not the probability of $A$ once you know $B$.",
      },
    ],
  }); // prettier-ignore
  notes.push(
    {
      id: 9101, book_id: READER_BOOK, body: "The share of the $B$ cases that are also $A$ cases. **Not** the same as $\\Pr(B \\mid A)$.", quote: "That share is the probability of $A$ and $B$ together, divided by the probability of $B$",
      page: 59, unit_id: 601, start_block: 4, start_offset: 0, end_block: 4, end_offset: 0, unit_title: "6.1 Conditional probability", chapter_id: READER_CHAPTER, chapter_title: chapterTitle(READER_CHAPTER),
      created_at: at, updated_at: at,
    },
    {
      id: 9102, book_id: READER_BOOK, body: "Check this against the exercise at the end of the chapter.", quote: "a passage the new transcription no longer has in these words", page: 58, unit_id: null,
      start_block: null, start_offset: null, end_block: null, end_offset: null, unit_title: null, chapter_id: null, chapter_title: null, created_at: at, updated_at: at,
    },
  ); // prettier-ignore
}
seed();

// ---------- the scripted replies ----------

const VIZ = `Here are the six faces, with the condition applied:

\`\`\`visualization The even faces of a die
<style>
  .faces { display: flex; gap: 8px; flex-wrap: wrap; font-family: system-ui, sans-serif; color: var(--fg); }
  .face { width: 46px; height: 46px; border: 2px solid var(--border); border-radius: 8px; display: grid; place-items: center; font-size: 20px; }
  .face.on { border-color: var(--series-1); background: color-mix(in srgb, var(--series-1) 18%, transparent); }
  .face.six.on { border-color: var(--series-2); }
  .controls { margin-top: 10px; display: flex; gap: 8px; align-items: center; font: 14px system-ui, sans-serif; color: var(--muted); }
  .read { margin-top: 8px; font: 15px system-ui, sans-serif; color: var(--fg); }
</style>
<div class="faces" id="faces"></div>
<div class="controls"><label><input type="checkbox" id="even" checked> only even results</label></div>
<div class="read" id="read"></div>
<script>
  const faces = document.getElementById("faces"), read = document.getElementById("read"), even = document.getElementById("even");
  function draw() {
    faces.innerHTML = "";
    let kept = 0;
    for (let k = 1; k <= 6; k++) {
      const on = !even.checked || k % 2 === 0;
      if (on) kept++;
      const d = document.createElement("div");
      d.className = "face" + (on ? " on" : "") + (k === 6 ? " six" : "");
      d.textContent = k;
      faces.appendChild(d);
    }
    read.textContent = "Cases kept: " + kept + ". Chance of a six among them: 1 in " + kept + ".";
  }
  even.addEventListener("change", draw);
  draw();
</script>
\`\`\`

Untick the box to see all six faces again: a six is then one case in six, and with the condition it is one in three.`;

const SHORT =
  "Conditioning narrows the cases to those where the condition holds. Knowing the result is even leaves $\\{2, 4, 6\\}$, so\n\n$$\\Pr(6 \\mid \\text{even}) = \\frac{1/6}{1/2} = \\frac13.$$\n\nThe definition does the same with probabilities in place of counts, which is why it still works when the cases are not equally likely.";

const LONG = Array.from(
  { length: 6 },
  (_v, k) =>
    `${k + 1}. ${["Start from the cases.", "Keep those where the condition holds.", "Count, or add up their probabilities.", "Divide by the total of what was kept.", "Check the answer is between 0 and 1.", "Compare it with the probability before you knew anything."][k]} This step matters because conditioning only ever removes cases; it never adds any, so every share is taken of a smaller whole than before.`,
).join("\n\n");

function scriptFor(c: MockChat, text: string, passages: ChatPassage[], question: ChatQuestion | null): string {
  if (/everything/i.test(text)) return LONG;
  if (/visual|plot|draw/i.test(text)) return VIZ;
  const fig = passages.find((p) => p.kind === "figure");
  if (fig) return `${fig.quote} draws all the cases as a rectangle. The circle for $B$ is what is left once you know $B$; the part of it the $A$ circle covers is $\\Pr(A \\mid B)$.`;
  if (question) {
    return question.answered
      ? "You have answered it, so here is the working: list the cases, keep those where the condition holds, and take the share of them that satisfy the question. The answer shown under the question comes out of exactly that count."
      : "A hint rather than the answer: write down the cases the condition leaves you with, and ask what share of them the question picks out.";
  }
  void c;
  return SHORT;
}

// ---------- a reply on its way ----------

function emit(r: Reply, e: ChatEvent): void {
  if (e.type === "delta") r.text += e.text;
  r.events.push(e);
  r.listeners.forEach((l) => l(e));
}

function listen(r: Reply, on: (e: ChatEvent) => void): Promise<void> {
  return new Promise((resolve) => {
    const l = (e: ChatEvent) => {
      on(e);
      if (e.type === "end") {
        r.listeners.delete(l);
        resolve();
      }
    };
    // What came before, then what comes: a page that joins late sees all of it.
    const backlog = [...r.events];
    window.setTimeout(() => {
      for (const e of backlog) {
        l(e);
        if (e.type === "end") return;
      }
      r.listeners.add(l);
    }, 0);
  });
}

function start(c: MockChat, user: ChatMessage, on: (e: ChatEvent) => void): Promise<void> {
  if (c.reply && !c.reply.finished) fail(409, "Claude is still replying in this chat.");
  const r: Reply = { text: "", events: [], listeners: new Set(), timers: [], finished: false, stop: () => undefined };
  c.reply = r;
  emit(r, { type: "user", message: structuredClone(user) });
  const no = refused();
  if (no) {
    // Refused before any request: the message is kept, with the reason saved after it.
    r.timers.push(
      window.setTimeout(() => {
        const m: ChatMessage = { id: newId(), role: "error", text: no.text, stopped: false, created_at: iso(), passages: [], question: null };
        c.messages.push(m);
        emit(r, { type: "error", message: structuredClone(m), reason: no.reason, resets_at: no.resets_at });
        r.finished = true;
        emit(r, { type: "end" });
      }, 30),
    );
    return listen(r, on);
  }
  const script = scriptFor(c, user.text, user.passages, user.question);
  const pieces = script.match(/\S+\s*/g) ?? [script];
  const step = (/everything/i.test(user.text) ? 90 : 18) * pace.scale;
  let t = 0;
  const later = (ms: number, fn: () => void) => r.timers.push(window.setTimeout(fn, (t += ms)));
  const finish = (message: ChatMessage, type: "done" | "stopped") => {
    c.messages.push(message);
    c.updated_at = iso();
    emit(r, { type, message: structuredClone(message) });
  };
  const end = () => {
    r.finished = true;
    emit(r, { type: "end" });
  };
  for (const piece of pieces) later(step, () => emit(r, { type: "delta", text: piece }));
  later(step, () => {
    replies++;
    spent += 0.04 + script.length / 1e5;
    finish({ id: newId(), role: "assistant", text: script, stopped: false, created_at: iso(), passages: [], question: null }, "done");
    if (c.provisional !== null && !c.throwaway && c.title === c.provisional) {
      c.provisional = null;
      c.title = user.passages.some((p) => p.kind === "figure") ? "Reading the diagram of cases" : replies % 2 ? "Conditioning on what is known" : "Restricting to the cases that count";
      emit(r, { type: "title", title: c.title });
    } else c.provisional = null;
    end();
  });
  r.stop = () => {
    r.timers.forEach((x) => window.clearTimeout(x));
    spent += 0.02;
    finish({ id: newId(), role: "assistant", text: r.text, stopped: true, created_at: iso(), passages: [], question: null }, "stopped");
    end();
  };
  return listen(r, on);
}

// ---------- the API ----------

function checkQuestion(q: { card_id?: number | null; item_id?: number | null }): void {
  if (q.item_id !== undefined && q.item_id !== null) {
    const it = items[q.item_id] ?? fail(404, "item not found");
    if (it.sealed) fail(403, "Questions of an unseen test cannot be discussed in a chat: their results measure what you remember on your own.");
  }
}

function provisionalTitle(text: string, passages: ChatPassage[]): string {
  const first = passages[0];
  const t = text !== DEFAULT_MESSAGE || !first ? text : first.quote || "A picture";
  return t.replace(/\$+/g, "").replace(/\s+/g, " ").slice(0, 70) || NEW_TITLE;
}

type ChatApi = Pick<
  Api,
  | "chats" | "createChat" | "chat" | "patchChat" | "deleteChat" | "sendChat" | "followChat" | "stopChat" | "regenerateChat" | "editChatMessage" | "chatUsage"
  | "unitMarks" | "bookNotes" | "exportNotes" | "createNote" | "patchNote" | "deleteNote"
>; // prettier-ignore

export const mockChat: ChatApi = {
  chats: (query = {}) => {
    const list = chats
      .filter((c) => !c.throwaway)
      .filter((c) => (query.book_id === undefined || c.book_id === query.book_id) && (query.card_id === undefined || c.card_id === query.card_id) && (query.item_id === undefined || c.item_id === query.item_id))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
    return delay({ chats: list.map(summary) });
  },

  createChat: async (body) => {
    let bookId = body.book_id ?? null;
    let chapterId = body.chapter_id ?? null;
    if (body.unit_id) {
      const u = await unitOf(body.unit_id);
      bookId = u.book_id;
      chapterId = u.chapter_id;
    }
    if (body.card_id) {
      const card = await mockCards.card(body.card_id);
      bookId = bookId ?? card.book_id;
    }
    if (body.item_id) {
      checkQuestion({ item_id: body.item_id });
      bookId = items[body.item_id].view.book_id ?? 1;
    }
    const now = iso();
    const c: MockChat = {
      id: newId(), book_id: bookId, book_title: bookTitle(bookId), chapter_id: chapterId, chapter_title: chapterTitle(chapterId), card_id: body.card_id ?? null, item_id: body.item_id ?? null,
      title: body.title?.trim() || NEW_TITLE, model: body.model ?? "", throwaway: !!body.throwaway, imported: false, context: bookId === null ? "none" : chapterId !== null ? "chapter" : "book",
      created_at: now, updated_at: now, messages: [], reply: null, provisional: null,
    }; // prettier-ignore
    chats.push(c);
    return delay(detail(c));
  },

  chat: (id) => delay(detail(chatOr404(id)), 60),

  patchChat: (id, body) => {
    const c = chatOr404(id);
    if (body.title !== undefined) {
      const t = body.title.replace(/\s+/g, " ").trim();
      if (!t) fail(422, "A chat needs a title.");
      c.title = t;
      c.provisional = null;
    }
    if (body.model !== undefined) c.model = body.model;
    if (body.throwaway === false && c.throwaway) {
      c.throwaway = false;
      if (c.messages.some((m) => m.role === "assistant") && c.title === c.provisional) c.title = "Conditioning on what is known";
      c.provisional = null;
    } else if (body.throwaway !== undefined) c.throwaway = body.throwaway;
    return delay(detail(c));
  },

  deleteChat: (id) => {
    const c = chatOr404(id);
    if (c.reply && !c.reply.finished) c.reply.stop();
    chats.splice(chats.indexOf(c), 1);
    return delay({ deleted: true });
  },

  sendChat: async (id, body, on) => {
    const c = chatOr404(id);
    if (c.reply && !c.reply.finished) fail(409, "Claude is still replying in this chat.");
    const text = body.text.trim();
    if (!text && !body.passages?.length) fail(422, "Write a message, or choose a passage to ask about.");
    if (body.question) checkQuestion(body.question);
    const passages = await Promise.all((body.passages ?? []).map(passageOf));
    const user: ChatMessage = { id: newId(), role: "user", text: text || DEFAULT_MESSAGE, stopped: false, created_at: iso(), passages, question: body.question ?? null };
    if (!c.messages.length && c.title === NEW_TITLE) {
      c.title = provisionalTitle(user.text, passages);
      c.provisional = c.title;
    }
    c.messages.push(user);
    c.updated_at = iso();
    return start(c, user, on);
  },

  followChat: (id, on) => {
    const c = chatOr404(id);
    if (!c.reply) {
      window.setTimeout(() => on({ type: "end" }), 0);
      return Promise.resolve();
    }
    return listen(c.reply, on);
  },

  stopChat: (id) => {
    const c = chatOr404(id);
    if (!c.reply || c.reply.finished) return delay({ stopped: false });
    c.reply.stop();
    return delay({ stopped: true }, 40);
  },

  regenerateChat: (id, messageId, on) => {
    const c = chatOr404(id);
    if (c.reply && !c.reply.finished) fail(409, "Claude is still replying in this chat.");
    const k = c.messages.findIndex((m) => m.id === messageId);
    if (k === -1) fail(404, "message not found");
    if (c.messages[k].role === "user") fail(422, "Regenerate a reply, not a message of yours (edit that instead).");
    let u = k - 1;
    while (u >= 0 && c.messages[u].role !== "user") u--;
    if (u === -1) fail(422, "There is no message before this reply.");
    c.messages.splice(u + 1);
    return start(c, c.messages[u], on);
  },

  editChatMessage: async (id, messageId, body, on) => {
    const c = chatOr404(id);
    if (c.reply && !c.reply.finished) fail(409, "Claude is still replying in this chat.");
    const k = c.messages.findIndex((m) => m.id === messageId);
    if (k === -1) fail(404, "message not found");
    const m = c.messages[k];
    if (m.role !== "user") fail(422, "Only your own messages can be edited.");
    const added = await Promise.all((body.passages ?? []).map(passageOf));
    const kept = m.passages.filter((p) => !(body.remove_passages ?? []).includes(p.id));
    const text = body.text.trim() || (kept.length + added.length ? DEFAULT_MESSAGE : "");
    if (!text) fail(422, "Write a message, or keep a passage to ask about.");
    c.messages.splice(k + 1);
    Object.assign(m, { text, passages: [...kept, ...added], question: body.question !== undefined ? body.question : m.question });
    return start(c, m, on);
  },

  chatUsage: () => delay(usage()),

  unitMarks: (unitId) => {
    const passages = chats
      .flatMap((c) => c.messages.flatMap((m) => m.passages.filter((p) => p.kind === "text" && p.unit_id === unitId).map((p) => ({ p, c }))))
      .map(({ p, c }) => ({ id: p.id, chat_id: c.id, chat_title: c.title, quote: p.quote, start_block: p.start_block, start_offset: p.start_offset, end_block: p.end_block, end_offset: p.end_offset }));
    return delay({ unit_id: unitId, passages, notes: notes.filter((n) => n.unit_id === unitId) });
  },

  bookNotes: (bookId) => {
    const mine = notes.filter((n) => n.book_id === bookId);
    const out: BookNotes = {
      book_id: bookId,
      title: bookTitle(bookId) ?? "Book",
      notes: mine.filter((n) => n.unit_id !== null).sort((a, b) => (a.unit_id ?? 0) - (b.unit_id ?? 0) || (a.start_block ?? 0) - (b.start_block ?? 0) || a.id - b.id),
      unplaced: mine.filter((n) => n.unit_id === null).sort((a, b) => (a.page ?? 1e9) - (b.page ?? 1e9) || a.id - b.id),
    };
    return delay(out);
  },

  exportNotes: async (bookId) => {
    const b = await mockChat.bookNotes(bookId);
    const lines = [`# Notes on ${b.title}`, ""];
    let chapter: string | null = null;
    let unit: string | null = null;
    const one = (n: Note) => {
      if (n.quote) lines.push(`> ${n.quote.replace(/\s+/g, " ")}${n.page ? ` (p. ${n.page})` : ""}`, "");
      if (n.body.trim()) lines.push(n.body.trim(), "");
    };
    for (const n of b.notes) {
      if (n.chapter_title !== chapter) {
        chapter = n.chapter_title;
        unit = null;
        lines.push(`## ${chapter}`, "");
      }
      if (n.unit_title !== unit && n.unit_title !== chapter) {
        unit = n.unit_title;
        lines.push(`### ${unit}`, "");
      }
      one(n);
    }
    if (b.unplaced.length) {
      lines.push("## Not placed in the text", "");
      b.unplaced.forEach(one);
    }
    return { filename: `${b.title.replace(/[\\/:*?"<>|]+/g, " ")} notes.md`, markdown: `${lines.join("\n").trimEnd()}\n` };
  },

  createNote: async (body: NoteCreate) => {
    if (reduce(body.quote).length < 3) fail(422, "Select a longer passage.");
    const u = await unitOf(body.unit_id);
    const at = placeIn(u, body.quote);
    const now = iso();
    const n: Note = {
      id: newId(), book_id: u.book_id, body: body.body ?? "", quote: body.quote, page: body.page ?? null, unit_id: at ? u.id : null, start_block: at?.start_block ?? null, start_offset: at ? 0 : null,
      end_block: at?.end_block ?? null, end_offset: at ? 0 : null, unit_title: at ? u.title : null, chapter_id: at ? u.chapter_id : null, chapter_title: at ? u.chapter_title : null, created_at: now, updated_at: now,
    }; // prettier-ignore
    notes.push(n);
    return delay(n);
  },

  patchNote: (id, body) => {
    const n = notes.find((x) => x.id === id) ?? fail(404, "note not found");
    n.body = body.body;
    n.updated_at = iso();
    return delay(n);
  },

  deleteNote: (id) => {
    const k = notes.findIndex((x) => x.id === id);
    if (k === -1) fail(404, "note not found");
    notes.splice(k, 1);
    return delay({ deleted: true });
  },
};
