"""Figures: the drawing shown with a question, and the graph questions answered on it.

The author writes `figure_js` (`function figure(params)`, the scene contract without a number).
It is run here, in the sandbox, once, and the normalised drawing is what gets stored and served:
the learner's device receives data, never the code. For a graph question the answer key is tied
to the geometry wherever the geometry can say something: the marks named must exist and leave a
real choice, a curve said to shift must be the only one that moved and must have moved the way
the key says, and a point to be placed must be where closed-form code puts it."""

from __future__ import annotations

from ..grading import DIRECTIONS, GRAPH_MODES
from ..sandbox.jsrunner import run_figure
from ..sandbox.pyrunner import run_points

ON_CURVE_TOL = 0.01  # as verify.ON_CURVE_TOL: a share of the plot
POINT_REL_TOL = 1e-3
SHIFT_MIN = 0.01  # a shift must move the curve by at least this share of the plot to be visible
SHIFT_SAMPLES = 21


def public(fig: dict, *, without_point: str | None = None) -> dict:
    """The drawing as served: no `derived`, no `on`, and optionally one marked point left out."""
    return {
        "x": fig["x"], "y": fig["y"],
        "curves": [{k: c[k] for k in ("id", "label", "points", "style", "group")} for c in fig["curves"]],
        "points": [{k: q[k] for k in ("id", "label", "x", "y")} for q in fig["points"] if q["id"] != without_point],
        "regions": [{k: r[k] for k in ("id", "label", "polygon")} for r in fig["regions"]],
    }


def curve_at(points: list, x: float) -> float | None:
    """y on a polyline at x (SimCore.curveAt)."""
    for a, b in zip(points, points[1:]):
        if min(a[0], b[0]) <= x <= max(a[0], b[0]):
            if b[0] == a[0]:
                return a[1]
            return a[1] + (x - a[0]) / (b[0] - a[0]) * (b[1] - a[1])
    return None


def _displacement(before: list, after: list, axis: str, span_other: tuple[float, float], scale: float) -> tuple[float, float, int] | None:
    """How far a curve moved along `axis` ("x" or "y"), as shares of the plot: (smallest, largest,
    samples) over the positions on the other axis where both versions exist. None if they never do."""
    if axis == "x":  # compare x at the same y: read the polylines sideways
        before = [[q[1], q[0]] for q in before]
        after = [[q[1], q[0]] for q in after]
    lo = max(min(q[0] for q in before), min(q[0] for q in after), span_other[0])
    hi = min(max(q[0] for q in before), max(q[0] for q in after), span_other[1])
    if not hi > lo:
        return None
    moves = []
    for k in range(SHIFT_SAMPLES):
        t = lo + (hi - lo) * (k + 0.5) / SHIFT_SAMPLES
        a, b = curve_at(before, t), curve_at(after, t)
        if a is not None and b is not None:
            moves.append((b - a) / scale)
    return (min(moves), max(moves), len(moves)) if moves else None


def shift_direction(before: dict, after: dict, curve_id: str, direction: str) -> str | None:
    """None if the curve `curve_id` moved `direction` between the two drawings, everywhere it can
    be compared; otherwise what is wrong."""
    b = next(c for c in before["curves"] if c["id"] == curve_id)
    a = next(c for c in after["curves"] if c["id"] == curve_id)
    sx = before["x"]["max"] - before["x"]["min"]
    sy = before["y"]["max"] - before["y"]["min"]
    horizontal = direction in ("left", "right")
    got = _displacement(
        b["points"], a["points"], "x" if horizontal else "y",
        (before["y"]["min"], before["y"]["max"]) if horizontal else (before["x"]["min"], before["x"]["max"]),
        sx if horizontal else sy,
    )
    if got is None:
        return f"the two versions of curve {curve_id} cannot be compared {'at any height' if horizontal else 'at any x'}"
    lo, hi, _ = got
    sign = 1 if direction in ("right", "up") else -1
    if sign * lo < -1e-9 or sign * hi < -1e-9:
        seen = "both ways (it rotates or crosses its old position)" if lo < 0 < hi else {1: "left" if horizontal else "down", -1: "right" if horizontal else "up"}[sign]
        return f"the key says curve {curve_id} moves {direction}, but in the drawing it moves {seen}"
    if max(abs(lo), abs(hi)) < SHIFT_MIN:
        return f"curve {curve_id} moves by less than {SHIFT_MIN:.0%} of the plot: too little to see"
    return None


def _same_curve(a: dict, b: dict) -> bool:
    return len(a["points"]) == len(b["points"]) and all(abs(p[0] - q[0]) < 1e-9 and abs(p[1] - q[1]) < 1e-9 for p, q in zip(a["points"], b["points"]))


def _inside(fig: dict, x: float, y: float) -> bool:
    return fig["x"]["min"] < x < fig["x"]["max"] and fig["y"]["min"] < y < fig["y"]["max"]


async def verify_figure(p: dict, rep, facts: dict) -> bool:
    """Run a problem's `figure_js`; on success `facts` gets `figure` (as served) and, for a
    graph question, `graph` ({mode, directions}), `graph_key` (a GraphAnswer) and `figure_after`.
    A problem without `figure_js` passes untouched, unless it is a graph question."""
    is_graph = p.get("kind") == "graph"
    code = p.get("figure_js")
    if not code:
        return rep.add("figure", False, "a graph question needs figure_js") if is_graph else True
    g = p.get("graph") or {}
    mode = g.get("mode")
    if is_graph and mode not in GRAPH_MODES:
        return rep.add("graph", False, f"graph.mode must be one of {', '.join(GRAPH_MODES)}")
    shift = is_graph and mode == "shift"
    runs = await run_figure(code, [{"shifted": 0}, {"shifted": 1}] if shift else [{}])
    for r in runs:
        if not r.ok:
            return rep.add("figure", False, f"figure() failed: {r.error}")
    fig = runs[0].scene
    for r in runs:
        for o in r.scene["derived"]["on"]:
            if o["distance"] > ON_CURVE_TOL:
                return rep.add("figure", False, f"the point {o['point']} is not on the curve {o['curve']} (off by {o['distance']:.1%} of the plot)")
    target = g.get("target") if is_graph and mode == "place" else None

    # Marked points against closed-form coordinates, when the problem's Python gives them.
    exact_pts = None
    if fig["points"] and p.get("exact_py"):
        pts = (await run_points(p["exact_py"], [{}]))[0]
        if pts.ok:
            exact_pts = pts.data or {}
            sx, sy = fig["x"]["max"] - fig["x"]["min"], fig["y"]["max"] - fig["y"]["min"]
            for q in fig["points"]:
                ref = exact_pts.get(q["id"])
                if ref is None:
                    if q["id"] == target:
                        return rep.add("points", False, f"exact_points() gives no coordinates for the point to be placed ({target})")
                    continue
                if abs(ref[0] - q["x"]) > max(1e-9, POINT_REL_TOL * sx) or abs(ref[1] - q["y"]) > max(1e-9, POINT_REL_TOL * sy):
                    return rep.add("points", False, f"the figure puts {q['id']} at ({q['x']:.6g}, {q['y']:.6g}); the closed form says ({ref[0]:.6g}, {ref[1]:.6g})")
        elif "does not define" not in (pts.error or ""):
            return rep.add("points", False, f"exact_points(params) failed: {pts.error}")

    n = {"curves": len(fig["curves"]), "points": len(fig["points"]), "regions": len(fig["regions"])}
    drawn = f"{n['curves']} curve(s), {n['points']} marked point(s), {n['regions']} region(s)"
    if not is_graph:
        facts["figure"] = public(fig)
        return rep.add("figure", True, f"figure drawn: {drawn}")

    ids = {"regions": [r["id"] for r in fig["regions"]], "point": [q["id"] for q in fig["points"]], "curve": [c["id"] for c in fig["curves"]]}
    if mode in ("regions", "point", "curve"):
        marks = list(dict.fromkeys(g.get("marks") or []))
        have = ids[mode]
        what = {"regions": "region", "point": "marked point", "curve": "curve"}[mode]
        if not marks or any(m not in have for m in marks):
            return rep.add("graph", False, f"graph.marks must name {what}s of the figure; it has {have}, the key names {marks}")
        if mode != "regions" and len(marks) != 1:
            return rep.add("graph", False, f"a {mode} question has exactly one right {what}")
        if len(have) < 2 or len(marks) >= len(have):
            return rep.add("graph", False, f"the figure needs at least one {what} that is not an answer, or there is nothing to choose between")
        facts.update(figure=public(fig), graph={"mode": mode, "directions": None}, graph_key={"marks": marks}, figure_after=None)
        return rep.add("figure", True, f"figure drawn: {drawn}; the key names {len(marks)} of {len(have)} {what}s")

    if mode == "shift":
        after = runs[1].scene
        cid, direction = g.get("curve"), g.get("direction")
        if cid not in ids["curve"] or direction not in DIRECTIONS:
            return rep.add("graph", False, f"a shift question needs graph.curve (one of {ids['curve']}) and graph.direction (one of {', '.join(DIRECTIONS)})")
        if len(ids["curve"]) < 2:
            return rep.add("graph", False, "a shift question needs at least two curves to choose between")
        if [c["id"] for c in after["curves"]] != ids["curve"]:
            return rep.add("graph", False, "figure({shifted: 1}) must draw the same curves, by the same ids, as figure({shifted: 0})")
        moved = [b["id"] for b, a in zip(fig["curves"], after["curves"]) if not _same_curve(b, a)]
        if moved != [cid]:
            return rep.add("graph", False, f"the key says only curve {cid} moves; between the two drawings {moved or 'no curve'} moved")
        wrong = shift_direction(fig, after, cid, direction)
        if wrong:
            return rep.add("graph", False, wrong)
        old = next(c for c in fig["curves"] if c["id"] == cid)
        shown = public(after)
        shown["curves"].append({"id": f"{cid}__before", "label": f"{old['label']} (before)"[:60], "points": old["points"], "style": "dashed", "group": old["group"]})
        directions = ["left", "right"] if direction in ("left", "right") else ["up", "down"]
        facts.update(figure=public(fig), graph={"mode": mode, "directions": directions}, graph_key={"curve": cid, "direction": direction}, figure_after=shown)
        return rep.add("figure", True, f"figure drawn: {drawn}; between the two drawings only {cid} moves, and it moves {direction}")

    # place
    q = next((z for z in fig["points"] if z["id"] == target), None)
    if q is None:
        return rep.add("graph", False, f"a place question needs graph.target, the id of the marked point the learner must place; the figure has {ids['point']}")
    if exact_pts is None or target not in exact_pts:
        return rep.add("points", False, "a place question needs exact_py defining exact_points(params) with the coordinates of the point to be placed")
    if not _inside(fig, q["x"], q["y"]):
        return rep.add("graph", False, f"the point to be placed ({q['x']:.6g}, {q['y']:.6g}) is on the edge of the plot or outside it: fix the axes so it lies well inside")
    facts.update(figure=public(fig, without_point=target), graph={"mode": mode, "directions": None}, graph_key={"x": q["x"], "y": q["y"]}, figure_after=public(fig))
    return rep.add("figure", True, f"figure drawn: {drawn}; the point to place matches its closed-form coordinates and is not in the figure as served")


# ---------------------------------------------------------------- the figure in words (for the solver and the judges)


def _num(v: float) -> str:
    return f"{v:.5g}"


def _sample(points: list, limit: int = 9) -> list:
    if len(points) <= limit:
        return points
    step = (len(points) - 1) / (limit - 1)
    return [points[round(i * step)] for i in range(limit)]


def _outline(poly: list, limit: int = 14) -> list:
    """A polygon's corners: points where the outline turns, so a triangle drawn with 120 points
    reads as three."""
    n = len(poly)
    xs = [q[0] for q in poly]
    ys = [q[1] for q in poly]
    sx, sy = (max(xs) - min(xs)) or 1.0, (max(ys) - min(ys)) or 1.0
    keep = []
    for i in range(n):
        a, b, c = poly[i - 1], poly[i], poly[(i + 1) % n]
        cross = (b[0] - a[0]) / sx * (c[1] - b[1]) / sy - (b[1] - a[1]) / sy * (c[0] - b[0]) / sx
        if abs(cross) > 1e-6:
            keep.append(b)
    return _sample(keep or poly, limit)


def describe(fig: dict) -> str:
    """The figure as text, with what a learner could read off it and no more."""
    lines = [
        f"x axis: \"{fig['x']['label']}\", from {_num(fig['x']['min'])} to {_num(fig['x']['max'])}. "
        f"y axis: \"{fig['y']['label']}\", from {_num(fig['y']['min'])} to {_num(fig['y']['max'])}.",
        "Curves (id, label, points along it):",
    ]
    for c in fig["curves"]:
        pts = ", ".join(f"({_num(x)}, {_num(y)})" for x, y in _sample(c["points"]))
        lines.append(f"- {c['id']} \"{c['label']}\"{' (dashed)' if c['style'] == 'dashed' else ''}: {pts}")
    if fig["points"]:
        lines.append("Marked points (id, label, position):")
        lines += [f"- {q['id']} \"{q['label']}\": ({_num(q['x'])}, {_num(q['y'])})" for q in fig["points"]]
    if fig["regions"]:
        lines.append("Shaded regions (id, label, corners in order):")
        for r in fig["regions"]:
            lines.append(f"- {r['id']} \"{r['label']}\": " + ", ".join(f"({_num(x)}, {_num(y)})" for x, y in _outline(r["polygon"])))
    return "\n".join(lines)


def answer_format(graph: dict) -> str:
    mode = graph["mode"]
    if mode == "regions":
        return "Answer by naming every shaded region that applies: `marks` is the list of their ids."
    if mode == "point":
        return "Answer by naming the one marked point: `marks` is a list holding its id."
    if mode == "curve":
        return "Answer by naming the one curve: `marks` is a list holding its id."
    if mode == "shift":
        a, b = graph["directions"]
        return f"Answer by naming the one curve that moves and which way: `marks` is a list holding its id, `direction` is \"{a}\" or \"{b}\"."
    return "Answer by giving the position on the plot: `xy` is [x, y] in the units of the axes."
