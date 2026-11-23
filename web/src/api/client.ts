import { Api, ApiError } from "./types";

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
    throw new ApiError(0, "Cannot reach the Crucible server. Is `crucible serve` running?");
  }
  if (!res.ok) {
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
const q = (params: Record<string, string | number | undefined>) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};

export const httpApi: Api = {
  health: () => get("/api/health"),
  usage: () => get("/api/usage"),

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
  startSession: (body) => post("/api/sessions", body),
  scenario: (nodeId) => get(`/api/concepts/${nodeId}/scenario`),
  predict: (itemId, body) => post(`/api/items/${itemId}/predict`, body),
  exact: (itemId, body) => post(`/api/items/${itemId}/exact`, body),
  explain: (attemptId, body) => post(`/api/attempts/${attemptId}/explain`, body),
  instruction: (itemId, sessionId) => get(`/api/items/${itemId}/instruction${q({ session_id: sessionId })}`),
  bridge: (itemId, body) => post(`/api/items/${itemId}/bridge`, body),
  variants: (nodeId) => get(`/api/concepts/${nodeId}/variants`),
  item: (itemId) => get(`/api/items/${itemId}`),
  answer: (itemId, body) => post(`/api/items/${itemId}/answer`, body),
  spotCheck: (attemptId, body) => post(`/api/attempts/${attemptId}/spot-check`, body),
  completeConcept: (nodeId, body) => post(`/api/concepts/${nodeId}/complete`, body),
  endSession: (id, body) => post(`/api/sessions/${id}/end`, body),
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

  today: (bookId) => get(`/api/books/${bookId}/today`),
  plan: (bookId) => get(`/api/books/${bookId}/plan`),
  savePlan: (bookId, body) => put(`/api/books/${bookId}/plan`, body),
  startDaily: (bookId, body) => post(`/api/books/${bookId}/daily-sessions`, body),
  dailySession: (id) => get(`/api/daily-sessions/${id}`),
  dailyForecast: (id, body) => post(`/api/daily-sessions/${id}/forecast`, body),
  blockDone: (id, index, body) => post(`/api/daily-sessions/${id}/blocks/${index}/done`, body),
  endDaily: (id, body) => post(`/api/daily-sessions/${id}/end`, body),
  selfExplain: (nodeId, body) => post(`/api/concepts/${nodeId}/self-explain`, body),
  micro: (bookId) => get(`/api/books/${bookId}/micro`),
  presleep: (bookId) => get(`/api/books/${bookId}/presleep`),
  prepare: (bookId) => post(`/api/books/${bookId}/prepare`),
  settings: () => get("/api/settings"),
  saveSettings: (body) => put("/api/settings", body),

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
  extractImport: (importId) => post(`/api/profile/imports/${importId}/extract`),
  deleteImport: (importId) => del(`/api/profile/imports/${importId}`),
  deleteClaim: (claimId) => del(`/api/profile/claims/${claimId}`),

  abReport: (bookId) => get(`/api/ab/apprentice${q({ book_id: bookId })}`),
};
