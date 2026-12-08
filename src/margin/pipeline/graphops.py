"""Graph operations that must stay correct no matter who edits the graph: cycle detection,
cycle breaking, node merging, and the edit log that is fed back to the Cartographer."""

from __future__ import annotations

from collections import defaultdict

from ..db import DB
from ..util import jdump, now_iso


def find_cycle(edges: list[tuple[int, int]]) -> list[int] | None:
    """Return the nodes of one directed cycle (in order), or None if the graph is acyclic."""
    adj: dict[int, list[int]] = defaultdict(list)
    for a, b in edges:
        adj[a].append(b)
    WHITE, GREY, BLACK = 0, 1, 2
    colour: dict[int, int] = defaultdict(int)
    for root in list(adj):
        if colour[root] != WHITE:
            continue
        stack: list[tuple[int, int]] = [(root, 0)]
        path = [root]
        colour[root] = GREY
        while stack:
            node, i = stack[-1]
            if i < len(adj[node]):
                stack[-1] = (node, i + 1)
                nxt = adj[node][i]
                if colour[nxt] == GREY:
                    return path[path.index(nxt) :]
                if colour[nxt] == WHITE:
                    colour[nxt] = GREY
                    stack.append((nxt, 0))
                    path.append(nxt)
            else:
                colour[node] = BLACK
                stack.pop()
                path.pop()
    return None


def would_create_cycle(edges: list[tuple[int, int]], src: int, dst: int) -> bool:
    """Would adding src -> dst close a cycle? (Is src reachable from dst?)"""
    if src == dst:
        return True
    adj: dict[int, list[int]] = defaultdict(list)
    for a, b in edges:
        adj[a].append(b)
    seen, todo = {dst}, [dst]
    while todo:
        n = todo.pop()
        for m in adj[n]:
            if m == src:
                return True
            if m not in seen:
                seen.add(m)
                todo.append(m)
    return False


def break_cycles(edges: list[dict]) -> list[dict]:
    """Remove the least confident edge of each cycle until none remain.
    `edges` are dicts with src, dst, confidence. Returns the removed edges."""
    live = list(edges)
    removed: list[dict] = []
    while True:
        cyc = find_cycle([(e["src"], e["dst"]) for e in live])
        if not cyc:
            return removed
        pairs = {(cyc[i], cyc[(i + 1) % len(cyc)]) for i in range(len(cyc))}
        in_cycle = [e for e in live if (e["src"], e["dst"]) in pairs]
        worst = min(in_cycle, key=lambda e: e.get("confidence", 0.5))
        live.remove(worst)
        removed.append(worst)


def prerequisite_pairs(db: DB, book_id: int) -> list[tuple[int, int]]:
    rows = db.all("SELECT src, dst FROM edges WHERE book_id = ? AND type = 'prerequisite' AND status = 'active'", [book_id])
    return [(r["src"], r["dst"]) for r in rows]


def delete_node(db: DB, node_id: int) -> None:
    """Delete a concept: its links go with it and its verified problems are retired."""
    with db.tx() as con:
        con.execute("UPDATE nodes SET status = 'deleted' WHERE id = ?", [node_id])
        con.execute("UPDATE edges SET status = 'deleted' WHERE src = ? OR dst = ?", [node_id, node_id])
        con.execute("UPDATE items SET status = 'retired' WHERE node_id = ? AND status = 'verified'", [node_id])


def drop_matter_concepts(db: DB) -> int:
    """Delete the concepts mapped in chapters the title check now calls front or back matter
    (ingest/pdf.py::is_front_or_back_matter): a book mapped before the check knew a title
    ("Notes", "Inside Back Cover", ...) has concepts there, which would otherwise stay on the
    concept map and in practice. Not logged as the learner's edits, which the Cartographer is told
    of. Idempotent; the server runs it at start. Returns how many were deleted."""
    from ..ingest.pdf import is_front_or_back_matter

    rows = db.all("SELECT n.id, c.title FROM nodes n JOIN chapters c ON c.id = n.chapter_id WHERE n.status = 'active'")
    ids = [r["id"] for r in rows if is_front_or_back_matter(r["title"])]
    for nid in ids:
        delete_node(db, nid)
    return len(ids)


def log_edit(db: DB, book_id: int, action: str, **payload) -> None:
    db.insert("graph_edits", book_id=book_id, ts=now_iso(), action=action, payload=jdump(payload))


def merge_nodes(db: DB, node_id: int, into_id: int) -> None:
    """Fold `node_id` into `into_id`: its edges, citations and items move across."""
    if node_id == into_id:
        return
    with db.tx() as con:
        for e in con.execute("SELECT * FROM edges WHERE (src = ? OR dst = ?) AND status = 'active'", [node_id, node_id]).fetchall():
            src = into_id if e["src"] == node_id else e["src"]
            dst = into_id if e["dst"] == node_id else e["dst"]
            clash = con.execute("SELECT id FROM edges WHERE src = ? AND dst = ? AND type = ? AND id != ?", [src, dst, e["type"], e["id"]]).fetchone()
            if src == dst or clash:
                con.execute("UPDATE edges SET status = 'deleted' WHERE id = ?", [e["id"]])
            else:
                con.execute("UPDATE edges SET src = ?, dst = ? WHERE id = ?", [src, dst, e["id"]])
        con.execute("UPDATE node_citations SET node_id = ? WHERE node_id = ?", [into_id, node_id])
        con.execute("UPDATE items SET node_id = ? WHERE node_id = ?", [into_id, node_id])
        con.execute("UPDATE nodes SET status = 'merged', merged_into = ? WHERE id = ?", [into_id, node_id])
        # What the learner did on the merged node is evidence about the surviving one.
        moved = con.execute("UPDATE learner_events SET node_id = ? WHERE node_id = ?", [into_id, node_id]).rowcount
        con.execute("DELETE FROM learner_state WHERE node_id = ?", [node_id])
        for table in ("apprentice_episodes", "missions"):
            con.execute(f"UPDATE {table} SET node_id = ? WHERE node_id = ?", [into_id, node_id])
    if moved:
        from ..learner import model as lm

        lm.rebuild_node(db, into_id)


def resolve_merged(db: DB, node_id: int) -> int | None:
    """Follow merged_into links to the surviving node; None if it was deleted."""
    seen = set()
    while node_id not in seen:
        seen.add(node_id)
        row = db.one("SELECT status, merged_into FROM nodes WHERE id = ?", [node_id])
        if row is None or row["status"] == "deleted":
            return None
        if row["status"] != "merged":
            return node_id
        node_id = row["merged_into"]
    return None


def edits_for_prompt(db: DB, book_id: int, limit: int = 12) -> str:
    """The learner's recent graph corrections, phrased for the Cartographer."""
    rows = db.all("SELECT action, payload FROM graph_edits WHERE book_id = ? ORDER BY id DESC LIMIT ?", [book_id, limit])
    if not rows:
        return ""
    import json

    lines = []
    for r in rows:
        p = json.loads(r["payload"])
        a = r["action"]
        if a == "edge_deleted":
            lines.append(f"- removed the {p.get('type')} edge \"{p.get('src_name')}\" -> \"{p.get('dst_name')}\" as wrong")
        elif a == "edge_reversed":
            lines.append(f"- reversed the {p.get('type')} edge \"{p.get('src_name')}\" -> \"{p.get('dst_name')}\" (it pointed the wrong way)")
        elif a == "edge_retyped":
            lines.append(f"- changed \"{p.get('src_name')}\" -> \"{p.get('dst_name')}\" from {p.get('old')} to {p.get('type')}")
        elif a == "edge_added":
            lines.append(f"- added a missing {p.get('type')} edge \"{p.get('src_name')}\" -> \"{p.get('dst_name')}\"")
        elif a == "node_merged":
            lines.append(f"- merged \"{p.get('name')}\" into \"{p.get('into_name')}\" (they were the same knowledge)")
        elif a == "node_deleted":
            lines.append(f"- deleted the component \"{p.get('name')}\" (not a real knowledge component)")
        elif a == "node_edited":
            lines.append(f"- rewrote the component \"{p.get('old_name')}\" as \"{p.get('name')}\": {p.get('description', '')}")
    if not lines:
        return ""
    return (
        "\nThe learner has corrected earlier extractions from this book. Apply the same judgement here:\n" + "\n".join(lines) + "\n"
    )
