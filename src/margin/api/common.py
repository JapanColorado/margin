"""Shared API helpers: row -> JSON views, option shuffling, answer grading."""

from __future__ import annotations

import random
from typing import Any

from fastapi import HTTPException

from ..db import DB, get_db
from ..diagnostic.model import state_of
from ..grading import graph_answered, graph_correct, graph_n_options, is_correct, prediction_tolerance  # noqa: F401
from ..util import NumberParseError, jload, parse_number


def db() -> DB:
    return get_db()


def need(row: Any, what: str) -> Any:
    if row is None:
        raise HTTPException(404, f"{what} not found")
    return row


# ---------------------------------------------------------------- items


def answer_spec(ans: dict | None) -> dict | None:
    if not ans:
        return None
    if ans.get("integer"):
        hint = "Enter a whole number."
    elif ans.get("kind") == "probability":
        hint = "A probability from 0 to 1. Decimals, fractions (3/10) and percentages (30%) all work."
    else:
        hint = "Decimals and fractions both work."
    return {"kind": ans.get("kind") or "number", "unit": ans.get("unit"), "hint": hint}


def option_order(item_id: int, n: int) -> list[int]:
    """A fixed shuffle of a choice item's options: display position -> authored index.
    Authors put the right answer in predictable positions; this removes that cue."""
    order = list(range(n))
    random.Random(f"opts-{item_id}").shuffle(order)
    return order


CALCULATOR_LEVELS = ("none", "arithmetic", "full")


def calculator_level(p: dict) -> str:
    """What the in-app calculator may do on this item: "none", "arithmetic" (no derivatives,
    integrals or equation solving) or "full". Written by the author with each problem; anything
    stored before the field existed, and material that has no such field (free-text prompts,
    and older one-tap questions), allows the full calculator. Sealed items follow the same rule."""
    level = p.get("calculator")
    return level if level in CALCULATOR_LEVELS else "full"


def item_view(row) -> dict:
    p = jload(row["payload"], {})
    kind = row["kind"]
    options = None
    if kind == "choice":
        opts = p.get("options_md") or []
        options = [opts[i] for i in option_order(row["id"], len(opts))]
    return {
        "item_id": row["id"],
        "node_id": row["node_id"],
        "role": row["role"],
        "kind": kind,
        "title": p.get("title"),
        "setup_md": p.get("setup_md") or "",
        "question_md": p.get("question_md") or "",
        "answer": answer_spec(p.get("answer")) if kind == "numeric" else None,
        "options_md": options,
        "calculator": calculator_level(p),
        # The calculator keeps one history per book.
        "book_id": row["book_id"] if "book_id" in row.keys() else None,
        # Free-text items (recall prompts): graded by a model against a rubric.
        "free": {"seconds": p.get("seconds")} if kind == "free" else None,
        # The drawing shown with the question (data: the verifier ran the author's code), and for
        # a graph item how it is answered. Never the key: see graph_reveal().
        "figure": p.get("figure"),
        "graph": p.get("graph") if kind == "graph" else None,
        # The book's own figures the question names, shown above it (pipeline/bookfig.py): part
        # of the question, so shown wherever the question is, an unseen test included.
        "book_figures": book_figures(row, p),
    }


def book_figures(row, p: dict) -> list[dict]:
    """BookFigureRef for each figure of the book the item links: [{unit_id, block, label}]."""
    if not p.get("book_figures") or "book_id" not in row.keys():
        return []
    from ..pipeline import bookfig

    return bookfig.view(get_db(), row["book_id"], p["book_figures"])


def graph_reveal(p: dict) -> dict:
    """GraphReveal for a graph item's payload: the right marks and the figure to show once the
    answer is in. Only ever sent with a graded answer, in an offline bundle's sealed part, and
    to the audit view."""
    return {"correct": p.get("graph_key") or {}, "figure_after": p.get("figure_after")}


def flag_unknown(d: DB, views: list[dict]) -> list[dict]:
    """Item views with `can_mark_unknown`: the item's concept was placed by the placement quiz and
    never taught, so the learner may say the quiz was wrong (POST /concepts/{id}/mark-unknown)."""
    from ..learner import model as lm

    for v in views:
        v["can_mark_unknown"] = v["node_id"] is not None and v["node_id"] in lm.can_mark_unknown(d, node_id=v["node_id"])
    return views


def grade(row, text: str | None, choice_index: int | None, graph: dict | None = None) -> dict:
    """Grade one answer. Returns {correct, value, choice_index (authored), display_correct_index}.
    Raises 422 for unreadable numeric input, and for a graph answer with nothing marked."""
    p = jload(row["payload"], {})
    if row["kind"] == "graph":
        mode = (p.get("graph") or {}).get("mode")
        if not graph_answered(mode, graph):
            raise HTTPException(422, "Mark your answer on the graph.")
        return {"correct": graph_correct(mode, p["figure"], p.get("graph_key") or {}, graph), "value": None, "choice_index": None, "display_correct_index": None}
    if row["kind"] == "choice":
        opts = p.get("options_md") or []
        order = option_order(row["id"], len(opts))
        authored = order[choice_index] if choice_index is not None and 0 <= choice_index < len(order) else None
        display_correct = order.index(row["correct_index"]) if row["correct_index"] in order else None
        return {"correct": authored is not None and authored == row["correct_index"], "value": None, "choice_index": authored, "display_correct_index": display_correct}
    value = parse_answer(text, p.get("answer") or {})
    return {
        "correct": is_correct(value, row["exact"], bool((p.get("answer") or {}).get("integer"))),
        "value": value,
        "choice_index": None,
        "display_correct_index": None,
    }


def parse_answer(text: str | None, ans: dict) -> float:
    try:
        value = parse_number(text or "")
    except NumberParseError as e:
        raise HTTPException(422, str(e)) from None
    if ans.get("kind") == "probability" and not -1e-9 <= value <= 1 + 1e-9:
        raise HTTPException(422, "A probability must be between 0 and 1 (or 0% and 100%).")
    return value


def grade_lenient(row, text: str | None, choice_index: int | None, graph: dict | None = None) -> dict:
    """Like grade(), but unreadable or missing input counts as wrong (tests, diagnostic)."""
    if row["kind"] == "numeric" and not (text or "").strip():
        return {"correct": False, "value": None, "choice_index": None, "display_correct_index": None}
    try:
        return grade(row, text, choice_index, graph)
    except HTTPException:
        return {"correct": False, "value": None, "choice_index": None, "display_correct_index": None}


# ---------------------------------------------------------------- citations


def citation_views(d: DB, cites: list[dict], is_epub: bool, place: bool = True) -> list[dict]:
    """Each citation with its page and section, and where it is in the Reader (`unit_id`, `block`:
    anchors.place_citation; None while its chapter has no units, and with place=False)."""
    from ..anchors import place_citation

    out = []
    for c in cites or []:
        ch = d.one("SELECT page_start, section FROM chunks WHERE id = ?", [c["chunk_id"]])
        if ch is None:
            continue
        at = place_citation(d, c["chunk_id"], c["quote"]) if place else None
        out.append(
            {
                "chunk_id": c["chunk_id"], "page": None if is_epub else ch["page_start"], "quote": c["quote"], "section": ch["section"],
                "unit_id": at[0] if at else None, "block": at[1] if at else None,
            }
        )  # fmt: skip
    return out


def node_citations(d: DB, node_id: int | None, place: bool = True) -> list[dict]:
    """place=False: without a Reader place (offline bundles, read where the Reader is not)."""
    if node_id is None:
        return []
    rows = d.all(
        """SELECT nc.chunk_id, nc.quote, b.format FROM node_citations nc JOIN nodes n ON n.id = nc.node_id
           JOIN books b ON b.id = n.book_id WHERE nc.node_id = ?""",
        [node_id],
    )
    if not rows:
        return []
    return citation_views(d, [{"chunk_id": r["chunk_id"], "quote": r["quote"]} for r in rows], rows[0]["format"] == "epub", place)


# ---------------------------------------------------------------- chapters / books


def chapter_refs(d: DB, ids: list[int]) -> list[dict]:
    out = []
    for cid in ids:
        r = d.one("SELECT id, number, title FROM chapters WHERE id = ?", [cid])
        if r is not None:
            out.append({"id": r["id"], "number": r["number"], "title": r["title"]})
    return out


def chapter_summary(d: DB, c, sc=None, st=None) -> dict:
    """`sc` is the book's diagnostic.scope.BookScope, and `st` its learner/ahead.py Standing,
    when the caller lists many chapters."""
    from ..diagnostic import scope
    from ..ingest.pdf import is_front_or_back_matter
    from ..learner import ahead

    sc = sc or scope.book_scope(d, c["book_id"])
    st = st or ahead.standing(d, c["book_id"])
    n_concepts = d.val("SELECT COUNT(*) FROM nodes WHERE chapter_id = ? AND status = 'active'", [c["id"]], 0)
    n_items = d.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND status = 'verified' AND role = 'variant' AND sealed = 0", [c["id"]], 0)
    n_rej = d.val("SELECT COUNT(*) FROM items WHERE chapter_id = ? AND status = 'rejected' AND role IN ('variant', 'sealed_test')", [c["id"]], 0)
    units = d.one("SELECT COUNT(*) AS n, COUNT(read_at) AS r FROM reader_units WHERE chapter_id = ?", [c["id"]])
    n_units, n_read = units["n"], units["r"]
    status = c["stage0_status"]
    if c["id"] in sc.queued and status not in ("building", "ready"):
        status = "queued"  # in a chapter job that has not reached it yet
    excluded = sc.excluded.get(c["id"])
    covered = sc.covered_nodes.get(c["id"], 0)
    if excluded:
        pstatus = "excluded"
    elif not covered:
        pstatus = "none"
    else:
        pstatus = "taken" if c["id"] in sc.covered else "ready"
    return {
        "id": c["id"],
        "number": c["number"],
        "title": c["title"],
        "matter": is_front_or_back_matter(c["title"]),  # cover, contents, index ...: not a unit of study
        "page_start": c["page_start"],
        "page_end": c["page_end"],
        # Its arm in a running self-experiment (experiment.py): margin | baseline | null.
        "condition": sc.arms.get(c["id"]),
        "stage0": {"status": status, "n_concepts": n_concepts if c["stage0_status"] != "none" else 0, "n_items": n_items, "n_rejected": n_rej},
        "graph": {"status": c["graph_status"], "n_nodes": n_concepts},
        "study": {"total_seconds": round(c["study_seconds"] or 0, 1), "completed_at": c["study_completed_at"]},
        # Its sections (none until its text is prepared) and how many are read, or marked read; whether
        # it counts as read for the order of reading, and the chapters before it on the map still
        # unread (none: open to read; learner/ahead.py).
        "reading": {"n_units": n_units, "n_read": n_read, "read": c["id"] in st.read, "after": chapter_refs(d, st.after(c["id"]))},
        # Is this chapter in the placement quiz? "excluded": never (front or back matter), or not
        # while a self-experiment it is in is drafted or running; "none": no placement questions yet; "ready": questions not yet
        # in a finished quiz; "taken": placed by a finished quiz. `topup`: offer a short quiz on
        # this chapter alone (the book's quiz was taken before it had placement questions);
        # `check`: offer the placement check after Mark read (diagnostic/scope.py::check_chapter_ids).
        "placement": {"status": pstatus, "excluded_reason": excluded, "n_nodes_covered": covered, "topup": c["id"] in sc.topup, "check": c["id"] in sc.check},
    }


def _job_running(d: DB, book_id: int, kind: str) -> bool:
    return d.val("SELECT COUNT(*) FROM jobs WHERE book_id = ? AND kind = ? AND status IN ('queued', 'running', 'paused')", [book_id, kind], 0) > 0


def _whole_map(d: DB, book_id: int) -> bool:
    """The book's map is drawn: every chapter worth mapping has been mapped, and none is left
    that could be linked to the chapters before it now (one waiting for an unmapped chapter or
    for a running experiment to end does not count: pipeline/build.py::linking_plan)."""
    from ..pipeline.build import graph_chapters, linking_plan

    found = {r["chapter_id"] for r in d.all("SELECT DISTINCT chapter_id FROM nodes WHERE book_id = ?", [book_id])}
    if any(c["id"] not in found and c["graph_status"] not in ("ready", "error") for c in graph_chapters(d, book_id)):
        return False
    return not linking_plan(d, book_id)["ready"]


def book_view(d: DB, b) -> dict:
    from ..diagnostic import scope

    chapters = d.all("SELECT * FROM chapters WHERE book_id = ? ORDER BY ord", [b["id"]])
    n_nodes = d.val("SELECT COUNT(*) FROM nodes WHERE book_id = ? AND status = 'active'", [b["id"]], 0)
    n_edges = d.val("SELECT COUNT(*) FROM edges WHERE book_id = ? AND status = 'active'", [b["id"]], 0)
    if _job_running(d, b["id"], "graph"):
        gstatus = "building"
    elif n_nodes and _whole_map(d, b["id"]):
        gstatus = "ready"
    elif d.val("SELECT COUNT(*) FROM jobs WHERE book_id = ? AND kind = 'graph' AND status = 'error'", [b["id"]], 0):
        gstatus = "error"
    else:
        gstatus = "none"
    sc = scope.book_scope(d, b["id"])
    from ..learner import ahead as _ahead

    st = _ahead.standing(d, b["id"])
    eligible = [c["id"] for c in chapters if c["id"] not in sc.excluded]
    n_total = n_diag = 0
    if eligible:
        marks = ",".join("?" for _ in eligible)
        n_total = d.val(f"SELECT COUNT(*) FROM nodes WHERE status = 'active' AND chapter_id IN ({marks})", eligible, 0)
        n_diag = d.val(
            f"""SELECT COUNT(*) FROM items i JOIN nodes n ON n.id = i.node_id
                WHERE i.role = 'diagnostic' AND i.status = 'verified' AND n.status = 'active' AND n.chapter_id IN ({marks})""",
            eligible,
            0,
        )
    n_cov = sum(k for c, k in sc.covered_nodes.items() if c not in sc.excluded)
    last_bank = d.val("SELECT status FROM jobs WHERE book_id = ? AND kind = 'diagnostic_bank' ORDER BY id DESC LIMIT 1", [b["id"]])
    if sc.bank_job or sc.writing:
        dstatus = "building"  # placement questions are being written (the quiz job, or a chapter job)
    elif last_bank == "error":
        dstatus = "error"
    else:
        dstatus = "ready" if n_diag else "none"
    n_studied = d.val(f"SELECT COUNT(DISTINCT node_id) FROM learner_events WHERE book_id = ? AND source NOT IN {scope.NOT_STUDY_SQL}", [b["id"]], 0)
    from ..learner import ahead

    return {
        "id": b["id"],
        "title": b["title"],
        "author": b["author"],
        "format": b["format"],
        "source_url": b["source_url"],  # a web book's address
        # study: concept map, stops and generated practice; read: the Reader, chats, notes and cards only.
        "mode": b["mode"],
        # Where reading picks up: the unit opened last while it is unread, else the next in the
        # order of reading from the chapter read last (learner/ahead.py::next_place).
        "resume": ahead.resume(d, b["id"], st),
        # When it was last read (a section opened or finished, a note, a chat on its text); None:
        # never opened. The Library lists the book read last first (learner/ahead.py).
        "last_read_at": ahead.last_read_at(d, b["id"]),
        "n_pages": b["n_pages"],
        "created_at": b["created_at"],
        "chapters": [chapter_summary(d, c, sc, st) for c in chapters],
        "graph": {"status": gstatus, "n_nodes": n_nodes, "n_edges": n_edges},
        "diagnostic_bank": {
            "status": dstatus,
            "n_items": n_diag,
            "n_nodes_covered": n_cov,
            "n_nodes_total": n_total,
            "taken": sc.taken,
            "topup_chapter_ids": sc.topup,
            "check_chapter_ids": sc.check,
        },
        "n_concepts_studied": n_studied,
    }


# ---------------------------------------------------------------- graph


def node_view(d: DB, n, state=None) -> dict:
    from ..learner import model as lm

    ch = d.one("SELECT number FROM chapters WHERE id = ?", [n["chapter_id"]])
    n_items = d.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND status = 'verified'", [n["id"]], 0)
    st = state or lm.get_state(d, n["id"])
    return {
        "learner": lm.view(st) if (st.exists or n["p_mastery"] is not None) else None,
        "studied_at": n["studied_at"],
        "id": n["id"],
        "chapter_id": n["chapter_id"],
        "chapter_number": ch["number"] if ch else None,
        "name": n["name"],
        "kind": n["kind"],
        "description": n["description"],
        "p_mastery": n["p_mastery"],
        "state": state_of(n["p_mastery"]),
        "n_items": n_items,
    }


def edge_view(e) -> dict:
    return {"id": e["id"], "src": e["src"], "dst": e["dst"], "type": e["type"], "confidence": e["confidence"], "origin": e["origin"], "rationale": e["rationale"]}


def material_brief(d: DB, kind: str, node_id: int) -> dict:
    """Whether the concept's apprentice episode (or mission) can be opened, and whether opening it
    is instant (`ready`) or waits for it to be written."""
    from ..learner import stock

    st = stock.material_state(d, kind, node_id)
    return {"available": st["available"], "ready": st["ready_id"] is not None, "writing": st["job_id"] is not None, "reason": st["reason"]}


def _more_job(d: DB, node_id: int) -> int | None:
    from .learn import more_job

    return more_job(d, node_id=node_id)


def node_detail(d: DB, node_id: int) -> dict:
    from ..learner import model as lm

    n = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "node")
    return {
        "node": node_view(d, n),
        "can_mark_unknown": node_id in lm.can_mark_unknown(d, node_id=node_id),
        # Marked as not known and not taught since: the mark can still be taken back.
        "marked_unknown": node_id in lm.marked_unknown(d, n["book_id"]),
        "citations": node_citations(d, node_id),
        # The section of the book that introduces it (GET /api/reader/units/{id}), when the chapter can be read.
        "unit_id": d.val("SELECT unit_id FROM reader_anchors WHERE node_id = ?", [node_id]),
        "edges_in": [edge_view(e) for e in d.all("SELECT * FROM edges WHERE dst = ? AND status = 'active'", [node_id])],
        "edges_out": [edge_view(e) for e in d.all("SELECT * FROM edges WHERE src = ? AND status = 'active'", [node_id])],
        # Practice problems on it (Practice, scoped to the concept), and what can be opened from it.
        "n_practice": d.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified' AND sealed = 0", [node_id], 0),
        # More practice being written for it now (POST /api/concepts/{id}/more).
        "more_job_id": _more_job(d, node_id),
        "apprentice": material_brief(d, "apprentice", node_id),
        "mission": material_brief(d, "mission", node_id),
    }


# ---------------------------------------------------------------- sealed tests


def sealed_test_view(d: DB, t) -> dict:
    from ..util import now, parse_iso

    from ..experiment import test_arm

    book = d.one("SELECT title FROM books WHERE id = ?", [t["book_id"]])
    ch = d.one("SELECT title FROM chapters WHERE id = ?", [t["chapter_id"]]) if t["chapter_id"] else None
    experiment_id, arm = test_arm(d, t)
    if t["taken_at"]:
        status = "taken"
    elif t["available_at"] and parse_iso(t["available_at"]) <= now():
        status = "available"
    else:
        status = "locked"
    return {
        "id": t["id"],
        "kind": t["kind"],
        "book_id": t["book_id"],
        "book_title": book["title"] if book else "",
        "chapter_id": t["chapter_id"],
        "chapter_title": ch["title"] if ch else None,
        # The self-experiment it belongs to (running, or withdrawn after it was taken), and its
        # chapter's arm there: margin | baseline. Both null for an ordinary test.
        "experiment_id": experiment_id,
        "condition": arm,
        "label": t["label"],
        "n_items": len(jload(t["item_ids"], [])),
        "available_at": t["available_at"],
        "status": status,
        "score": t["score"],
        "n_correct": t["n_correct"],
        "taken_at": t["taken_at"],
    }
