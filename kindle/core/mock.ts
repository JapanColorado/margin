// A stand-in Margin server for the Kindle app's tests: the web app's in-memory mock (web/src/api/mock_api.ts) over
// HTTP, on a free port that it prints.
import { createServer } from "node:http";
import { mockApi } from "../../web/src/api/mock_api";

const api = mockApi as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
type Route = [method: string, path: RegExp, call: (m: string[], body: never) => Promise<unknown>];
const n = Number;
const routes: Route[] = [
  ["GET", /^\/api\/today$/, () => api.today()],
  ["GET", /^\/api\/settings$/, () => api.settings()],
  ["GET", /^\/api\/books\/(\d+)$/, ([id]) => api.book(n(id))],
  ["GET", /^\/api\/chapters\/(\d+)\/reader$/, ([id]) => api.readerContents(n(id))],
  ["GET", /^\/api\/reader\/units\/(\d+)$/, ([id]) => api.readerUnit(n(id))],
  ["POST", /^\/api\/reader\/items\/(\d+)\/answer$/, ([id], b) => api.readerAnswer(n(id), b)],
  ["POST", /^\/api\/reader\/units\/(\d+)\/done$/, ([id], b: { seconds: number }) => api.readerDone(n(id), b.seconds)],
  ["GET", /^\/api\/practice\/next$/, () => api.practiceNext({})],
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
    const path = decodeURIComponent((req.url ?? "").split("?")[0]);
    const send = (status: number, v: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    for (const [method, re, call] of routes) {
      const m = path.match(re);
      if (m && method === req.method) {
        try {
          return send(200, await call(m.slice(1), (body ? JSON.parse(body) : {}) as never));
        } catch (e) {
          return send((e as { status?: number }).status ?? 500, { detail: (e as Error).message });
        }
      }
    }
    send(404, { detail: `no route: ${req.method} ${path}` });
  });
});
server.listen(0, "127.0.0.1", () => console.log((server.address() as { port: number }).port));
