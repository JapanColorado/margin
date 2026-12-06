// The concept map's drawing. A whole book has hundreds of concepts, far too many to read at
// once, so the map is drawn at two levels and never shows more than a few dozen boxes:
//
//   book view      one tile per chapter with a bar of what you know in it, and arrows for the
//                  chapters it mainly builds on; a chapter with no link found yet hangs under the
//                  one before it by a faint dashed line, and a full row wraps, so it grows down;
//                  a chapter not open to read yet (its chapters on the map unread) is faint, dashed
//   chapter view   that chapter's concepts, layered by what needs what; the other chapters it
//                  touches are stubs in a row above (it builds on them) and below (they build on it)
import { onSchemeChange } from "../lib/theme";
import cytoscape, { Core, ElementDefinition, StylesheetJson } from "cytoscape";
import dagre from "cytoscape-dagre";
import { useEffect, useRef, useState } from "react";
import type { EdgeType, Graph, GraphNode, MasteryState, Weather } from "../api";
import { RECALL_NAME, STATUS_NAME } from "../lib/glossary";
import { type ChapterInfo, layoutLinks, recallOf } from "./chapterLinks";

export { chaptersOf, recallOf } from "./chapterLinks";
export type { ChapterInfo } from "./chapterLinks";

let registered = false;
function ensureRegistered() {
  if (!registered) {
    cytoscape.use(dagre);
    registered = true;
  }
}

/** What the colours show: your status on each concept, or the chance you could recall it now. */
export type GraphColorMode = "status" | "recall";

export type GraphView = { kind: "book" } | { kind: "chapter"; chapterId: number };

export const STATUS_ORDER: MasteryState[] = ["cleared", "borderline", "not_mastered", "unknown"];
export const RECALL_ORDER: Weather[] = ["clear", "cloudy", "rain", "storm", "fog"];

// ---------- colours ----------

function palette(el: Element) {
  const cs = getComputedStyle(el);
  const v = (n: string, f: string) => cs.getPropertyValue(n).trim() || f;
  return {
    text: v("--text", "#222"),
    muted: v("--muted", "#777"),
    surface: v("--surface", "#fff"),
    surface2: v("--surface-2", "#f2efe9"),
    border: v("--border-strong", "#ccc"),
    accent: v("--accent", "#a8481f"),
    ok: v("--ok", "#2a7347"),
    info: v("--info", "#2c5d8f"),
    bad: v("--bad", "#a83428"),
    status: {
      cleared: v("--map-cleared", "#9fd3b3"),
      borderline: v("--map-borderline", "#ecd08c"),
      not_mastered: v("--map-not-mastered", "#eba79e"),
      unknown: v("--map-unknown", "#e6e1d8"),
    } as Record<MasteryState, string>,
    recall: {
      clear: v("--weather-clear", "#f3dc7a"),
      cloudy: v("--weather-cloudy", "#b9c9d9"),
      rain: v("--weather-rain", "#6f9bd1"),
      storm: v("--weather-storm", "#6a4fa3"),
      fog: v("--map-unknown", "#e6e1d8"),
    } as Record<Weather, string>,
    recallInk: {
      clear: v("--weather-clear-ink", "#1f1d1a"),
      cloudy: v("--weather-cloudy-ink", "#1f1d1a"),
      rain: v("--weather-rain-ink", "#0f2138"),
      storm: v("--weather-storm-ink", "#ffffff"),
      fog: v("--text", "#222"),
    } as Record<Weather, string>,
  };
}
type Palette = ReturnType<typeof palette>;

/** How one concept is drawn. */
function lookOf(n: GraphNode, mode: GraphColorMode, p: Palette) {
  if (mode === "recall") {
    const w = recallOf(n);
    const l = n.learner;
    return { fill: p.recall[w], ink: p.recallInk[w], faint: w === "fog" ? 1 : 0, word: l && l.recall !== null ? `${RECALL_NAME[w]}, ${Math.round(l.recall * 100)}% recall chance` : RECALL_NAME.fog };
  }
  return { fill: p.status[n.state], ink: p.text, faint: n.state === "unknown" ? 1 : 0, word: STATUS_NAME[n.state] };
}

const TILE_W = 200;
const TILE_H = 64;
const NODE_W = 156;
const NODE_H = 46;
const STUB_W = 150;
const STUB_H = 38;

/** A chapter tile's bar: one segment per status (or recall band), as an image cytoscape can draw. */
function barImage(parts: { color: string; n: number }[], p: Palette): string {
  const total = parts.reduce((s, x) => s + x.n, 0) || 1;
  const x0 = 12;
  const w = TILE_W - 24;
  const y = TILE_H - 15;
  let x = x0;
  let rects = "";
  for (const part of parts) {
    if (!part.n) continue;
    const pw = (part.n / total) * w;
    rects += `<rect x="${x.toFixed(1)}" y="${y}" width="${pw.toFixed(1)}" height="7" fill="${part.color}"/>`;
    x += pw;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE_W}" height="${TILE_H}" viewBox="0 0 ${TILE_W} ${TILE_H}"><defs><clipPath id="c"><rect x="${x0}" y="${y}" width="${w}" height="7" rx="3.5"/></clipPath></defs><g clip-path="url(#c)">${rects}</g><rect x="${x0}" y="${y}" width="${w}" height="7" rx="3.5" fill="none" stroke="${p.border}" stroke-width="1"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function buildStyle(p: Palette): StylesheetJson {
  const font = "'DM Sans Variable', system-ui, -apple-system, 'Segoe UI', sans-serif";
  return [
    {
      selector: "node.concept",
      style: {
        shape: "round-rectangle",
        width: NODE_W,
        height: NODE_H,
        "background-color": "data(fill)",
        "border-width": 1.5,
        "border-color": p.border,
        label: "data(label)",
        color: "data(ink)",
        "font-size": 11.5,
        "font-family": font,
        "text-wrap": "wrap",
        "text-max-width": `${NODE_W - 14}px`,
        "text-valign": "center",
        "text-halign": "center",
        "min-zoomed-font-size": 6,
      },
    },
    // Not seen yet: nothing is known about you and this concept.
    { selector: "node.concept[faint = 1]", style: { "border-style": "dashed", color: p.muted } },
    {
      selector: "node.chapter",
      style: {
        shape: "round-rectangle",
        width: TILE_W,
        height: TILE_H,
        "background-color": p.surface,
        "background-image": "data(bar)",
        "background-fit": "none",
        "background-width": "100%",
        "background-height": "100%",
        "background-clip": "none",
        "border-width": 1.5,
        "border-color": p.border,
        label: "data(label)",
        color: p.text,
        "font-size": 15,
        "font-weight": 600,
        "font-family": font,
        "text-wrap": "ellipsis",
        "text-max-width": `${TILE_W - 22}px`,
        "text-valign": "center",
        "text-halign": "center",
        "text-margin-y": -8,
        "min-zoomed-font-size": 6,
      },
    },
    {
      selector: "node.stub",
      style: {
        shape: "round-rectangle",
        width: STUB_W,
        height: STUB_H,
        "background-color": p.surface2,
        "border-width": 1,
        "border-style": "dashed",
        "border-color": p.border,
        label: "data(label)",
        color: p.muted,
        "font-size": 10.5,
        "font-family": font,
        "text-wrap": "ellipsis",
        "text-max-width": `${STUB_W - 14}px`,
        "text-valign": "center",
        "text-halign": "center",
        "min-zoomed-font-size": 6,
      },
    },
    {
      selector: "node.caption",
      style: { shape: "rectangle", width: 1, height: 1, "background-opacity": 0, "border-width": 0, label: "data(label)", color: p.muted, "font-size": 11, "font-family": font, "text-valign": "center", "text-halign": "center", events: "no" },
    },
    { selector: "node:selected", style: { "border-width": 3.5, "border-color": p.accent, "border-style": "solid" } },
    // Not open to read yet: the chapters it comes after are unread.
    { selector: "node.chapter.locked", style: { "border-style": "dashed", color: p.muted, "background-opacity": 0.6, "background-image-opacity": 0.6 } },
    { selector: "node.offpath", style: { opacity: 0.3 } },
    { selector: "node.dim", style: { opacity: 0.35 } },
    {
      selector: "edge",
      style: {
        width: 1.5,
        "curve-style": "bezier",
        "line-color": p.muted,
        "target-arrow-color": p.muted,
        "target-arrow-shape": "triangle",
        "arrow-scale": 0.95,
        opacity: 0.55,
      },
    },
    { selector: "edge.strong", style: { width: 2.6 } },
    // No link found yet: the chapter is placed under the one before it, by a faint dashed line.
    { selector: "edge.chain", style: { width: 1.2, "line-style": "dashed", "line-dash-pattern": [4, 5], "target-arrow-shape": "none", opacity: 0.35, events: "no" } },
    { selector: "edge.wrap", style: { visibility: "hidden", events: "no" } },
    { selector: 'edge[type = "part_of"]', style: { "line-style": "dashed", "target-arrow-shape": "diamond" } },
    { selector: 'edge[type = "contrasts_with"]', style: { "line-style": "dotted", "line-color": p.info, "target-arrow-shape": "none", width: 2, opacity: 0.8 } },
    { selector: 'edge[type = "confused_with"]', style: { "line-style": "dotted", "line-color": p.bad, "target-arrow-shape": "none", width: 2, opacity: 0.8 } },
    { selector: "edge.offpath", style: { opacity: 0.12 } },
    { selector: "edge.dim", style: { opacity: 0.12 } },
    { selector: "edge.hot", style: { "line-color": p.accent, "target-arrow-color": p.accent, width: 2.6, opacity: 1, "z-index": 10 } },
  ] as StylesheetJson;
}

interface Props {
  graph: Graph;
  chapters: ChapterInfo[];
  view: GraphView;
  selectedId: number | null;
  colorMode: GraphColorMode;
  /** Which kinds of link a chapter view draws; "needs" (prerequisite) links are always drawn. */
  edgeTypes: Record<EdgeType, boolean>;
  /** When set, concepts outside this set (the plan's goal) are drawn faintly. */
  pathIds?: ReadonlySet<number> | null;
  /** Chapters not open to read yet, with what each comes after ("After Chapter 3"): faint, dashed tiles. */
  locked?: ReadonlyMap<number, string>;
  /** "3. Conditional probability" */
  chapterLabel: (chapterId: number) => string;
  onSelect: (nodeId: number | null) => void;
  onOpenChapter: (chapterId: number) => void;
  /** Bump to re-fit the viewport. */
  fitSignal: number;
}

export function GraphCanvas({ graph, chapters, view, selectedId, colorMode, edgeTypes, pathIds = null, locked, chapterLabel, onSelect, onOpenChapter, fitSignal }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const cyRef = useRef<Core | null>(null);
  const cb = useRef({ onSelect, onOpenChapter, chapterLabel });
  cb.current = { onSelect, onOpenChapter, chapterLabel };
  const [scheme, setScheme] = useState(0);
  const [laidOut, setLaidOut] = useState(0);
  const lastView = useRef<string | null>(null);
  const viewKey = view.kind === "book" ? "book" : `c${view.chapterId}`;

  useEffect(() => {
    return onSchemeChange(() => setScheme((s) => s + 1));
  }, []);

  // (Re)build the drawing when the data, the view or what the colours and links show changes.
  // There are never more than a few dozen boxes, so this is cheap.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    ensureRegistered();
    const p = palette(el);
    const label = cb.current.chapterLabel;
    const elements: ElementDefinition[] = [];

    if (view.kind === "book") {
      for (const c of chapters) {
        const parts = colorMode === "recall" ? RECALL_ORDER.map((w) => ({ color: p.recall[w], n: c.recall[w] })) : STATUS_ORDER.map((s) => ({ color: p.status[s], n: c.status[s] }));
        const known = c.status.cleared;
        const offpath = pathIds ? !c.nodes.some((n) => pathIds.has(n.id)) : false;
        const after = locked?.get(c.id);
        elements.push({
          group: "nodes",
          classes: `chapter${offpath ? " offpath" : ""}${after ? " locked" : ""}`,
          data: {
            id: `c${c.id}`,
            cid: c.id,
            label: label(c.id),
            bar: barImage(parts, p),
            tip: `${label(c.id)} · ${c.nodes.length} concepts, ${known} ${STATUS_NAME.cleared}${c.status.borderline ? `, ${c.status.borderline} ${STATUS_NAME.borderline}` : ""}${after ? ` · ${after}` : ""}`,
          },
        });
      }
      for (const c of chapters) {
        for (const from of c.main) {
          const n = c.from.find((f) => f.id === from)?.n ?? 1;
          elements.push({ group: "edges", classes: n >= 4 ? "strong" : "", data: { id: `ce${from}-${c.id}`, source: `c${from}`, target: `c${c.id}`, type: "prerequisite" } });
        }
      }
      // Lines that only place the tiles (see layoutLinks): they shape the layout, and claim nothing.
      const { chain, wrap } = layoutLinks(chapters);
      for (const [a, b] of chain) elements.push({ group: "edges", classes: "chain", data: { id: `cc${a}-${b}`, source: `c${a}`, target: `c${b}`, type: "layout" } });
      for (const [a, b] of wrap) elements.push({ group: "edges", classes: "wrap", data: { id: `cw${a}-${b}`, source: `c${a}`, target: `c${b}`, type: "layout" } });
    } else {
      const chapter = chapters.find((c) => c.id === view.chapterId);
      const inside = new Set((chapter?.nodes ?? []).map((n) => n.id));
      for (const n of chapter?.nodes ?? []) {
        const look = lookOf(n, colorMode, p);
        elements.push({
          group: "nodes",
          classes: `concept${pathIds && !pathIds.has(n.id) ? " offpath" : ""}`,
          data: { id: `n${n.id}`, nid: n.id, label: n.name, tip: `${n.name} · ${look.word}`, ...look },
        });
      }
      for (const e of graph.edges) {
        if (inside.has(e.src) && inside.has(e.dst) && (e.type === "prerequisite" || edgeTypes[e.type])) {
          elements.push({ group: "edges", data: { id: `e${e.id}`, source: `n${e.src}`, target: `n${e.dst}`, type: e.type } });
        }
      }
      // The other chapters this one touches: one stub each, set out in a row above (it builds on
      // them) and a row below (they build on it) once the concepts are laid out. No lines run to
      // them: which concept needs which is in the side panel, and lines to every stub are a tangle.
      for (const [dir, list] of [["in", chapter?.from ?? []], ["out", chapter?.to ?? []]] as const) {
        if (!list.length) continue;
        elements.push({ group: "nodes", classes: "caption", data: { id: `cap-${dir}`, row: dir, label: dir === "in" ? "This chapter builds on" : "Chapters that build on this one" }, selectable: false });
        for (const x of list) {
          const name = label(x.id);
          elements.push({ group: "nodes", classes: "stub", data: { id: `s${dir}${x.id}`, cid: x.id, row: dir, label: name, tip: `${name}. Click to open it.` } });
        }
      }
    }

    const prev = cyRef.current;
    // Keep the viewport across rebuilds within the same view (an edit, a colour change).
    const prevView = prev && lastView.current === viewKey ? { zoom: prev.zoom(), pan: { ...prev.pan() } } : null;
    prev?.destroy();

    const cy = cytoscape({
      container: el,
      elements,
      style: buildStyle(p),
      layout: { name: "preset" },
      minZoom: 0.15,
      maxZoom: 2.5,
      wheelSensitivity: 0.25,
      boxSelectionEnabled: false,
      autoungrabify: true,
    });
    cyRef.current = cy;
    (el as unknown as { __cy?: Core }).__cy = cy;

    cy.on("tap", "node", (evt) => {
      const d = evt.target.data();
      if (typeof d.nid === "number") cb.current.onSelect(d.nid);
      else if (typeof d.cid === "number") cb.current.onOpenChapter(d.cid);
    });
    cy.on("tap", (evt) => {
      if (evt.target === cy) cb.current.onSelect(null);
    });
    cy.on("mouseover", "node", (evt) => {
      const t = tip.current;
      const n = evt.target;
      if (!t) return;
      const pos = n.renderedPosition();
      t.textContent = n.data("tip");
      t.style.left = `${pos.x}px`;
      t.style.top = `${pos.y - (n.height() / 2) * cy.zoom() - 8}px`;
      t.style.display = "block";
      el.style.cursor = "pointer";
    });
    const hideTip = () => {
      if (tip.current) tip.current.style.display = "none";
      el.style.cursor = "";
    };
    cy.on("mouseout", "node", hideTip);
    cy.on("viewport", hideTip);

    // Fit everything, but never so small that the names cannot be read: a tall map opens on
    // its top (the foundations) instead, and "Show all" gives the whole picture.
    const firstView = () => {
      cy.fit(cy.elements(), 28);
      if (cy.zoom() > 1.15) {
        cy.zoom(1.15);
        cy.center();
      } else if (cy.zoom() < 0.5) {
        const bb = cy.elements().boundingBox();
        const zoom = 0.62;
        cy.viewport({ zoom, pan: { x: cy.width() / 2 - (zoom * (bb.x1 + bb.x2)) / 2, y: 24 - zoom * bb.y1 } });
      }
    };
    let userMoved = prevView !== null;
    cy.on("scrollzoom dragpan pinchzoom", () => {
      userMoved = true;
    });
    let ready = false;
    const ro = new ResizeObserver(() => {
      cy.resize();
      if (!userMoved && ready) firstView();
    });
    ro.observe(el);

    // The neighbouring chapters go in rows above and below whatever the layout made of the rest.
    const placeRows = () => {
      const core = cy.nodes(".concept");
      if (core.empty()) return;
      const bb = core.boundingBox();
      const mid = (bb.x1 + bb.x2) / 2;
      const perRow = Math.max(3, Math.floor((bb.x2 - bb.x1 + 20) / (STUB_W + 14)));
      for (const dir of ["in", "out"] as const) {
        const stubs = cy.nodes(".stub").filter((n) => n.data("row") === dir);
        if (stubs.empty()) continue;
        const rows = Math.ceil(stubs.length / perRow);
        const sign = dir === "in" ? -1 : 1;
        const edge = dir === "in" ? bb.y1 : bb.y2;
        stubs.forEach((n, i) => {
          const r = Math.floor(i / perRow);
          const inRow = Math.min(perRow, stubs.length - r * perRow);
          const x = mid + ((i % perRow) - (inRow - 1) / 2) * (STUB_W + 14);
          // Rows nearest the concepts first; the caption sits beyond the last row.
          const y = edge + sign * (58 + (dir === "in" ? rows - 1 - r : r) * (STUB_H + 10));
          n.position({ x, y });
        });
        cy.getElementById(`cap-${dir}`).position({ x: mid, y: edge + sign * (58 + rows * (STUB_H + 10) - 12) });
      }
    };
    const layout = cy
      .elements()
      .filter((ele) => (ele.isNode() && !ele.hasClass("stub") && !ele.hasClass("caption")) || ele.data("type") === "prerequisite" || ele.data("type") === "layout")
      .layout({ name: "dagre", rankDir: "TB", nodeSep: view.kind === "book" ? 16 : 18, rankSep: view.kind === "book" ? 46 : 48, edgeSep: 8, ranker: "network-simplex", animate: false, fit: false } as cytoscape.LayoutOptions);
    layout.one("layoutstop", () => {
      placeRows();
      ready = true;
      lastView.current = viewKey;
      if (prevView) cy.viewport({ zoom: prevView.zoom, pan: prevView.pan });
      else firstView();
      setLaidOut((n) => n + 1);
    });
    layout.run();

    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, chapters, scheme, viewKey, colorMode, edgeTypes, pathIds, locked]);

  useEffect(
    () => () => {
      cyRef.current?.destroy();
      cyRef.current = null;
    },
    [],
  );

  // Selection is a class change only.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.batch(() => {
      cy.elements().removeClass("hot dim");
      cy.nodes().unselect();
      if (selectedId === null) return;
      const sel = cy.getElementById(`n${selectedId}`);
      if (sel.empty()) return;
      sel.select();
      const near = sel.closedNeighborhood();
      cy.elements().not(near).addClass("dim");
      sel.connectedEdges().addClass("hot");
    });
    if (selectedId !== null) {
      const sel = cy.getElementById(`n${selectedId}`);
      if (sel.nonempty()) {
        const bb = sel.renderedBoundingBox();
        if (bb.x1 < 0 || bb.y1 < 0 || bb.x2 > cy.width() || bb.y2 > cy.height()) cy.animate({ center: { eles: sel } }, { duration: 200 });
      }
    }
  }, [selectedId, laidOut]);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || fitSignal === 0) return;
    cy.animate({ fit: { eles: cy.elements(), padding: 28 } }, { duration: 250 });
  }, [fitSignal]);

  return (
    <>
      <div className="cy" ref={host} data-testid="graph-canvas" data-view={viewKey} data-laid-out={laidOut} />
      <div className="graph-tip" ref={tip} role="tooltip" />
    </>
  );
}
