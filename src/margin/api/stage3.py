"""The Flawed Apprentice and transfer missions, opened from a concept. The first open writes the
material (a job of kind "apprentice" or "mission"); later opens are instant."""

from __future__ import annotations

import logging
import random

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from .. import grader
from ..config import get_settings
from ..jobs import create_job
from ..learner import model as lm
from ..learner import stock
from ..llm import get_llm
from ..pipeline import prompts
from ..pipeline.material import steps_text
from ..pipeline.verify import solver_view
from ..util import jdump, jload, now_iso
from .common import answer_spec, db, grade, need
from .study import add_study_time, ambient_session

router = APIRouter(prefix="/api")
log = logging.getLogger("margin.stage3")

# ================================================================ opening one from a concept


class OpenBody(BaseModel):
    fresh: bool = False  # a new one, rather than the last one (finished or not)


def _open(kind: str, node_id: int, body: OpenBody, request: Request) -> dict:
    """Runs on the event loop (the endpoints are async): the job runner starts tasks there."""
    d = db()
    node = need(d.one("SELECT * FROM nodes WHERE id = ? AND status = 'active'", [node_id]), "concept")
    st = stock.material_state(d, kind, node_id, fresh=body.fresh)
    if st["ready_id"] is not None:
        return {"id": st["ready_id"], "job_id": None}
    if st["job_id"] is not None:
        request.app.state.runner.start(st["job_id"])  # no-op when it is already running
        return {"id": None, "job_id": st["job_id"]}
    if not st["available"]:
        raise HTTPException(409, st["reason"])
    job_id = create_job(d, kind, node["book_id"], node_id=node_id)
    request.app.state.runner.start(job_id)
    return {"id": None, "job_id": job_id}


@router.post("/concepts/{node_id}/apprentice")
async def open_apprentice(node_id: int, body: OpenBody, request: Request) -> dict:
    """The concept's apprentice episode: {"id": episode id, "job_id": null} when there is one, else
    {"id": null, "job_id"} for the job writing it (open again once the job is done)."""
    return _open("apprentice", node_id, body, request)


@router.post("/concepts/{node_id}/mission")
async def open_mission(node_id: int, body: OpenBody, request: Request) -> dict:
    """The concept's transfer mission, as /apprentice does for episodes."""
    return _open("mission", node_id, body, request)


# ================================================================ Flawed Apprentice

TERMINAL = {"convinced_all", "agreed_clean", "missed"}

CANNED = {
    "concede": "Oh. I see it now: that step does not hold, for the reason you gave. Let me redo it that way.",
    "push_back": "I'm not convinced. {defence} What exactly is wrong with that?",
    "defend": "I don't think that step is the problem. I've checked it again and it holds.",
    "agree": "Good, then we agree. I wasn't sure about that middle step myself, but it does hold.",
    "missed": "Great, so we agree it's right!",
}


def _episode(d, episode_id: int):
    ep = need(d.one("SELECT * FROM apprentice_episodes WHERE id = ?", [episode_id]), "episode")
    if ep["status"] != "verified":
        raise HTTPException(404, "episode not found")
    return ep


def _turns(d, episode_id: int) -> list:
    return d.all("SELECT * FROM apprentice_turns WHERE episode_id = ? ORDER BY turn", [episode_id])


def _state(ep, turns) -> dict:
    p = jload(ep["payload"], {})
    convinced: set[int] = set()
    for t in turns:
        convinced |= set(jload(t["grade"], {}).get("convinced", []))
    max_turns = get_settings().apprentice_max_turns
    last = turns[-1]["verdict"] if turns else None
    done = last in TERMINAL or len(turns) >= max_turns
    n_bugs = len(p.get("bugs") or [])
    false_alarms = sum(1 for t in turns if t["verdict"] == "false_alarm")
    if ep["clean"]:
        score = (1.0 if last == "agreed_clean" else 0.0) * (0.5 if false_alarms else 1.0)
    else:
        score = len(convinced) / n_bugs if n_bugs else 0.0
    return {"convinced": convinced, "done": done, "turns_left": 0 if done else max_turns - len(turns), "score": score, "max_turns": max_turns}


def _reveal(ep, item) -> dict:
    p = jload(ep["payload"], {})
    return {
        "clean": bool(ep["clean"]),
        "bugs": [{k: b.get(k) for k in ("step", "misconception_md", "why_wrong_md", "counterexample_md")} for b in p.get("bugs") or []],
        "correct_solution_md": p.get("correct_solution_md") or "",
        "exact": item["exact"],
        "claimed": p.get("claimed"),
    }


def _turn_view(t) -> dict:
    return {"turn": t["turn"], "flagged_steps": jload(t["flagged"], []), "no_bug": bool(t["no_bug"]), "argument": t["argument"] or "", "verdict": t["verdict"], "reply_md": t["reply_md"] or ""}


@router.get("/apprentice/{episode_id}")
def get_episode(episode_id: int) -> dict:
    d = db()
    ep = _episode(d, episode_id)
    item = d.one("SELECT * FROM items WHERE id = ?", [ep["item_id"]])
    ip, p = jload(item["payload"], {}), jload(ep["payload"], {})
    turns = _turns(d, episode_id)
    st = _state(ep, turns)
    return {
        "id": ep["id"],
        "node_id": ep["node_id"],
        "title": ip.get("title"),
        "setup_md": ip.get("setup_md") or "",
        "question_md": ip.get("question_md") or "",
        "answer": answer_spec(ip.get("answer")),
        "persona": p.get("persona") or "",
        "steps": [{"n": i, "text_md": s} for i, s in enumerate(p.get("steps") or [], 1)],
        "claimed": p.get("claimed"),
        "max_turns": st["max_turns"],
        "turns_left": st["turns_left"],
        "turns": [_turn_view(t) for t in turns],
        "convinced_steps": sorted(b["step"] for b in p.get("bugs") or [] if b["id"] in st["convinced"]),
        "done": st["done"],
        "score": st["score"] if st["done"] else None,
        "reveal": _reveal(ep, item) if st["done"] else None,
    }


class TurnBody(BaseModel):
    session_id: int | None = None  # left out: the day's ambient session
    flagged_steps: list[int] = []
    no_bug: bool = False
    argument: str = ""
    confidence: int = 2
    seconds: float = 0


async def _reply(mode: str, ep, item, body: TurnBody, detail: str, defence: str = "") -> str:
    p, ip = jload(ep["payload"], {}), jload(item["payload"], {})
    prompt = (
        f"Voice: {p.get('persona') or 'plain and earnest'}\n\n## The problem\n{solver_view({**ip, 'kind': 'numeric'})}\n\n"
        f"## Your solution\n{steps_text(p.get('steps') or [])}\n\n"
        f"## What the learner said\nSteps they flagged as wrong: {body.flagged_steps or 'none'}"
        + ("\nThey say your solution is correct." if body.no_bug else "")
        + f"\n<argument>\n{body.argument.strip() or '(no argument given)'}\n</argument>\n\n## How to respond: {mode}\n{detail}\n"
    )
    try:
        text = await get_llm().text("apprentice", prompts.APPRENTICE_SYSTEM, prompt)
        if text.strip():
            return text.strip()
    except Exception as e:  # the exchange must go on without the model
        log.warning("apprentice reply unavailable: %s", e)
    return CANNED.get(mode, CANNED["defend"]).format(defence=defence)


@router.post("/apprentice/{episode_id}/turn")
async def apprentice_turn(episode_id: int, body: TurnBody) -> dict:
    d = db()
    ep = _episode(d, episode_id)
    if body.session_id is not None:
        need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    session_id = body.session_id if body.session_id is not None else ambient_session(d, ep["book_id"])
    item = d.one("SELECT * FROM items WHERE id = ?", [ep["item_id"]])
    p, ip = jload(ep["payload"], {}), jload(item["payload"], {})
    turns = _turns(d, episode_id)
    st = _state(ep, turns)
    if st["done"]:
        raise HTTPException(409, "This exchange is over.")
    steps = p.get("steps") or []
    bugs = p.get("bugs") or []
    flagged = sorted({s for s in body.flagged_steps if 1 <= s <= len(steps)})
    if not body.no_bug and not flagged:
        raise HTTPException(422, "Point at the step you think is wrong, or say the solution is correct.")
    if not body.no_bug and len(body.argument.split()) < 4:
        raise HTTPException(422, "Say why that step is wrong: the apprentice only changes its mind for a reason.")
    if not turns:
        d.update("apprentice_episodes", episode_id, used_at=now_iso())

    gr: dict = {"convinced": []}
    if body.no_bug:
        if ep["clean"]:
            verdict = "agreed_clean"
            reply = await _reply("agree", ep, item, body, "Your solution is in fact correct. The exchange is over.")
        else:
            verdict, reply = "missed", CANNED["missed"]
    elif ep["clean"]:
        verdict = "false_alarm"
        reply = await _reply("defend", ep, item, body, f"Step(s) {flagged} are correct, as is the whole solution. Explain why the step they attacked holds.")
    else:
        try:
            judged = await get_llm().structured(
                "examiner", prompts.ARGUMENT_SYSTEM,
                prompts.ARGUMENT_TASK.format(
                    problem=solver_view({**ip, "kind": "numeric"}), steps=steps_text(steps),
                    bugs="\n".join(f"- id {b['id']}, step {b['step']}: {b['misconception_md']} Why it is wrong: {b['why_wrong_md']}" for b in bugs),
                    flagged=flagged, argument=body.argument.strip(),
                ),
                prompts.ARGUMENT_SCHEMA,
            )
        except Exception as e:
            log.warning("argument referee unavailable: %s", e)
            raise HTTPException(503, "The referee is unavailable right now; your turn was not used.") from None
        by_id = {int(x["id"]): x for x in judged.get("bugs", []) if isinstance(x.get("id"), int)}
        open_bugs = [b for b in bugs if b["id"] not in st["convinced"]]
        newly = [b for b in open_bugs if by_id.get(b["id"], {}).get("found") and by_id.get(b["id"], {}).get("sound")]
        found = [b for b in open_bugs if by_id.get(b["id"], {}).get("found")]
        gr = {"convinced": [b["id"] for b in newly], "judged": judged}
        if newly:
            everything = st["convinced"] | {b["id"] for b in newly} == {b["id"] for b in bugs}
            verdict = "convinced_all" if everything else "convinced"
            b0 = newly[0]
            reply = await _reply(
                "concede", ep, item, body,
                f"They are right about step {b0['step']}. Why it is wrong: {b0['why_wrong_md']} "
                + ("The exchange is over: concede fully." if everything else "Concede this step only; you still stand by the rest."),
            )
        elif found:
            verdict = "not_convinced"
            reply = await _reply("push_back", ep, item, body, f"They pointed at step {found[0]['step']} but gave no reason that holds. Your belief: {found[0]['defence_md']}", defence=found[0]["defence_md"])
        else:
            verdict = "wrong_step"
            reply = await _reply("defend", ep, item, body, f"Step(s) {flagged} are not where your solution could be faulted. Defend them briefly.")

    conf = body.confidence if body.confidence in (1, 2, 3) else 2
    d.insert(
        "apprentice_turns", episode_id=episode_id, session_id=session_id, turn=len(turns) + 1, flagged=jdump(flagged), no_bug=int(body.no_bug),
        argument=body.argument[:6000], confidence=conf, verdict=verdict, grade=jdump(gr), reply_md=reply, ts=now_iso(),
    )
    add_study_time(d, ep["node_id"], max(0.0, min(body.seconds, 3600)))
    turns = _turns(d, episode_id)
    st = _state(ep, turns)
    learner = None
    if st["done"]:
        err = None if st["score"] >= 1 else ("false_alarm" if ep["clean"] else ("missed_bug" if verdict == "missed" else "unconvincing"))
        aid = d.insert(
            "attempts", session_id=session_id, item_id=item["id"], phase="apprentice", response=body.argument[:6000], correct=int(st["score"] >= grader.PASS_SCORE),
            score=st["score"], confidence=conf, context="apprentice", ts=now_iso(),
        )
        learner = lm.record(d, ep["node_id"], source="apprentice", correct=float(st["score"]), item=item, attempt_id=aid, session_id=session_id, confidence=conf, error_type=err, kind="free")
    return {
        "turn": _turn_view(turns[-1]),
        "verdict": verdict,
        "reply_md": reply,
        "convinced_steps": sorted(b["step"] for b in bugs if b["id"] in st["convinced"]),
        "turns_left": st["turns_left"],
        "done": st["done"],
        "score": st["score"] if st["done"] else None,
        "reveal": _reveal(ep, item) if st["done"] else None,
        "learner": learner,
    }


# ================================================================ transfer missions


def _mission(d, mission_id: int):
    m = need(d.one("SELECT * FROM missions WHERE id = ?", [mission_id]), "mission")
    if m["status"] != "verified":
        raise HTTPException(404, "mission not found")
    return m


def _tool_order(mission_id: int, n: int) -> list[int]:
    """Display position -> authored index. "None of these" (the last authored tool) stays last."""
    order = list(range(n - 1))
    random.Random(f"mission-{mission_id}").shuffle(order)
    return order + [n - 1]


def _case_attempt(d, item_id: int):
    return d.one("SELECT * FROM attempts WHERE item_id = ? AND phase = 'mission' ORDER BY id LIMIT 1", [item_id])


def _mission_view(d, m) -> dict:
    mp = jload(m["payload"], {})
    order = _tool_order(m["id"], len(mp["tools"]))
    cases = []
    for item_id in mp["case_item_ids"]:
        row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
        ip = jload(row["payload"], {})
        att = _case_attempt(d, item_id)
        cases.append(
            {
                "item_id": item_id, "text_md": ip.get("setup_md") or "", "question_md": ip.get("question_md") or "", "answer": answer_spec(ip.get("answer")),
                "result": _case_result(row, att, order) if att is not None else None,
            }
        )
    b_att = d.one("SELECT * FROM attempts WHERE item_id = ? AND phase = 'mission_boundary' ORDER BY id DESC LIMIT 1", [mp["case_item_ids"][0]])
    done = all(c["result"] is not None for c in cases)
    return {
        "id": m["id"],
        "theme": m["theme"],
        "tools": [mp["tools"][i] for i in order],
        "cases": cases,
        "boundary": {"question_md": mp["boundary"].get("question_md") or "", "result": _boundary_result(mp, b_att) if b_att is not None else None},
        # Which kind of pair it was would give the game away, so it is only told at the end.
        "pair_type": m["pair_type"] if done else None,
        "node_id": m["node_id"] if done else None,
        "done": done and b_att is not None,
    }


def _case_result(row, att, order: list[int]) -> dict:
    ip = jload(row["payload"], {})
    correct_tool = ip.get("correct_tool")
    numeric_ok = att["value"] is not None and row["exact"] is not None and bool(att["correct"]) or bool(jload(att["grade"], {}).get("numeric_correct"))
    return {
        "tool_correct": att["choice_index"] == correct_tool,
        "correct_tool_index": order.index(correct_tool) if correct_tool in order else None,
        "chosen_tool_index": order.index(att["choice_index"]) if att["choice_index"] in order else None,
        "correct": bool(jload(att["grade"], {}).get("numeric_correct")) if att["grade"] else numeric_ok,
        "value": att["value"],
        "exact": row["exact"],
        "solution_md": ip.get("solution_md") or "",
    }


def _boundary_result(mp: dict, att) -> dict:
    g = jload(att["grade"], None)
    return {
        "attempt_id": att["id"], "pending": bool(att["pending"]), "score": att["score"],
        "points": g["points"] if g else [{"point_md": x, "met": None, "note": ""} for x in mp["boundary"].get("points") or []],
        "wrong_claims": g["wrong_claims"] if g else [], "feedback_md": g["feedback_md"] if g else "",
        "model_answer_md": mp["boundary"].get("model_answer_md") or "",
    }


@router.get("/missions/{mission_id}")
def get_mission(mission_id: int) -> dict:
    d = db()
    return _mission_view(d, _mission(d, mission_id))


class CaseBody(BaseModel):
    session_id: int | None = None  # left out: the day's ambient session
    tool_index: int
    text: str
    confidence: int = 2
    latency_ms: int = 0


@router.post("/missions/{mission_id}/cases/{item_id}/answer")
def answer_case(mission_id: int, item_id: int, body: CaseBody) -> dict:
    """Say which tool applies, then apply it. Both parts are needed for credit."""
    d = db()
    m = _mission(d, mission_id)
    mp = jload(m["payload"], {})
    if item_id not in mp["case_item_ids"]:
        raise HTTPException(404, "that situation is not part of this mission")
    if body.session_id is not None:
        need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    session_id = body.session_id if body.session_id is not None else ambient_session(d, m["book_id"])
    if _case_attempt(d, item_id) is not None:
        raise HTTPException(409, "This situation has already been answered.")
    row = d.one("SELECT * FROM items WHERE id = ?", [item_id])
    order = _tool_order(mission_id, len(mp["tools"]))
    if not 0 <= body.tool_index < len(order):
        raise HTTPException(422, "Choose which idea applies.")
    authored = order[body.tool_index]
    g = grade(row, body.text, None)
    tool_ok = authored == jload(row["payload"], {}).get("correct_tool")
    both = tool_ok and g["correct"]
    conf = body.confidence if body.confidence in (1, 2, 3) else 2
    aid = d.insert(
        "attempts", session_id=session_id, item_id=item_id, phase="mission", response=body.text, value=g["value"], choice_index=authored, exact=row["exact"],
        correct=int(both), confidence=conf, latency_ms=body.latency_ms, context="mission", grade=jdump({"numeric_correct": bool(g["correct"]), "tool_correct": tool_ok}), ts=now_iso(),
    )
    if m["used_at"] is None:
        d.update("missions", mission_id, used_at=now_iso())
    err = None if both else ("wrong_tool" if not tool_ok else "wrong")
    learner = lm.record(
        d, m["node_id"], source="mission", correct=bool(both), item=row, attempt_id=aid, session_id=session_id, confidence=conf,
        latency_ms=body.latency_ms, transfer=True, error_type=err,
    )
    add_study_time(d, m["node_id"], body.latency_ms / 1000 + 10)
    return {**_case_result(row, d.one("SELECT * FROM attempts WHERE id = ?", [aid]), order), "learner": learner, "mission": _mission_view(d, d.one("SELECT * FROM missions WHERE id = ?", [mission_id]))}


class BoundaryBody(BaseModel):
    session_id: int | None = None  # left out: the day's ambient session
    text: str


@router.post("/missions/{mission_id}/boundary")
async def answer_boundary(mission_id: int, body: BoundaryBody) -> dict:
    """"When would this NOT apply?", graded against a rubric by a separate model."""
    d = db()
    m = _mission(d, mission_id)
    mp = jload(m["payload"], {})
    if body.session_id is not None:
        need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
    session_id = body.session_id if body.session_id is not None else ambient_session(d, m["book_id"])
    if any(_case_attempt(d, i) is None for i in mp["case_item_ids"]):
        raise HTTPException(403, "Answer both situations first.")
    bd = mp["boundary"]
    graded, pending = None, 0
    try:
        graded = await grader.grade_free(get_llm(), question_md=bd.get("question_md") or "", points=bd.get("points") or [], answer=body.text)
    except Exception as e:
        log.warning("grader unavailable: %s", e)
        pending = 1
    aid = d.insert(
        "attempts", session_id=session_id, item_id=mp["case_item_ids"][0], phase="mission_boundary", response=body.text[:6000],
        correct=None if graded is None else int(graded["passed"]), score=None if graded is None else graded["score"], grade=jdump(graded) if graded else None,
        pending=pending, context="mission", ts=now_iso(),
    )
    return _boundary_result(mp, d.one("SELECT * FROM attempts WHERE id = ?", [aid]))
