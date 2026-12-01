// Runs model-written simulation code headlessly, using the same sim_core.js the browser uses.
//
// stdin:  {"code": "function trial(params, rng) {...}", "runs": [{params, seed, batches, batchSize, estimand}], "keepSamples": 5}
// stdout: {"ok": true, "results": [{ok, estimate, se, n, accepted, min, max, samples} | {ok: false, error}]}
//
// With "mode": "model" the code defines `function model(params)` instead and each run returns {ok, value}.
// With "mode": "scene" it defines `function scene(params)` and each run returns {ok, scene}.
// With "mode": "figure" it defines `function figure(params)` and each run returns {ok, scene} (the drawing).
//
// The trial code executes inside a vm context that contains SimCore and nothing else: no
// require, no process, no filesystem, no network. Each run has a wall-clock timeout.
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const core = fs.readFileSync(path.join(__dirname, "sim_core.js"), "utf8");

function main(input) {
  const job = JSON.parse(input);
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, { codeGeneration: { strings: true, wasm: false } });
  vm.runInContext(core, context, { filename: "sim_core.js" });
  const results = [];
  if (job.mode === "scene") {
    // Scene contract: evaluate scene(params) once per parameter set; returns the normalised scene.
    for (const run of job.runs) {
      try {
        context.__job = JSON.stringify({ code: job.code, params: run.params });
        const out = vm.runInContext(
          "(function () { const j = JSON.parse(__job); return JSON.stringify(SimCore.evaluateScene(SimCore.compileScene(j.code), j.params)); })()",
          context,
          { timeout: run.timeoutMs || 5000 }
        );
        results.push({ ok: true, scene: JSON.parse(out) });
      } catch (e) {
        results.push({ ok: false, error: String((e && e.message) || e).slice(0, 400) });
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, results: results }));
    return;
  }
  if (job.mode === "figure") {
    // Figure contract: evaluate figure(params) once per parameter set; returns the normalised drawing.
    for (const run of job.runs) {
      try {
        context.__job = JSON.stringify({ code: job.code, params: run.params });
        const out = vm.runInContext(
          "(function () { const j = JSON.parse(__job); return JSON.stringify(SimCore.evaluateFigure(SimCore.compileFigure(j.code), j.params)); })()",
          context,
          { timeout: run.timeoutMs || 5000 }
        );
        results.push({ ok: true, scene: JSON.parse(out) });
      } catch (e) {
        results.push({ ok: false, error: String((e && e.message) || e).slice(0, 400) });
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, results: results }));
    return;
  }
  if (job.mode === "model") {
    // Deterministic contract: evaluate model(params) once per parameter set.
    for (const run of job.runs) {
      try {
        context.__job = JSON.stringify({ code: job.code, params: run.params });
        const out = vm.runInContext(
          "(function () { const j = JSON.parse(__job); return JSON.stringify(SimCore.evaluateModel(SimCore.compileModel(j.code), j.params)); })()",
          context,
          { timeout: run.timeoutMs || 5000 }
        );
        results.push({ ok: true, value: JSON.parse(out) });
      } catch (e) {
        results.push({ ok: false, error: String((e && e.message) || e).slice(0, 400) });
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, results: results }));
    return;
  }
  for (const run of job.runs) {
    try {
      context.__job = JSON.stringify({
        code: job.code,
        params: run.params,
        opts: {
          seed: run.seed,
          batches: run.batches,
          batchSize: run.batchSize,
          estimand: run.estimand,
          budgetMs: run.budgetMs,
          minBatchSize: run.minBatchSize,
          keepSamples: job.keepSamples || 0,
        },
      });
      const out = vm.runInContext(
        "(function () { const j = JSON.parse(__job); return JSON.stringify(SimCore.estimate(j.code, j.params, j.opts)); })()",
        context,
        { timeout: run.timeoutMs || 20000 }
      );
      const r = JSON.parse(out);
      r.ok = true;
      results.push(r);
    } catch (e) {
      results.push({ ok: false, error: String((e && e.message) || e).slice(0, 400) });
    }
  }
  process.stdout.write(JSON.stringify({ ok: true, results: results }));
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (buf += d));
process.stdin.on("end", () => {
  try {
    main(buf);
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
  }
});
