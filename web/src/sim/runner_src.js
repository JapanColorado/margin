/*
 * Simulation runner. Plain script (no imports): it is shipped as raw text and evaluated
 * after sim_core.js, either inside a Blob Web Worker (normal path) or directly in the
 * sandboxed iframe (fallback when Workers are unavailable). Needs the global SimCore.
 *
 * startSimRun(msg, post) -> cancel()
 *
 * msg:  {type:"run", runId, code, params, seed, estimand, outcome, totalTrials, statBatches, pace}
 * post: receives {type:"progress"|"done"|"error", runId, ...Snapshot}
 *
 * Statistics: trials are grouped into `statBatches` equal-size batches, and the estimate and
 * its batch-means standard error come from SimCore.summarise over those batches. The first
 * batch is run in small growing chunks (10, 20, 50, ... trials) purely so the learner sees
 * individual trials turn into a settling estimate; the chunks are merged into one batch.
 */
function startSimRun(msg, post) {
  "use strict";
  var cancelled = false;
  var timer = null;
  var runId = msg.runId;

  function fail(err) {
    cancelled = true;
    post({ type: "error", runId: runId, message: String((err && err.message) || err) });
  }

  var trial, rng;
  try {
    trial = SimCore.compileTrial(msg.code);
    rng = SimCore.makeRng(msg.seed === undefined ? 12345 : msg.seed);
  } catch (err) {
    fail(err);
    return function () {};
  }

  var estimand = msg.estimand === "variance" ? "variance" : "mean";
  var numeric = msg.outcome === "numeric";
  var total = Math.max(1000, msg.totalTrials || 200000);
  var nStat = Math.max(10, msg.statBatches || 50);
  var batchSize = Math.ceil(total / nStat);
  var pace = msg.pace || { early: 260, late: 45 };
  var KEEP = 12;

  var done = []; // completed equal-size batches
  var partial = null; // the batch currently being filled
  var samples = [];
  var hist = null; // {lo, hi, bins, counts}
  var pilotValues = []; // accepted values seen before the histogram range is fixed
  var trialsRun = 0;

  function emptyBatch() {
    return { n: 0, accepted: 0, sum: 0, sumsq: 0, min: Infinity, max: -Infinity };
  }
  function merge(into, b) {
    into.n += b.n;
    into.accepted += b.accepted;
    into.sum += b.sum;
    into.sumsq += b.sumsq;
    if (b.min < into.min) into.min = b.min;
    if (b.max > into.max) into.max = b.max;
  }

  // Fix the histogram range from the first few hundred accepted values.
  function buildHist() {
    if (!pilotValues.length) return;
    var lo = Infinity, hi = -Infinity, allInt = true;
    for (var i = 0; i < pilotValues.length; i++) {
      var v = pilotValues[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
      if (Math.floor(v) !== v) allInt = false;
    }
    var bins;
    if (allInt && hi - lo <= 60) {
      var pad = Math.max(1, Math.ceil((hi - lo) * 0.25));
      lo = lo - pad;
      hi = hi + pad;
      bins = hi - lo + 1;
      hist = { lo: lo - 0.5, hi: hi + 0.5, bins: bins, counts: [], integer: true };
    } else {
      var span = hi - lo || Math.abs(hi) || 1;
      hist = { lo: lo - span * 0.15, hi: hi + span * 0.15, bins: 30, counts: [], integer: false };
    }
    for (var k = 0; k < hist.bins; k++) hist.counts.push(0);
    for (var j = 0; j < pilotValues.length; j++) addToHist(pilotValues[j]);
    pilotValues = null;
  }
  function addToHist(v) {
    var b = Math.floor(((v - hist.lo) / (hist.hi - hist.lo)) * hist.bins);
    if (b < 0) b = 0;
    if (b >= hist.bins) b = hist.bins - 1;
    hist.counts[b]++;
  }

  function runChunk(n) {
    var opts = {};
    var needPilot = numeric && !hist;
    // While the histogram range is unknown, keep every outcome of the chunk so the range
    // can be derived from real data; afterwards let runBatch bin them directly.
    if (needPilot) opts.keepSamples = n;
    else if (samples.length < KEEP) opts.keepSamples = KEEP - samples.length;
    if (numeric && hist) opts.hist = { lo: hist.lo, hi: hist.hi, bins: hist.bins };
    var b = SimCore.runBatch(trial, msg.params || {}, rng, n, opts);
    trialsRun += n;
    for (var i = 0; i < b.samples.length; i++) {
      var s = b.samples[i];
      if (samples.length < KEEP) samples.push({ value: s.value, label: s.label });
      if (needPilot && s.value !== null) pilotValues.push(s.value);
    }
    if (needPilot && pilotValues.length >= 300) buildHist();
    if (b.counts && hist) for (var k = 0; k < hist.bins; k++) hist.counts[k] += b.counts[k];
    if (!partial) partial = emptyBatch();
    merge(partial, b);
    if (partial.n >= batchSize) {
      done.push(partial);
      partial = null;
    }
  }

  function snapshot(type) {
    var all = partial ? done.concat([partial]) : done;
    var s = SimCore.summarise(estimand, all);
    var se = s.se;
    // With a single (partial) batch there is no batch-means SE yet; for a mean the textbook
    // formula sd/sqrt(n) is exact, so use it until at least two batches exist.
    if ((se === null || done.length < 2) && estimand === "mean" && s.accepted > 1) {
      var sum = 0, sumsq = 0;
      for (var i = 0; i < all.length; i++) {
        sum += all[i].sum;
        sumsq += all[i].sumsq;
      }
      var mean = sum / s.accepted;
      var v = Math.max(0, sumsq / s.accepted - mean * mean);
      se = Math.sqrt(v / s.accepted);
    }
    var tally = null;
    if (!numeric) {
      var succ = 0;
      for (var j = 0; j < all.length; j++) succ += all[j].sum;
      tally = { success: succ, fail: s.accepted - succ };
    }
    if (type === "done" && numeric && !hist) buildHist();
    return {
      type: type,
      runId: runId,
      n: s.n,
      accepted: s.accepted,
      estimate: s.estimate,
      se: se,
      min: s.min,
      max: s.max,
      batches: done.length,
      total: total,
      samples: samples.slice(),
      tally: tally,
      hist: hist ? { lo: hist.lo, hi: hist.hi, bins: hist.bins, counts: hist.counts.slice(), integer: hist.integer } : null,
    };
  }

  // Chunk schedule: 10, 20, 50, 100, 200, 500, ... until the first batch is full, then
  // whole batches.
  var early = [10, 20, 50, 100, 200, 500, 1000, 2000];
  var step = 0;

  function tick() {
    if (cancelled) return;
    try {
      var remainingInBatch = batchSize - (partial ? partial.n : 0);
      var n;
      var isEarly = done.length === 0;
      if (isEarly) {
        var target = step < early.length ? early[step] : remainingInBatch;
        n = Math.min(target - (partial ? partial.n : 0), remainingInBatch);
        if (n <= 0) n = remainingInBatch;
        step++;
      } else {
        n = Math.min(remainingInBatch, total - trialsRun);
      }
      n = Math.max(1, Math.min(n, total - trialsRun));
      runChunk(n);
      if (trialsRun >= total) {
        if (partial && partial.n > 0) {
          // A short trailing batch would distort the batch-means SE; fold it into the last full one.
          if (done.length) merge(done[done.length - 1], partial);
          else done.push(partial);
          partial = null;
        }
        post(snapshot("done"));
        return;
      }
      post(snapshot("progress"));
      timer = setTimeout(tick, isEarly ? pace.early : pace.late);
    } catch (err) {
      fail(err);
    }
  }

  timer = setTimeout(tick, 0);
  return function cancel() {
    cancelled = true;
    if (timer !== null) clearTimeout(timer);
  };
}

/*
 * Deterministic models ("response curve"). No randomness, no batching: evaluate
 * model(params) at the current parameter values and along a sweep of one parameter.
 *
 * startSweep(msg, post) -> cancel()
 *
 * msg:  {type:"sweep", runId, code, params, name, values}
 *       `name` may be null (a model with no parameters): then only `value` is computed.
 * post: receives {type:"curve", runId, xs, ys, value} or {type:"error", runId, message}
 *       ys[i] is null where the model fails at xs[i]; `value` is the model at `params` itself.
 */
function startSweep(msg, post) {
  "use strict";
  var runId = msg.runId;
  try {
    var params = msg.params || {};
    var model = SimCore.compileModel(msg.code);
    var value = null;
    try {
      value = SimCore.evaluateModel(model, params);
    } catch (err) {
      value = null;
    }
    var curve = msg.name ? SimCore.sweep(msg.code, params, msg.name, msg.values || []) : { xs: [], ys: [] };
    post({ type: "curve", runId: runId, xs: curve.xs, ys: curve.ys, value: value });
  } catch (err) {
    post({ type: "error", runId: runId, message: String((err && err.message) || err) });
  }
  return function cancel() {};
}

/*
 * Scenes ("a drawing the page redraws as the sliders move"). One evaluation per message:
 * SimCore.evaluateScene(SimCore.compileScene(code), params) validates and normalises what
 * scene(params) returned. The compiled function is kept between messages, because a slider
 * drag asks for the same code at many settings.
 *
 * startScene(msg, post) -> cancel()
 *
 * msg:  {type:"scene", runId, code, params, withhold}
 * post: receives {type:"scene", runId, scene, withheld, hidden: {points, regions}, mark}
 *       or {type:"error", runId, message}
 *
 * With `withhold` (before the learner has committed a prediction) the answer never leaves the
 * sandbox: `scene.answer` and `scene.derived.from_picture` are null, and whatever in the
 * drawing would let the answer be read straight off is removed (see withholdAnswer).
 */
var __sceneCache = { code: null, fn: null };

function startScene(msg, post) {
  "use strict";
  var runId = msg.runId;
  try {
    if (__sceneCache.code !== msg.code || !__sceneCache.fn) {
      __sceneCache = { code: msg.code, fn: SimCore.compileScene(msg.code) };
    }
    var scene = SimCore.evaluateScene(__sceneCache.fn, msg.params || {});
    var mark = null;
    var hidden = { points: 0, regions: 0 };
    if (msg.withhold) {
      var held = withholdAnswer(scene);
      hidden = { points: held.points, regions: held.regions };
      mark = held.mark;
    }
    post({ type: "scene", runId: runId, scene: scene, withheld: !!msg.withhold, hidden: hidden, mark: mark });
  } catch (err) {
    post({ type: "error", runId: runId, message: String((err && err.message) || err) });
  }
  return function cancel() {};
}

/*
 * Strip the answer out of a normalised scene, in place. What goes, by what answer_from names:
 *   a point's coordinate  that point; every other marked point that shares one of its
 *                         coordinates (it would mark the same height or position); and every
 *                         region with a corner at the answer's coordinate (its edge would
 *                         draw a line at the answer)
 *   a region's area       nothing is removed: the region is drawn, its area is not stated
 *   a curve's height      marked points standing at that x
 * Returns how many points and regions were removed, and `mark`: when the answer is a marked
 * point's coordinate, {coord} (the axis it is read on, so the learner may predict by marking
 * the drawing); otherwise null. It says nothing else about the answer.
 */
function withholdAnswer(scene) {
  "use strict";
  var af = scene.answer_from;
  var sx = scene.x.max - scene.x.min;
  var sy = scene.y.max - scene.y.min;
  var near = function (a, b, span) {
    return Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(span), 1e-12);
  };
  var nPoints = scene.points.length;
  var nRegions = scene.regions.length;
  if (af && typeof af.point === "string") {
    var target = null;
    for (var i = 0; i < scene.points.length; i++) if (scene.points[i].id === af.point) target = scene.points[i];
    if (target) {
      var tx = target.x;
      var ty = target.y;
      scene.points = scene.points.filter(function (q) {
        return q.id !== af.point && !near(q.x, tx, sx) && !near(q.y, ty, sy);
      });
      var axis = af.coord === "x" ? 0 : 1;
      var value = axis === 0 ? tx : ty;
      var span = axis === 0 ? sx : sy;
      scene.regions = scene.regions.filter(function (r) {
        for (var k = 0; k < r.polygon.length; k++) if (near(r.polygon[k][axis], value, span)) return false;
        return true;
      });
    }
  } else if (af && typeof af.curve === "string") {
    scene.points = scene.points.filter(function (q) {
      return !near(q.x, af.at_x, sx);
    });
  }
  var kept = {};
  for (var j = 0; j < scene.points.length; j++) kept[scene.points[j].id] = true;
  scene.answer = null;
  scene.derived = {
    from_picture: null,
    on: scene.derived.on.filter(function (o) {
      return kept[o.point];
    }),
  };
  var mark = af && typeof af.point === "string" ? { coord: af.coord === "x" ? "x" : "y" } : null;
  return { points: nPoints - scene.points.length, regions: nRegions - scene.regions.length, mark: mark };
}
