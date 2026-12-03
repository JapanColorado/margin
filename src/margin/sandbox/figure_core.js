/*
 * figure_core.js — validates and normalises the figures drawn with questions.
 *
 * Loaded by the Node verifier (src/margin/sandbox/node_runner.js) when an item is built; the
 * figure it returns is stored as data, and the page draws that data (web/src/components/drawing.ts,
 * FigureView). No imports, no DOM, no I/O. Everything hangs off one global, SimCore (the name it
 * had when it also ran simulations; figure code calls SimCore.plot and SimCore.between).
 *
 * Contract for model-written figure code:
 *
 *   function figure(params) { ... }
 *   // returns {x: {label, min?, max?}, y: {...}, curves: [{id, label, points: [[x, y], ...],
 *   //          style?: "solid" | "dashed", group?: string}],
 *   //          points?: [{id, label, x, y, on?: [curve ids]}],
 *   //          regions?: [{id, label, polygon: [[x, y], ...]}]}
 *
 * evaluateFigure() also reports how far every marked point is from the curves it claims to lie on.
 */
(function (root) {
  "use strict";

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

  // A figure's drawing, validated and normalised: axes, curves, marked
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

  // ---- helpers figure code may call (as SimCore.plot, SimCore.between) ----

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
    compileFigure: compileFigure,
    evaluateFigure: evaluateFigure,
    plot: plot,
    between: between,
    curveAt: curveAt,
    polygonArea: polygonArea,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
