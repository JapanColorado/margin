"""Stage 3: the Flawed Apprentice, transfer missions, the learner's profile (with the import of
Claude's memory export), and the report of the in-app A/B (apprentice vs self-explanation)."""

from __future__ import annotations

import logging
import os
import random
import tempfile
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from pydantic import BaseModel

from .. import grader, profile
from ..config import get_settings
from ..jobs import create_job
from ..learner import model as lm
from ..llm import get_llm
from ..pipeline import prompts
from ..pipeline.material import steps_text
from ..pipeline.verify import solver_view
from ..util import jdump, jload, now_iso, wilson
from .common import answer_spec, db, grade, need
from .study import add_study_time

router = APIRouter(prefix="/api")
log = logging.getLogger("crucible.stage3")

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
    session_id: int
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
    need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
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
        d.run("UPDATE ab_assignments SET exposed_at = COALESCE(exposed_at, ?) WHERE experiment = 'apprentice' AND node_id = ?", [now_iso(), ep["node_id"]])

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
        "apprentice_turns", episode_id=episode_id, session_id=body.session_id, turn=len(turns) + 1, flagged=jdump(flagged), no_bug=int(body.no_bug),
        argument=body.argument[:6000], confidence=conf, verdict=verdict, grade=jdump(gr), reply_md=reply, ts=now_iso(),
    )
    add_study_time(d, ep["node_id"], max(0.0, min(body.seconds, 3600)))
    turns = _turns(d, episode_id)
    st = _state(ep, turns)
    learner = None
    if st["done"]:
        err = None if st["score"] >= 1 else ("false_alarm" if ep["clean"] else ("missed_bug" if verdict == "missed" else "unconvincing"))
        aid = d.insert(
            "attempts", session_id=body.session_id, item_id=item["id"], phase="apprentice", response=body.argument[:6000], correct=int(st["score"] >= grader.PASS_SCORE),
            score=st["score"], confidence=conf, context="apprentice", ts=now_iso(),
        )
        learner = lm.record(d, ep["node_id"], source="apprentice", correct=float(st["score"]), item=item, attempt_id=aid, session_id=body.session_id, confidence=conf, error_type=err, kind="free")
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
    session_id: int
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
    need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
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
        "attempts", session_id=body.session_id, item_id=item_id, phase="mission", response=body.text, value=g["value"], choice_index=authored, exact=row["exact"],
        correct=int(both), confidence=conf, latency_ms=body.latency_ms, context="mission", grade=jdump({"numeric_correct": bool(g["correct"]), "tool_correct": tool_ok}), ts=now_iso(),
    )
    if m["used_at"] is None:
        d.update("missions", mission_id, used_at=now_iso())
    err = None if both else ("wrong_tool" if not tool_ok else "wrong")
    learner = lm.record(
        d, m["node_id"], source="mission", correct=bool(both), item=row, attempt_id=aid, session_id=body.session_id, confidence=conf,
        latency_ms=body.latency_ms, transfer=True, error_type=err,
    )
    add_study_time(d, m["node_id"], body.latency_ms / 1000 + 10)
    return {**_case_result(row, d.one("SELECT * FROM attempts WHERE id = ?", [aid]), order), "learner": learner, "mission": _mission_view(d, d.one("SELECT * FROM missions WHERE id = ?", [mission_id]))}


class BoundaryBody(BaseModel):
    session_id: int
    text: str


@router.post("/missions/{mission_id}/boundary")
async def answer_boundary(mission_id: int, body: BoundaryBody) -> dict:
    """"When would this NOT apply?", graded against a rubric by a separate model."""
    d = db()
    m = _mission(d, mission_id)
    mp = jload(m["payload"], {})
    need(d.one("SELECT id FROM sessions WHERE id = ?", [body.session_id]), "session")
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
        "attempts", session_id=body.session_id, item_id=mp["case_item_ids"][0], phase="mission_boundary", response=body.text[:6000],
        correct=None if graded is None else int(graded["passed"]), score=None if graded is None else graded["score"], grade=jdump(graded) if graded else None,
        pending=pending, context="mission", ts=now_iso(),
    )
    return _boundary_result(mp, d.one("SELECT * FROM attempts WHERE id = ?", [aid]))


# ================================================================ profile


def _profile_view(d) -> dict:
    priors = d.all(
        """SELECT p.node_id, p.prior, p.evidence, n.name, n.book_id FROM node_priors p JOIN nodes n ON n.id = p.node_id
           WHERE n.status = 'active' ORDER BY n.book_id, n.chapter_id, n.ord"""
    )
    return {
        **profile.get_manual(d),
        "claims": [dict(r) for r in d.all("SELECT id, kind, text, evidence, source FROM profile_claims ORDER BY kind, id")],
        "priors": [{"node_id": r["node_id"], "node_name": r["name"], "book_id": r["book_id"], "prior": r["prior"], "evidence": r["evidence"]} for r in priors],
        "imports": [profile.import_view(d, r) for r in d.all("SELECT * FROM profile_imports WHERE status != 'deleted' ORDER BY id DESC")],
    }


@router.get("/profile")
def get_profile() -> dict:
    return _profile_view(db())


class ProfileBody(BaseModel):
    interests: list[str] = []
    background_md: str = ""
    projects: list[str] = []


@router.put("/profile")
def put_profile(body: ProfileBody) -> dict:
    d = db()
    profile.set_manual(d, body.interests, body.background_md, body.projects)
    return _profile_view(d)


@router.post("/profile/import")
async def import_export(file: UploadFile = File(...)) -> dict:
    """Upload Claude's memory export (.zip of Markdown files), or one .md / .txt file read as a
    single memory file. Every file is parsed and redacted on this machine, the upload is
    deleted, and the redacted files are returned with the default selection ticked. Nothing has
    been sent anywhere at this point."""
    from .learn import user_settings

    d = db()
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in (".zip", ".md", ".txt"):
        raise HTTPException(400, "Upload Claude's memory export (a .zip file), or a single .md or .txt file.")
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        while chunk := await file.read(1 << 20):
            tmp.write(chunk)
        tmp_path = Path(tmp.name)
    try:
        import_id = profile.prepare_import(d, tmp_path, file.filename or "memory.zip", user_settings(d).get("redact_names") or [])
    except Exception as e:
        msg = "No memory files (.md) were found in that file." if "no memory files" in str(e) else f"Could not read that file: {e}"
        raise HTTPException(400, msg) from None
    finally:
        os.unlink(tmp_path)  # the raw upload never outlives this request
    return profile.import_view(d, d.one("SELECT * FROM profile_imports WHERE id = ?", [import_id]))


@router.get("/profile/imports/{import_id}")
def get_import(import_id: int) -> dict:
    """An import; while it awaits a decision, every redacted file in full with its tick. What
    the ticked files say is exactly and completely what would be sent."""
    d = db()
    row = need(d.one("SELECT * FROM profile_imports WHERE id = ? AND status != 'deleted'", [import_id]), "import")
    return profile.import_view(d, row)


class SelectionBody(BaseModel):
    paths: list[str]


@router.put("/profile/imports/{import_id}/selection")
def put_selection(import_id: int, body: SelectionBody) -> dict:
    """Change which files would be sent. 422 for a path that is not in the import, or a
    selection over the limit (stats.max_chars)."""
    d = db()
    row = need(d.one("SELECT * FROM profile_imports WHERE id = ? AND status != 'deleted'", [import_id]), "import")
    if row["status"] != "redacted":
        raise HTTPException(409, "This import has already been processed or deleted.")
    try:
        profile.set_selection(d, import_id, body.paths)
    except KeyError as e:
        raise HTTPException(422, str(e.args[0])) from None
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    return profile.import_view(d, d.one("SELECT * FROM profile_imports WHERE id = ?", [import_id]))


@router.post("/profile/imports/{import_id}/extract")
async def extract_import(import_id: int, request: Request) -> dict:
    """The learner has read the ticked files and approves: send them, and only them, to the model."""
    d = db()
    row = need(d.one("SELECT * FROM profile_imports WHERE id = ?", [import_id]), "import")
    if row["status"] != "redacted":
        raise HTTPException(409, "This import has already been processed or deleted.")
    stats = jload(row["stats"], {})
    if not stats.get("selected_files"):
        raise HTTPException(422, "Tick at least one file to send.")
    if stats.get("chars_selected", 0) > profile.MAX_SEND_CHARS:
        raise HTTPException(422, f"The ticked files are {stats['chars_selected']:,} characters; at most {profile.MAX_SEND_CHARS:,} can be sent. Untick some files.")
    job_id = create_job(d, "profile", 0, import_id=import_id)
    request.app.state.runner.start(job_id)
    return {"job_id": job_id}


@router.delete("/profile/imports/{import_id}")
def delete_import(import_id: int) -> dict:
    d = db()
    need(d.one("SELECT id FROM profile_imports WHERE id = ?", [import_id]), "import")
    profile.delete_import(d, import_id)
    return {"ok": True}


@router.delete("/profile/claims/{claim_id}")
def delete_claim(claim_id: int) -> dict:
    """Remove something Crucible derived about you, and any prior that rested on it."""
    d = db()
    need(d.one("SELECT id FROM profile_claims WHERE id = ?", [claim_id]), "claim")
    d.run("DELETE FROM node_priors WHERE claim_id = ?", [claim_id])
    d.run("DELETE FROM profile_claims WHERE id = ?", [claim_id])
    return _profile_view(d)


# ================================================================ the in-app A/B


def _boot_diff(a: list[list[int]], b: list[list[int]], n: int = 4000) -> tuple[float | None, float | None]:
    """Bootstrap interval for the difference in accuracy, resampling nodes (items within a
    node are not independent)."""
    if not a or not b:
        return None, None
    rnd = random.Random(20261123)
    rate = lambda groups: (sum(sum(g) for g in groups) / max(1, sum(len(g) for g in groups)))  # noqa: E731
    diffs = sorted(rate([rnd.choice(a) for _ in a]) - rate([rnd.choice(b) for _ in b]) for _ in range(n))
    return diffs[int(0.025 * n)], diffs[int(0.975 * n)]


@router.get("/ab/apprentice")
def ab_report(book_id: int | None = None) -> dict:
    """Sessions with the Flawed Apprentice against the time-matched self-explanation, judged on
    sealed far-transfer items (and, as a secondary reading, on transfer missions)."""
    d = db()
    where, args = ("AND n.book_id = ?", [book_id]) if book_id else ("", [])
    rows = d.all(f"SELECT a.node_id, a.arm, a.exposed_at FROM ab_assignments a JOIN nodes n ON n.id = a.node_id WHERE a.experiment = 'apprentice' {where}", args)
    arms: dict[str, dict] = {}
    groups: dict[str, dict[str, list[list[int]]]] = {"sealed": {}, "mission": {}}
    for arm in ("apprentice", "self_explain"):
        nodes = [r for r in rows if r["arm"] == arm]
        exposed = [r for r in nodes if r["exposed_at"]]
        out = {"n_assigned": len(nodes), "n_exposed": len(exposed)}
        for label, sql in (
            ("sealed", "SELECT e.correct FROM learner_events e WHERE e.node_id = ? AND e.source = 'sealed' AND e.far_sealed = 1 AND e.ts > ?"),
            ("mission", "SELECT e.correct FROM learner_events e WHERE e.node_id = ? AND e.source = 'mission' AND e.ts > ?"),
        ):
            per_node = [[int(x["correct"] >= lm.PASS_SCORE) for x in d.all(sql, [r["node_id"], r["exposed_at"]])] for r in exposed]
            per_node = [g for g in per_node if g]
            groups[label][arm] = per_node
            n, k = sum(len(g) for g in per_node), sum(sum(g) for g in per_node)
            lo, hi = wilson(k, n)
            out[label] = {"n_items": n, "n_nodes": len(per_node), "correct": k, "rate": k / n if n else None, "ci_low": lo, "ci_high": hi}
        if arm == "apprentice":
            secs = d.val(f"SELECT AVG(t) FROM (SELECT SUM(a.latency_ms) / 1000.0 AS t FROM attempts a WHERE a.phase = 'apprentice' GROUP BY a.item_id)")
        else:
            secs = d.val("SELECT AVG(explain_seconds) FROM attempts WHERE phase = 'self_explain' AND explain_seconds > 0")
        out["mean_seconds"] = secs
        arms[arm] = out
    diff = {}
    for label in ("sealed", "mission"):
        a, b = arms["apprentice"][label]["rate"], arms["self_explain"][label]["rate"]
        lo, hi = _boot_diff(groups[label]["apprentice"], groups[label]["self_explain"])
        diff[label] = {"difference": None if a is None or b is None else a - b, "ci_low": lo, "ci_high": hi}
    n_min = min(arms["apprentice"]["sealed"]["n_nodes"], arms["self_explain"]["sealed"]["n_nodes"])
    note = (
        "Each concept is assigned once, at random, to one arm. The comparison is on sealed far-transfer items taken after the arm's activity; "
        "the interval resamples concepts. "
        + ("No sealed far-transfer result exists yet for at least one arm." if n_min == 0 else f"With {n_min} concept(s) in the smaller arm, only a large difference would show." if n_min < 15 else "")
    )
    return {"arms": arms, "difference": diff, "note": note}
