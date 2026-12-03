import { SignedOutError } from "./auth";
import { Api, ApiError } from "./types";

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

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: {} };
  if (body instanceof FormData) {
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
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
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
};

export const httpApi: Api = {
  ...cardsHttp,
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
  chunk: (id) => get(`/api/chunks/${id}`),

  chapter: (id) => get(`/api/chapters/${id}`),
  scenario: (nodeId) => get(`/api/concepts/${nodeId}/scenario`),
  predict: (itemId, body) => post(`/api/items/${itemId}/predict`, body),
  exact: (itemId, body) => post(`/api/items/${itemId}/exact`, body),
  variants: (nodeId) => get(`/api/concepts/${nodeId}/variants`),
  item: (itemId) => get(`/api/items/${itemId}`),
  answer: (itemId, body) => post(`/api/items/${itemId}/answer`, body),

  readerContents: (chapterId) => get(`/api/chapters/${chapterId}/reader`),
  readerUnit: (unitId) => get(`/api/reader/units/${unitId}`),
  readerFigureUrl: (unitId, block) => `/api/reader/units/${unitId}/figures/${block}`,
  readerAnswer: (itemId, body) => post(`/api/reader/items/${itemId}/answer`, body),
  readerDone: (unitId, seconds) => post(`/api/reader/units/${unitId}/done`, { seconds }),
  spotCheck: (attemptId, body) => post(`/api/attempts/${attemptId}/spot-check`, body),
  reportItem: (itemId, body) => post(`/api/items/${itemId}/report`, body),

  timer: (chapterId, action) => post(`/api/chapters/${chapterId}/timer`, { action }),
  studyComplete: (chapterId) => post(`/api/chapters/${chapterId}/study-complete`),

  sealedTests: () => get("/api/sealed-tests"),
  startTest: (id, body) => post(`/api/sealed-tests/${id}/start`, body),
  submitTest: (id, body) => post(`/api/sealed-tests/${id}/submit`, body),
  experiments: () => get("/api/experiments"),

  auditNext: (bookId) => get(`/api/audit/next${q({ book_id: bookId })}`),
  auditSubmit: (itemId, body) => post(`/api/audit/${itemId}`, body),
  auditStats: (bookId) => get(`/api/audit/stats${q({ book_id: bookId })}`),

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

  today: (bookId, opts) => get(`/api/books/${bookId}/today${q({ minutes: opts?.minutes, light: opts?.light ? true : undefined, prefer_node_id: opts?.prefer_node_id })}`),
  plan: (bookId) => get(`/api/books/${bookId}/plan`),
  savePlan: (bookId, body) => put(`/api/books/${bookId}/plan`, body),
  startDaily: (bookId, body) => post(`/api/books/${bookId}/daily-sessions`, body),
  dailySession: (id) => get(`/api/daily-sessions/${id}`),
  dailyForecast: (id, body) => post(`/api/daily-sessions/${id}/forecast`, body),
  blockDone: (id, index, body) => post(`/api/daily-sessions/${id}/blocks/${index}/done`, body),
  endDaily: (id, body) => post(`/api/daily-sessions/${id}/end`, body),
  selfExplainContext: (nodeId) => get(`/api/concepts/${nodeId}/self-explain`),
  selfExplain: (nodeId, body) => post(`/api/concepts/${nodeId}/self-explain`, body),
  micro: (bookId) => get(`/api/books/${bookId}/micro`),
  presleep: (bookId) => get(`/api/books/${bookId}/presleep`),
  prepare: (bookId) => post(`/api/books/${bookId}/prepare`),
  settings: () => get("/api/settings"),
  saveSettings: (body) => put("/api/settings", body),
  config: () => get("/api/config"),
  saveConfig: (body) => put("/api/config", body),
  resetBook: (bookId, body) => post(`/api/books/${bookId}/reset`, body),

  memory: (bookId) => get(`/api/books/${bookId}/memory`),
  calibration: (bookId) => get(`/api/calibration${q({ book_id: bookId })}`),

  apprentice: (episodeId) => get(`/api/apprentice/${episodeId}`),
  apprenticeTurn: (episodeId, body) => post(`/api/apprentice/${episodeId}/turn`, body),
  mission: (id) => get(`/api/missions/${id}`),
  missionCase: (id, itemId, body) => post(`/api/missions/${id}/cases/${itemId}/answer`, body),
  missionBoundary: (id, body) => post(`/api/missions/${id}/boundary`, body),

  profile: () => get("/api/profile"),
  saveProfile: (body) => put("/api/profile", body),
  importProfile: (file) => {
    const fd = new FormData();
    fd.append("file", file);
    return request("POST", "/api/profile/import", fd);
  },
  importDetail: (importId) => get(`/api/profile/imports/${importId}`),
  setImportSelection: (importId, paths) => put(`/api/profile/imports/${importId}/selection`, { paths }),
  extractImport: (importId) => post(`/api/profile/imports/${importId}/extract`),
  deleteImport: (importId) => del(`/api/profile/imports/${importId}`),
  deleteClaim: (claimId) => del(`/api/profile/claims/${claimId}`),

  abReport: (bookId) => get(`/api/ab/apprentice${q({ book_id: bookId })}`),

  grading: () => get("/api/grading"),
  capstone: (chapterId) => get(`/api/chapters/${chapterId}/capstone`),
  buildCapstone: (chapterId) => post(`/api/chapters/${chapterId}/capstone`),
  submitCapstone: (capstoneId, body) => post(`/api/capstones/${capstoneId}/submit`, body),
  cumulativeExam: (bookId, body) => post(`/api/books/${bookId}/cumulative-exam`, body),

  pushKey: () => get("/api/push/key"),
  pushSubscribe: (subscription) => post("/api/push/subscribe", { subscription }),
  pushUnsubscribe: (endpoint) => post("/api/push/unsubscribe", { endpoint }),
  pushTest: () => post("/api/push/test"),
  pushDue: () => get("/api/push/due"),
  authState: () => get("/api/auth"),
  auth: (token) => post("/api/auth", { token }),
  offlineBundle: (bookId, sessions) => get(`/api/books/${bookId}/offline-bundle${q({ sessions })}`),
  offlineSync: (bookId, sessions) => post(`/api/books/${bookId}/offline-sync`, { sessions }),

  experiment: (bookId) => get(`/api/books/${bookId}/experiment`),
  createExperiment: (bookId, body) => post(`/api/books/${bookId}/experiment`, body),
  editExperiment: (id, body) => put(`/api/experiments/${id}`, body),
  deleteExperiment: (id) => del(`/api/experiments/${id}`),
  registerExperiment: (id) => post(`/api/experiments/${id}/register`),
  experimentById: (id) => get(`/api/experiments/${id}`),

  starters: () => get("/api/starters"),
  importStarter: (slug) => post(`/api/starters/${encodeURIComponent(slug)}/import`, {}),
  onboarding: () => get("/api/onboarding"),
  setOnboarding: (body) => put("/api/onboarding", body),
};
