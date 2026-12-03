// Runs model-written figure code headlessly, through figure_core.js.
//
// stdin:  {"mode": "figure", "code": "function figure(params) {...}", "runs": [{params, timeoutMs}]}
// stdout: {"ok": true, "results": [{ok, scene} | {ok: false, error}]}   (scene: the normalised drawing)
//
// The figure code executes inside a vm context that contains SimCore and nothing else: no
// require, no process, no filesystem, no network. Each run has a wall-clock timeout.
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const core = fs.readFileSync(path.join(__dirname, "figure_core.js"), "utf8");

function main(input) {
  const job = JSON.parse(input);
  if (job.mode !== "figure") throw new Error("unknown mode: " + String(job.mode));
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, { codeGeneration: { strings: true, wasm: false } });
  vm.runInContext(core, context, { filename: "figure_core.js" });
  const results = [];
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
