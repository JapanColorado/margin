import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, EdgeType, Graph, GraphEdge, GraphNode, LearnerView, MasteryState, NodeDetail, NodeKind, ReviewNext, ReviewStats, ReviewVerdict, Weather } from "../api";
import { Badge, Citations, ErrorNote, Meter, Modal, Spinner, Stat } from "../components/controls";
import { chapterColor, GraphCanvas, GraphColorMode, GraphFilters, GraphLayoutMode, WEATHER_WORD } from "../components/GraphCanvas";
import { rememberBook } from "../lib/book";
import { errText, fmtDate, fmtDue, fmtPct, fmtPoints } from "../lib/format";
import { useAsync, useKey } from "../lib/hooks";
import "../styles/progress.css";

const WEATHERS: Weather[] = ["clear", "cloudy", "rain", "storm"];

const EDGE_TYPES: EdgeType[] = ["prerequisite", "part_of", "contrasts_with", "confused_with"];
const EDGE_LABEL: Record<EdgeType, string> = {
  prerequisite: "prerequisite",
  part_of: "part of",
  contrasts_with: "contrasts with",
  confused_with: "confused with",
};
const KINDS: NodeKind[] = ["concept", "procedure", "representation", "condition"];
const STATE_LABEL: Record<MasteryState, string> = {
  unknown: "unknown",
  cleared: "cleared",
  borderline: "borderline",
  not_mastered: "not mastered",
};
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

export function GraphPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const graph = useAsync(() => api.graph(bookId), [bookId]);
  const [tab, setTab] = useState<"map" | "review">("map");
  const [selected, setSelected] = useState<number | null>(null);
  const [fit, setFit] = useState(0);
  const [modeChoice, setModeChoice] = useState<GraphLayoutMode | null>(null);
  const [colorMode, setColorMode] = useState<GraphColorMode>("mastery");
  const [pathOnly, setPathOnly] = useState(false);
  // The plan's path, if the goal is narrower than the whole book. A server without plans is fine.
  const plan = useAsync(() => api.plan(bookId).catch(() => null), [bookId]);
  const path = plan.data?.path_node_ids ?? null;
  const pathIds = useMemo(() => (path && pathOnly ? new Set(path) : null), [path, pathOnly]);
  useEffect(() => rememberBook(bookId), [bookId]);
  const [filters, setFilters] = useState<GraphFilters>({
    chapterId: null,
    search: "",
    edgeTypes: { prerequisite: true, part_of: false, contrasts_with: false, confused_with: false },
  });

  const g = graph.data;
  const chapters = useMemo(() => {
    if (!g) return [];
    const seen = new Map<number, { id: number; number: number | null; count: number }>();
    for (const n of g.nodes) {
      const c = seen.get(n.chapter_id);
      if (c) c.count++;
      else seen.set(n.chapter_id, { id: n.chapter_id, number: n.chapter_number, count: 1 });
    }
    return Array.from(seen.values());
  }, [g]);
  const chapterTitle = useCallback(
    (id: number) => {
      const c = book.data?.chapters.find((x) => x.id === id);
      const num = chapters.find((x) => x.id === id)?.number;
      return c ? `${c.number ?? num ?? ""}${c.number !== null || num ? ". " : ""}${c.title}` : `Chapter ${num ?? id}`;
    },
    [book.data, chapters],
  );
  const counts = useMemo(() => {
    const c: Record<MasteryState, number> = { unknown: 0, cleared: 0, borderline: 0, not_mastered: 0 };
    for (const n of g?.nodes ?? []) c[n.state]++;
    return c;
  }, [g]);
  const memory = useMemo(() => {
    const c = { clear: 0, cloudy: 0, rain: 0, storm: 0, fog: 0, unknown: 0, mastered: 0, verified: 0 };
    for (const n of g?.nodes ?? []) {
      if (!n.learner) c.unknown++;
      else {
        c[n.learner.weather]++;
        if (n.learner.mastered) c.mastered++;
        if (n.learner.transfer.verified) c.verified++;
      }
    }
    return c;
  }, [g]);

  const searchMatches = useMemo(() => {
    const q = filters.search.trim().toLowerCase();
    if (!q || !g) return [];
    return g.nodes.filter((n) => n.name.toLowerCase().includes(q));
  }, [filters.search, g]);

  const dark = typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  // Layered (dagre) reads best for a chapter or a small book; a whole large book is clearer
  // as one band per chapter.
  const mode: GraphLayoutMode = modeChoice ?? ((g?.nodes.length ?? 0) > 200 ? "chapters" : "layers");

  if (graph.loading && !g) return <div style={{ padding: 22 }}><Spinner label="Loading the knowledge map…" /></div>;
  if (graph.error || !g) return <div style={{ padding: 22 }}><ErrorNote error={graph.error} onRetry={graph.reload} /></div>;

  const toolbar = (
    <div className="graph-toolbar">
      <div className="graph-toolbar-row">
        <h1 title={book.data?.title}>
          <Link to="/" className="muted" style={{ fontWeight: 400 }}>
            Library /
          </Link>{" "}
          {book.data?.title ?? "Knowledge map"}
        </h1>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === "map"} className={tab === "map" ? "is-on" : ""} onClick={() => setTab("map")}>
            Map
          </button>
          <button role="tab" aria-selected={tab === "review"} className={tab === "review" ? "is-on" : ""} onClick={() => setTab("review")}>
            Review links
          </button>
        </div>
        <span style={{ flex: 1 }} />
        <Link className="btn btn-small" to={`/books/${bookId}/today`}>
          Today
        </Link>
        <Link className="btn btn-small" to={`/books/${bookId}/diagnostic`}>
          Diagnostic
        </Link>
      </div>
      {tab === "map" && (
        <div className="graph-toolbar-row">
          <input
            className="input"
            type="search"
            placeholder="Search concepts…"
            value={filters.search}
            onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
            onKeyDown={(e) => {
              // Enter jumps to the first match and clears the query, so the rest of the map
              // comes back into view around it.
              if (e.key === "Enter" && searchMatches.length) {
                setSelected(searchMatches[0].id);
                setFilters((f) => ({ ...f, search: "" }));
              }
            }}
            aria-label="Search concepts"
          />
          <select
            className="input"
            value={filters.chapterId ?? ""}
            onChange={(e) => {
              setFilters((f) => ({ ...f, chapterId: e.target.value ? Number(e.target.value) : null }));
              setFit((n) => n + 1);
            }}
            aria-label="Chapter"
          >
            <option value="">All chapters</option>
            {chapters.map((c) => (
              <option key={c.id} value={c.id}>
                {chapterTitle(c.id)} ({c.count})
              </option>
            ))}
          </select>
          <div className="tabs" role="group" aria-label="Layout">
            <button className={mode === "layers" ? "is-on" : ""} onClick={() => setModeChoice("layers")} title="Layered by prerequisite: foundations at the top">
              Layers
            </button>
            <button className={mode === "chapters" ? "is-on" : ""} onClick={() => setModeChoice("chapters")} title="One band per chapter, in book order">
              By chapter
            </button>
          </div>
          <div className="tabs" role="group" aria-label="Colour by">
            <button className={colorMode === "mastery" ? "is-on" : ""} aria-pressed={colorMode === "mastery"} onClick={() => setColorMode("mastery")} title="Colour by the belief that you have the concept">
              Mastery
            </button>
            <button className={colorMode === "memory" ? "is-on" : ""} aria-pressed={colorMode === "memory"} onClick={() => setColorMode("memory")} title="Colour by memory weather: the chance you could retrieve it right now">
              Memory
            </button>
          </div>
          {path && (
            <label className="check" title="Dim everything that is not on the path to your plan's goal">
              <input type="checkbox" checked={pathOnly} onChange={(e) => setPathOnly(e.target.checked)} />
              Plan path <span className="muted">{path.length}</span>
            </label>
          )}
          <button className="btn btn-small" onClick={() => setFit((n) => n + 1)}>
            Fit
          </button>
          <span className="graph-edge-toggles">
            {EDGE_TYPES.map((t) => (
              <label className="check" key={t}>
                <input type="checkbox" checked={filters.edgeTypes[t]} onChange={(e) => setFilters((f) => ({ ...f, edgeTypes: { ...f.edgeTypes, [t]: e.target.checked } }))} />
                {EDGE_LABEL[t]} <span className="muted">{g.stats.by_type[t] ?? 0}</span>
              </label>
            ))}
          </span>
        </div>
      )}
    </div>
  );

  if (tab === "review") {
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
        <div className="graph-canvas">
          {g.nodes.length === 0 ? (
            <div className="empty" style={{ margin: 30 }}>
              No knowledge graph yet. Build it from the <Link to="/">library</Link>.
            </div>
          ) : (
            <GraphCanvas graph={g} selectedId={selected} filters={filters} mode={mode} colorMode={colorMode} pathIds={pathIds} chapterLabel={chapterTitle} onSelect={setSelected} fitSignal={fit} />
          )}
          {colorMode === "mastery" ? (
            <div className="graph-legend" data-testid="graph-legend" data-mode="mastery">
              {(Object.keys(STATE_LABEL) as MasteryState[]).map((s) => (
                <span key={s}>
                  <i className={`legend-dot state-${s}`} />
                  {STATE_LABEL[s]} {counts[s]}
                </span>
              ))}
              <span>border colour = chapter</span>
              <span>scroll to zoom · hover for names</span>
            </div>
          ) : (
            <div className="graph-legend" data-testid="graph-legend" data-mode="memory">
              {WEATHERS.map((w) => (
                <span key={w} title={`Predicted recall ${w === "clear" ? "90% or better" : w === "cloudy" ? "75 to 90%" : w === "rain" ? "50 to 75%" : "below 50%"}`}>
                  <i className={`legend-dot weather-${w}`} />
                  {w} {memory[w]}
                </span>
              ))}
              <span title="Placed by the diagnostic, never retrieved since">
                <i className="legend-dot legend-pale" />
                no memory yet {memory.fog}
              </span>
              <span title="No evidence of any kind">
                <i className="legend-dot legend-fog" />
                fogged {memory.unknown}
              </span>
              <span>
                <i className="legend-dot legend-ring" />
                mastered {memory.mastered}
              </span>
              <span>✓ transfer verified {memory.verified}</span>
              {pathIds && <span>faint = off the plan's path</span>}
            </div>
          )}
        </div>
      </div>
      <aside className="graph-side">
        {selected !== null ? (
          <NodePanel
            key={selected}
            nodeId={selected}
            bookId={bookId}
            graph={g}
            chapterTitle={chapterTitle}
            onSelect={setSelected}
            onChanged={() => graph.reload()}
            onGone={() => {
              setSelected(null);
              graph.reload();
            }}
          />
        ) : (
          <Overview graph={g} counts={counts} memory={colorMode === "memory" ? memory : null} chapters={chapters} chapterTitle={chapterTitle} dark={dark} matches={searchMatches} onSelect={setSelected} />
        )}
      </aside>
    </div>
  );
}

// ---------- side panel: overview ----------

function Overview({
  graph,
  counts,
  memory,
  chapters,
  chapterTitle,
  dark,
  matches,
  onSelect,
}: {
  graph: Graph;
  counts: Record<MasteryState, number>;
  /** Set while the map is coloured by memory: the weather counts take the place of the mastery ones. */
  memory: (Record<Weather, number> & { unknown: number; mastered: number; verified: number }) | null;
  chapters: { id: number; number: number | null; count: number }[];
  chapterTitle: (id: number) => string;
  dark: boolean;
  matches: GraphNode[];
  onSelect: (id: number) => void;
}) {
  const total = graph.stats.n_nodes || 1;
  return (
    <div className="stack">
      <div>
        <h2>Knowledge map</h2>
        <p className="muted small">
          {graph.stats.n_nodes} concepts, {graph.stats.n_edges} links. An arrow A → B means A must be understood before B. Foundations sit at the top.
        </p>
      </div>
      {memory ? (
        <div data-testid="overview-memory">
          <h4>Memory weather</h4>
          <div className="weather-bar">
            {WEATHERS.map((w) => (memory[w] ? <span key={w} className={`weather-${w}`} style={{ width: `${(memory[w] / total) * 100}%` }} /> : null))}
            {memory.fog + memory.unknown > 0 && <span className="weather-fog" style={{ width: `${((memory.fog + memory.unknown) / total) * 100}%` }} />}
          </div>
          <div className="state-legend">
            {WEATHERS.map((w) => (
              <span key={w}>
                <i className={`legend-dot weather-${w}`} />
                {w} <b>{memory[w]}</b>
              </span>
            ))}
            <span>
              <i className="legend-dot weather-fog" />
              never retrieved <b>{memory.fog + memory.unknown}</b>
            </span>
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            The weather is the chance you could retrieve a concept right now: clear is 90% or better, storm is below 50%. {memory.mastered} mastered (double ring), {memory.verified} transfer verified (✓).
          </p>
        </div>
      ) : (
        <div>
          <h4>What you have shown</h4>
          <div className="state-bar">
            {(["cleared", "borderline", "not_mastered", "unknown"] as MasteryState[]).map((s) => (
              <span key={s} className={`state-${s}`} style={{ width: `${(counts[s] / total) * 100}%` }} />
            ))}
          </div>
          <div className="state-legend">
            {(["cleared", "borderline", "not_mastered", "unknown"] as MasteryState[]).map((s) => (
              <span key={s}>
                <i className={`legend-dot state-${s}`} />
                {STATE_LABEL[s]} <b>{counts[s]}</b>
              </span>
            ))}
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            Fogged concepts are ones you have given no evidence about yet. The diagnostic lifts the fog, and so does studying a concept.
          </p>
        </div>
      )}
      {matches.length > 0 && (
        <div>
          <h4>Search results</h4>
          <ul className="edge-list">
            {matches.slice(0, 30).map((n) => (
              <li key={n.id}>
                <button className="linkish" onClick={() => onSelect(n.id)}>
                  {n.name}
                </button>
                <Badge tone={STATE_TONE[n.state]}>{STATE_LABEL[n.state]}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h4>Chapters</h4>
        <ul className="edge-list">
          {chapters.map((c, i) => (
            <li key={c.id}>
              <span>
                <i className="legend-dot" style={{ background: chapterColor(i, dark) }} />
                {chapterTitle(c.id)}
              </span>
              <span className="muted">{c.count}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="muted small">Click a concept to read its sources, correct it, or fix its links. Every correction is logged and fed back into later extraction.</p>
    </div>
  );
}

// ---------- side panel: one node ----------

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
  const { node, citations, edges_in, edges_out } = detail.data;
  const edges = [...edges_in, ...edges_out];

  return (
    <div className="stack" data-testid="node-panel">
      <div className="row row-between">
        <button className="btn btn-ghost btn-small" onClick={() => onSelect(null)}>
          ← Overview
        </button>
        <div className="row">
          <button className="btn btn-small" onClick={() => setEditing((e) => !e)}>
            {editing ? "Cancel edit" : "Edit"}
          </button>
        </div>
      </div>

      {editing ? (
        <NodeEditForm
          node={node}
          busy={busy}
          onSave={(body) => run(() => api.patchNode(node.id, body), () => setEditing(false))}
        />
      ) : (
        <div>
          <h2>{node.name}</h2>
          <div className="row small" style={{ marginBottom: 8 }}>
            <Badge>{node.kind}</Badge>
            <Badge tone={STATE_TONE[node.state]}>
              {STATE_LABEL[node.state]}
              {node.p_mastery !== null ? ` · ${fmtPct(node.p_mastery)}` : ""}
            </Badge>
            <span className="muted">{chapterTitle(node.chapter_id)}</span>
          </div>
          <p style={{ marginBottom: 4 }}>{node.description}</p>
          <div className="muted small">
            {node.n_items} verified {node.n_items === 1 ? "item" : "items"}
            {node.studied_at ? ` · studied ${fmtDate(node.studied_at)}` : ""}
          </div>
          <Citations citations={citations} bookId={bookId} />
        </div>
      )}

      {!editing && <LearnerPanel learner={node.learner} />}

      {error && <ErrorNote error={error} />}

      <div>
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
                    <button className="linkish" onClick={() => onSelect(otherId)}>
                      {other?.name ?? `#${otherId}`}
                    </button>
                    {e.origin === "user" && <span className="muted small"> · yours</span>}
                  </span>
                  <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                    {(e.type === "prerequisite" || e.type === "part_of") && (
                      <button className="btn btn-ghost btn-small" disabled={busy} title="Reverse direction" onClick={() => run(() => api.patchEdge(e.id, { reverse: true }))}>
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
                    <button className="btn btn-ghost btn-small btn-danger" disabled={busy} title="Delete link" onClick={() => run(() => api.deleteEdge(e.id))}>
                      ✕
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <AddEdgeForm node={node} graph={graph} busy={busy} onAdd={(body) => run(() => api.addEdge(bookId, body))} />

      <div>
        <h4>Fix the concept itself</h4>
        <div className="row">
          <button className="btn btn-small" disabled={busy} onClick={() => setModal("merge")}>
            Merge into another…
          </button>
          <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setModal("delete")}>
            Delete
          </button>
        </div>
      </div>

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

/** What the learner model holds about one concept: mastery, memory and transfer, kept apart. */
function LearnerPanel({ learner: l }: { learner: LearnerView | null }) {
  return (
    <div data-testid="learner-panel">
      <h4>What the model holds about you here</h4>
      {!l ? (
        <p className="muted small">Nothing yet. No answer, prediction or diagnostic result touches this concept: it is fogged.</p>
      ) : (
        <dl className="kv learner-kv">
          <dt>Mastery</dt>
          <dd>
            {fmtPct(l.p_mastery)} {l.mastered ? <Badge tone="ok">mastered</Badge> : l.learned ? <Badge tone="info">learned</Badge> : <Badge>not yet learned</Badge>}
            {l.learned && !l.mastered && <div className="muted small">{l.spaced_ok ? "Spacing done; the belief has to reach 95%." : "Mastered needs 95% and two right answers at least a day apart."}</div>}
          </dd>
          <dt>Recall now</dt>
          <dd>
            {l.recall === null ? (
              <span className="muted">never retrieved</span>
            ) : (
              <>
                {fmtPct(l.recall)} <i className={`legend-dot weather-${l.weather}`} style={{ marginLeft: 6 }} />
                {WEATHER_WORD[l.weather]}
              </>
            )}
          </dd>
          <dt>Next review</dt>
          <dd>{l.due_at ? `${fmtDue(l.due_at)} (${fmtDate(l.due_at)})` : "–"}</dd>
          <dt>Reviews</dt>
          <dd>
            {l.reps} · {l.lapses} {l.lapses === 1 ? "lapse" : "lapses"}
            {l.stability_days !== null ? ` · stability ${l.stability_days < 10 ? l.stability_days.toFixed(1) : Math.round(l.stability_days)} days` : ""}
          </dd>
          <dt>Transfer</dt>
          <dd>
            {l.transfer.n === 0 ? <span className="muted">not tried</span> : `${l.transfer.n} ${l.transfer.n === 1 ? "try" : "tries"}${l.transfer.score !== null ? `, score ${fmtPct(l.transfer.score)}` : ""}`}{" "}
            {l.transfer.verified && <Badge tone="ok">verified</Badge>}
          </dd>
          <dt>Confidence</dt>
          <dd>{l.overconfidence === null ? <span className="muted">too few answers to say</span> : Math.abs(l.overconfidence) < 0.03 ? "calibrated" : `${l.overconfidence > 0 ? "overconfident" : "underconfident"} by ${fmtPoints(Math.abs(l.overconfidence)).replace("+", "")}`}</dd>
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
        Check a fixed random sample of links by hand to measure the graph's precision. Wrong links are deleted, wrong-direction links are reversed, and every verdict is
        logged.
      </p>
      {stats && (
        <div className="stats">
          <Stat label={`reviewed of ${stats.target}`} value={stats.reviewed} sub={<Meter value={stats.reviewed} max={stats.target} />} />
          <Stat
            label="precision"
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
        <div className="empty">{stats && stats.reviewed > 0 ? "The review sample is complete." : "No links to review yet. Build the knowledge graph first."}</div>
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
              <span>confidence {fmtPct(edge.confidence)}</span>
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
