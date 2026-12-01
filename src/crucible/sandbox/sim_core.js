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
 *
 * Situations that are a picture with several moving parts (a supply-and-demand cross with a
 * curve shifting, a state evolving in time) use a third contract:
 *
 *   function scene(params) { ... }
 *   // returns {answer, x: {label, min?, max?}, y: {...}, curves: [{id, label, points: [[x, y], ...],
 *   //          style?: "solid" | "dashed", group?: string}],
 *   //          points?: [{id, label, x, y, on?: [curve ids]}],
 *   //          regions?: [{id, label, polygon: [[x, y], ...]}],
 *   //          answer_from: {point, coord: "x" | "y"} | {region} | {curve, at_x}}
 *
 * A question may also carry a drawing with no number attached, the picture the learner reads
 * (and, in a graph question, answers on):
 *
 *   function figure(params) { ... }   // returns {x, y, curves, points?, regions?} as above
 *
 * Scene and figure code may call SimCore.plot(f, x0, x1, n) for the points of y = f(x) and
 * SimCore.between(a, b, x0, x1) for the polygon between two curves.
 *
 * The page draws a scene and redraws it as the sliders move. `answer_from` ties the number to the
 * drawing, so the picture and the answer cannot disagree: evaluateScene() recomputes the answer
 * from the geometry and reports how far every marked point is from the curves it claims to lie on.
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

  // Which contract does this code use? "trial" if it defines trial(); otherwise "scene" if it
  // defines scene(), "model" if it defines model().
  function simKind(code) {
    code = code || "";
    if (/function\s+trial\s*\(/.test(code)) return "trial";
    if (/function\s+scene\s*\(/.test(code)) return "scene";
    if (/function\s+model\s*\(/.test(code)) return "model";
    return "trial";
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

  // ---- scenes ----

  function compileScene(code) {
    const factory = new Function(
      '"use strict";\n' + code + '\n;if (typeof scene !== "function") { throw new Error("scene code must define function scene(params)"); }\nreturn scene;'
    );
    return factory();
  }

  function fin(v) {
    return typeof v === "number" && isFinite(v);
  }

  function pairs(raw, what, minLen, maxLen) {
    if (!Array.isArray(raw) || raw.length < minLen || raw.length > maxLen) {
      throw new Error(what + " needs between " + minLen + " and " + maxLen + " [x, y] pairs");
    }
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const q = raw[i];
      if (!Array.isArray(q) || q.length !== 2 || !fin(q[0]) || !fin(q[1])) throw new Error(what + " has a point that is not a finite [x, y] pair");
      out.push([q[0], q[1]]);
    }
    return out;
  }

  // y on a polyline at a given x (linear interpolation on the first segment that spans x).
  function curveAt(points, x) {
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i];
      const b = points[i + 1];
      const lo = Math.min(a[0], b[0]);
      const hi = Math.max(a[0], b[0]);
      if (x >= lo && x <= hi) {
        if (b[0] === a[0]) return a[1];
        return a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
      }
    }
    return null;
  }

  // Shoelace area of a simple polygon.
  function polygonArea(poly) {
    let s2 = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      s2 += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(s2) / 2;
  }

  // Distance from (x, y) to a polyline, with each axis scaled by its range, so that 0.01 means
  // "one percent of the plot" whatever the units.
  function distanceToCurve(points, x, y, sx, sy) {
    let best = Infinity;
    for (let i = 0; i + 1 < points.length; i++) {
      const ax = points[i][0] / sx;
      const ay = points[i][1] / sy;
      const bx = points[i + 1][0] / sx;
      const by = points[i + 1][1] / sy;
      const px = x / sx;
      const py = y / sy;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px;
      const ey = ay + t * dy - py;
      best = Math.min(best, Math.sqrt(ex * ex + ey * ey));
    }
    return best;
  }

  function axis(raw, lo, hi, fallback) {
    raw = raw && typeof raw === "object" ? raw : {};
    let min = fin(raw.min) ? raw.min : lo;
    let max = fin(raw.max) ? raw.max : hi;
    if (!(max > min)) {
      const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.5 : 1;
      min -= pad;
      max += pad;
    } else if (!fin(raw.min) || !fin(raw.max)) {
      const pad = (max - min) * 0.06;
      if (!fin(raw.min)) min -= pad;
      if (!fin(raw.max)) max += pad;
    }
    return { label: typeof raw.label === "string" && raw.label ? raw.label.slice(0, 60) : fallback, min: min, max: max };
  }

  // The drawing part of a scene or a figure, validated and normalised: axes, curves, marked
  // points, shaded regions, and how far each marked point is from each curve it names.
  function drawing(raw, what) {
    if (!raw || typeof raw !== "object") throw new Error(what + " must return an object");
    if (!Array.isArray(raw.curves) || raw.curves.length < 1 || raw.curves.length > 8) throw new Error(what + " needs 1 to 8 curves");
    const ids = {};
    const claim = function (id, what) {
      if (typeof id !== "string" || !id || ids[id]) throw new Error(what + " needs a unique string id");
      ids[id] = true;
    };
    const curves = raw.curves.map(function (c, i) {
      claim(c && c.id, "curve " + i);
      return {
        id: c.id,
        label: String(c.label === undefined ? c.id : c.label).slice(0, 60),
        points: pairs(c.points, "curve " + c.id, 2, 600),
        style: c.style === "dashed" ? "dashed" : "solid",
        group: typeof c.group === "string" ? c.group.slice(0, 30) : null,
      };
    });
    const byId = {};
    curves.forEach(function (c) {
      byId[c.id] = c;
    });
    const rawPoints = Array.isArray(raw.points) ? raw.points : [];
    if (rawPoints.length > 12) throw new Error(what + " has more than 12 marked points");
    const points = rawPoints.map(function (q, i) {
      claim(q && q.id, "point " + i);
      if (!fin(q.x) || !fin(q.y)) throw new Error("point " + q.id + " is not finite");
      const on = Array.isArray(q.on) ? q.on.slice(0, 4) : [];
      on.forEach(function (cid) {
        if (!byId[cid]) throw new Error("point " + q.id + " names a curve that does not exist: " + String(cid));
      });
      return { id: q.id, label: String(q.label === undefined ? q.id : q.label).slice(0, 60), x: q.x, y: q.y, on: on };
    });
    const rawRegions = Array.isArray(raw.regions) ? raw.regions : [];
    if (rawRegions.length > 8) throw new Error(what + " has more than 8 regions");
    const regions = rawRegions.map(function (r, i) {
      claim(r && r.id, "region " + i);
      return { id: r.id, label: String(r.label === undefined ? r.id : r.label).slice(0, 60), polygon: pairs(r.polygon, "region " + r.id, 3, 600) };
    });

    let xlo = Infinity;
    let xhi = -Infinity;
    let ylo = Infinity;
    let yhi = -Infinity;
    const see = function (q) {
      if (q[0] < xlo) xlo = q[0];
      if (q[0] > xhi) xhi = q[0];
      if (q[1] < ylo) ylo = q[1];
      if (q[1] > yhi) yhi = q[1];
    };
    curves.forEach(function (c) {
      c.points.forEach(see);
    });
    points.forEach(function (q) {
      see([q.x, q.y]);
    });
    regions.forEach(function (r) {
      r.polygon.forEach(see);
    });
    const x = axis(raw.x, xlo, xhi, "x");
    const y = axis(raw.y, ylo, yhi, "y");
    const sx = x.max - x.min;
    const sy = y.max - y.min;
    const on = [];
    points.forEach(function (q) {
      q.on.forEach(function (cid) {
        on.push({ point: q.id, curve: cid, distance: distanceToCurve(byId[cid].points, q.x, q.y, sx, sy) });
      });
    });
    return { x: x, y: y, curves: curves, points: points, regions: regions, byId: byId, on: on };
  }

  // Run a compiled scene and return it validated and normalised, together with what the
  // geometry itself says: `derived.from_picture` (the answer read off the drawing through
  // answer_from) and `derived.on` (how far each marked point is from each curve it names).
  function evaluateScene(scene, params) {
    const raw = scene(params);
    if (!raw || typeof raw !== "object") throw new Error("scene must return an object");
    if (!fin(raw.answer)) throw new Error("scene.answer is not a finite number: " + String(raw.answer));
    const d = drawing(raw, "scene");
    const curves = d.curves;
    const points = d.points;
    const regions = d.regions;
    const byId = d.byId;

    const af = raw.answer_from && typeof raw.answer_from === "object" ? raw.answer_from : null;
    let fromPicture = null;
    let answerFrom = null;
    if (af && typeof af.point === "string") {
      const q = points.filter(function (z) {
        return z.id === af.point;
      })[0];
      if (!q) throw new Error("answer_from names a point that does not exist: " + af.point);
      const coord = af.coord === "x" ? "x" : "y";
      answerFrom = { point: af.point, coord: coord };
      fromPicture = q[coord];
    } else if (af && typeof af.region === "string") {
      const r = regions.filter(function (z) {
        return z.id === af.region;
      })[0];
      if (!r) throw new Error("answer_from names a region that does not exist: " + af.region);
      answerFrom = { region: af.region };
      fromPicture = polygonArea(r.polygon);
    } else if (af && typeof af.curve === "string") {
      if (!byId[af.curve] || !fin(af.at_x)) throw new Error("answer_from needs an existing curve and a finite at_x");
      answerFrom = { curve: af.curve, at_x: af.at_x };
      fromPicture = curveAt(byId[af.curve].points, af.at_x);
      if (fromPicture === null) throw new Error("answer_from.at_x lies outside curve " + af.curve);
    }

    return {
      answer: raw.answer,
      x: d.x,
      y: d.y,
      curves: curves,
      points: points,
      regions: regions,
      answer_from: answerFrom,
      derived: { from_picture: fromPicture, on: d.on },
    };
  }

  // ---- figures: a drawing with no number attached (the picture shown with a question) ----

  function compileFigure(code) {
    const factory = new Function(
      '"use strict";\n' + code + '\n;if (typeof figure !== "function") { throw new Error("figure code must define function figure(params)"); }\nreturn figure;'
    );
    return factory();
  }

  function evaluateFigure(figure, params) {
    const d = drawing(figure(params), "figure");
    return { x: d.x, y: d.y, curves: d.curves, points: d.points, regions: d.regions, derived: { on: d.on } };
  }

  // ---- helpers scene and figure code may call (as SimCore.plot, SimCore.between) ----

  // The graph of y = f(x) from x0 to x1 as n + 1 points; x values where f is not finite are skipped.
  function plot(f, x0, x1, n) {
    n = Math.max(1, Math.min(599, Math.floor(n || 120)));
    const out = [];
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      const y = f(x);
      if (fin(y)) out.push([x, y]);
    }
    return out;
  }

  // The polygon between two curves (each a function of x, or a list of points) from x0 to x1:
  // along the first from x0 to x1, back along the second.
  function between(a, b, x0, x1, n) {
    n = Math.max(1, Math.min(290, Math.floor(n || 60)));
    const at = function (c, x) {
      return typeof c === "function" ? c(x) : curveAt(c, x);
    };
    const there = [];
    const back = [];
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      const ya = at(a, x);
      const yb = at(b, x);
      if (!fin(ya) || !fin(yb)) throw new Error("between(): a curve has no value at x = " + x);
      there.push([x, ya]);
      back.push([x, yb]);
    }
    return there.concat(back.reverse());
  }

  root.SimCore = {
    compileScene: compileScene,
    evaluateScene: evaluateScene,
    compileFigure: compileFigure,
    evaluateFigure: evaluateFigure,
    plot: plot,
    between: between,
    curveAt: curveAt,
    polygonArea: polygonArea,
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
