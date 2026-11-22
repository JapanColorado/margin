// Runs model-written simulation code where it cannot touch the app.
//
//   app page ──postMessage──▶ <iframe sandbox="allow-scripts" srcdoc> ──▶ Blob Web Worker
//
// The iframe has an opaque origin (no allow-same-origin): no cookies, no storage, no access
// to this page's DOM, and requests it makes to /api are cross-origin without credentials.
// The Worker keeps long runs off every UI thread. Cancelling = removing the iframe.

import simCoreSrc from "@simcore?raw";
import runnerSrc from "./runner_src.js?raw";
import type { SimSpec } from "../api/types";

export interface SimSample {
  value: number | null;
  label: string | null;
}

export interface SimSnapshot {
  type: "progress" | "done";
  runId: number;
  n: number;
  accepted: number;
  estimate: number | null;
  se: number | null;
  min: number;
  max: number;
  batches: number;
  total: number;
  samples: SimSample[];
  tally: { success: number; fail: number } | null;
  hist: { lo: number; hi: number; bins: number; counts: number[]; integer: boolean } | null;
}

export interface SimRunRequest {
  sim: SimSpec;
  params: Record<string, number>;
  seed?: number;
  totalTrials?: number;
  statBatches?: number;
  pace?: { early: number; late: number };
}

export interface SimHandlers {
  onProgress: (s: SimSnapshot) => void;
  onDone: (s: SimSnapshot) => void;
  onError: (message: string) => void;
}

type FrameMsg =
  | { type: "ready"; mode: "worker" | "inline" }
  | (Omit<SimSnapshot, "type"> & { type: "progress" | "done" })
  | { type: "error"; runId: number; message: string };

const workerBootstrap = `
var __cancel = null;
self.postMessage({ type: "boot" });
self.onmessage = function (e) {
  var msg = e.data;
  if (msg && msg.type === "run") {
    if (__cancel) __cancel();
    __cancel = startSimRun(msg, function (m) { self.postMessage(m); });
  }
};
`;

// Inline <script> content must not contain "</script" or "<!--".
const embed = (s: string) => JSON.stringify(s).replace(/</g, "\\u003c");

function buildSrcdoc(): string {
  const frameScript = `
(function () {
  var CORE = ${embed(simCoreSrc)};
  var RUNNER = ${embed(runnerSrc)};
  var BOOT = ${embed(workerBootstrap)};
  var worker = null;
  var inlineCancel = null;
  var mode = "worker";
  var send = function (m) { parent.postMessage(m, "*"); };

  function makeWorker() {
    var blob = new Blob([CORE, "\\n", RUNNER, "\\n", BOOT], { type: "text/javascript" });
    return new Worker(URL.createObjectURL(blob));
  }
  // Probe: a Blob Worker may be refused in an opaque origin, and some engines report that
  // only asynchronously. Wait for the worker to announce itself before trusting it.
  function probe(cb) {
    var w = null;
    var settled = false;
    function finish(ok) {
      if (settled) return;
      settled = true;
      if (!ok && w) { try { w.terminate(); } catch (err) {} }
      cb(ok ? w : null);
    }
    try { w = makeWorker(); } catch (err) { cb(null); return; }
    w.onmessage = function (ev) { if (ev.data && ev.data.type === "boot") finish(true); };
    w.onerror = function () { finish(false); };
    setTimeout(function () { finish(false); }, 2500);
  }

  function stop() {
    if (inlineCancel) { inlineCancel(); inlineCancel = null; }
  }

  window.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    var msg = e.data;
    if (!msg || msg.type !== "run") return;
    if (worker) {
      // One worker per run: terminating is the only way to stop a tight loop.
      worker.terminate();
      try { worker = makeWorker(); } catch (err) { send({ type: "error", runId: msg.runId, message: String(err) }); return; }
      worker.onmessage = function (ev) { send(ev.data); };
      worker.onerror = function (ev) {
        send({ type: "error", runId: msg.runId, message: ev.message || "simulation worker failed" });
      };
      worker.postMessage(msg);
    } else {
      stop();
      inlineCancel = self.startSimRun(msg, send);
    }
  });
  probe(function (w) {
    worker = w;
    if (!w) {
      // Fallback: no Worker in this sandbox. Run time-sliced right here; the runner already
      // yields between chunks with setTimeout.
      mode = "inline";
      (0, eval)(CORE + "\\n" + RUNNER);
    }
    send({ type: "ready", mode: mode });
  });
})();
`;
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><script>${frameScript}</script></body></html>`;
}

let srcdocCache: string | null = null;
let nextRunId = 1;

export class SimSandbox {
  private frame: HTMLIFrameElement | null = null;
  private ready: Promise<void> | null = null;
  private listener: ((e: MessageEvent) => void) | null = null;
  private activeRun = 0;
  private handlers: SimHandlers | null = null;
  /** "worker" or "inline" once the frame has reported in; useful for diagnostics/tests. */
  mode: "worker" | "inline" | null = null;

  private ensureFrame(): Promise<void> {
    if (this.frame && this.ready) return this.ready;
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("tabindex", "-1");
    frame.setAttribute("data-sim-sandbox", "1");
    frame.style.cssText = "position:absolute;width:0;height:0;border:0;visibility:hidden";
    if (!srcdocCache) srcdocCache = buildSrcdoc();
    frame.srcdoc = srcdocCache;
    this.frame = frame;
    this.ready = new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error("simulation sandbox did not start")), 8000);
      this.listener = (e: MessageEvent) => {
        if (!this.frame || e.source !== this.frame.contentWindow) return;
        const msg = e.data as FrameMsg;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready") {
          this.mode = msg.mode;
          (window as unknown as { __simSandboxMode?: string }).__simSandboxMode = msg.mode;
          window.clearTimeout(timeout);
          resolve();
          return;
        }
        if (msg.runId !== this.activeRun || !this.handlers) return;
        if (msg.type === "progress") this.handlers.onProgress(msg as SimSnapshot);
        else if (msg.type === "done") this.handlers.onDone(msg as SimSnapshot);
        else if (msg.type === "error") this.handlers.onError(msg.message);
      };
      window.addEventListener("message", this.listener);
    });
    document.body.appendChild(frame);
    return this.ready;
  }

  /** Start a run, cancelling any run in flight. Returns the run id. */
  async run(req: SimRunRequest, handlers: SimHandlers): Promise<number> {
    const runId = nextRunId++;
    this.activeRun = runId;
    this.handlers = handlers;
    try {
      await this.ensureFrame();
    } catch (err) {
      if (this.activeRun === runId) handlers.onError(err instanceof Error ? err.message : String(err));
      return runId;
    }
    if (this.activeRun !== runId || !this.frame?.contentWindow) return runId;
    this.frame.contentWindow.postMessage(
      {
        type: "run",
        runId,
        code: req.sim.js,
        params: req.params,
        seed: req.seed ?? Math.floor(Math.random() * 2 ** 31),
        estimand: req.sim.estimand,
        outcome: req.sim.outcome,
        totalTrials: req.totalTrials ?? 200_000,
        statBatches: req.statBatches ?? 50,
        pace: req.pace,
      },
      "*", // the frame's origin is opaque ("null"), so a concrete target origin cannot be named
    );
    return runId;
  }

  /** Stop everything by destroying the frame (and with it the worker). */
  dispose(): void {
    this.activeRun = 0;
    this.handlers = null;
    if (this.listener) window.removeEventListener("message", this.listener);
    this.listener = null;
    if (this.frame) this.frame.remove();
    this.frame = null;
    this.ready = null;
  }
}
