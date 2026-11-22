# Crucible web UI

React + Vite + TypeScript single-page app for Stages 0 and 1. It talks to the Python server
through the contract in [`../docs/api.md`](../docs/api.md); `src/api/types.ts` mirrors that file
type for type.

## Run

```bash
npm install

npm run dev        # http://localhost:5173, proxies /api to http://127.0.0.1:8000 (crucible serve)
npm run dev:mock   # same UI on in-memory fixtures; no backend needed
npm run build      # typecheck + production build into dist/ (served by `crucible serve`)
npm run e2e        # mock build + browser smoke tests of every screen (needs Playwright)
```

Nothing is loaded from a CDN: KaTeX (with its fonts), cytoscape and the Markdown pipeline are
bundled, so the UI works offline.

## Layout

| Path | What |
|---|---|
| `src/api/` | `types.ts` (the contract), `client.ts` (HTTP), `mock.ts` (fixtures, `VITE_MOCK=1` only) |
| `src/sim/` | Simulation sandbox: `sandbox.ts` (iframe + worker plumbing), `runner_src.js` (batching, pacing) |
| `src/components/` | `SimView` (convergence chart, tally/histogram), `GraphCanvas` (cytoscape), `Markdown`, form controls |
| `src/pages/` | One file per route |
| `e2e/` | Playwright smoke tests driven against the mock build |

## Routes

| Route | Screen |
|---|---|
| `/` | Library: upload, chapter table, builds and live job progress |
| `/chapters/:id` | Chapter: concepts, start/continue session, baseline timer, mark complete, sealed tests |
| `/chapters/:id/study` | Study session: Predict → Collide → Explain → Learn → Practise (`?node=ID` for one concept) |
| `/audit` | Item audit (error-rate measure) |
| `/tests`, `/tests/:id` | Sealed tests: list, take once, score only |
| `/experiment` | Self-experiment report |
| `/books/:id/graph` | Knowledge map (Layers / By chapter) and link review |
| `/books/:id/diagnostic` | Adaptive diagnostic |
| `/system` | Health checks, auth mode, usage, builds |

## How simulations are isolated

Simulation code is written by a model, so it never runs in the app's origin:

```
app page ──postMessage──▶ <iframe sandbox="allow-scripts" srcdoc> ──▶ Blob Web Worker
```

- The iframe has an opaque origin: no cookies, no storage, no access to the page, and no
  credentialed access to `/api`.
- Inside it, a Web Worker built from `sim_core.js` + `runner_src.js` runs the trials, so a slow
  or runaway simulation cannot freeze the UI. Cancelling a run destroys the iframe.
- `sim_core.js` is imported as raw text from `../src/crucible/sandbox/sim_core.js` — the very file
  the Node verifier runs before an item ships — so the browser and the verifier cannot drift.
- If a browser refuses a Worker inside the sandboxed frame, the runner falls back to time-sliced
  execution in the frame itself (same code, same messages).

### Message protocol

Page → frame:

```ts
{ type: "run", runId, code, params, seed, estimand: "mean" | "variance",
  outcome: "bernoulli" | "numeric", totalTrials, statBatches, pace?: { early, late } }
```

Frame → page:

```ts
{ type: "ready", mode: "worker" | "inline" }            // once, after the worker probe
{ type: "progress" | "done", runId,
  n, accepted,                 // trials run / trials not rejected by the condition
  estimate, se,                // SimCore.summarise over equal-size batches (batch-means SE)
  min, max, batches, total,
  samples: { value, label }[], // the first 12 trials
  tally: { success, fail } | null,                                   // bernoulli outcomes
  hist: { lo, hi, bins, counts, integer } | null }                    // numeric outcomes
{ type: "error", runId, message }
```

Trials are grouped into `statBatches` equal batches for the statistics. Only the first batch is
split into small growing chunks (10, 20, 50, … trials, ~260 ms apart) so the learner watches the
estimate settle; the rest arrive ~45 ms apart. A 200,000-trial run takes about 4–5 seconds.

## Rules the UI relies on the server for

The UI never grades anything and never holds an answer early: exact values, explanations and
solutions only arrive in responses to a committed prediction or answer. Scenario text may contain
`{{name}}` placeholders, which the UI fills with the current slider values (`src/lib/params.ts`).
