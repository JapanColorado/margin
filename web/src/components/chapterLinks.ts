// The book view's chapters and the links between them, apart from the drawing (GraphCanvas) so
// they can be checked without a browser.
import type { Graph, GraphChapter, GraphNode, MasteryState, Weather } from "../api";

export function recallOf(n: GraphNode): Weather {
  return n.learner ? n.learner.weather : "fog";
}

// ---------- chapters and the links between them ----------

export interface ChapterInfo {
  id: number;
  number: number | null;
  nodes: GraphNode[];
  status: Record<MasteryState, number>;
  recall: Record<Weather, number>;
  /** Chapters this one builds on, strongest first: how many of its concepts need one of theirs. */
  from: { id: number; n: number }[];
  /** Chapters that build on this one. */
  to: { id: number; n: number }[];
  /** The few `from` links worth an arrow in the book view: the chapters it comes after in the reading order. */
  main: number[];
}

/** Chapters in book order, with what you know in each and how they lean on each other. */
export function chaptersOf(graph: Graph): ChapterInfo[] {
  const by = new Map<number, ChapterInfo>();
  for (const n of graph.nodes) {
    let c = by.get(n.chapter_id);
    if (!c) {
      c = { id: n.chapter_id, number: n.chapter_number, nodes: [], status: { unknown: 0, cleared: 0, borderline: 0, not_mastered: 0 }, recall: { clear: 0, cloudy: 0, rain: 0, storm: 0, fog: 0 }, from: [], to: [], main: [] };
      by.set(n.chapter_id, c);
    }
    c.nodes.push(n);
    c.status[n.state]++;
    c.recall[recallOf(n)]++;
  }
  const list = Array.from(by.values()).sort((a, b) => (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER) || a.id - b.id);
  const order = new Map(list.map((c, i) => [c.id, i]));
  const chapterOf = new Map(graph.nodes.map((n) => [n.id, n.chapter_id]));
  const weight = new Map<string, number>();
  for (const e of graph.edges) {
    if (e.type !== "prerequisite") continue;
    const a = chapterOf.get(e.src);
    const b = chapterOf.get(e.dst);
    if (a === undefined || b === undefined || a === b) continue;
    weight.set(`${a}>${b}`, (weight.get(`${a}>${b}`) ?? 0) + 1);
  }
  for (const [key, n] of weight) {
    const [a, b] = key.split(">").map(Number);
    by.get(b)?.from.push({ id: a, n });
    by.get(a)?.to.push({ id: b, n });
  }
  const strongest = (x: { id: number; n: number }, y: { id: number; n: number }) => y.n - x.n || (order.get(x.id) ?? 0) - (order.get(y.id) ?? 0);
  for (const c of list) {
    c.from.sort(strongest);
    c.to.sort(strongest);
  }
  // The server works out the arrows (GET /api/books/{id}/graph's `chapters`, by the rule below),
  // since they also decide which chapters are open to read: the map draws what it was given.
  if (graph.chapters) {
    const given = new Map(graph.chapters.map((c) => [c.id, c]));
    for (const c of list) {
      const g = given.get(c.id);
      c.main = g?.linked ? g.after.filter((id) => by.has(id)) : [];
    }
    return list;
  }
  // An older server: the same rule, worked out here (learner/ahead.py::chapter_links on the server).
  for (const c of list) {
    // An arrow only for earlier chapters (a link back from a later chapter is a quirk of the
    // extraction, and would make a cycle), and only for the two it leans on most.
    const earlier = c.from.filter((f) => (order.get(f.id) ?? 0) < (order.get(c.id) ?? 0));
    const strong = earlier.filter((f) => f.n >= 2);
    c.main = (strong.length ? strong : earlier).slice(0, 2).map((f) => f.id);
  }
  // Drop an arrow A → C when A → B → C is already drawn: it says nothing new.
  const mains = new Map(list.map((c) => [c.id, new Set(c.main)]));
  const reaches = (from: number, target: number, skipDirect: boolean, seen = new Set<number>()): boolean => {
    for (const p of mains.get(from) ?? []) {
      if (p === target) {
        if (!skipDirect) return true;
        continue;
      }
      if (seen.has(p)) continue;
      seen.add(p);
      if (reaches(p, target, false, seen)) return true;
    }
    return false;
  };
  for (const c of list) c.main = c.main.filter((p) => !reaches(c.id, p, true));
  return list;
}

/**
 * The reading order the server sends as `Graph.chapters`, worked out from the map (for the mock;
 * learner/ahead.py::chapter_links): each chapter comes after its arrows, else after the chapter
 * before it in `chapters` (book order, matter left out); a numbered chapter after the numbered one
 * before it, so an unnumbered opening holds nothing back.
 */
export function readingOrder(graph: Graph, chapters: { id: number; number: number | null }[]): GraphChapter[] {
  const main = new Map(chaptersOf({ ...graph, chapters: undefined }).map((c) => [c.id, c.main]));
  let numbered: number | null = null;
  return chapters.map(({ id, number }, i) => {
    const arrows = main.get(id) ?? [];
    const before = number !== null ? (numbered !== null ? [numbered] : []) : i > 0 ? [chapters[i - 1].id] : [];
    if (number !== null) numbered = id;
    return arrows.length ? { id, after: arrows, linked: true } : { id, after: before, linked: false };
  });
}

/** Most chapter tiles side by side in the book view before the row wraps. */
export const MAX_PER_ROW = 4;

/**
 * The lines that shape the book view besides the arrows (`main`):
 *
 * - `chain`: a chapter with no link to an earlier chapter (its links have not been found yet)
 *   hangs under the chapter before it, by a faint dashed line, instead of sitting in the top row
 *   beside the first chapter.
 * - `wrap`: an invisible line that moves a tile to the next row when its row already holds
 *   `maxPerRow` tiles (many chapters that build only on the same one), so the map grows down,
 *   not sideways.
 *
 * Rows are counted as the layout makes them, in book order: one below the lowest chapter a
 * chapter builds on.
 */
export function layoutLinks(list: ChapterInfo[], maxPerRow = MAX_PER_ROW): { chain: [number, number][]; wrap: [number, number][] } {
  const chain: [number, number][] = [];
  const wrap: [number, number][] = [];
  const row = new Map<number, number>();
  const rows: number[][] = [];
  list.forEach((c, i) => {
    const parents = [...c.main];
    if (!parents.length && i > 0) {
      chain.push([list[i - 1].id, c.id]);
      parents.push(list[i - 1].id);
    }
    let r = parents.reduce((m, p) => Math.max(m, (row.get(p) ?? -1) + 1), 0);
    const natural = r;
    while ((rows[r]?.length ?? 0) >= maxPerRow) r++;
    if (r > natural) wrap.push([rows[r - 1][rows[r - 1].length - 1], c.id]);
    (rows[r] ??= []).push(c.id);
    row.set(c.id, r);
  });
  return { chain, wrap };
}
