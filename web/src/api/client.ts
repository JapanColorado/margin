import { SignedOutError } from "./auth";
import { Api, ApiError, ChatEvent, PracticeScope } from "./types";

/**
 * Behind Cloudflare Access, an expired login is answered by Access, not the server: a redirect to
 * its login page on another origin, which fetch cannot follow, so the call fails as if the network
 * had. One probe that does not follow redirects tells the two apart.
 */
async function accessLoginExpired(): Promise<boolean> {
  try {
    const r = await fetch("/api/health", { redirect: "manual", cache: "no-store" });
    return r.type === "opaqueredirect";
  } catch {
    return false;
  }
}

/** The response to a request, or the error it is (thrown) when there is no answer or a refusal. */
async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const init: RequestInit = { method, headers: {} };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body instanceof Blob) {
    // A piece of a file sent as it is (an Anki upload, api/anki.py).
    (init.headers as Record<string, string>)["Content-Type"] = "application/octet-stream";
    init.body = body;
  } else if (body !== undefined) {
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (!offline && (await accessLoginExpired())) throw new SignedOutError();
    // Status 0 is "no answer at all": the server is down, or this device is offline.
    throw new ApiError(0, offline ? "This device is offline." : "Cannot reach the Margin server.");
  }
  if (!res.ok) {
    // Access itself refusing (not the server, whose every refusal is JSON).
    if ((res.status === 401 || res.status === 403) && !(res.headers.get("content-type") || "").includes("json")) throw new SignedOutError();
    let detail = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (typeof data?.detail === "string") detail = data.detail;
      else if (Array.isArray(data?.detail)) {
        // FastAPI validation errors: [{loc, msg, type}]
        detail = data.detail.map((d: { msg?: string }) => d.msg ?? JSON.stringify(d)).join("; ");
      } else if (data?.detail) detail = JSON.stringify(data.detail);
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, detail);
  }
  return res;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * A chat reply's server-sent events, handed to `on` as they arrive; settles after "end". A
 * connection that drops before then is followed again from the reply's start (the server keeps
 * writing it whatever the connection does), so `on` may see the events a second time: "user"
 * and "delta" restart the reply's text.
 */
async function events(method: string, path: string, body: unknown, on: (e: ChatEvent) => void, chatId: number): Promise<void> {
  let res = await send(method, path, body);
  for (let tries = 0; ; tries++) {
    if (await readEvents(res, on)) return;
    if (tries >= 3) throw new ApiError(0, "The connection to the server dropped while the reply was coming.");
    res = await send("GET", `/api/chats/${chatId}/stream`);
  }
}

/** True once "end" has been read. */
async function readEvents(res: Response, on: (e: ChatEvent) => void): Promise<boolean> {
  if (!res.body) return false;
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return false;
      buf += value;
      let cut: number;
      while ((cut = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data: "))
          .map((l) => l.slice(6))
          .join("\n");
        if (!data) continue; // a keep-alive
        const ev = JSON.parse(data) as ChatEvent;
        on(ev);
        if (ev.type === "end") return true;
      }
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

const get = <T>(p: string) => request<T>("GET", p);
const post = <T>(p: string, b?: unknown) => request<T>("POST", p, b ?? {});
const patch = <T>(p: string, b: unknown) => request<T>("PATCH", p, b);
const put = <T>(p: string, b: unknown) => request<T>("PUT", p, b);
const del = <T>(p: string) => request<T>("DELETE", p);
const q = (params: Record<string, string | number | boolean | undefined>) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};

// Cards (docs/api.md, "Cards"). Scope parameters repeat: ?deck=1&deck=2.
function cardQuery(params: object): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    for (const x of Array.isArray(v) ? v : [v]) {
      if (x !== undefined && x !== null && x !== "") parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(x))}`);
    }
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

/** A Practice scope as the query's repeated keys. */
const practiceQuery = (s: PracticeScope) => ({ deck: s.decks, book: s.books, chapter: s.chapters, tag: s.tags, node: s.nodes });

type CardsApi = Pick<
  Api,
  | "decks"
  | "createDeck"
  | "renameDeck"
  | "deleteDeck"
  | "cards"
  | "cardTags"
  | "card"
  | "createCard"
  | "editCard"
  | "deleteCard"
  | "bulkCards"
  | "cardScopes"
  | "nextCard"
  | "answerCard"
  | "revealCard"
  | "rateCardReview"
  | "cardStats"
  | "rewards"
  | "rewardsFinished"
  | "uploadMedia"
  | "cardFsrs"
  | "optimizeFsrs"
  | "resetFsrs"
>;

const cardsHttp: CardsApi = {
  decks: () => get("/api/decks"),
  createDeck: (name) => post("/api/decks", { name }),
  renameDeck: (id, name) => patch(`/api/decks/${id}`, { name }),
  deleteDeck: (id) => del(`/api/decks/${id}`),
  cards: (query = {}) => get(`/api/cards${cardQuery(query)}`),
  cardTags: () => get("/api/cards/tags"),
  card: (id) => get(`/api/cards/${id}`),
  createCard: (body) => post("/api/cards", body),
  editCard: (id, body) => patch(`/api/cards/${id}`, body),
  deleteCard: (id) => del(`/api/cards/${id}`),
  bulkCards: (body) => post("/api/cards/bulk", body),
  cardScopes: () => get("/api/cards/scopes"),
  nextCard: (scope = {}, opts = {}) => get(`/api/cards/practice/next${cardQuery({ ...scope, ...opts })}`),
  answerCard: (id, body) => post(`/api/cards/${id}/answer`, body),
  revealCard: (id, body = {}) => post(`/api/cards/${id}/reveal`, body),
  rateCardReview: (reviewId, body) => post(`/api/cards/reviews/${reviewId}/rate`, body),
  cardStats: (scope = {}) => get(`/api/cards/stats${cardQuery(scope)}`),
  rewards: (since) => get(`/api/rewards${cardQuery({ since })}`),
  rewardsFinished: (body) => post("/api/rewards/finished", body),
  uploadMedia: (file, filename) => {
    const form = new FormData();
    form.append("file", file, filename ?? (file instanceof File ? file.name : "image"));
    return post("/api/media", form);
  },
  cardFsrs: () => get("/api/cards/fsrs"),
  optimizeFsrs: () => post("/api/cards/fsrs/optimize"),
  resetFsrs: () => post("/api/cards/fsrs/reset"),
};

// Questions (docs/api.md, "Questions"): the browser's additions, error reports, drafts, Anki.
type QuestionsApi = Pick<
  Api,
  | "cardIds"
  | "reportCard"
  | "resolveCardReports"
  | "undoRewrite"
  | "deckDrafts"
  | "draftSources"
  | "createDraft"
  | "deckDraft"
  | "changeDraft"
  | "changeDraftItem"
  | "askDraft"
  | "retryDraft"
  | "saveDraft"
  | "discardDraft"
  | "ankiImports"
  | "createAnkiImport"
  | "sendAnkiChunk"
  | "finishAnkiImport"
  | "startAnkiImport"
  | "ankiImport"
  | "deleteAnkiImport"
>;

const questionsHttp: QuestionsApi = {
  cardIds: (query = {}) => get(`/api/cards/ids${cardQuery(query)}`),
  reportCard: (id, body) => post(`/api/cards/${id}/report`, body),
  resolveCardReports: (id) => post(`/api/cards/${id}/report/resolve`),
  undoRewrite: (id) => post(`/api/cards/${id}/undo-rewrite`),
  deckDrafts: () => get("/api/deck-drafts"),
  draftSources: () => get("/api/deck-drafts/sources"),
  createDraft: (body) => post("/api/deck-drafts", body),
  deckDraft: (id) => get(`/api/deck-drafts/${id}`),
  changeDraft: (id, body) => patch(`/api/deck-drafts/${id}`, body),
  changeDraftItem: (id, itemId, body) => patch(`/api/deck-drafts/${id}/items/${itemId}`, body),
  askDraft: (id, feedback) => post(`/api/deck-drafts/${id}/ask`, { feedback }),
  retryDraft: (id) => post(`/api/deck-drafts/${id}/retry`),
  saveDraft: (id) => post(`/api/deck-drafts/${id}/save`),
  discardDraft: (id) => del(`/api/deck-drafts/${id}`),
  ankiImports: () => get("/api/anki/imports"),
  createAnkiImport: (body) => post("/api/anki/imports", body),
  sendAnkiChunk: (id, offset, chunk) => put(`/api/anki/imports/${id}/chunk${q({ offset })}`, chunk),
  finishAnkiImport: (id) => post(`/api/anki/imports/${id}/finish`),
  startAnkiImport: (id, body) => post(`/api/anki/imports/${id}/start`, body),
  ankiImport: (id) => get(`/api/anki/imports/${id}`),
  deleteAnkiImport: (id) => del(`/api/anki/imports/${id}`),
};

export const httpApi: Api = {
  ...cardsHttp,
  ...questionsHttp,
  health: () => get("/api/health"),
  usage: () => get("/api/usage"),
  memoryModel: () => get("/api/memory-model"),
  fitMemoryModel: () => post("/api/memory-model/fit"),
  resetMemoryModel: () => post("/api/memory-model/reset"),

  books: () => get("/api/books"),
  uploadBook: (file) => {
    const fd = new FormData();
    fd.append("file", file);
    return request("POST", "/api/books", fd);
  },
  book: (id) => get(`/api/books/${id}`),
  deleteBook: (id) => del(`/api/books/${id}`),
  build: (bookId, body) => post(`/api/books/${bookId}/build`, body),
  patchChapter: (id, body) => patch(`/api/chapters/${id}`, body),
  jobs: () => get("/api/jobs"),
  job: (id) => get(`/api/jobs/${id}`),
  cancelJob: (id) => post(`/api/jobs/${id}/cancel`),
  resumeJob: (id) => post(`/api/jobs/${id}/resume`),
  pageImageUrl: (bookId, page) => `/api/books/${bookId}/pages/${page}/image`,
  pagePlace: (bookId, page) => get(`/api/books/${bookId}/pages/${page}/place`),
  chunk: (id) => get(`/api/chunks/${id}`),

  chapter: (id) => get(`/api/chapters/${id}`),
  item: (itemId) => get(`/api/items/${itemId}`),
  answer: (itemId, body) => post(`/api/items/${itemId}/answer`, body),

  readerContents: (chapterId) => get(`/api/chapters/${chapterId}/reader`),
  readerUnit: (unitId) => get(`/api/reader/units/${unitId}`),
  readerExcerpt: (unitId) => get(`/api/reader/units/${unitId}/excerpt`),
  readerFigureUrl: (unitId, block) => `/api/reader/units/${unitId}/figures/${block}`,
  readerAnswer: (itemId, body) => post(`/api/reader/items/${itemId}/answer`, body),
  readerDone: (unitId, seconds) => post(`/api/reader/units/${unitId}/done`, { seconds }),
  spotCheck: (attemptId, body) => post(`/api/attempts/${attemptId}/spot-check`, body),
  reportItem: (itemId, body) => post(`/api/items/${itemId}/report`, body),

  studyComplete: (chapterId) => post(`/api/chapters/${chapterId}/study-complete`),

  sealedTests: () => get("/api/sealed-tests"),
  startTest: (id, body) => post(`/api/sealed-tests/${id}/start`, body),
  submitTest: (id, body) => post(`/api/sealed-tests/${id}/submit`, body),
  experiments: () => get("/api/experiments"),

  graph: (bookId) => get(`/api/books/${bookId}/graph`),
  node: (id) => get(`/api/nodes/${id}`),
  markUnknown: (nodeId) => post(`/api/concepts/${nodeId}/mark-unknown`),
  unmarkUnknown: (nodeId) => del(`/api/concepts/${nodeId}/mark-unknown`),
  patchNode: (id, body) => patch(`/api/nodes/${id}`, body),
  deleteNode: (id) => del(`/api/nodes/${id}`),
  mergeNode: (id, intoId) => post(`/api/nodes/${id}/merge`, { into_id: intoId }),
  addEdge: (bookId, body) => post(`/api/books/${bookId}/edges`, body),
  patchEdge: (id, body) => patch(`/api/edges/${id}`, body),
  deleteEdge: (id) => del(`/api/edges/${id}`),
  reviewNext: (bookId) => get(`/api/books/${bookId}/graph/review/next`),
  reviewEdge: (edgeId, body) => post(`/api/edges/${edgeId}/review`, body),
  reviewStats: (bookId) => get(`/api/books/${bookId}/graph/review/stats`),

  startDiagnostic: (bookId, body) => post(`/api/books/${bookId}/diagnostic`, body),
  latestDiagnostic: (bookId) => get(`/api/books/${bookId}/diagnostic/latest`),
  diagnosticNext: (runId) => get(`/api/diagnostic/${runId}/next`),
  diagnosticAnswer: (runId, body) => post(`/api/diagnostic/${runId}/answer`, body),
  diagnosticFinish: (runId) => post(`/api/diagnostic/${runId}/finish`),

  today: () => get("/api/today"),
  practiceNext: (scope) => get(`/api/practice/next${cardQuery(practiceQuery(scope))}`),
  practiceScopes: () => get("/api/practice/scopes"),
  practiceForecast: (scope, days = 7) => get(`/api/practice/forecast${cardQuery({ ...practiceQuery(scope), days })}`),
  plan: (bookId) => get(`/api/books/${bookId}/plan`),
  savePlan: (bookId, body) => put(`/api/books/${bookId}/plan`, body),
  prepare: (bookId, unitId) => post(`/api/books/${bookId}/prepare`, unitId != null ? { unit_id: unitId } : undefined),
  setBookMode: (bookId, mode) => put(`/api/books/${bookId}/mode`, { mode }),
  renameBook: (bookId, title) => put(`/api/books/${bookId}/title`, { title }),
  moreForConcept: (nodeId) => post(`/api/concepts/${nodeId}/more`),
  moreForUnit: (unitId) => post(`/api/reader/units/${unitId}/more`),
  settings: () => get("/api/settings"),
  saveSettings: (body) => put("/api/settings", body),
  config: () => get("/api/config"),
  saveConfig: (body) => put("/api/config", body),
  resetBook: (bookId, body) => post(`/api/books/${bookId}/reset`, body),
  markRead: (bookId, body) => post(`/api/books/${bookId}/mark-read`, body),
  markUnread: (bookId, body) => post(`/api/books/${bookId}/mark-unread`, body),

  memory: (bookId) => get(`/api/books/${bookId}/memory`),
  calibration: (bookId) => get(`/api/calibration${q({ book_id: bookId })}`),

  openApprentice: (nodeId, fresh) => post(`/api/concepts/${nodeId}/apprentice`, { fresh: !!fresh }),
  openMission: (nodeId, fresh) => post(`/api/concepts/${nodeId}/mission`, { fresh: !!fresh }),
  apprentice: (episodeId) => get(`/api/apprentice/${episodeId}`),
  apprenticeTurn: (episodeId, body) => post(`/api/apprentice/${episodeId}/turn`, body),
  mission: (id) => get(`/api/missions/${id}`),
  missionCase: (id, itemId, body) => post(`/api/missions/${id}/cases/${itemId}/answer`, body),
  missionBoundary: (id, body) => post(`/api/missions/${id}/boundary`, body),

  grading: () => get("/api/grading"),

  pushKey: () => get("/api/push/key"),
  pushSubscribe: (subscription) => post("/api/push/subscribe", { subscription }),
  pushUnsubscribe: (endpoint) => post("/api/push/unsubscribe", { endpoint }),
  pushTest: () => post("/api/push/test"),
  pushDue: () => get("/api/push/due"),
  authState: () => get("/api/auth"),
  auth: (token) => post("/api/auth", { token }),
  offlineBatch: (scope) => get(`/api/practice/offline-batch${cardQuery(practiceQuery(scope))}`),
  offlineSync: (events) => post("/api/practice/offline-sync", { events }),

  bookExperiments: (bookId) => get(`/api/books/${bookId}/experiment`),
  createExperiment: (bookId, body) => post(`/api/books/${bookId}/experiment`, body),
  editExperiment: (id, body) => put(`/api/experiments/${id}`, body),
  deleteExperiment: (id) => del(`/api/experiments/${id}`),
  registerExperiment: (id) => post(`/api/experiments/${id}/register`),
  withdrawExperiment: (id) => post(`/api/experiments/${id}/withdraw`),
  experimentById: (id) => get(`/api/experiments/${id}`),

  chats: (query = {}) => get(`/api/chats${q(query)}`),
  createChat: (body) => post("/api/chats", body),
  chat: (id) => get(`/api/chats/${id}`),
  patchChat: (id, body) => patch(`/api/chats/${id}`, body),
  deleteChat: (id) => del(`/api/chats/${id}`),
  sendChat: (id, body, on) => events("POST", `/api/chats/${id}/messages`, body, on, id),
  followChat: (id, on) => events("GET", `/api/chats/${id}/stream`, undefined, on, id),
  stopChat: (id) => post(`/api/chats/${id}/stop`),
  regenerateChat: (id, messageId, on) => events("POST", `/api/chats/${id}/messages/${messageId}/regenerate`, {}, on, id),
  editChatMessage: (id, messageId, body, on) => events("POST", `/api/chats/${id}/messages/${messageId}/edit`, body, on, id),
  chatUsage: () => get("/api/chats/usage"),
  unitMarks: (unitId) => get(`/api/reader/units/${unitId}/marks`),
  bookNotes: (bookId) => get(`/api/books/${bookId}/notes`),
  exportNotes: async (bookId) => {
    const res = await send("GET", `/api/books/${bookId}/notes/export`);
    const cd = res.headers.get("content-disposition") ?? "";
    const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    return { filename: m ? decodeURIComponent(m[1]) : "notes.md", markdown: await res.text() };
  },
  createNote: (body) => post("/api/notes", body),
  patchNote: (id, body) => patch(`/api/notes/${id}`, body),
  deleteNote: (id) => del(`/api/notes/${id}`),

  starters: () => get("/api/starters"),
  importStarter: (slug) => post(`/api/starters/${encodeURIComponent(slug)}/import`, {}),
  onboarding: () => get("/api/onboarding"),
  setOnboarding: (body) => put("/api/onboarding", body),

  // web books and read-aloud (Phase 9)
  openWebPage: (url) => post("/api/books/web", { url }),
  refetchBook: (bookId) => post(`/api/books/${bookId}/refetch`),
  unitNarration: (unitId) => get(`/api/reader/units/${unitId}/narration`),
  colabStatus: () => get("/api/audio/colab"),
  renderStatus: (bookId) => get(`/api/books/${bookId}/render`),
  renderBook: (bookId) => post(`/api/books/${bookId}/render`),
  stopRendering: () => post("/api/audio/render/stop"),
};
