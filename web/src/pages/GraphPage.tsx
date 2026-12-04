// The concept map, which is the book's own page (Today's book titles open it). A book has hundreds of
// concepts, so the page never draws them all: it opens on one tile per chapter, with the book's plan
// and preparing ahead above them (components/BookStanding.tsx), and a chapter opens to its own
// concepts. A Read-only book has no map: its page is components/BookMode.tsx's ReadOnlyBook, and
// the Options menu here switches a Study book to Read only. The side panel says what is selected in plain words, with where you stand on it; the
// tools for correcting the map are folded away.
//
// The address holds the place: ?chapter=<id> (a chapter is open), &node=<id> (a concept is
// selected), ?check=1 (the link check).
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, EdgeType, Graph, GraphEdge, GraphNode, LearnerView, MasteryState, NodeDetail, NodeKind, ReviewNext, ReviewStats, ReviewVerdict, Weather } from "../api";
import { Badge, Citations, ErrorNote, MarkUnknownButton, Meter, Modal, Spinner, Stat, UnmarkUnknownButton } from "../components/controls";
import { ChapterInfo, chaptersOf, GraphCanvas, GraphColorMode, GraphView, RECALL_ORDER, recallOf, STATUS_ORDER } from "../components/GraphCanvas";
import { BookStanding } from "../components/BookStanding";
import { ModeBadge, ModeSwitch, ReadOnlyBook } from "../components/BookMode";
import { RenderControls } from "../components/RenderControls";
import { WebBookControls } from "../components/WebBookControls";
import { MorePractice } from "../components/MorePractice";
import { Hint, MoreDetails, ScreenIntro, Term } from "../components/help";
import { rememberBook } from "../lib/book";
import { errText, fmtDate, fmtDue, fmtPct } from "../lib/format";
import { RECALL_NAME, RECALL_RANGE, STATUS_NAME, STATUS_TERM } from "../lib/glossary";
import { useAsync, useKey } from "../lib/hooks";
import "../styles/progress.css";

const EDGE_TYPES: EdgeType[] = ["prerequisite", "part_of", "contrasts_with", "confused_with"];
const EDGE_LABEL: Record<EdgeType, string> = {
  prerequisite: "needs",
  part_of: "part of",
  contrasts_with: "contrasts with",
  confused_with: "confused with",
};
const KINDS: NodeKind[] = ["concept", "procedure", "representation", "condition"];
const STATE_TONE: Record<MasteryState, "neutral" | "ok" | "warn" | "bad"> = {
  unknown: "neutral",
  cleared: "ok",
  borderline: "warn",
  not_mastered: "bad",
};

/** How an edge reads from the point of view of `self`. */
function relation(e: GraphEdge, self: number): string {
  const out = e.src === self;
  switch (e.type) {
    case "prerequisite":
      return out ? "is needed for" : "needs";
    case "part_of":
      return out ? "is part of" : "contains";
    case "contrasts_with":
      return "contrasts with";
    case "confused_with":
      return "is often confused with";
  }
}

function StatusBadge({ state }: { state: MasteryState }) {
  return (
    <Badge tone={STATE_TONE[state]}>
      <Term k={STATUS_TERM[state]} />
    </Badge>
  );
}

/** A bar of how many concepts are in each status (or recall band). */
function ShareBar({ counts, mode }: { counts: ChapterInfo["status"] | ChapterInfo["recall"]; mode: GraphColorMode }) {
  const order = (mode === "recall" ? RECALL_ORDER : STATUS_ORDER) as string[];
  const c = counts as Record<string, number>;
  const total = order.reduce((s, k) => s + (c[k] ?? 0), 0) || 1;
  return (
    <div className={mode === "recall" ? "weather-bar" : "state-bar"}>
      {order.map((k) => (c[k] ? <span key={k} className={mode === "recall" ? `weather-${k}` : `state-${k}`} style={{ width: `${(c[k] / total) * 100}%` }} /> : null))}
    </div>
  );
}

function sum<K extends string>(list: Record<K, number>[], keys: readonly K[]): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const c of list) for (const k of keys) out[k] += c[k];
  return out;
}

export function GraphPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const graph = useAsync(() => api.graph(bookId), [bookId]);
  const [params, setParams] = useSearchParams();
  const [fit, setFit] = useState(0);
  const [colorMode, setColorMode] = useState<GraphColorMode>("status");
  const [pathOnly, setPathOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [edgeTypes, setEdgeTypes] = useState<Record<EdgeType, boolean>>({ prerequisite: true, part_of: false, contrasts_with: false, confused_with: false });
  // The plan's goal, if it is narrower than the whole book. A server without plans is fine.
  const plan = useAsync(() => api.plan(bookId).catch(() => null), [bookId]);
  const path = plan.data?.path_node_ids ?? null;
  const pathIds = useMemo(() => (path && pathOnly ? new Set(path) : null), [path, pathOnly]);
  useEffect(() => rememberBook(bookId), [bookId]);

  const g = graph.data;
  const chapters = useMemo(() => (g ? chaptersOf(g) : []), [g]);
  const byId = useMemo(() => new Map((g?.nodes ?? []).map((n) => [n.id, n])), [g]);
  const chapterTitle = useCallback(
    (id: number) => {
      const c = book.data?.chapters.find((x) => x.id === id);
      const num = c?.number ?? chapters.find((x) => x.id === id)?.number ?? null;
      return c ? `${num !== null ? `${num}. ` : ""}${c.title}` : `Chapter ${num ?? id}`;
    },
    [book.data, chapters],
  );

  const checking = params.get("check") === "1";
  const selectedNode = params.get("node") ? byId.get(Number(params.get("node"))) ?? null : null;
  const chapterParam = params.get("chapter") ? Number(params.get("chapter")) : null;
  const openId = selectedNode?.chapter_id ?? (chapterParam !== null && chapters.some((c) => c.id === chapterParam) ? chapterParam : null);
  const open = openId !== null ? chapters.find((c) => c.id === openId) ?? null : null;
  const view: GraphView = open ? { kind: "chapter", chapterId: open.id } : { kind: "book" };

  const go = useCallback(
    (next: { chapter?: number | null; node?: number | null; check?: boolean }) => {
      const p: Record<string, string> = {};
      if (next.check) p.check = "1";
      if (next.chapter != null) p.chapter = String(next.chapter);
      if (next.node != null) p.node = String(next.node);
      setParams(p);
    },
    [setParams],
  );
  const selectNode = useCallback(
    (id: number | null) => {
      const n = id !== null ? byId.get(id) : null;
      if (n) go({ chapter: n.chapter_id, node: n.id });
      else go({ chapter: openId });
    },
    [byId, go, openId],
  );
  const openChapter = useCallback((id: number | null) => go({ chapter: id }), [go]);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q || !g) return [];
    return g.nodes.filter((n) => n.name.toLowerCase().includes(q));
  }, [search, g]);

  if (book.data?.mode === "read") return <ReadOnlyBook book={book.data} onChanged={book.reload} />;
  if (graph.loading && !g) return <div style={{ padding: 22 }}><Spinner label="Loading the concept map…" /></div>;
  if (graph.error || !g) return <div style={{ padding: 22 }}><ErrorNote error={graph.error} onRetry={graph.reload} /></div>;

  const shown = open ? [open] : chapters;
  const statusCounts = sum(shown.map((c) => c.status), STATUS_ORDER);
  const recallCounts = sum(shown.map((c) => c.recall), RECALL_ORDER);
  const at = open ? chapters.indexOf(open) : -1;

  const toolbar = (
    <div className="graph-toolbar">
      <div className="graph-toolbar-row">
        <h1 title={book.data?.title}>
          <Link to="/" className="muted" style={{ fontWeight: 400 }}>
            Library /
          </Link>{" "}
          {book.data?.title ?? "Concept map"}
        </h1>
        <span style={{ flex: 1 }} />
        <Link className="btn btn-small" to={`/books/${bookId}/today`}>
          Today
        </Link>
      </div>
      {checking ? (
        <div className="graph-toolbar-row">
          <button className="btn btn-small" onClick={() => go({})}>
            ← Back to the map
          </button>
          <strong>Link check</strong>
        </div>
      ) : (
        <div className="graph-toolbar-row">
          {open ? (
            <>
              <button className="btn btn-small" onClick={() => openChapter(null)} data-testid="all-chapters">
                ← All chapters
              </button>
              <strong className="graph-where" data-testid="graph-where">
                {chapterTitle(open.id)}
              </strong>
              <span className="graph-step">
                <button className="btn btn-small" disabled={at <= 0} onClick={() => openChapter(chapters[at - 1].id)} aria-label="Previous chapter">
                  ‹
                </button>
                <button className="btn btn-small" disabled={at >= chapters.length - 1} onClick={() => openChapter(chapters[at + 1].id)} aria-label="Next chapter">
                  ›
                </button>
              </span>
            </>
          ) : (
            <strong className="graph-where" data-testid="graph-where">
              All chapters
            </strong>
          )}
          <span style={{ flex: 1 }} />
          <input
            className="input"
            type="search"
            placeholder="Find a concept…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              // Enter opens the first match, in its chapter.
              if (e.key === "Enter" && matches.length) {
                selectNode(matches[0].id);
                setSearch("");
              }
            }}
            aria-label="Find a concept"
          />
          <button className="btn btn-small" onClick={() => setFit((n) => n + 1)}>
            Show all
          </button>
          {/* A menu of map controls laid over the canvas; spelled out in the toolbar it would push the map down on a phone. */}
          <details className="graph-options" data-testid="graph-options">
            <summary className="btn btn-small">Options</summary>
            <div className="graph-options-body">
              <div className="block-label">Colours show</div>
              <div className="tabs" role="group" aria-label="Colours show">
                <button className={colorMode === "status" ? "is-on" : ""} aria-pressed={colorMode === "status"} onClick={() => setColorMode("status")}>
                  What you know
                </button>
                <button className={colorMode === "recall" ? "is-on" : ""} aria-pressed={colorMode === "recall"} onClick={() => setColorMode("recall")}>
                  Recall chance
                </button>
              </div>
              <div className="block-label">Also draw links for</div>
              {EDGE_TYPES.filter((t) => t !== "prerequisite").map((t) => (
                <label className="check" key={t}>
                  <input type="checkbox" checked={edgeTypes[t]} onChange={(e) => setEdgeTypes((f) => ({ ...f, [t]: e.target.checked }))} />
                  {EDGE_LABEL[t]} <span className="muted">{g.stats.by_type[t] ?? 0}</span>
                </label>
              ))}
              <p className="muted small" style={{ margin: "2px 0 6px" }}>
                Shown inside a chapter. Arrows for what a concept needs are always drawn.
              </p>
              {path && (
                <label className="check">
                  <input type="checkbox" checked={pathOnly} onChange={(e) => setPathOnly(e.target.checked)} />
                  Fade what is outside my plan's goal <span className="muted">{path.length}</span>
                </label>
              )}
              <div className="block-label">Tools</div>
              {(book.data?.diagnostic_bank.n_items ?? 0) > 0 && (
                <>
                  <Link className="btn btn-small" to={`/books/${bookId}/diagnostic`}>
                    Placement quiz
                  </Link>{" "}
                </>
              )}
              <button className="btn btn-small" onClick={() => go({ check: true })}>
                Check the links
              </button>
              {book.data && (
                <>
                  <div className="block-label">
                    This book: <ModeBadge mode={book.data.mode} />
                  </div>
                  <ModeSwitch book={book.data} onChanged={() => book.reload()} />
                  <WebBookControls book={book.data} onChanged={() => book.reload()} compact />
                  <RenderControls bookId={bookId} compact />
                </>
              )}
            </div>
          </details>
        </div>
      )}
    </div>
  );

  if (checking) {
    return (
      <div className="graph-main" style={{ borderRight: 0, height: "calc(100vh - 50px)" }}>
        {toolbar}
        <ReviewPanel bookId={bookId} chapterTitle={chapterTitle} onChanged={graph.reload} />
      </div>
    );
  }

  return (
    <div className="graph-layout">
      <div className="graph-main">
        {toolbar}
        {/* The book's own page: its plan and preparing ahead, above the chapters (not inside one). */}
        {!open && <BookStanding bookId={bookId} />}
        <div className="graph-canvas">
          {g.nodes.length === 0 ? (
            <div className="empty" style={{ margin: 30 }}>
              This book has no concepts yet. They are found a chapter at a time, just ahead of your reading
              {book.data?.resume.chapter_id != null && (
                <>
                  : <Link to={`/chapters/${book.data.resume.chapter_id}/read`}>start reading</Link>
                </>
              )}
              . Or, in the <Link to="/">Library</Link>, map the whole book at once.
            </div>
          ) : (
            <GraphCanvas
              graph={g}
              chapters={chapters}
              view={view}
              selectedId={selectedNode?.id ?? null}
              colorMode={colorMode}
              edgeTypes={edgeTypes}
              pathIds={pathIds}
              chapterLabel={chapterTitle}
              onSelect={selectNode}
              onOpenChapter={openChapter}
              fitSignal={fit}
            />
          )}
          {colorMode === "status" ? (
            <div className="graph-legend" data-testid="graph-legend" data-mode="status">
              {STATUS_ORDER.map((s) => (
                <span key={s}>
                  <i className={`legend-dot state-${s}`} />
                  {STATUS_NAME[s]} {statusCounts[s]}
                </span>
              ))}
              {pathIds && <span>faint = outside your plan's goal</span>}
            </div>
          ) : (
            <div className="graph-legend" data-testid="graph-legend" data-mode="recall">
              {RECALL_ORDER.map((w) => (
                <span key={w}>
                  <i className={`legend-dot ${w === "fog" ? "legend-fog" : `weather-${w}`}`} />
                  {RECALL_NAME[w]} {recallCounts[w]}
                </span>
              ))}
              {pathIds && <span>faint = outside your plan's goal</span>}
            </div>
          )}
        </div>
      </div>
      <aside className="graph-side">
        {matches.length > 0 ? (
          <SearchResults matches={matches} chapterTitle={chapterTitle} onSelect={(id) => (selectNode(id), setSearch(""))} />
        ) : selectedNode ? (
          <NodePanel
            key={selectedNode.id}
            nodeId={selectedNode.id}
            bookId={bookId}
            graph={g}
            chapterTitle={chapterTitle}
            onSelect={selectNode}
            onChanged={() => graph.reload()}
            onGone={() => {
              openChapter(openId);
              graph.reload();
            }}
          />
        ) : open ? (
          <ChapterPanel chapter={open} mode={colorMode} chapterTitle={chapterTitle} onSelect={selectNode} onOpenChapter={openChapter} />
        ) : (
          <BookPanel graph={g} chapters={chapters} mode={colorMode} status={statusCounts} recall={recallCounts} chapterTitle={chapterTitle} onOpenChapter={openChapter} />
        )}
      </aside>
    </div>
  );
}

// ---------- side panel: search ----------

function SearchResults({ matches, chapterTitle, onSelect }: { matches: GraphNode[]; chapterTitle: (id: number) => string; onSelect: (id: number) => void }) {
  return (
    <div className="stack" data-testid="search-results">
      <h2>
        {matches.length} {matches.length === 1 ? "concept" : "concepts"} found
      </h2>
      <ul className="edge-list">
        {matches.slice(0, 40).map((n) => (
          <li key={n.id}>
            <span>
              <button className="linkish" onClick={() => onSelect(n.id)}>
                {n.name}
              </button>
              <span className="muted small"> · {chapterTitle(n.chapter_id)}</span>
            </span>
            <StatusBadge state={n.state} />
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- side panel: the whole book ----------

function Legend({ mode, status, recall }: { mode: GraphColorMode; status: Record<MasteryState, number>; recall: Record<Weather, number> }) {
  return mode === "status" ? (
    <div className="state-legend">
      {STATUS_ORDER.map((s) => (
        <span key={s}>
          <i className={`legend-dot state-${s}`} />
          <Term k={STATUS_TERM[s]} /> <b>{status[s]}</b>
        </span>
      ))}
    </div>
  ) : (
    <div className="state-legend">
      {RECALL_ORDER.map((w) => (
        <span key={w}>
          <i className={`legend-dot weather-${w}`} />
          {RECALL_NAME[w]} <b>{recall[w]}</b>
          <Hint text={w === "fog" ? "You have not answered a review question on these yet, so there is no estimate." : `Recall chance ${RECALL_RANGE[w]}.`} label={`What does ${RECALL_NAME[w]} mean?`} />
        </span>
      ))}
    </div>
  );
}

function BookPanel({
  graph,
  chapters,
  mode,
  status,
  recall,
  chapterTitle,
  onOpenChapter,
}: {
  graph: Graph;
  chapters: ChapterInfo[];
  mode: GraphColorMode;
  status: Record<MasteryState, number>;
  recall: Record<Weather, number>;
  chapterTitle: (id: number) => string;
  onOpenChapter: (id: number) => void;
}) {
  return (
    <div className="stack" data-testid="book-panel">
      <ScreenIntro id="map" title="This is the book as a map" help="map">
        <p>
          Each box is a chapter, and the bar inside it shows how much of the chapter you know. An arrow means the chapter below builds on the one above.
        </p>
        <p>Open a chapter to see its concepts and what each one needs. You do not have to use the map to study: Today always picks what comes next.</p>
      </ScreenIntro>
      <div>
        <h2>
          {mode === "status" ? "What you know" : <Term k="recall">Recall chance</Term>}
        </h2>
        <ShareBar counts={mode === "status" ? status : recall} mode={mode} />
        <Legend mode={mode} status={status} recall={recall} />
        <p className="muted small" style={{ marginTop: 8 }}>
          {graph.stats.n_nodes} <Term k="concept">concepts</Term> in {chapters.length} chapters.
        </p>
      </div>
      <div>
        <h4>Chapters</h4>
        <ul className="chapter-list" data-testid="chapter-list">
          {chapters.map((c) => (
            <li key={c.id}>
              <button type="button" className="chapter-row" onClick={() => onOpenChapter(c.id)} data-chapter={c.id}>
                <span className="chapter-row-name">{chapterTitle(c.id)}</span>
                <span className="chapter-row-count">
                  {mode === "status" ? `${c.status.cleared} of ${c.nodes.length} known` : `${c.recall.clear} of ${c.nodes.length} fresh`}
                </span>
                <ShareBar counts={mode === "status" ? c.status : c.recall} mode={mode} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------- side panel: one chapter ----------

function ChapterPanel({ chapter, mode, chapterTitle, onSelect, onOpenChapter }: { chapter: ChapterInfo; mode: GraphColorMode; chapterTitle: (id: number) => string; onSelect: (id: number) => void; onOpenChapter: (id: number) => void }) {
  const chips = (list: { id: number; n: number }[]) => (
    <span className="chapter-chips">
      {list.map((x) => (
        <button key={x.id} type="button" className="btn btn-small" onClick={() => onOpenChapter(x.id)}>
          {chapterTitle(x.id)}
        </button>
      ))}
    </span>
  );
  return (
    <div className="stack" data-testid="chapter-panel">
      <div>
        <h2>{chapterTitle(chapter.id)}</h2>
        <ShareBar counts={mode === "status" ? chapter.status : chapter.recall} mode={mode} />
        <Legend mode={mode} status={chapter.status} recall={chapter.recall} />
        <p className="muted small" style={{ marginTop: 8 }}>
          An arrow from one concept to another means the first has to be understood before the second. Foundations are at the top. Click a concept to read about it.
        </p>
        <Link className="btn btn-small" to={`/chapters/${chapter.id}`}>
          Open this chapter
        </Link>
      </div>
      {chapter.from.length > 0 && (
        <div>
          <h4>Builds on</h4>
          {chips(chapter.from)}
        </div>
      )}
      {chapter.to.length > 0 && (
        <div>
          <h4>Needed for</h4>
          {chips(chapter.to)}
        </div>
      )}
      <div>
        <h4>Concepts</h4>
        <ul className="edge-list">
          {chapter.nodes.map((n) => (
            <li key={n.id}>
              <span>
                <i className={`legend-dot ${mode === "status" ? `state-${n.state}` : `weather-${recallOf(n)}`}`} />
                <button className="linkish" onClick={() => onSelect(n.id)}>
                  {n.name}
                </button>
              </span>
              <span className="muted small">{mode === "status" ? STATUS_NAME[n.state] : RECALL_NAME[recallOf(n)]}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------- side panel: one concept ----------

function NodePanel({
  nodeId,
  bookId,
  graph,
  chapterTitle,
  onSelect,
  onChanged,
  onGone,
}: {
  nodeId: number;
  bookId: number;
  graph: Graph;
  chapterTitle: (id: number) => string;
  onSelect: (id: number | null) => void;
  onChanged: () => void;
  onGone: () => void;
}) {
  const detail = useAsync<NodeDetail>(() => api.node(nodeId), [nodeId]);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<"delete" | "merge" | null>(null);
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);

  const run = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      detail.reload();
      onChanged();
      after?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (detail.loading && !detail.data) return <Spinner />;
  if (detail.error || !detail.data) return <ErrorNote error={detail.error} onRetry={detail.reload} />;
  const { node, citations, edges_in, edges_out, can_mark_unknown, marked_unknown, unit_id } = detail.data;
  // Practice is offered once the concept has been read (studied) or is known.
  const canPractise = !!node.studied_at || node.state === "cleared";
  const refresh = () => {
    detail.reload();
    onChanged();
  };
  const edges = [...edges_in, ...edges_out];
  const names = (list: GraphEdge[], end: "src" | "dst") =>
    list.map((e) => {
      const other = byId.get(e[end]);
      return (
        <li key={e.id}>
          <span>
            <button className="linkish" onClick={() => onSelect(e[end])}>
              {other?.name ?? `#${e[end]}`}
            </button>
            {other && other.chapter_id !== node.chapter_id && <span className="muted small"> · {chapterTitle(other.chapter_id)}</span>}
          </span>
          {other && <StatusBadge state={other.state} />}
        </li>
      );
    });
  const needs = edges_in.filter((e) => e.type === "prerequisite");
  const leads = edges_out.filter((e) => e.type === "prerequisite");
  const confused = edges.filter((e) => e.type === "confused_with");

  return (
    <div className="stack" data-testid="node-panel">
      <div className="row row-between">
        <button className="btn btn-ghost btn-small" onClick={() => onSelect(null)}>
          ← {chapterTitle(node.chapter_id)}
        </button>
      </div>

      <div>
        <h2>{node.name}</h2>
        <div className="row small" style={{ marginBottom: 8 }}>
          <StatusBadge state={node.state} />
          {node.learner?.mastered && (
            <Badge tone="ok">
              <Term k="mastered" />
            </Badge>
          )}
        </div>
        <p style={{ marginBottom: 4 }}>{node.description}</p>
        <Citations citations={citations} bookId={bookId} />
        {(unit_id !== null || canPractise) && (
          <div className="actions" data-testid="node-actions">
            {unit_id !== null && (
              <Link className="btn btn-small" to={`/read/${unit_id}`}>
                Read its section
              </Link>
            )}
            {canPractise && (detail.data.n_practice ?? 0) > 0 && (
              <Link className="btn btn-small" to={`/practice?node=${node.id}`}>
                Practise this concept
              </Link>
            )}
            {canPractise && detail.data.apprentice?.available && (
              <Link className="btn btn-small" to={`/concepts/${node.id}/apprentice`} data-testid="open-apprentice">
                Argue with the apprentice
              </Link>
            )}
            {canPractise && detail.data.mission?.available && (
              <Link className="btn btn-small" to={`/concepts/${node.id}/mission`} data-testid="open-mission">
                Try a mission
              </Link>
            )}
          </div>
        )}
        {canPractise && detail.data.apprentice && !detail.data.apprentice.available && detail.data.apprentice.reason && <p className="muted small">{detail.data.apprentice.reason}</p>}
        {canPractise && detail.data.more_job_id !== undefined && (
          <MorePractice key={node.id} start={() => api.moreForConcept(node.id)} jobId={detail.data.more_job_id} nodeIds={[node.id]} compact />
        )}
      </div>

      {needs.length > 0 && (
        <div>
          <h4>
            You need first <Hint k="prerequisite" />
          </h4>
          <ul className="edge-list">{names(needs, "src")}</ul>
        </div>
      )}
      {leads.length > 0 && (
        <div>
          <h4>This opens the way to</h4>
          <ul className="edge-list">{names(leads, "dst")}</ul>
        </div>
      )}
      {confused.length > 0 && (
        <div>
          <h4>Often confused with</h4>
          <ul className="edge-list">
            {confused.map((e) => {
              const id = e.src === node.id ? e.dst : e.src;
              return (
                <li key={e.id}>
                  <button className="linkish" onClick={() => onSelect(id)}>
                    {byId.get(id)?.name ?? `#${id}`}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div data-testid="learner-details">
        <h4>Your progress</h4>
        <LearnerPanel learner={node.learner} />
        <p className="muted small" style={{ marginTop: 6 }}>
          {node.n_items} checked {node.n_items === 1 ? "question" : "questions"} in stock
          {node.studied_at ? ` · studied ${fmtDate(node.studied_at)}` : ""}
        </p>
        {can_mark_unknown && (
          <div className="row" style={{ marginTop: 6 }} data-testid="placed-note">
            <span className="muted small">
              This standing comes from the <Term k="placement" /> alone.
            </span>
            <MarkUnknownButton nodeId={node.id} onMarked={refresh} announce={false} />
          </div>
        )}
        {marked_unknown && (
          <div className="row" style={{ marginTop: 6 }} data-testid="marked-note">
            <span className="muted small">You marked this as not known, so it will be taught as a new concept.</span>
            <UnmarkUnknownButton nodeId={node.id} onUndone={refresh} />
          </div>
        )}
      </div>

      {/* An editing mode of its own (buttons, every link with its controls, a form to add one), rarely needed: it stays folded. */}
      <MoreDetails label="Correct this concept or its links" testid="fix-details">
        <p className="muted small">The map is drawn by a model from the book and can be wrong. Corrections take effect at once and are remembered.</p>
        {error && <ErrorNote error={error} />}
        <div className="row" style={{ marginBottom: 8 }}>
          <button className="btn btn-small" onClick={() => setEditing((e) => !e)}>
            {editing ? "Cancel edit" : "Edit"}
          </button>
          <button className="btn btn-small" disabled={busy} onClick={() => setModal("merge")}>
            Merge into another…
          </button>
          <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setModal("delete")}>
            Delete
          </button>
        </div>
        {editing && <NodeEditForm node={node} busy={busy} onSave={(body) => run(() => api.patchNode(node.id, body), () => setEditing(false))} />}
        <h4>Links</h4>
        {edges.length === 0 ? (
          <p className="muted small">No links.</p>
        ) : (
          <ul className="edge-list">
            {edges.map((e) => {
              const otherId = e.src === node.id ? e.dst : e.src;
              const other = byId.get(otherId);
              return (
                <li key={e.id}>
                  <span>
                    <span className="muted">{relation(e, node.id)} </span>
                    {other?.name ?? `#${otherId}`}
                    {e.origin === "user" && <span className="muted small"> · yours</span>}
                  </span>
                  <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                    {(e.type === "prerequisite" || e.type === "part_of") && (
                      <button className="btn btn-ghost btn-small" disabled={busy} aria-label="Reverse direction" onClick={() => run(() => api.patchEdge(e.id, { reverse: true }))}>
                        ⇄
                      </button>
                    )}
                    <select
                      className="input"
                      style={{ padding: "2px 4px", fontSize: "0.8rem" }}
                      value={e.type}
                      disabled={busy}
                      aria-label="Link type"
                      onChange={(ev) => run(() => api.patchEdge(e.id, { type: ev.target.value as EdgeType }))}
                    >
                      {EDGE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {EDGE_LABEL[t]}
                        </option>
                      ))}
                    </select>
                    <button className="btn btn-ghost btn-small btn-danger" disabled={busy} aria-label="Delete link" onClick={() => run(() => api.deleteEdge(e.id))}>
                      ✕
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <AddEdgeForm node={node} graph={graph} busy={busy} onAdd={(body) => run(() => api.addEdge(bookId, body))} />
      </MoreDetails>

      {modal === "delete" && (
        <Modal title={`Delete “${node.name}”?`} onClose={() => setModal(null)}>
          <p>The concept and all of its links are removed from the map. Use merge instead if it duplicates another concept.</p>
          <div className="actions actions-end">
            <button className="btn" onClick={() => setModal(null)}>
              Keep
            </button>
            <button
              className="btn btn-danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await api.deleteNode(node.id);
                  onGone();
                } catch (e) {
                  setError(errText(e));
                  setModal(null);
                  setBusy(false);
                }
              }}
            >
              Delete concept
            </button>
          </div>
        </Modal>
      )}
      {modal === "merge" && (
        <MergeModal
          node={node}
          graph={graph}
          onClose={() => setModal(null)}
          onMerged={(survivor) => {
            setModal(null);
            onChanged();
            onSelect(survivor.id);
          }}
        />
      )}
    </div>
  );
}

/** What Margin holds about you and one concept. */
function LearnerPanel({ learner: l }: { learner: LearnerView | null }) {
  return (
    <div data-testid="learner-panel">
      {!l ? (
        <p className="muted small">Nothing yet: you have not answered anything that touches this concept.</p>
      ) : (
        <dl className="kv learner-kv">
          <dt>How sure Margin is that you have it</dt>
          <dd>
            {fmtPct(l.p_mastery)} {l.mastered ? <Badge tone="ok">mastered</Badge> : l.learned ? <Badge tone="info">learned</Badge> : <Badge>not yet learned</Badge>}
            {l.learned && !l.mastered && <div className="muted small">{l.spaced_ok ? "Right on two different days already; this has to reach 95%." : "Mastered needs 95% and right answers on two different days."}</div>}
          </dd>
          <dt>
            <Term k="recall">Recall chance</Term> now
          </dt>
          <dd>
            {l.recall === null ? (
              <span className="muted">{RECALL_NAME.fog}</span>
            ) : (
              <>
                {fmtPct(l.recall)} <i className={`legend-dot weather-${l.weather}`} style={{ marginLeft: 6 }} />
                {RECALL_NAME[l.weather]}
              </>
            )}
          </dd>
          <dt>Next review</dt>
          <dd>{l.due_at ? `${fmtDue(l.due_at)} (${fmtDate(l.due_at)})` : "–"}</dd>
          <dt>
            <Term k="applied">Applied</Term> in a new setting
          </dt>
          <dd>
            {l.transfer.n === 0 ? <span className="muted">not tried</span> : `${l.transfer.n} ${l.transfer.n === 1 ? "try" : "tries"}${l.transfer.score !== null ? `, score ${fmtPct(l.transfer.score)}` : ""}`}{" "}
            {l.transfer.verified && <Badge tone="ok">yes</Badge>}
          </dd>
        </dl>
      )}
    </div>
  );
}

function NodeEditForm({ node, busy, onSave }: { node: GraphNode; busy: boolean; onSave: (b: { name?: string; description?: string; kind?: NodeKind }) => void }) {
  const [name, setName] = useState(node.name);
  const [description, setDescription] = useState(node.description);
  const [kind, setKind] = useState<NodeKind>(node.kind);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ name: name.trim(), description: description.trim(), kind });
      }}
    >
      <label className="field">
        <span>Name</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} required />
      </label>
      <label className="field">
        <span>Description</span>
        <textarea className="input" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} style={{ fontFamily: "inherit", fontSize: "inherit" }} />
      </label>
      <label className="field">
        <span>Kind</span>
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value as NodeKind)}>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
      </label>
      <button className="btn btn-primary" disabled={busy || !name.trim()}>
        Save
      </button>
    </form>
  );
}

function NodePicker({ graph, exclude, value, onChange, placeholder }: { graph: Graph; exclude: number; value: number | null; onChange: (id: number | null) => void; placeholder: string }) {
  const [q, setQ] = useState("");
  const picked = value !== null ? graph.nodes.find((n) => n.id === value) : null;
  const matches = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    return graph.nodes.filter((n) => n.id !== exclude && n.name.toLowerCase().includes(s)).slice(0, 8);
  }, [q, graph, exclude]);
  if (picked) {
    return (
      <div className="row">
        <Badge tone="info">{picked.name}</Badge>
        <button type="button" className="btn btn-ghost btn-small" onClick={() => onChange(null)}>
          change
        </button>
      </div>
    );
  }
  return (
    <div>
      <input className="input" type="search" placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
      {matches.length > 0 && (
        <ul className="edge-list" style={{ marginTop: 4 }}>
          {matches.map((n) => (
            <li key={n.id}>
              <button
                type="button"
                className="linkish"
                onClick={() => {
                  onChange(n.id);
                  setQ("");
                }}
              >
                {n.name}
              </button>
              <span className="muted small">ch. {n.chapter_number ?? "?"}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddEdgeForm({ node, graph, busy, onAdd }: { node: GraphNode; graph: Graph; busy: boolean; onAdd: (b: { src: number; dst: number; type: EdgeType }) => Promise<void> }) {
  const [other, setOther] = useState<number | null>(null);
  const [type, setType] = useState<EdgeType>("prerequisite");
  const [dir, setDir] = useState<"in" | "out">("in");
  const directional = type === "prerequisite" || type === "part_of";
  const words = type === "prerequisite" ? { in: "this concept needs…", out: "this concept is needed for…" } : { in: "this concept contains…", out: "this concept is part of…" };
  return (
    <div>
      <h4>Add a link</h4>
      <div className="stack">
        <div className="row">
          <select className="input" value={type} onChange={(e) => setType(e.target.value as EdgeType)} aria-label="New link type">
            {EDGE_TYPES.map((t) => (
              <option key={t} value={t}>
                {EDGE_LABEL[t]}
              </option>
            ))}
          </select>
          {directional && (
            <select className="input" value={dir} onChange={(e) => setDir(e.target.value as "in" | "out")} aria-label="Direction">
              <option value="in">{words.in}</option>
              <option value="out">{words.out}</option>
            </select>
          )}
        </div>
        <NodePicker graph={graph} exclude={node.id} value={other} onChange={setOther} placeholder="Find the other concept…" />
        <button
          className="btn btn-small"
          disabled={busy || other === null}
          onClick={async () => {
            if (other === null) return;
            const out = !directional || dir === "out";
            await onAdd({ src: out ? node.id : other, dst: out ? other : node.id, type });
            setOther(null);
          }}
        >
          Add link
        </button>
      </div>
    </div>
  );
}

function MergeModal({ node, graph, onClose, onMerged }: { node: GraphNode; graph: Graph; onClose: () => void; onMerged: (survivor: GraphNode) => void }) {
  const [into, setInto] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={`Merge “${node.name}” into…`} onClose={onClose}>
      <p className="muted">Use this when two entries are the same concept. The other concept survives and inherits this one's links, sources and items.</p>
      <NodePicker graph={graph} exclude={node.id} value={into} onChange={setInto} placeholder="Find the concept to keep…" />
      {error && <div className="field-error">{error}</div>}
      <div className="actions actions-end">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={busy || into === null}
          onClick={async () => {
            if (into === null) return;
            setBusy(true);
            try {
              onMerged(await api.mergeNode(node.id, into));
            } catch (e) {
              setError(errText(e));
              setBusy(false);
            }
          }}
        >
          Merge
        </button>
      </div>
    </Modal>
  );
}

// ---------- review mode ----------

function ReviewPanel({ bookId, chapterTitle, onChanged }: { bookId: number; chapterTitle: (id: number) => string; onChanged: () => void }) {
  const next = useAsync<ReviewNext>(() => api.reviewNext(bookId), [bookId]);
  const [stats, setStats] = useState<ReviewStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [pickType, setPickType] = useState(false);

  useEffect(() => {
    if (next.data) setStats(next.data.stats);
  }, [next.data]);

  const data = next.data;
  const edge = data?.edge ?? null;

  const submit = async (verdict: ReviewVerdict, newType?: EdgeType) => {
    if (!edge || busy) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api.reviewEdge(edge.id, { verdict, note: note.trim() || undefined });
      // "Wrong type" only records the verdict; apply the correction the reviewer chose.
      if (verdict === "wrong_type" && newType && newType !== edge.type) await api.patchEdge(edge.id, { type: newType });
      setStats(s);
      setNote("");
      setPickType(false);
      if (verdict !== "correct") onChanged();
      next.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  useKey(
    (e) => {
      if (!edge || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "c") void submit("correct");
      else if (e.key === "w") void submit("wrong");
      else if (e.key === "d") void submit("wrong_direction");
      else if (e.key === "t") setPickType(true);
    },
    [edge, busy, note],
  );

  return (
    <div className="review">
      <p className="muted">
        This is optional. You look at a random sample of the map's links and say whether each one is right, which measures how far the map can be trusted. Wrong links are
        deleted and backwards links are turned round.
      </p>
      {stats && (
        <div className="stats">
          <Stat label={`reviewed of ${stats.target}`} value={stats.reviewed} sub={<Meter value={stats.reviewed} max={stats.target} />} />
          <Stat
            label="of links correct"
            value={stats.precision === null ? "–" : fmtPct(stats.precision, 1)}
            sub={stats.ci_low !== null && stats.ci_high !== null ? `95% CI ${fmtPct(stats.ci_low, 1)} – ${fmtPct(stats.ci_high, 1)}` : "no data yet"}
          />
          <Stat label="correct" value={stats.correct} />
          {Object.entries(stats.by_verdict)
            .filter(([k]) => k !== "correct")
            .map(([k, n]) => (
              <Stat key={k} label={k.replace("_", " ")} value={n} />
            ))}
        </div>
      )}

      {next.loading && !data ? (
        <Spinner />
      ) : next.error ? (
        <ErrorNote error={next.error} onRetry={next.reload} />
      ) : !edge || !data?.src || !data?.dst ? (
        <div className="empty">{stats && stats.reviewed > 0 ? "The sample is complete." : "No links to check yet. The concept map has to be prepared first."}</div>
      ) : (
        <div className="card" data-review-edge={edge.id}>
          <div className="review-pair">
            <ReviewNode d={data.src} bookId={bookId} chapterTitle={chapterTitle} />
            <div className="review-arrow">
              <Badge tone="accent">{EDGE_LABEL[edge.type]}</Badge>
              <span className="arrow">{edge.type === "prerequisite" || edge.type === "part_of" ? "→" : "↔"}</span>
              <span>
                {edge.type === "prerequisite"
                  ? "left must be understood before right"
                  : edge.type === "part_of"
                    ? "left is a component of right"
                    : edge.type === "contrasts_with"
                      ? "worth studying side by side"
                      : "learners mix these up"}
              </span>
              <span>the model was {fmtPct(edge.confidence)} sure</span>
            </div>
            <ReviewNode d={data.dst} bookId={bookId} chapterTitle={chapterTitle} />
          </div>
          {edge.rationale && (
            <div className="block">
              <div className="block-label">Why the model drew this link</div>
              <p style={{ margin: 0 }}>{edge.rationale}</p>
            </div>
          )}
          <div className="commit">
            <div className="verdict-buttons">
              <button className="btn btn-ok" disabled={busy} onClick={() => void submit("correct")}>
                <kbd>c</kbd> Correct
              </button>
              <button className="btn btn-bad" disabled={busy} onClick={() => void submit("wrong")}>
                <kbd>w</kbd> Wrong
              </button>
              <button className="btn" disabled={busy} onClick={() => void submit("wrong_direction")}>
                <kbd>d</kbd> Wrong direction
              </button>
              <button className={`btn${pickType ? " is-on" : ""}`} disabled={busy} onClick={() => setPickType((p) => !p)}>
                <kbd>t</kbd> Wrong type
              </button>
            </div>
            {pickType && (
              <div className="row" style={{ marginTop: 12 }}>
                <span className="muted">It should be:</span>
                {EDGE_TYPES.filter((t) => t !== edge.type).map((t) => (
                  <button key={t} className="btn btn-small" disabled={busy} onClick={() => void submit("wrong_type", t)}>
                    {EDGE_LABEL[t]}
                  </button>
                ))}
              </div>
            )}
            <label className="field" style={{ marginTop: 12 }}>
              <span>Note (optional, saved with the verdict)</span>
              <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            {error && <div className="field-error">{error}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function ReviewNode({ d, bookId, chapterTitle }: { d: NodeDetail; bookId: number; chapterTitle: (id: number) => string }) {
  return (
    <div className="callout">
      <h3>{d.node.name}</h3>
      <div className="row small" style={{ marginBottom: 6 }}>
        <Badge>{d.node.kind}</Badge>
        <span className="muted">{chapterTitle(d.node.chapter_id)}</span>
      </div>
      <p style={{ margin: 0 }}>{d.node.description}</p>
      <Citations citations={d.citations} bookId={bookId} />
    </div>
  );
}
