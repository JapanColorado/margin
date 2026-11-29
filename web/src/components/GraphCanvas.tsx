import cytoscape, { Core, ElementDefinition, StylesheetJson } from "cytoscape";
import dagre from "cytoscape-dagre";
import { useEffect, useRef, useState } from "react";
import type { EdgeType, Graph, GraphNode, MasteryState, Weather } from "../api";

let registered = false;
function ensureRegistered() {
  if (!registered) {
    cytoscape.use(dagre);
    registered = true;
  }
}

export interface GraphFilters {
  chapterId: number | null;
  search: string;
  edgeTypes: Record<EdgeType, boolean>;
}

/** "layers": dagre over prerequisite links. "chapters": one band per chapter, in book order. */
export type GraphLayoutMode = "layers" | "chapters";

/**
 * What a node's fill shows. "mastery": the belief that the learner has the concept (cleared /
 * borderline / not mastered). "memory": the weather, i.e. predicted recall right now, with a
 * double ring on mastered nodes and a tick on transfer-verified ones.
 */
export type GraphColorMode = "mastery" | "memory";

interface Props {
  graph: Graph;
  selectedId: number | null;
  filters: GraphFilters;
  mode: GraphLayoutMode;
  colorMode?: GraphColorMode;
  /** When set, concepts outside this set (the plan's path) are drawn faintly. */
  pathIds?: ReadonlySet<number> | null;
  chapterLabel: (chapterId: number) => string;
  onSelect: (nodeId: number | null) => void;
  /** Bump to re-fit the viewport. */
  fitSignal: number;
}

// Chapter tints: evenly spaced hues, readable on both themes.
export function chapterColor(index: number, dark: boolean): string {
  const hue = (index * 47) % 360;
  // Comma syntax: cytoscape does not parse the space-separated form.
  return dark ? `hsl(${hue}, 55%, 62%)` : `hsl(${hue}, 50%, 40%)`;
}

const STATE_WORD: Record<MasteryState, string> = { unknown: "unknown", cleared: "cleared", borderline: "borderline", not_mastered: "not mastered" };
export const WEATHER_WORD: Record<Weather, string> = { fog: "never retrieved", clear: "clear", cloudy: "cloudy", rain: "rain", storm: "storm" };

function palette(el: Element) {
  const cs = getComputedStyle(el);
  const v = (n: string, f: string) => cs.getPropertyValue(n).trim() || f;
  return {
    text: v("--text", "#222"),
    muted: v("--muted", "#777"),
    border: v("--border-strong", "#ccc"),
    accent: v("--accent", "#a8481f"),
    // Fill = what you have shown about the concept. Saturated enough to read as a heat map
    // when the whole book is on screen and the labels are too small to see.
    state: {
      cleared: v("--map-cleared", "#9fd3b3"),
      borderline: v("--map-borderline", "#ecd08c"),
      not_mastered: v("--map-not-mastered", "#eba79e"),
      unknown: v("--map-unknown", "#e6e1d8"),
    } as Record<MasteryState, string>,
    bad: v("--bad", "#a83428"),
    info: v("--info", "#2c5d8f"),
    ok: v("--ok", "#2a7347"),
    weather: {
      clear: v("--weather-clear", "#f3dc7a"),
      cloudy: v("--weather-cloudy", "#b9c9d9"),
      rain: v("--weather-rain", "#6f9bd1"),
      storm: v("--weather-storm", "#6a4fa3"),
      fog: v("--map-unknown", "#e6e1d8"),
    } as Record<Weather, string>,
    // The label colour that reads on each weather fill.
    weatherInk: {
      clear: v("--weather-clear-ink", "#1f1d1a"),
      cloudy: v("--weather-cloudy-ink", "#1f1d1a"),
      rain: v("--weather-rain-ink", "#0f2138"),
      storm: v("--weather-storm-ink", "#ffffff"),
      fog: v("--text", "#222"),
    } as Record<Weather, string>,
  };
}

/** How one node is drawn in the given colour mode: the data its cytoscape element carries. */
function lookOf(n: GraphNode, colorMode: GraphColorMode, p: ReturnType<typeof palette>) {
  if (colorMode === "memory") {
    const l = n.learner;
    const weather: Weather = l ? l.weather : "fog";
    return {
      fill: p.weather[weather],
      ink: p.weatherInk[weather],
      // No evidence at all: fogged. A belief without a memory (weather "fog") is drawn solid but pale.
      fog: l ? 0 : 1,
      ring: l?.mastered ? "mastered" : "",
      label: l?.transfer.verified ? `${n.name} ✓` : n.name,
      word: l ? (l.recall !== null ? `${WEATHER_WORD[weather]}, recall ${Math.round(l.recall * 100)}%` : WEATHER_WORD.fog) + (l.mastered ? ", mastered" : "") : "nothing known yet",
    };
  }
  return { fill: p.state[n.state], ink: p.text, fog: n.state === "unknown" ? 1 : 0, ring: "", label: n.name, word: STATE_WORD[n.state] };
}

const NODE_W = 150;
const NODE_H = 44;

function buildStyle(p: ReturnType<typeof palette>, big: boolean): StylesheetJson {
  return [
    {
      selector: "node",
      style: {
        shape: "round-rectangle",
        width: NODE_W,
        height: NODE_H,
        "background-color": "data(fill)",
        "border-width": 2,
        "border-color": "data(tint)",
        label: "data(label)",
        color: "data(ink)",
        "font-size": 11,
        "font-family": "system-ui, -apple-system, 'Segoe UI', sans-serif",
        "text-wrap": "wrap",
        "text-max-width": `${NODE_W - 12}px`,
        "text-valign": "center",
        "text-halign": "center",
        "min-zoomed-font-size": 6,
      },
    },
    // Fogged: you have given no evidence about this concept yet.
    { selector: "node[fog = 1]", style: { "background-opacity": 0.6, "border-style": "dashed", "border-opacity": 0.65, color: p.muted } },
    // Mastered (memory colouring): a double ring, in place of the chapter tint.
    { selector: 'node[ring = "mastered"]', style: { "border-width": 6, "border-style": "double", "border-color": p.ok, "border-opacity": 1 } },
    {
      selector: "node.chapter-label",
      style: {
        shape: "rectangle",
        width: 1,
        height: 1,
        "background-opacity": 0,
        "border-width": 0,
        label: "data(label)",
        color: p.muted,
        "font-size": 22,
        "font-weight": 600,
        "text-halign": "right",
        "text-valign": "center",
        "text-wrap": "none",
        "min-zoomed-font-size": 4,
        events: "no",
      },
    },
    { selector: "node:selected", style: { "border-width": 4, "border-color": p.accent, "border-style": "solid", "border-opacity": 1, "background-opacity": 1, color: "data(ink)" } },
    { selector: "node.offpath", style: { opacity: 0.22 } },
    { selector: "node.dim", style: { opacity: 0.14 } },
    { selector: "node.match", style: { "border-width": 4, "border-color": p.info, "border-style": "solid", "border-opacity": 1 } },
    { selector: "node.neighbour", style: { "border-opacity": 1, "border-style": "solid", "background-opacity": 1 } },
    {
      selector: "edge",
      style: {
        width: 1.4,
        "curve-style": big ? "straight" : "bezier",
        "line-color": p.muted,
        "target-arrow-color": p.muted,
        "target-arrow-shape": "triangle",
        "arrow-scale": 0.9,
        opacity: big ? 0.28 : 0.45,
      },
    },
    { selector: 'edge[type = "part_of"]', style: { "line-style": "dashed", "target-arrow-shape": "diamond" } },
    { selector: 'edge[type = "contrasts_with"]', style: { "line-style": "dotted", "line-color": p.info, "target-arrow-shape": "none", width: 2, opacity: 0.8 } },
    { selector: 'edge[type = "confused_with"]', style: { "line-style": "dotted", "line-color": p.bad, "target-arrow-shape": "none", width: 2, opacity: 0.8 } },
    { selector: "edge.offpath", style: { opacity: 0.08 } },
    { selector: "edge.hidden", style: { display: "none" } },
    { selector: "edge.dim", style: { opacity: 0.05 } },
    { selector: "edge.hot", style: { "line-color": p.accent, "target-arrow-color": p.accent, width: 2.6, opacity: 1, "z-index": 10 } },
  ] as StylesheetJson;
}

/** Longest-path depth of every node over prerequisite links (foundations = 0). */
function depths(graph: Graph): Map<number, number> {
  const out = new Map<number, number[]>();
  const indeg = new Map<number, number>();
  for (const n of graph.nodes) indeg.set(n.id, 0);
  for (const e of graph.edges) {
    if (e.type !== "prerequisite" || !indeg.has(e.src) || !indeg.has(e.dst)) continue;
    (out.get(e.src) ?? out.set(e.src, []).get(e.src)!).push(e.dst);
    indeg.set(e.dst, (indeg.get(e.dst) ?? 0) + 1);
  }
  const depth = new Map<number, number>();
  const queue = graph.nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  for (const id of queue) depth.set(id, 0);
  while (queue.length) {
    const id = queue.shift() as number;
    for (const next of out.get(id) ?? []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, (depth.get(id) ?? 0) + 1));
      indeg.set(next, (indeg.get(next) ?? 1) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  return depth; // nodes on a cycle (should not exist) simply get no depth
}

/**
 * One band per chapter, foundations first inside each band. Bands are packed into as many
 * side-by-side columns (read top to bottom, then left to right, in book order) as makes the
 * whole map best fill a viewport of the given aspect ratio.
 */
function bandPositions(
  graph: Graph,
  chapterOrder: number[],
  viewW: number,
  viewH: number,
): { pos: Map<number, { x: number; y: number }>; labels: { chapterId: number; x: number; y: number }[] } {
  const depth = depths(graph);
  const byChapter = new Map<number, GraphNode[]>();
  for (const n of graph.nodes) (byChapter.get(n.chapter_id) ?? byChapter.set(n.chapter_id, []).get(n.chapter_id)!).push(n);
  const maxCount = Math.max(1, ...Array.from(byChapter.values()).map((l) => l.length));
  const cols = Math.min(10, Math.max(3, Math.ceil(Math.sqrt(maxCount) * 1.6)));
  const cellW = NODE_W + 18;
  const cellH = NODE_H + 16;
  const HEAD = 38;
  const GAP_Y = 34;
  const GAP_X = 90;
  const bandW = cols * cellW;

  const bands = chapterOrder
    .map((ch) => {
      const list = (byChapter.get(ch) ?? []).slice().sort((a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || a.id - b.id);
      return { ch, list, h: HEAD + Math.ceil(list.length / cols) * cellH + GAP_Y };
    })
    .filter((b) => b.list.length > 0);
  const totalH = bands.reduce((s, b) => s + b.h, 0);

  // Split the bands into k consecutive runs of roughly equal height.
  const split = (k: number): (typeof bands)[] => {
    const runs: (typeof bands)[] = [[]];
    const target = totalH / k;
    let acc = 0;
    for (const b of bands) {
      const cur = runs[runs.length - 1];
      if (cur.length > 0 && runs.length < k && acc + b.h / 2 > target * runs.length) runs.push([b]);
      else cur.push(b);
      acc += b.h;
    }
    return runs;
  };
  let best = split(1);
  let bestZoom = 0;
  for (let k = 1; k <= Math.min(8, bands.length); k++) {
    const runs = split(k);
    const w = runs.length * bandW + (runs.length - 1) * GAP_X;
    const h = Math.max(...runs.map((r) => r.reduce((s, b) => s + b.h, 0)));
    const zoom = Math.min(viewW / w, viewH / h);
    if (zoom > bestZoom) {
      bestZoom = zoom;
      best = runs;
    }
  }

  const pos = new Map<number, { x: number; y: number }>();
  const labels: { chapterId: number; x: number; y: number }[] = [];
  best.forEach((run, ci) => {
    const x0 = ci * (bandW + GAP_X);
    let y = 0;
    for (const b of run) {
      labels.push({ chapterId: b.ch, x: x0 - NODE_W / 2, y });
      b.list.forEach((n, i) => pos.set(n.id, { x: x0 + (i % cols) * cellW, y: y + HEAD + Math.floor(i / cols) * cellH }));
      y += b.h;
    }
  });
  return { pos, labels };
}

export function GraphCanvas({ graph, selectedId, filters, mode, colorMode = "mastery", pathIds = null, chapterLabel, onSelect, fitSignal }: Props) {
  const colorModeRef = useRef(colorMode);
  colorModeRef.current = colorMode;
  const host = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const cyRef = useRef<Core | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const chapterLabelRef = useRef(chapterLabel);
  chapterLabelRef.current = chapterLabel;
  const [scheme, setScheme] = useState(0);
  const [laying, setLaying] = useState(false);
  const laidOut = useRef<GraphLayoutMode | null>(null);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => setScheme((s) => s + 1);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  // (Re)build the cytoscape instance when the graph data, layout mode or colour scheme changes.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    ensureRegistered();
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const p = palette(el);
    const numbered = new Map<number, number>();
    for (const n of graph.nodes) if (!numbered.has(n.chapter_id)) numbered.set(n.chapter_id, n.chapter_number ?? Number.MAX_SAFE_INTEGER);
    const chapterOrder = Array.from(numbered.keys()).sort((a, b) => (numbered.get(a) as number) - (numbered.get(b) as number) || a - b);
    const chapterIndex = new Map(chapterOrder.map((id, i) => [id, i]));
    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    const big = graph.nodes.length > 150;

    const elements: ElementDefinition[] = [];
    for (const n of graph.nodes) {
      elements.push({
        group: "nodes",
        data: {
          id: `n${n.id}`,
          nid: n.id,
          name: n.name,
          state: n.state,
          chapter: n.chapter_id,
          tint: chapterColor(chapterIndex.get(n.chapter_id) ?? 0, dark),
          ...lookOf(n, colorModeRef.current, p),
        },
      });
    }
    for (const e of graph.edges) {
      if (!nodeIds.has(e.src) || !nodeIds.has(e.dst)) continue;
      elements.push({ group: "edges", data: { id: `e${e.id}`, source: `n${e.src}`, target: `n${e.dst}`, type: e.type } });
    }

    const prev = cyRef.current;
    // Keep the viewport across rebuilds caused by edits; a new layout mode gets a fresh fit.
    const prevView = prev && laidOut.current === mode ? { zoom: prev.zoom(), pan: { ...prev.pan() } } : null;
    laidOut.current = null;
    prev?.destroy();

    const cy = cytoscape({
      container: el,
      elements,
      style: buildStyle(p, big),
      layout: { name: "preset" },
      minZoom: 0.04,
      maxZoom: 2.5,
      wheelSensitivity: 0.25,
      boxSelectionEnabled: false,
      autoungrabify: true,
      textureOnViewport: big,
      hideEdgesOnViewport: big,
      pixelRatio: big ? 1 : "auto",
    });
    cyRef.current = cy;
    (el as unknown as { __cy?: Core }).__cy = cy;

    cy.on("tap", "node", (evt) => {
      const nid = evt.target.data("nid") as number | undefined;
      if (nid !== undefined) onSelectRef.current(nid);
    });
    cy.on("tap", (evt) => {
      if (evt.target === cy) onSelectRef.current(null);
    });
    // Names on hover: at whole-book zoom the labels are too small to draw.
    cy.on("mouseover", "node", (evt) => {
      const t = tip.current;
      const n = evt.target;
      if (!t || n.data("nid") === undefined) return;
      const pos = n.renderedPosition();
      t.textContent = `${n.data("name")} — ${chapterLabelRef.current(n.data("chapter"))} · ${n.data("word")}`;
      t.style.left = `${pos.x}px`;
      t.style.top = `${pos.y - (NODE_H / 2) * cy.zoom() - 8}px`;
      t.style.display = "block";
    });
    // Until the learner moves the map themselves, keep it fitted as the container changes size
    // (cytoscape only tracks window resizes, not its container's).
    let userMoved = prevView !== null;
    cy.on("scrollzoom dragpan pinchzoom", () => {
      userMoved = true;
    });
    const ro = new ResizeObserver(() => {
      cy.resize();
      if (!userMoved && laidOut.current) firstView();
    });
    ro.observe(el);

    const hideTip = () => {
      if (tip.current) tip.current.style.display = "none";
    };
    cy.on("mouseout", "node", hideTip);
    cy.on("viewport", hideTip);

    const firstView = () => {
      cy.fit(cy.elements(), 30);
      if (mode === "layers" && !big && cy.zoom() < 0.6) {
        // Fitting everything would shrink the labels away. Open readable, on the
        // foundations at the top; "Fit" still gives the whole picture.
        const bb = cy.elements().boundingBox();
        const zoom = 0.8;
        cy.viewport({ zoom, pan: { x: cy.width() / 2 - (zoom * (bb.x1 + bb.x2)) / 2, y: 30 - zoom * bb.y1 } });
      }
    };
    const done = () => {
      laidOut.current = mode;
      if (prevView) cy.viewport({ zoom: prevView.zoom, pan: prevView.pan });
      else firstView();
      setLaying(false);
    };

    let timer: number | null = null;
    if (mode === "chapters") {
      const { pos, labels } = bandPositions(graph, chapterOrder, Math.max(300, el.clientWidth), Math.max(300, el.clientHeight));
      cy.batch(() => {
        for (const n of graph.nodes) {
          const at = pos.get(n.id);
          if (at) cy.getElementById(`n${n.id}`).position(at);
        }
        for (const l of labels) {
          cy.add({ group: "nodes", classes: "chapter-label", data: { id: `c${l.chapterId}`, label: chapterLabelRef.current(l.chapterId), ink: p.muted }, position: { x: l.x, y: l.y }, selectable: false, grabbable: false });
        }
      });
      done();
    } else {
      // Layered layout over prerequisite links only: foundations at the top, what depends on
      // them below. The other relation types are drawn on top without bending the layers.
      setLaying(true);
      const layoutEles = cy.elements().filter((ele) => ele.isNode() || ele.data("type") === "prerequisite");
      const layout = layoutEles.layout({
        name: "dagre",
        rankDir: "TB",
        nodeSep: 16,
        rankSep: big ? 56 : 44,
        edgeSep: 6,
        ranker: "network-simplex",
        animate: false,
        fit: false,
      } as cytoscape.LayoutOptions);
      layout.one("layoutstop", done);
      // Let the "laying out" note paint before dagre blocks the thread.
      timer = window.setTimeout(() => layout.run(), 20);
    }

    return () => {
      ro.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [graph, scheme, mode]);

  useEffect(
    () => () => {
      cyRef.current?.destroy();
      cyRef.current = null;
    },
    [],
  );

  // Switching what the fill shows is a data change only: no rebuild, no relayout.
  useEffect(() => {
    const cy = cyRef.current;
    const el = host.current;
    if (!cy || !el) return;
    const p = palette(el);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    cy.batch(() => {
      cy.nodes().forEach((ele) => {
        const n = byId.get(ele.data("nid") as number);
        if (n) ele.data(lookOf(n, colorMode, p));
      });
    });
  }, [colorMode, graph, scheme, mode]);

  // Filters, search and selection are class changes only: no relayout.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    const q = filters.search.trim().toLowerCase();
    cy.batch(() => {
      cy.elements().removeClass("dim match hidden hot neighbour offpath");
      cy.edges().forEach((e) => {
        if (!filters.edgeTypes[e.data("type") as EdgeType]) e.addClass("hidden");
      });
      const concepts = cy.nodes().not(".chapter-label");
      const keep = concepts.filter((n) => {
        if (filters.chapterId !== null && n.data("chapter") !== filters.chapterId) return false;
        if (q && !(n.data("name") as string).toLowerCase().includes(q)) return false;
        return true;
      });
      if (filters.chapterId !== null || q) {
        concepts.not(keep).addClass("dim");
        cy.edges().forEach((e) => {
          if (!keep.contains(e.source()) && !keep.contains(e.target())) e.addClass("dim");
        });
        if (q) keep.addClass("match");
      }
      if (pathIds) {
        const off = concepts.filter((n) => !pathIds.has(n.data("nid") as number));
        off.addClass("offpath");
        cy.edges().forEach((e) => {
          if (off.contains(e.source()) || off.contains(e.target())) e.addClass("offpath");
        });
      }
      cy.nodes().unselect();
      if (selectedId !== null) {
        const sel = cy.getElementById(`n${selectedId}`);
        if (sel.nonempty()) {
          sel.select();
          sel.removeClass("dim offpath");
          sel.connectedEdges().not(".hidden").addClass("hot").removeClass("dim offpath");
          sel.neighborhood("node").addClass("neighbour").removeClass("dim offpath");
        }
      }
    });
  }, [filters, selectedId, graph, scheme, laying, mode, pathIds]);

  // Bring a newly selected node into view, zooming in if its label would be unreadable.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || selectedId === null || laying) return;
    const sel = cy.getElementById(`n${selectedId}`);
    if (sel.empty()) return;
    const bb = sel.renderedBoundingBox();
    const off = bb.x1 < 0 || bb.y1 < 0 || bb.x2 > cy.width() || bb.y2 > cy.height();
    if (off || cy.zoom() < 0.6) cy.animate({ center: { eles: sel }, zoom: Math.max(cy.zoom(), 0.95) }, { duration: 250 });
  }, [selectedId, laying, mode]);

  // Fit to the filtered set (or everything).
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || fitSignal === 0) return;
    const visible = cy.nodes().not(".dim").not(".chapter-label");
    cy.animate({ fit: { eles: visible.nonempty() ? visible : cy.elements(), padding: 40 } }, { duration: 250 });
  }, [fitSignal]);

  return (
    <>
      <div className="cy" ref={host} data-testid="graph-canvas" />
      <div className="graph-tip" ref={tip} role="tooltip" />
      {laying && <div className="graph-note">Laying out {graph.nodes.length} concepts…</div>}
    </>
  );
}
