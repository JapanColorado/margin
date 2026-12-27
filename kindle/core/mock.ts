// A stand-in Margin server for the Kindle app's tests: the web app's in-memory mock (web/src/api/mock_api.ts) over
// HTTP, on a free port that it prints.
import { createServer } from "node:http";
import { mockApi } from "../../web/src/api/mock_api";
import type { Note, ReaderUnit, UnitMarks } from "../../web/src/api/types";
import { reduce } from "../../web/src/chat/text";

const api = mockApi as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
type Route = [method: string, path: RegExp, call: (m: string[], body: never, query: URLSearchParams) => Promise<unknown>];
const n = Number;

/** The web's mock places a passage in its blocks alone; the server says at which characters too (anchors.py). */
async function placed<T extends Partial<Pick<Note, "unit_id" | "quote" | "start_block" | "end_block">>>(m: T): Promise<T> {
  if (m.unit_id == null || m.start_block == null || !m.quote) return m;
  const { blocks } = (await api.readerUnit(m.unit_id)) as ReaderUnit;
  const want = reduce(m.quote);
  const text = (k: number | null | undefined) => [...(blocks.find((b) => b.i === k)?.md ?? "")];
  // It may begin a block too early (the heading before a paragraph).
  if (reduce(text(m.end_block).join("")).includes(want)) m = { ...m, start_block: m.end_block };
  const [first, last] = [text(m.start_block), text(m.end_block)];
  const from = first.findIndex((_, k) => reduce(first.slice(k).join("")).startsWith(m.start_block === m.end_block ? want : want.slice(0, 12)));
  const to = last.findIndex((_, k) => reduce(last.slice(0, k + 1).join("")).endsWith(m.start_block === m.end_block ? want : want.slice(-12)));
  // From the last character that still begins it: spaces and marks before it are not part of it.
  let start = Math.max(from, 0);
  while (from >= 0 && reduce(first.slice(start + 1).join("")).startsWith(want.slice(0, 40))) start++;
  return { ...m, start_offset: start, end_offset: to < 0 ? last.length : to + 1 };
}

const routes: Route[] = [
  ["GET", /^\/api\/today$/, () => api.today()],
  ["GET", /^\/api\/settings$/, () => api.settings()],
  ["GET", /^\/api\/books\/(\d+)$/, ([id]) => api.book(n(id))],
  ["GET", /^\/api\/chapters\/(\d+)\/reader$/, ([id]) => api.readerContents(n(id))],
  ["GET", /^\/api\/reader\/units\/(\d+)$/, ([id]) => api.readerUnit(n(id))],
  ["POST", /^\/api\/reader\/items\/(\d+)\/answer$/, ([id], b) => api.readerAnswer(n(id), b)],
  ["POST", /^\/api\/reader\/units\/(\d+)\/done$/, ([id], b: { seconds: number }) => api.readerDone(n(id), b.seconds)],
  ["GET", /^\/api\/practice\/next$/, (_m, _b, q) => api.practiceNext({ decks: q.getAll("deck").map(n), books: q.getAll("book").map(n) })],
  ["GET", /^\/api\/practice\/scopes$/, () => api.practiceScopes()],
  ["POST", /^\/api\/items\/(\d+)\/report$/, ([id], b) => api.reportItem(n(id), b)],
  ["POST", /^\/api\/cards\/(\d+)\/report$/, ([id], b) => api.reportCard(n(id), b)],
  ["PATCH", /^\/api\/cards\/(\d+)$/, ([id], b) => api.editCard(n(id), b)],
  ["GET", /^\/api\/reader\/units\/(\d+)\/marks$/, async ([id]) => {
    const m = (await api.unitMarks(n(id))) as UnitMarks;
    return { ...m, notes: await Promise.all(m.notes.map(placed)), passages: await Promise.all(m.passages.map((p) => placed({ ...p, unit_id: n(id) }))) };
  }],
  ["GET", /^\/api\/books\/(\d+)\/notes$/, ([id]) => api.bookNotes(n(id))],
  ["POST", /^\/api\/notes$/, async (_m, b) => placed((await api.createNote(b)) as Note)],
  ["PATCH", /^\/api\/notes\/(\d+)$/, async ([id], b) => placed((await api.patchNote(n(id), b)) as Note)],
  ["DELETE", /^\/api\/notes\/(\d+)$/, ([id]) => api.deleteNote(n(id))],
  ["GET", /^\/api\/chats\/usage$/, () => api.chatUsage()],
  ["GET", /^\/api\/chats$/, (_m, _b, q) => api.chats(q.get("book_id") ? { book_id: n(q.get("book_id")) } : {})],
  ["POST", /^\/api\/chats$/, (_m, b) => api.createChat(b)],
  ["GET", /^\/api\/chats\/(\d+)$/, ([id]) => api.chat(n(id))],
  ["DELETE", /^\/api\/chats\/(\d+)$/, ([id]) => api.deleteChat(n(id))],
  ["POST", /^\/api\/chats\/(\d+)\/stop$/, ([id]) => api.stopChat(n(id))],
  ["POST", /^\/api\/items\/(\d+)\/answer$/, ([id], b) => api.answer(n(id), b)],
  ["POST", /^\/api\/attempts\/(\d+)\/spot-check$/, ([id], b) => api.spotCheck(n(id), b)],
  ["POST", /^\/api\/cards\/(\d+)\/answer$/, ([id], b) => api.answerCard(n(id), b)],
  ["POST", /^\/api\/cards\/(\d+)\/reveal$/, ([id], b) => api.revealCard(n(id), b)],
  ["POST", /^\/api\/cards\/reviews\/(\d+)\/rate$/, ([id], b) => api.rateCardReview(n(id), b)],
];

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const [address, query] = (req.url ?? "").split("?");
    const path = decodeURIComponent(address);
    // A reply, as the server streams it.
    const talk = path.match(/^\/api\/chats\/(\d+)\/(messages|stream)$/);
    if (talk) {
      const on = (e: { type: string }) => {
        if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`: keep-alive\n\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      };
      try {
        await (talk[2] === "stream" ? api.followChat(n(talk[1]), on) : api.sendChat(n(talk[1]), JSON.parse(body), on));
        return res.end();
      } catch (e) {
        return res.writeHead((e as { status?: number }).status ?? 500, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: (e as Error).message }));
      }
    }
    const send = (status: number, v: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    for (const [method, re, call] of routes) {
      const m = path.match(re);
      if (m && method === req.method) {
        try {
          return send(200, await call(m.slice(1), (body ? JSON.parse(body) : {}) as never, new URLSearchParams(query)));
        } catch (e) {
          return send((e as { status?: number }).status ?? 500, { detail: (e as Error).message });
        }
      }
    }
    send(404, { detail: `no route: ${req.method} ${path}` });
  });
});
server.listen(0, "127.0.0.1", () => console.log((server.address() as { port: number }).port));
