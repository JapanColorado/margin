/*
 * sim_core.js — the one implementation of Crucible's simulation runtime.
 *
 * Loaded two ways, and it must behave identically in both:
 *   - by the Node verifier (src/crucible/sandbox/node_runner.js) before an item ships;
 *   - by the browser Web Worker that runs the sim in front of the learner.
 *
 * No imports, no DOM, no I/O. Everything hangs off one global: SimCore.
 *
 * Contract for model-written simulation code ("trial code"):
 *
 *   function trial(params, rng) { ... }
 *
 * `trial` runs ONE random trial and returns one of:
 *   - a number            the trial's outcome (use 1/0 for "event happened / didn't")
 *   - true / false        same as 1 / 0
 *   - null / undefined    reject this trial (conditioning: only accepted trials count)
 *   - {value, label}      as above, plus a short human-readable description of the trial
 *
 * The harness estimates either the mean of accepted outcomes (a probability when
 * outcomes are 0/1, an expectation otherwise) or their variance.
 *
 * Deterministic situations (no randomness: a market, a cost curve) use a second contract:
 *
 *   function model(params) { ... }     // returns one finite number
 *
 * The harness evaluates it at the current parameter values, and sweeps one parameter across
 * its range to draw how the answer responds ("response curve").
 */
(function (root) {
  "use strict";

  // ---- seeded RNG (mulberry32) with the helpers trial code is allowed to use ----
  function makeRng(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    function rng() {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    // integer uniformly in [lo, hi], both inclusive
    rng.int = function (lo, hi) {
      return lo + Math.floor(rng() * (hi - lo + 1));
    };
    rng.uniform = function (lo, hi) {
      return lo + rng() * (hi - lo);
    };
    rng.bernoulli = function (p) {
      return rng() < p;
    };
    rng.choice = function (arr) {
      return arr[Math.floor(rng() * arr.length)];
    };
    // returns a NEW shuffled array (Fisher-Yates); does not mutate its argument
    rng.shuffle = function (arr) {
      const out = arr.slice();
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
      }
      return out;
    };
    // k distinct elements, without replacement
    rng.sample = function (arr, k) {
      return rng.shuffle(arr).slice(0, k);
    };
    // index drawn with probability proportional to weights[i]
    rng.weighted = function (weights) {
      let total = 0;
      for (let i = 0; i < weights.length; i++) total += weights[i];
      let u = rng() * total;
      for (let i = 0; i < weights.length; i++) {
        u -= weights[i];
        if (u < 0) return i;
      }
      return weights.length - 1;
    };
    rng.normal = function (mu, sigma) {
      let u = 0;
      while (u === 0) u = rng();
      const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
      return (mu || 0) + (sigma === undefined ? 1 : sigma) * z;
    };
    rng.exponential = function (rate) {
      let u = 0;
      while (u === 0) u = rng();
      return -Math.log(u) / rate;
    };
    rng.binomial = function (n, p) {
      let k = 0;
      for (let i = 0; i < n; i++) if (rng() < p) k++;
      return k;
    };
    rng.geometric = function (p) {
      // number of trials up to and including the first success
      let k = 1;
      while (rng() >= p) k++;
      return k;
    };
    rng.poisson = function (lambda) {
      const limit = Math.exp(-lambda);
      let k = 0;
      let prod = rng();
      while (prod > limit) {
        k++;
        prod *= rng();
      }
      return k;
    };
    return rng;
  }

  // Compile trial code into a function. The code sees no globals it could abuse in
  // the worker / vm context it runs in; "use strict" stops accidental global writes.
  function compileTrial(code) {
    const factory = new Function(
      '"use strict";\n' + code + '\n;if (typeof trial !== "function") { throw new Error("trial code must define function trial(params, rng)"); }\nreturn trial;'
    );
    return factory();
  }

  // Normalise whatever trial() returned to {value: number|null, label: string|null}.
  function normalise(out) {
    let value = out;
    let label = null;
    if (out !== null && typeof out === "object") {
      value = out.value;
      label = out.label === undefined || out.label === null ? null : String(out.label);
    }
    if (value === true) value = 1;
    else if (value === false) value = 0;
    else if (value === undefined) value = null;
    if (value !== null && (typeof value !== "number" || !isFinite(value))) {
      throw new Error("trial returned a non-finite or non-numeric value: " + String(value));
    }
    return { value: value, label: label };
  }

  // Run n trials; returns sufficient statistics for the batch.
  //   opts.keepSamples: keep up to this many {value,label} from the start of the batch
  //   opts.hist: {lo, hi, bins} to accumulate a histogram of accepted values
  function runBatch(trial, params, rng, n, opts) {
    opts = opts || {};
    const keep = opts.keepSamples || 0;
    const hist = opts.hist || null;
    const counts = hist ? new Array(hist.bins).fill(0) : null;
    let accepted = 0;
    let sum = 0;
    let sumsq = 0;
    let min = Infinity;
    let max = -Infinity;
    const samples = [];
    for (let i = 0; i < n; i++) {
      const r = normalise(trial(params, rng));
      if (samples.length < keep) samples.push(r);
      if (r.value === null) continue;
      accepted++;
      sum += r.value;
      sumsq += r.value * r.value;
      if (r.value < min) min = r.value;
      if (r.value > max) max = r.value;
      if (counts) {
        let b = Math.floor(((r.value - hist.lo) / (hist.hi - hist.lo)) * hist.bins);
        if (b < 0) b = 0;
        if (b >= hist.bins) b = hist.bins - 1;
        counts[b]++;
      }
    }
    return { n: n, accepted: accepted, sum: sum, sumsq: sumsq, min: min, max: max, samples: samples, counts: counts };
  }

  function batchStat(estimand, b) {
    if (b.accepted === 0) return null;
    const mean = b.sum / b.accepted;
    if (estimand === "variance") {
      return b.sumsq / b.accepted - mean * mean; // population variance of the outcome
    }
    return mean;
  }

  // Combine batches into a point estimate and a batch-means standard error.
  function summarise(estimand, batches) {
    let n = 0;
    let accepted = 0;
    let sum = 0;
    let sumsq = 0;
    let min = Infinity;
    let max = -Infinity;
    const stats = [];
    for (const b of batches) {
      n += b.n;
      accepted += b.accepted;
      sum += b.sum;
      sumsq += b.sumsq;
      if (b.min < min) min = b.min;
      if (b.max > max) max = b.max;
      const s = batchStat(estimand, b);
      if (s !== null) stats.push(s);
    }
    const estimate = batchStat(estimand, { accepted: accepted, sum: sum, sumsq: sumsq });
    let se = null;
    if (stats.length >= 2) {
      let m = 0;
      for (const s of stats) m += s;
      m /= stats.length;
      let v = 0;
      for (const s of stats) v += (s - m) * (s - m);
      v /= stats.length - 1;
      se = Math.sqrt(v / stats.length);
    }
    return { estimate: estimate, se: se, n: n, accepted: accepted, min: min, max: max, batches: stats.length };
  }

  // Convenience used by the verifier: run `batches` batches of `batchSize` trials.
  // With opts.budgetMs, a slow trial() gets smaller batches (never below opts.minBatchSize) so
  // the whole run stays near the budget: fewer trials mean a wider standard error, not a failure.
  function estimate(code, params, opts) {
    opts = opts || {};
    const trial = compileTrial(code);
    const rng = makeRng(opts.seed === undefined ? 12345 : opts.seed);
    const nb = opts.batches || 40;
    let size = opts.batchSize || 5000;
    if (opts.budgetMs) {
      const probe = Math.min(size, 200);
      const t0 = Date.now();
      runBatch(trial, params, makeRng(987654321), probe);
      const perTrial = Math.max(Date.now() - t0, 0.05) / probe; // ms; the floor guards a 0 ms reading
      const affordable = Math.floor(opts.budgetMs / perTrial / nb);
      size = Math.max(opts.minBatchSize || 250, Math.min(size, affordable));
    }
    const out = [];
    let samples = [];
    for (let i = 0; i < nb; i++) {
      const b = runBatch(trial, params, rng, size, { keepSamples: i === 0 ? opts.keepSamples || 0 : 0 });
      if (i === 0) samples = b.samples;
      out.push(b);
    }
    const s = summarise(opts.estimand || "mean", out);
    s.samples = samples;
    return s;
  }

  // ---- deterministic models ----

  // Which contract does this code use? "model" if it defines model() and not trial().
  function simKind(code) {
    const hasModel = /function\s+model\s*\(/.test(code);
    const hasTrial = /function\s+trial\s*\(/.test(code);
    return hasModel && !hasTrial ? "model" : "trial";
  }

  function compileModel(code) {
    const factory = new Function(
      '"use strict";\n' + code + '\n;if (typeof model !== "function") { throw new Error("model code must define function model(params)"); }\nreturn model;'
    );
    return factory();
  }

  // Evaluate a compiled model; throws unless the result is one finite number.
  function evaluateModel(model, params) {
    const v = model(params);
    if (typeof v !== "number" || !isFinite(v)) {
      throw new Error("model returned a non-finite or non-numeric value: " + String(v));
    }
    return v;
  }

  // The response curve: the model's value as params[name] takes each of `values`, the other
  // parameters held fixed. A point where the model fails is null (the curve has a gap there).
  function sweep(code, params, name, values) {
    const model = compileModel(code);
    const ys = [];
    for (let i = 0; i < values.length; i++) {
      const p = Object.assign({}, params);
      p[name] = values[i];
      try {
        ys.push(evaluateModel(model, p));
      } catch (e) {
        ys.push(null);
      }
    }
    return { xs: values.slice(), ys: ys };
  }

  root.SimCore = {
    simKind: simKind,
    compileModel: compileModel,
    evaluateModel: evaluateModel,
    sweep: sweep,
    makeRng: makeRng,
    compileTrial: compileTrial,
    normalise: normalise,
    runBatch: runBatch,
    batchStat: batchStat,
    summarise: summarise,
    estimate: estimate,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
