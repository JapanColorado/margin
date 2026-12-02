"""Stage 3: Flawed Apprentice, transfer missions, the profile and the memory import, and the
in-app A/B. Scripted model, real HTTP API."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest

from crucible import profile
from crucible.jobs import create_job
from crucible.learner import director, scheduler
from crucible.learner import model as lm
from crucible.pipeline.build import Builder, JobCtx, run_job
from crucible.redact import redact
from crucible.util import now_iso


async def make_episode(db, s, node_id: int, clean: bool) -> int:
    s.apprentice_clean_share = 1.0 if clean else 0.0
    b = Builder(JobCtx(db, None))
    ch = db.val("SELECT chapter_id FROM nodes WHERE id = ?", [node_id])
    _c, _b, system, chunk_text = b.chapter_context(ch)
    assert await b.build_apprentice(node_id, system, chunk_text)
    return db.val("SELECT MAX(id) FROM apprentice_episodes WHERE node_id = ?", [node_id])


def session(client, ch2: int) -> int:
    from crucible.db import get_db

    d = get_db()
    return d.insert("sessions", kind="daily", book_id=d.val("SELECT book_id FROM chapters WHERE id = ?", [ch2]), started_at="2026-01-01T00:00:00+00:00")


async def test_flawed_apprentice_only_yields_to_a_sound_argument(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    s = env[0]
    node = db.one("SELECT id FROM nodes WHERE chapter_id = ? ORDER BY ord LIMIT 1", [ch2])["id"]
    db.insert("ab_assignments", experiment="apprentice", node_id=node, arm="apprentice", assigned_at=now_iso())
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
    assert db.val("SELECT exposed_at FROM ab_assignments WHERE node_id = ?", [node]) is not None
    assert db.val("SELECT used_at FROM apprentice_episodes WHERE id = ?", [ep]) is not None
    after = client.get(f"/api/apprentice/{ep}").json()
    assert len(after["turns"]) == 3 and after["convinced_steps"] == [2]

    # Missing the bug ends the exchange at once.
    ep2 = await make_episode(db, s, node, clean=False)
    miss = client.post(f"/api/apprentice/{ep2}/turn", json={"session_id": sid, "no_bug": True}).json()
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

    from crucible import llm as llm_mod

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
    profile.set_manual(db, ["Android development", "club chess"], "Economics student.", ["a habit tracker app"])
    b = Builder(JobCtx(db, None))
    _c, _b, system, chunk_text = b.chapter_context(ch2)
    assert await b.build_mission(node, system, chunk_text)
    task = next(p for r, p in __import__("crucible.llm", fromlist=["get_llm"]).get_llm().calls if "Write one transfer mission" in p)
    assert "Android development" in task and "project: a habit tracker app" in task, "missions are written from the learner's interests"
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


async def test_prepare_writes_stage3_material_and_the_director_uses_it(graph_book, env):
    client, db, book_id, ch1, ch2, script = graph_book
    await run_job(create_job(db, "prepare", book_id, force=True))  # study material for chapter 1's first concepts
    first = scheduler.candidates(db, book_id)[0]
    assert first.kind == "learn" and first.ready
    db.insert("ab_assignments", experiment="apprentice", node_id=first.node_id, arm="apprentice", assigned_at=now_iso())
    env[0].apprentice_clean_share = 0.0
    await run_job(create_job(db, "prepare", book_id, force=True))
    assert ("smith", "apprentice") in script.calls
    comp = director.compose(db, book_id, minutes=45)
    types = [b["type"] for b in comp["blocks"]]
    assert "apprentice" in types and types.index("apprentice") == max(i for i, t in enumerate(types) if t == "read") + 1  # after the reading
    assert next(b for b in comp["blocks"] if b["type"] == "apprentice")["node_id"] == first.node_id

    # Once the node is learned, the next prepare run writes it a mission, and sessions include it.
    sc = db.one("SELECT * FROM items WHERE node_id = ? AND role = 'prediction'", [first.node_id])
    lm.record(db, first.node_id, source="predict", correct=None, verdict="hit", item=sc)
    for it in db.all("SELECT * FROM items WHERE node_id = ? AND role = 'variant' LIMIT 2", [first.node_id]):
        lm.record(db, first.node_id, source="practice", correct=True, item=it)
    db.run("UPDATE nodes SET studied_at = ? WHERE id = ?", [now_iso(), first.node_id])
    await run_job(create_job(db, "prepare", book_id, force=True))
    assert ("smith", "mission") in script.calls and db.val("SELECT COUNT(*) FROM missions WHERE status = 'verified'") == 1
    assert "mission" in [b["type"] for b in director.compose(db, book_id, minutes=45)["blocks"]]
    ab = client.get("/api/ab/apprentice", params={"book_id": book_id}).json()
    assert ab["arms"]["apprentice"]["n_assigned"] >= 1 and ab["difference"]["sealed"]["difference"] is None and "sealed far-transfer" in ab["note"]


def test_redaction_removes_secrets_contacts_and_cued_names():
    text = (
        "Hi, my name is Maria Gonzalez and I work with Dr. Patel. Email maria.g@example.com or call +1 (415) 555-0199.\n"
        "The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 and password: hunter2secret.\n"
        "See https://corp.example.com/x?token=abc123, server 192.168.1.20, path /home/maria/app.\n"
        "Thanks,\nMaria\nLater Maria computed an elasticity of 0.5 over 2020-2021 with 1234.5678 units. Russell agreed."
    )
    out, counts = redact(text, ["Russell White"])
    for leak in ("Maria", "Gonzalez", "Patel", "Russell", "example.com/x", "maria.g", "555-0199", "sk-ant", "hunter2", "192.168", "/home/maria"):
        assert leak not in out, leak
    assert "elasticity of 0.5" in out and "2020-2021" in out and "1234.5678" in out, "ordinary numbers survive"
    assert counts["name"] >= 5 and counts["secret"] >= 2 and counts["email"] == 1 and counts["phone"] == 1 and counts["url"] == 1


# A synthetic memory export: one top folder of Markdown notes with frontmatter, as Claude writes them.
MEMORY = {
    "profile.md": ("avery", "Basic facts about the user", "- Name: Avery Quinn\n- Studies economics; email avery.q@example.org\n- Prefers [[preferences]] to be followed"),
    "preferences.md": ("preferences", "How Avery likes answers", "- Avery wants worked examples before theory"),
    "topics/probability.md": (
        "probability", "Self-study of probability",
        "- Learned to condition on an event: cross out the outcomes where the condition fails, then count what is left\n"
        "- Once asked: aren't independent events the ones that cannot both happen?",
    ),
    "topics/sourdough.md": ("sourdough", "Baking", "- Bakes sourdough on weekends in a cold kitchen"),
    "topics/health.md": ("health", "Health notes", "- SECRET-HEALTH-NOTE about a condition"),
    "projects/Transit App/overview.md": ("transit-app", "An Android app", "- Is building an Android app in Kotlin with Jordan\n- Left a token in a note: sk-live-abcdefghijklmnopqrstuvwxyz"),
    "projects/Transit App/people/jordan.md": ("jordan", "A friend", "- Jordan co-writes the app; SECRET-PERSON-NOTE"),
}


def memory_zip(files=MEMORY, extra=None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for path, (name, desc, body) in files.items():
            z.writestr(f"claude-memory-2026-01-01/{path}", f'---\nname: "{name}"\ndescription: "{desc}"\n---\n\n{body}\n')
        for path, data in (extra or {}).items():
            z.writestr(f"claude-memory-2026-01-01/{path}", data)
    return buf.getvalue()


def test_memory_parsing_and_default_selection(tmp_path):
    path = tmp_path / "m.zip"
    path.write_bytes(memory_zip(extra={"README.txt": "not a note", "img.png": b"\x89PNG\x00\x00", "notes/bin.md": b"\x00\x01binary"}))
    files, skipped = profile.parse_memory(path, "m.zip")
    assert skipped == 3 and sorted(f["path"] for f in files) == sorted(MEMORY), "top folder stripped; non-Markdown and binary skipped"
    prob = next(f for f in files if f["path"] == "topics/probability.md")
    assert prob["name"] == "probability" and prob["description"] == "Self-study of probability" and prob["body"].startswith("- Learned")
    assert profile.holder_name(files) == "Avery Quinn"
    assert profile.held_back("projects/X/people/sam.md", "sam") == "people" and profile.held_back("topics/finances.md", "money") == "sensitive"
    assert profile.held_back("areas/mental-health.md", "x") == "sensitive" and profile.held_back("topics/probability.md", "probability") is None
    assert profile.held_back("people.md", "people") is None, "only a people/ folder marks notes about others"


async def test_memory_import_is_redacted_reviewed_then_only_the_ticked_files_are_sent(graph_book, env, tmp_path, monkeypatch):
    client, db, book_id, ch1, ch2, script = graph_book
    client.put("/api/settings", json={"redact_names": ["Jordan"]})
    # The scripted book's concepts are placeholders; give one the words a probability note would use.
    db.run("UPDATE nodes SET description = 'Conditioning on an event: keep the outcomes where the condition holds, then count.' WHERE id = (SELECT MIN(id) FROM nodes WHERE book_id = ?)", [book_id])
    imp = client.post("/api/profile/import", files={"file": ("claude-memory.zip", memory_zip(extra={"README.txt": "x"}), "application/zip")}).json()
    assert imp["status"] == "redacted" and imp["stats"]["files"] == 7 and imp["stats"]["skipped"] == 1
    assert sorted(imp["stats"]["names_redacted"]) == ["Avery Quinn", "Jordan"], "the holder's name is read from profile.md"
    r = imp["stats"]["redactions"]
    assert r["email"] == 1 and r["secret"] == 1 and r["name"] >= 4
    dumped = json.dumps(imp["files"]).lower()  # (names_redacted lists the names themselves, by design)
    for leak in ("jordan", "avery", "quinn", "example.org", "sk-live"):
        assert leak not in dumped, leak
    files = {f["path"]: f for f in imp["files"]}
    person = "projects/Transit App/people/[name].md"
    assert person in files and files[person]["held_back"] == "people" and not files[person]["selected"]
    assert files["topics/health.md"]["held_back"] == "sensitive" and not files["topics/health.md"]["selected"]
    assert sum(f["selected"] for f in imp["files"]) == 5 == imp["stats"]["selected_files"]
    assert imp["stats"]["chars_selected"] == sum(f["chars"] for f in imp["files"] if f["selected"]) and imp["stats"]["max_chars"] == profile.MAX_SEND_CHARS
    assert files["topics/probability.md"]["relevant"] and not files["topics/sourdough.md"]["relevant"], "relevance to the library's books"
    assert files["topics/probability.md"]["relevance"] > files["topics/sourdough.md"]["relevance"]
    assert "cross out the outcomes" in files["topics/probability.md"]["text"] and files["topics/probability.md"]["description"] == "Self-study of probability"
    assert client.get("/api/profile").json()["imports"][0]["files"] == imp["files"]
    stored = Path(db.val("SELECT redacted_path FROM profile_imports WHERE id = ?", [imp["id"]]))
    assert stored.exists() and "Jordan" not in stored.read_text() and not script.calls.count(("profiler", "profile")), "nothing has been sent yet"

    # Changing the ticks.
    sel = f"/api/profile/imports/{imp['id']}/selection"
    ticked = [p for p, f in files.items() if f["selected"]]
    v = client.put(sel, json={"paths": ticked + ["topics/health.md"]}).json()
    assert v["stats"]["selected_files"] == 6 and next(f for f in v["files"] if f["path"] == "topics/health.md")["selected"]
    assert client.put(sel, json={"paths": ["nope.md"]}).status_code == 422
    assert client.put(sel, json={"paths": []}).json()["stats"]["selected_files"] == 0
    assert client.post(f"/api/profile/imports/{imp['id']}/extract").status_code == 422, "nothing ticked, nothing to send"
    monkeypatch.setattr(profile, "MAX_SEND_CHARS", 100)
    over = client.put(sel, json={"paths": ticked})
    assert over.status_code == 422 and "at most 100" in over.json()["detail"]
    monkeypatch.undo()
    ticked.remove("topics/sourdough.md")
    v = client.put(sel, json={"paths": ticked}).json()
    assert v["stats"]["selected_files"] == 4 and v["stats"]["chars_selected"] == sum(f["chars"] for f in v["files"] if f["selected"])

    await run_job(create_job(db, "profile", 0, import_id=imp["id"]))
    sent = [p for r, p in __import__("crucible.llm", fromlist=["get_llm"]).get_llm().calls if r == "profiler"]
    profiled = [p for p in sent if "## Notes" in p]
    assert profiled and all(x not in p for p in sent for x in ("Jordan", "example.org", "sk-live", "SECRET-HEALTH-NOTE", "SECRET-PERSON-NOTE", "sourdough"))
    assert "### topics/probability.md — Self-study of probability\n- Learned" in profiled[0], "each file goes as its path, description and body"
    assert not stored.exists(), "the redacted files are deleted after extraction"
    prof = client.get("/api/profile").json()
    kinds = {(c["kind"], c["text"]) for c in prof["claims"]}
    assert ("interest", "builds Android apps in Kotlin") in kinds and ("confusion", "independence versus exclusivity") in kinds
    assert not any(c["text"] == "collects stamps" for c in prof["claims"]), "a claim whose quote is not in the text is dropped"
    assert len(prof["priors"]) == 1 and prof["priors"][0]["prior"] == 0.6, "capped: an assistant's notes are weak evidence"
    node = prof["priors"][0]["node_id"]
    assert lm.get_state(db, node).p == 0.6 and lm.states_for_book(db, book_id)[node].p == 0.6
    assert "builds Android apps in Kotlin" in profile.interests(db)
    done = prof["imports"][0]
    assert done["status"] == "done" and "files" not in done and done["stats"]["extracted"]["dropped"] == 1
    assert done["stats"]["selected_files"] == 4 and done["stats"]["files"] == 7
    assert client.put(sel, json={"paths": []}).status_code == 409

    claim = next(c["id"] for c in prof["claims"] if c["kind"] == "competence")
    after = client.delete(f"/api/profile/claims/{claim}").json()
    assert after["priors"] == [] and lm.get_state(db, node).p == lm.PRIOR_DEFAULT
    assert client.post("/api/profile/import", files={"file": ("x.pdf", b"%PDF", "application/pdf")}).status_code == 400
    assert client.post("/api/profile/import", files={"file": ("x.json", b"[]", "application/json")}).status_code == 400, "chat exports are no longer read"
    empty = client.post("/api/profile/import", files={"file": ("e.zip", memory_zip({}, {"a.txt": "x"}), "application/zip")})
    assert empty.status_code == 400 and "No memory files" in empty.json()["detail"]
    one = client.post("/api/profile/import", files={"file": ("notes.md", b"- Plays club chess on Tuesdays", "text/markdown")}).json()
    assert one["stats"]["files"] == 1 and one["files"][0]["path"] == "notes.md" and one["files"][0]["selected"]
    assert client.delete(f"/api/profile/imports/{one['id']}").json() == {"ok": True}
    p2 = client.put("/api/profile", json={"interests": ["climbing", " "], "background_md": "Second-year economics.", "projects": []}).json()
    assert p2["interests"] == ["climbing"] and p2["background_md"].startswith("Second-year")
