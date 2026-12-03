"""The Flawed Apprentice and transfer missions, opened from a concept and written on first open.
Scripted model, real HTTP API."""

from __future__ import annotations

import asyncio
import json

from margin.jobs import create_job
from margin.learner import model as lm
from margin.pipeline.build import Builder, JobCtx, run_job


async def make_episode(db, s, node_id: int, clean: bool) -> int:
    s.apprentice_clean_share = 1.0 if clean else 0.0
    b = Builder(JobCtx(db, None))
    ch = db.val("SELECT chapter_id FROM nodes WHERE id = ?", [node_id])
    _c, _b, system, chunk_text = b.chapter_context(ch)
    assert await b.build_apprentice(node_id, system, chunk_text)
    return db.val("SELECT MAX(id) FROM apprentice_episodes WHERE node_id = ?", [node_id])


def session(client, ch2: int) -> int:
    from margin.db import get_db

    d = get_db()
    return d.insert("sessions", kind="daily", book_id=d.val("SELECT book_id FROM chapters WHERE id = ?", [ch2]), started_at="2026-01-01T00:00:00+00:00")


async def test_flawed_apprentice_only_yields_to_a_sound_argument(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    ep = await make_episode(db, s, node, clean=False)
    row = db.one("SELECT * FROM apprentice_episodes WHERE id = ?", [ep])
    checks = {c["name"]: c for c in json.loads(row["verification"])["checks"]}
    assert checks["claimed_answer"]["ok"] and checks["independent_review"]["ok"] and "step 2" in checks["independent_review"]["detail"]
    assert db.val("SELECT role FROM items WHERE id = ?", [row["item_id"]]) == "apprentice"

    view = client.get(f"/api/apprentice/{ep}").json()
    assert [st["n"] for st in view["steps"]] == [1, 2, 3] and view["claimed"] == 0.5 and view["turns_left"] == 3 and not view["done"]
    assert view["reveal"] is None and "bugs" not in view and "clean" not in json.dumps(view), "nothing about the planted error leaks"
    sid = session(client, ch2)
    turn = lambda **kw: client.post(f"/api/apprentice/{ep}/turn", json={"session_id": sid, **kw})  # noqa: E731

    assert turn(flagged_steps=[], argument="hm").status_code == 422
    assert turn(flagged_steps=[2], argument="wrong").status_code == 422, "an accusation needs a reason"
    t1 = turn(flagged_steps=[1], argument="I think the first step counts the coins wrongly somehow.").json()
    assert t1["verdict"] == "wrong_step" and t1["reply_md"] == "(apprentice: defend)" and t1["turns_left"] == 2 and t1["reveal"] is None
    t2 = turn(flagged_steps=[2], argument="Step two just feels off to me, it cannot be a half.").json()
    assert t2["verdict"] == "not_convinced" and t2["reply_md"] == "(apprentice: push_back)" and not t2["done"]
    t3 = turn(flagged_steps=[2], argument="The coins are independent, so you multiply a half by a half; list the four outcomes.", confidence=3, seconds=90).json()
    assert t3["verdict"] == "convinced_all" and t3["done"] and t3["score"] == 1.0 and t3["convinced_steps"] == [2]
    assert t3["reveal"]["bugs"][0]["step"] == 2 and t3["reveal"]["exact"] == 0.25 and t3["reveal"]["clean"] is False
    assert t3["learner"]["p_mastery"] > t3["learner"]["p_before"]
    assert turn(flagged_steps=[2], argument="again and again and again").status_code == 409
    assert db.val("SELECT used_at FROM apprentice_episodes WHERE id = ?", [ep]) is not None
    after = client.get(f"/api/apprentice/{ep}").json()
    assert len(after["turns"]) == 3 and after["convinced_steps"] == [2]

    # Missing the bug ends the exchange at once. Without a session id, the turn goes under the day's ambient session.
    ep2 = await make_episode(db, s, node, clean=False)
    miss = client.post(f"/api/apprentice/{ep2}/turn", json={"no_bug": True}).json()
    assert db.val("SELECT s.kind FROM apprentice_turns t JOIN sessions s ON s.id = t.session_id WHERE t.episode_id = ?", [ep2]) == "ambient"
    assert miss["verdict"] == "missed" and miss["done"] and miss["score"] == 0 and miss["reveal"]["bugs"]
    assert db.val("SELECT error_type FROM learner_events WHERE source = 'apprentice' ORDER BY id DESC LIMIT 1") == "missed_bug"


async def test_clean_solutions_punish_false_alarms(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    ep = await make_episode(db, env[0], node, clean=True)
    assert db.val("SELECT clean FROM apprentice_episodes WHERE id = ?", [ep]) == 1
    sid = session(client, ch2)
    t1 = client.post(f"/api/apprentice/{ep}/turn", json={"session_id": sid, "flagged_steps": [2], "argument": "You cannot multiply those two chances together here."}).json()
    assert t1["verdict"] == "false_alarm" and t1["reply_md"] == "(apprentice: defend)" and not t1["done"]
    t2 = client.post(f"/api/apprentice/{ep}/turn", json={"session_id": sid, "no_bug": True}).json()
    assert t2["verdict"] == "agreed_clean" and t2["done"] and t2["score"] == 0.5 and t2["reveal"]["clean"] is True and t2["reveal"]["bugs"] == []


async def test_a_rejected_episode_never_reaches_the_learner(graph_book, env, monkeypatch):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    # The author plants the error at step 3; the independent reviewer finds it at step 2... which is within one step.
    # Make the author's claim wrong instead: a "buggy" episode whose final answer equals the truth.
    orig = script.__call__

    def lying(role, system, prompt, schema, docs):
        out = orig(role, system, prompt, schema, docs)
        if role == "smith" and "Write one Flawed Apprentice episode" in prompt:
            out = {**out, "claimed_py": "from fractions import Fraction\ndef claimed(params):\n    return Fraction(1, 4)\n"}
        return out

    from margin import llm as llm_mod

    llm_mod.set_llm(llm_mod.FakeLLM(lying))
    s.apprentice_clean_share = 0.0
    b = Builder(JobCtx(db, None))
    _c, _b, system, chunk_text = b.chapter_context(ch2)
    assert not await b.build_apprentice(node, system, chunk_text)
    ep = db.one("SELECT * FROM apprentice_episodes ORDER BY id DESC LIMIT 1")
    assert ep["status"] == "rejected" and "does not change the answer" in ep["verification"]
    assert client.get(f"/api/apprentice/{ep['id']}").status_code == 404


async def test_transfer_mission_pair(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    assert client.put("/api/settings", json={"interests": "Android development\n- club chess\n\nbuilding a habit tracker app"}).json()["interests"].startswith("Android")
    b = Builder(JobCtx(db, None))
    _c, _b, system, chunk_text = b.chapter_context(ch2)
    assert await b.build_mission(node, system, chunk_text)
    task = next(p for r, p in __import__("margin.llm", fromlist=["get_llm"]).get_llm().calls if "Write one transfer mission" in p)
    assert "- Android development\n- club chess\n- building a habit tracker app" in task, "missions are written from the learner's interests"
    m = db.one("SELECT * FROM missions ORDER BY id DESC LIMIT 1")
    assert m["status"] == "verified" and m["pair_type"] == "same_surface"
    names = {c["name"] for c in json.loads(m["verification"])["checks"]}
    assert {"contrast", "disguise", "situation_1_answer", "situation_1_tool", "situation_2_tool", "boundary_rubric"} <= names

    v = client.get(f"/api/missions/{m['id']}").json()
    assert len(v["cases"]) == 2 and v["tools"][-1] == "None of these" and v["pair_type"] is None and v["node_id"] is None and not v["done"]
    assert "exact" not in json.dumps(v) and "TOOL" in v["cases"][0]["text_md"]
    sid = session(client, ch2)
    assert client.post(f"/api/missions/{m['id']}/boundary", json={"session_id": sid, "text": "whenever"}).status_code == 403

    own = db.val("SELECT name FROM nodes WHERE id = ?", [node])
    own_idx = v["tools"].index(own)
    other_idx = next(i for i, t in enumerate(v["tools"]) if t not in (own, "None of these"))
    c1, c2 = v["cases"]
    # Right number, wrong tool: no credit, and the error is recorded as a recognition failure.
    r1 = client.post(f"/api/missions/{m['id']}/cases/{c1['item_id']}/answer", json={"session_id": sid, "tool_index": other_idx, "text": "1/8", "confidence": 3}).json()
    assert r1["tool_correct"] is False and r1["correct"] is True and r1["correct_tool_index"] == own_idx and r1["solution_md"]
    assert db.val("SELECT error_type FROM learner_events WHERE source = 'mission' ORDER BY id DESC LIMIT 1") == "wrong_tool"
    assert client.post(f"/api/missions/{m['id']}/cases/{c1['item_id']}/answer", json={"session_id": sid, "tool_index": 0, "text": "1/8"}).status_code == 409
    # In the second situation the component does NOT apply.
    r2 = client.post(f"/api/missions/{m['id']}/cases/{c2['item_id']}/answer", json={"session_id": sid, "tool_index": own_idx, "text": "1/6"}).json()
    assert r2["tool_correct"] is False and r2["correct_tool_index"] != own_idx
    st = lm.get_state(db, node)
    assert st.transfer_n == 2 and st.transfer_k == 0
    bd = client.post(f"/api/missions/{m['id']}/boundary", json={"session_id": sid, "text": "Conditioning keeps only outcomes where the condition holds, the share of remaining outcomes in the event."}).json()
    assert bd["score"] == 1.0 and bd["model_answer_md"] and all(p["met"] for p in bd["points"])
    # A self-score on the boundary answer is recorded but is never evidence for the learner model.
    n_ev = db.val("SELECT COUNT(*) FROM learner_events")
    client.post(f"/api/attempts/{bd['attempt_id']}/spot-check", json={"agree": False, "score": 0.2})
    assert db.val("SELECT COUNT(*) FROM learner_events") == n_ev and db.val("SELECT score FROM attempts WHERE id = ?", [bd["attempt_id"]]) == 0.2
    done = client.get(f"/api/missions/{m['id']}").json()
    assert done["done"] and done["pair_type"] == "same_surface" and done["node_id"] == node and done["cases"][0]["result"]["tool_correct"] is False

    # The next pair for the book is the other kind of contrast.
    assert await b.build_mission(node, system, chunk_text)
    assert db.val("SELECT pair_type FROM missions ORDER BY id DESC LIMIT 1") == "same_structure"


async def _done(client, job_id: int) -> None:
    for _ in range(600):
        if client.get(f"/api/jobs/{job_id}").json()["status"] in ("done", "error", "paused"):
            break
        await asyncio.sleep(0.1)
    assert client.get(f"/api/jobs/{job_id}").json()["status"] == "done"


async def test_apprentice_and_mission_are_written_when_first_opened(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    env[0].apprentice_clean_share = 0.0
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    bare = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch1])["id"]

    # The prepare job no longer writes either.
    await run_job(create_job(db, "prepare", book_id, force=True))
    assert ("smith", "apprentice") not in script.calls and ("smith", "mission") not in script.calls

    # A concept with no verified practice problems has nothing to open, and says why.
    detail = client.get(f"/api/nodes/{bare}").json()
    if detail["n_practice"] == 0:
        assert detail["apprentice"] == {"available": False, "ready": False, "writing": False, "reason": detail["apprentice"]["reason"]} and detail["apprentice"]["reason"]
        r = client.post(f"/api/concepts/{bare}/apprentice", json={})
        assert r.status_code == 409 and "practice problems" in r.json()["detail"]

    detail = client.get(f"/api/nodes/{node}").json()
    # Three practice variants, plus any of the book's own exercises converted for it.
    exercises = db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND source = 'textbook_exercise' AND status = 'verified'", [node], 0)
    assert detail["n_practice"] == 3 + exercises and detail["apprentice"]["available"] and not detail["apprentice"]["ready"]
    first = client.post(f"/api/concepts/{node}/apprentice", json={}).json()
    assert first["id"] is None and first["job_id"]
    # Opening it again while it is being written points at the same job.
    assert client.post(f"/api/concepts/{node}/apprentice", json={}).json() == first
    await _done(client, first["job_id"])
    opened = client.post(f"/api/concepts/{node}/apprentice", json={}).json()
    assert opened["id"] and opened["job_id"] is None and client.get(f"/api/nodes/{node}").json()["apprentice"]["ready"]
    # The apprentice's error is seeded from the concept's tempting wrong answer.
    task = next(p for r, p in __import__("margin.llm", fromlist=["get_llm"]).get_llm().calls if "Write one Flawed Apprentice episode" in p)
    assert "If you take the two coins as one toss" in task
    ep = client.get(f"/api/apprentice/{opened['id']}").json()
    assert ep["node_id"] == node and not ep["done"]
    done = client.post(f"/api/apprentice/{opened['id']}/turn", json={"no_bug": True}).json()
    assert done["done"]
    # Later opens are instant and show the finished one; "another one" writes a fresh episode.
    assert client.post(f"/api/concepts/{node}/apprentice", json={}).json() == {"id": opened["id"], "job_id": None}
    fresh = client.post(f"/api/concepts/{node}/apprentice", json={"fresh": True}).json()
    assert fresh["id"] is None and fresh["job_id"] != first["job_id"]
    await _done(client, fresh["job_id"])
    again = client.post(f"/api/concepts/{node}/apprentice", json={"fresh": True}).json()
    assert again["id"] not in (None, opened["id"])

    m = client.post(f"/api/concepts/{node}/mission", json={}).json()
    assert m["id"] is None and m["job_id"]
    await _done(client, m["job_id"])
    m = client.post(f"/api/concepts/{node}/mission", json={}).json()
    assert m["id"] and client.get(f"/api/missions/{m['id']}").json()["cases"]
    assert client.post(f"/api/concepts/{node}/mission", json={}).json() == {"id": m["id"], "job_id": None}
