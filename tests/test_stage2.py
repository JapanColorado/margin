"""Through the HTTP API: prepare material, read a unit, practise, come back after a few days for
spaced reviews, and read the measures. The model is scripted; time is shifted."""

from __future__ import annotations

from datetime import timedelta

from margin import util
from margin.config import get_settings
from margin.jobs import create_job
from margin.learner import model as lm
from margin.learner import scheduler
from margin.pipeline.build import Builder, JobCtx, run_job
from tests.conftest import RECALL, view_item


def answer_reader(client, view: dict, db) -> dict:
    """Answer a question of the Reader correctly."""
    from margin.api.common import option_order

    row = db.one("SELECT * FROM items WHERE id = ?", [view["item_id"]])
    body = {"confidence": 2, "latency_ms": 20000}
    if row["kind"] == "choice":
        body["choice_index"] = option_order(row["id"], len(view["options_md"])).index(row["correct_index"])
    else:
        body["text"] = str(row["exact"])
    return client.post(f"/api/reader/items/{view['item_id']}/answer", json=body).json()


def answer_item(client, sid: int | None, it: dict, db, right: bool = True, context: str = "practice", confidence: int = 2) -> dict:
    view = view_item(it["item_id"])
    body = {"session_id": sid, "confidence": confidence, "latency_ms": 40000, "context": context}
    if view["kind"] == "numeric":
        exact = db.val("SELECT exact FROM items WHERE id = ?", [it["item_id"]])
        body["text"] = str(exact if right else (exact + 0.3 if exact < 0.6 else exact - 0.3))
    elif view["kind"] == "choice":
        row = db.one("SELECT * FROM items WHERE id = ?", [it["item_id"]])
        from margin.api.common import option_order

        order = option_order(row["id"], len(view["options_md"]))
        correct_display = order.index(row["correct_index"])
        body["choice_index"] = correct_display if right else (correct_display + 1) % len(order)
    else:
        body["text"] = RECALL["model_answer_md"] if right else RECALL["wrong_answer_md"]
    r = client.post(f"/api/items/{it['item_id']}/answer", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def practise(client, db, book_id: int, n: int, wrong_last: bool = False, **scope) -> list[dict]:
    """Answer up to n questions from Practice, each as it is served. Returns the entries served."""
    served = []
    for k in range(n):
        nxt = client.get("/api/practice/next", params={"book": book_id, **scope}).json()["next"]
        if nxt is None:
            break
        served.append(nxt)
        res = answer_item(client, None, nxt["item"], db, right=not (wrong_last and k == n - 1), context=nxt["context"], confidence=3 if nxt["context"] == "review" else 2)
        nxt["result"] = res
    return served


def today_book(client, book_id: int) -> dict:
    return next(b for b in client.get("/api/today").json()["books"] if b["book_id"] == book_id)


async def test_read_then_practise_then_spaced_reviews(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book

    # Chapter 2's concepts rest on a chapter 1 concept. Chapter 1 has no practice material yet,
    # but it can be read: new material needs only the book's own text.
    t = today_book(client, book_id)
    assert t["concepts"]["total"] == 6 and t["read"] is not None and t["read"]["chapter_id"] == ch1
    assert t["practice"]["due"] == 0 and t["practice"]["practice"] == 0 and t["stock"]["units_needed"] >= 1 and t["stock"]["pools_needed"] >= 1 and t["plan"]["is_default"]
    assert client.get("/api/practice/next", params={"book": book_id}).json()["next"] is None, "nothing to practise before anything is read"
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND status = 'text'", [ch1]) >= 1, "the plain text is there before any model call"

    await run_job(create_job(db, "prepare", book_id, force=True))
    assert db.val("SELECT COUNT(*) FROM reader_units WHERE chapter_id = ? AND status = 'text'", [ch1]) == 0, "the prepare job laid the next reading out"
    t = today_book(client, book_id)
    assert t["stock"]["units_needed"] == 0 and t["stock"]["pools_needed"] == 0, "and its concepts' practice"
    read = t["read"]
    assert read["prepared"]
    assert read["chapter_id"] == ch1 and read["n_units"] >= 1 and read["est_minutes"] > 0 and all(n.startswith("Idea") for n in read["new_concepts"])

    # ---- day 0: read the unit Today offers, answering its stops, then practise
    unit = client.get(f"/api/reader/units/{read['unit_id']}").json()
    assert unit["status"] == "ready"
    for stop in unit["stops"]:
        if stop["kind"] in ("recall", "predict"):
            assert answer_reader(client, stop["item"], db)["result"]["correct"]
        assert stop["kind"] != "try", "no simulations in the Reader"
    done = client.post(f"/api/reader/units/{read['unit_id']}/done", json={"seconds": 300}).json()
    assert done["read_at"]
    node_ids = [r["id"] for r in db.all("SELECT id FROM nodes WHERE studied_at IS NOT NULL ORDER BY chapter_id, ord")]
    assert node_ids, "the reading taught something"
    first = node_ids[0]
    assert db.val("SELECT studied_at FROM nodes WHERE id = ?", [first]) is not None

    t = today_book(client, book_id)
    assert t["practice"]["practice"] == len([n for n in node_ids if db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'variant' AND status = 'verified'", [n])])
    served = practise(client, db, book_id, 4, wrong_last=True)
    assert served and all(e["kind"] == "item" and e["context"] == "practice" and e["reason"] == "new" for e in served[:1])
    assert all(e["result"]["learner"] is not None for e in served)
    assert all(e["result"]["learner"] is not None for e in served), [(e["item"]["kind"], e["item"]["role"], e["context"], {k: e["result"].get(k) for k in ("correct", "pending")}) for e in served]
    assert len({e["item"]["item_id"] for e in served}) == len(served), "never the same question twice in a day"
    assert db.val("SELECT COUNT(*) FROM sessions WHERE kind = 'ambient'") == 1, "answers outside a sitting go under the day's ambient session"
    # Keep going until the queue is empty: each concept is served at most three times a day.
    served += practise(client, db, book_id, 40)
    per_node: dict[int, int] = {}
    for e in served:
        per_node[e["node_id"]] = per_node.get(e["node_id"], 0) + 1
    assert max(per_node.values()) <= 3
    nxt = client.get("/api/practice/next", params={"book": book_id}).json()
    assert nxt["next"] is None and nxt["counts"]["answered_today"] == len(served)
    st = lm.get_state(db, first)
    assert st.learned and not st.mastered and st.stability is not None

    # Extra practice on one concept, asked for by name, goes past the queue to its unanswered problems.
    extra = client.get("/api/practice/next", params={"node": first}).json()
    left = db.val("SELECT COUNT(*) FROM items i WHERE node_id = ? AND role = 'variant' AND status = 'verified' AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.item_id = i.id)", [first])
    assert (extra["next"] is None) == (left == 0)
    if extra["next"]:
        assert extra["next"]["reason"] == "extra" and extra["next"]["node_id"] == first and extra["counts"]["extra"] == left
    # The concept's book comes back with the answer; naming its book as well widens the scope to the whole book.
    assert extra["book_id"] == book_id
    whole = client.get("/api/practice/next", params={"book": book_id, "node": first}).json()
    assert whole["counts"]["extra"] == 0 and whole["next"] is None
    # No scope at all is everything: this book's concepts and every card.
    everything = client.get("/api/practice/next").json()
    assert everything["book_id"] is None and everything["next"] is None and everything["counts"]["answered_today"] == len(served)
    assert client.get("/api/practice/next", params={"chapter": 99999}).status_code == 404

    # ---- three days later: the concept is due, and reviews need fresh surfaces
    util.shift_clock(timedelta(days=3))
    t = today_book(client, book_id)
    assert t["practice"]["due"] >= 1
    assert client.get("/api/practice/forecast", params={"book": book_id}).json()[0]["concepts"] >= 1, "today's forecast holds the review due"
    # The pool written just ahead of the reading held review problems as well: nothing is short yet.
    assert t["stock"]["review_needed"] == 0
    roles = {r["role"]: r["n"] for r in db.all("SELECT role, COUNT(*) n FROM items WHERE node_id = ? AND status = 'verified' GROUP BY role", [first])}
    assert roles["recall"] == 1 and roles["variant"] >= 2 and "micro" not in roles and "oral" not in roles
    hard = db.one("SELECT difficulty FROM items WHERE node_id = ? AND role = 'variant' ORDER BY id DESC LIMIT 1", [first])
    assert hard["difficulty"] == 0.5
    # A concept coming due with too few unseen problems left gets fresh ones from the prepare job.
    s = get_settings()
    keep, s.review_stock = s.review_stock, 99
    try:
        assert today_book(client, book_id)["stock"]["review_needed"] >= 1
        short = scheduler.stock_needs(db, book_id)["review"]  # concepts with too few unseen problems left
        assert first in short
        before = script.calls.count(("smith", "review_stock"))
        await run_job(create_job(db, "prepare", book_id, force=True))
        assert script.calls.count(("smith", "review_stock")) > before
        assert db.val("SELECT COUNT(*) FROM items WHERE node_id = ? AND role = 'recall' AND status = 'verified'", [first]) == 2
    finally:
        s.review_stock = keep

    nxt = client.get("/api/practice/next", params={"book": book_id}).json()
    assert nxt["next"]["context"] == "review" and nxt["counts"]["due"] >= 1, "due reviews come first"
    reviews = practise(client, db, book_id, 10)
    # Whichever concept came due first (how soon depends on how its practice went on day 0).
    mine = [e for e in reviews if e["context"] == "review"]
    assert mine and not mine[0]["repeat"], "a review is a surface never seen before"
    reviewed = mine[0]["node_id"]
    res = mine[0]["result"]
    if mine[0]["item"]["kind"] == "free":
        assert res["score"] == 1.0 and all(p["met"] for p in res["points"]) and res["solution_md"]
    assert res["correct"] and res["learner"]["mastered"], "two distinct surfaces, more than a day apart"
    assert res["learner"]["recall_before"] < 1

    # ---- the measures
    mem = client.get("/api/stats/memory", params={"book_id": book_id}).json()
    assert mem["n_reviews"] >= 1 and mem["retention_curve"] and mem["model_calibration"]["n"] >= 4 and mem["n_mastered"] >= 1
    assert 0 <= mem["model_calibration"]["brier"] <= 1 and mem["weather"]["fog"] >= 1
    assert client.get("/api/stats/memory").json() == mem, "every Study book together: here the one"
    assert client.get("/api/stats/memory", params={"book_id": 999}).status_code == 404
    reading = client.get("/api/stats/reading").json()["books"]
    assert [b["book_id"] for b in reading] == [book_id] and reading[0]["sections_read"] >= 1 and reading[0]["chapters"]
    assert all(c["sections_read"] or c["seconds"] for c in reading[0]["chapters"])
    cal = client.get("/api/calibration", params={"book_id": book_id}).json()
    assert cal["n"] >= 4 and len(cal["levels"]) == 3 and cal["by_topic"] and cal["brier"] is not None

    graph = client.get(f"/api/books/{book_id}/graph").json()
    node = next(n for n in graph["nodes"] if n["id"] == reviewed)
    assert node["learner"]["mastered"] and node["learner"]["weather"] == "clear" and node["studied_at"]
    assert any(n["learner"] is None for n in graph["nodes"]), "untouched nodes stay fogged"


async def test_free_text_answers_are_graded_and_can_be_overruled(graph_book):
    client, db, book_id, ch1, ch2, script = graph_book
    await run_job(create_job(db, "prepare", book_id, force=True))
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    await Builder(JobCtx(db, None)).build_review_stock(ch2, [node])
    item = db.one("SELECT id FROM items WHERE node_id = ? AND role = 'recall' AND status = 'verified'", [node])["id"]
    view = view_item(item)
    assert view["kind"] == "free" and view["free"] == {"seconds": None} and "points" not in view and "model_answer_md" not in str(view)
    sid = db.insert("sessions", kind="daily", book_id=book_id, started_at="2026-01-01T00:00:00+00:00")

    wrong = client.post(f"/api/items/{item}/answer", json={"session_id": sid, "text": RECALL["wrong_answer_md"], "confidence": 3, "context": "review"}).json()
    assert wrong["correct"] is False and wrong["score"] < 0.6 and wrong["wrong_claims"] and wrong["solution_md"].startswith("Conditioning keeps")
    p_low = lm.get_state(db, node).p
    # The learner overrules the grader: the log is corrected and the model recomputed.
    assert client.post(f"/api/attempts/{wrong['attempt_id']}/spot-check", json={"agree": False}).status_code == 422
    checked = client.post(f"/api/attempts/{wrong['attempt_id']}/spot-check", json={"agree": False, "score": 1.0}).json()
    assert checked["score"] == 1.0 and checked["learner"]["node_id"] == node and checked["learner"]["p_mastery"] > p_low
    assert client.post(f"/api/attempts/{wrong['attempt_id']}/spot-check", json={"agree": True}).json()["learner"] is None, "agreeing changes nothing"
    assert lm.get_state(db, node).p > p_low
    assert db.val("SELECT correct FROM attempts WHERE id = ?", [wrong["attempt_id"]]) == 1

    # When the grader is unreachable the answer is kept, ungraded, and the learner grades it.
    from margin import llm as llm_mod

    def down(role, *a):
        raise llm_mod.LLMError("offline")

    llm_mod.set_llm(llm_mod.FakeLLM(down))
    r = client.post(f"/api/items/{item}/answer", json={"text": "Conditioning keeps the outcomes where the condition holds.", "context": "review"}).json()
    assert r["pending"] is True and r["correct"] is None and r["learner"] is None and r["solution_md"]
    assert client.post(f"/api/attempts/{r['attempt_id']}/spot-check", json={"agree": True, "score": 0.7}).json()["score"] == 0.7
    assert db.val("SELECT COUNT(*) FROM learner_events WHERE attempt_id = ?", [r["attempt_id"]]) == 1


async def test_plan_and_settings(graph_book):
    client, db, book_id, ch1, ch2, _ = graph_book
    p = client.get(f"/api/books/{book_id}/plan").json()
    assert p["is_default"] and p["forecast"]["n_path"] == 6
    goal = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    p = client.put(f"/api/books/{book_id}/plan", json={"goal_node_ids": [goal], "daily_minutes": 20, "days_per_week": 3, "exam_date": "2030-01-01"}).json()
    assert not p["is_default"] and p["forecast"]["n_path"] == 2 and p["forecast"]["on_track"] is True
    assert client.put(f"/api/books/{book_id}/plan", json={"daily_minutes": 2}).status_code == 422
    # A key no longer used (interests, from before December 2026) is kept in storage but not shown.
    db.kv_set("user_settings", {"interests": "club chess"})
    s = client.put("/api/settings", json={"timezone": "Europe/Berlin", "interests": "ignored"}).json()
    assert s["timezone"] == "Europe/Berlin" and s["calibration_levels"] == [0.4, 0.7, 0.95]
    assert "micro_times" not in s and "bedtime" not in s and "interests" not in s
    assert db.kv_get("user_settings")["interests"] == "club chess"
    assert client.put("/api/settings", json={"timezone": "Mars/Olympus"}).status_code == 422


async def test_finishing_a_reading_starts_the_prepare_job_within_its_daily_budget(graph_book, env):
    """prepare.auto: after a unit is read, or once Practice runs out, upcoming material is written in the background, unless
    today's budget for it is already spent."""
    import asyncio

    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    first = create_job(db, "prepare", book_id, force=True)
    await run_job(first)
    db.update("jobs", first, status="done")  # as the job runner would have left it
    s.prepare_auto = True

    def one_session() -> None:
        read = today_book(client, book_id)["read"]
        if read:
            client.post(f"/api/reader/units/{read['unit_id']}/done", json={"seconds": 60})
        practise(client, db, book_id, 40)  # to the end: running out also tops up material

    # The cap is already spent: nothing starts.
    s.prepare_max_usd_per_day = 0.0
    n_jobs = db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'")
    one_session()
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'") == n_jobs
    # With budget, the studied concept's review material is written without being asked for.
    s.prepare_max_usd_per_day = 3.0
    one_session()
    job = db.one("SELECT * FROM jobs WHERE kind = 'prepare' ORDER BY id DESC LIMIT 1")
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'") == n_jobs + 1 and "force" in job["params"] and '"force": false' in job["params"]
    for _ in range(600):
        if client.get(f"/api/jobs/{job['id']}").json()["status"] in ("done", "error"):
            break
        await asyncio.sleep(0.2)
    assert client.get(f"/api/jobs/{job['id']}").json()["status"] == "done"
    assert ("smith", "review_stock") in script.calls
    assert today_book(client, book_id)["stock"]["auto"] is True

    # A prepare job that stopped at a previous day's budget is resumed, not left to block the next one.
    db.update("jobs", job["id"], status="paused", resume_at=None)
    one_session()
    assert db.val("SELECT COUNT(*) FROM jobs WHERE kind = 'prepare'") == n_jobs + 1, "no second job: the paused one was picked up"
    for _ in range(600):
        if client.get(f"/api/jobs/{job['id']}").json()["status"] in ("done", "error"):
            break
        await asyncio.sleep(0.2)
    assert client.get(f"/api/jobs/{job['id']}").json()["status"] == "done"
