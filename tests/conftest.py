"""Test fixtures: a tiny self-authored probability "book" (PDF and EPUB, generated on the
fly) and a scripted stand-in for the model, so the whole pipeline runs offline."""

from __future__ import annotations

import json
import re
import zipfile
from pathlib import Path

import pymupdf
import pytest

from margin import config as config_mod
from margin import db as db_mod
from margin import llm as llm_mod

# ---------------------------------------------------------------------- the book

CHAPTERS = [
    (
        "Counting Outcomes",
        [
            ("h", "1 Counting Outcomes"),
            ("p", "When every outcome of an experiment is equally likely, the probability of an event is the number of outcomes in the event divided by the total number of outcomes."),
            ("h2", "1.1 Equally Likely Outcomes"),
            ("p", "A fair die has six faces, so each face has probability one sixth. Two fair dice give thirty six equally likely ordered pairs."),
            ("p", "To find the probability of an event, list the outcomes, count the ones in the event, and divide by the total."),
            ("h2", "1.2 The Complement Rule"),
            ("p", "The probability that an event does not happen is one minus the probability that it does happen. This is often the fastest route to an at least one question."),
            ("h2", "Exercises"),
            ("p", "1. A fair die is rolled once. What is the probability of rolling a number greater than four?"),
            ("p", "2. Two fair coins are tossed. What is the probability of at least one head?"),
            ("p", "3. Explain in your own words why the complement rule works."),
        ],
    ),
    (
        "Conditional Probability",
        [
            ("h", "2 Conditional Probability"),
            ("p", "Probabilities change depending on the conditions. The probability of A given B is the proportion of the B outcomes that are also A outcomes."),
            ("h2", "2.1 Conditioning by Counting"),
            ("p", "When outcomes are equally likely, condition by crossing out every outcome where B is false, then count how many of the remaining outcomes are A outcomes."),
            ("p", "Being told that at least one die shows a six is not the same as being told that the first die shows a six."),
            ("h2", "2.2 Independence"),
            ("p", "A is independent of B when the probability of A given B equals the probability of A. For independent events the probability of both is the product of their probabilities."),
            ("h2", "Exercises"),
            ("p", "1. Two fair dice are rolled and at least one shows a six. What is the probability that both show a six?"),
            ("p", "2. A fair die is rolled and the result is even. What is the probability that it is greater than three?"),
        ],
    ),
]


def make_pdf(path: Path, bookmarks: bool = True) -> Path:
    doc = pymupdf.open()
    toc = []
    for title, blocks in CHAPTERS:
        page = doc.new_page()
        toc.append([1, title, doc.page_count])
        y = 72.0
        page.insert_text((72, 40), "A Tiny Book of Chance", fontsize=8)  # running head
        for kind, text in blocks:
            size = {"h": 20, "h2": 14, "p": 10}[kind]
            rect = pymupdf.Rect(72, y, 520, y + 200)
            used = page.insert_textbox(rect, text, fontsize=size, fontname="helv")
            y += (200 - used) + (14 if kind != "p" else 8)
        page.insert_text((290, 800), str(doc.page_count), fontsize=8)
    if bookmarks:
        doc.set_toc(toc)
    doc.set_metadata({"title": "A Tiny Book of Chance", "author": "Test Author"})
    doc.save(str(path))
    doc.close()
    return path


def make_epub(path: Path) -> Path:
    def xhtml(title: str, blocks) -> str:
        body = []
        for kind, text in blocks:
            tag = {"h": "h1", "h2": "h2", "p": "p"}[kind]
            body.append(f"<{tag}>{text}</{tag}>")
        body.append(
            '<p>In symbols: <math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mi>P</mi></mrow>'
            '<annotation encoding="application/x-tex">\\Pr(A \\mid B) = \\frac{\\Pr(A \\&amp; B)}{\\Pr(B)}</annotation></semantics></math>.</p>'
        )
        body.append('<p>Also <math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mn>1</mn><mn>6</mn></mfrac></math> for one face.</p>')
        return f'<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>{title}</title></head><body>{"".join(body)}</body></html>'

    with zipfile.ZipFile(path, "w") as z:
        z.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        z.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
            '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        items = "".join(f'<item id="c{i}" href="ch{i}.xhtml" media-type="application/xhtml+xml"/>' for i in range(len(CHAPTERS)))
        spine = "".join(f'<itemref idref="c{i}"/>' for i in range(len(CHAPTERS)))
        z.writestr(
            "OEBPS/content.opf",
            '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">'
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>A Tiny Book of Chance</dc:title>'
            "<dc:creator>Test Author</dc:creator></metadata>"
            f'<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>{items}</manifest>'
            f"<spine>{spine}</spine></package>",
        )
        lis = "".join(f'<li><a href="ch{i}.xhtml">{i + 1} {t}</a></li>' for i, (t, _) in enumerate(CHAPTERS))
        z.writestr(
            "OEBPS/nav.xhtml",
            '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>'
            f'<nav epub:type="toc"><ol>{lis}</ol></nav></body></html>',
        )
        for i, (t, blocks) in enumerate(CHAPTERS):
            z.writestr(f"OEBPS/ch{i}.xhtml", xhtml(t, blocks))
    return path


# ---------------------------------------------------------------------- scripted model

# A registry of problems the "author" can write. `phrase` is how the "solver" recognises one.
def _problem(title, setup, question, exact_py, kind="probability", integer=False):
    return {
        "kind": "numeric",
        "title": title,
        "setup_md": setup,
        "question_md": question,
        "answer": {"kind": kind, "unit": None, "integer": integer},
        "exact_py": exact_py,
        "options_md": None,
        "correct_index": None,
        "solution_md": "Count the outcomes and divide.",
    }


GOOD_A = _problem(
    "Even Then High", "A fair die is rolled and the result is even.", "What is the probability that it is greater than three?",
    "from fractions import Fraction\ndef exact(params):\n    return Fraction(2, 3)\n",
)
GOOD_B = _problem(
    "Two Coins", "Two fair coins are tossed.", "What is the probability of at least one head?",
    "from fractions import Fraction\ndef exact(params):\n    return Fraction(3, 4)\n",
)
GOOD_C = _problem(
    "Above Four", "A fair die is rolled once.", "What is the probability of rolling a number greater than four?",
    "from fractions import Fraction\ndef exact(params):\n    return Fraction(1, 3)\n",
)
# Wrong on purpose: the exact code says 1/2, the blind solver (and the truth) say 1/4.
BAD = _problem(
    "Both Heads", "Two fair coins are tossed, a penny and a dime.", "What is the probability that both land heads?",
    "from fractions import Fraction\ndef exact(params):\n    return Fraction(1, 2)\n",
)
BAD_FIXED = {**BAD, "exact_py": "from fractions import Fraction\ndef exact(params):\n    return Fraction(1, 4)\n"}
# The concept's tempting wrong answer, shown on GOOD_B ("at least one head", truly 3/4).
MISCONCEPTION = {
    "variant": 1,
    "wrong_py": "from fractions import Fraction\ndef wrong(params):\n    return Fraction(1, 2)\n",
    "why_md": "If you take the two coins as one toss, you get one half; but there are four equally likely outcomes.",
}
COUNT = _problem(
    "Ordered Pairs", "Two dice with six faces each are rolled.", "How many ordered pairs of faces are possible?",
    "def exact(params):\n    return 36\n", kind="number", integer=True,
)
CHOICE = {
    "kind": "choice", "title": "What Conditioning Does", "setup_md": "You learn that event B happened.",
    "question_md": "Which statement describes how to find the probability of A given B?",
    "answer": None, "exact_py": None,
    "options_md": ["Keep only the B outcomes and take the share that are A", "Multiply the two probabilities", "Add the two probabilities", "Subtract B from A"],
    "correct_index": 0, "solution_md": "Conditioning restricts attention to the B outcomes.",
}

# Fresh surfaces for reviews (Stage 2).
REVIEW_1 = {**_problem(
    "Three Coins", "Three fair coins are tossed.", "What is the probability that all three land heads?",
    "from fractions import Fraction\ndef exact(params):\n    return Fraction(1, 8)\n",
), "difficulty": 2}
REVIEW_2 = {**_problem(
    "Seven Out", "Two fair six-sided dice are rolled.", "What is the probability that the faces sum to seven?",
    "from fractions import Fraction\ndef exact(params):\n    return Fraction(1, 6)\n",
), "difficulty": 4}
RECALL_POINTS = ["Conditioning keeps only the outcomes where the condition holds", "The answer is the share of those remaining outcomes that lie in the event"]
RECALL = {
    "prompt_md": "Explain in your own words what conditioning on an event does to a probability.",
    "points": RECALL_POINTS,
    "model_answer_md": "Conditioning keeps only the outcomes where the condition holds; the probability is the share of those remaining outcomes that are in the event.",
    "wrong_answer_md": "Conditioning multiplies the two probabilities together, so the answer always gets smaller.",
}
FORMULA_CARD = {  # a formula card's back, rubric and slip (Scripted, "Write formula cards")
    "back_md": "$$P(A \\mid B) = P(A \\cap B)/P(B)$$\n\nConditioning keeps only the outcomes where the condition holds; the probability is the share of those remaining outcomes in the event.",
    "points": RECALL_POINTS,
    "wrong_answer_md": "Conditioning multiplies the two probabilities together, so the answer always gets smaller.",
}
SOLUTIONS = {  # phrase in the question text -> solver code / choice
    "all three land heads": "from fractions import Fraction\ndef solve():\n    return Fraction(1, 8)\n",
    "sum to seven": "from fractions import Fraction\ndef solve():\n    return Fraction(1, 6)\n",
    "greater than three": "from fractions import Fraction\ndef solve():\n    return Fraction(2, 3)\n",
    "at least one head": "from fractions import Fraction\ndef solve():\n    return Fraction(3, 4)\n",
    "greater than four": "from fractions import Fraction\ndef solve():\n    return Fraction(1, 3)\n",
    "both land heads": "from fractions import Fraction\ndef solve():\n    return Fraction(1, 4)\n",
    "ordered pairs": "def solve():\n    return 36\n",
    "probability of A given B": 0,
    # graph questions (tests/test_graph.py)
    "consumer surplus once the tax": {"marks": ["A"]},
    "what buyers pay and how much is traded": {"marks": ["E1"]},
    "supply curve once the tax": {"marks": ["c2"]},
    "incomes rise": {"marks": ["D"], "direction": "right"},
    "Mark the new equilibrium": {"xy": [15.2, 69.5]},
    "deadweight loss": {"marks": ["B"]},  # the solver disagrees with the author here
}


# ---- Cards (tests/test_cards*.py): the variant writer and its blind solver ------------------
# The scripted `varier` knows the card questions in tests/cards_util.py by a phrase in them; the
# solver below knows its new versions by a phrase in those.
CARD_VARIANTS = {
    # a calculation: new numbers, exact code agreeing, the solver agreeing
    "Rinse time": {"skip": False, "question": "A zorblatt is rinsed for 6 seconds a leg and has three legs. What is its rinse time?", "answer": "18",
                   "unit": "s", "tolerance": None, "explanation": "Three legs at 6 seconds each is 18 seconds.",
                   "exact_py": "def exact(params):\n    return 3 * 6\n"},
    # the answer it states is not what its own code computes
    "Boil time": {"skip": False, "question": "A zorblatt is boiled for 4 minutes a leg and has five legs. What is its boil time?", "answer": "24",
                  "unit": "min", "tolerance": None, "explanation": "Five legs at 4 minutes is 20 minutes.", "exact_py": "def exact(params):\n    return 5 * 4\n"},
    # the blind solver reaches another value
    "Soak time": {"skip": False, "question": "A zorblatt is soaked twice for 5 minutes and dried for 2. How long does it take?", "answer": "12",
                  "unit": "min", "tolerance": None, "explanation": "Two soaks and a drying.", "exact_py": "def exact(params):\n    return 2 * 5 + 2\n"},
    # nothing to vary
    "How many legs does the standard": {"skip": True, "question": "", "answer": "", "unit": "", "tolerance": None, "explanation": "", "exact_py": ""},
    # a choice card: new choices, the solver picking the same one
    "How many legs?": {"choices": ["Seven", "Nine", "Five"], "answer": 0, "explanation": "The manual's first page says seven."},
    # a choice card the solver answers differently
    "Which colour": {"choices": ["Green", "Blue", "Red"], "answer": 1, "explanation": "They are blue."},
}
CARD_SOLUTIONS = {
    "rinsed for 6 seconds a leg": "def solve():\n    return 18\n",
    "boiled for 4 minutes a leg": "def solve():\n    return 20\n",
    "soaked twice for 5 minutes": "def solve():\n    return 10\n",  # forgets the drying
    "How many legs?": 0,
    "Which colour": 2,
    "Where must a zorblatt never be stored": 0,  # a choice card the maker splits off (tests/test_cards_maker.py)
}
SOLUTIONS.update(CARD_SOLUTIONS)


# ---- Make a deck / Improve with Claude (tests/test_cards_maker.py): the scripted `maker` ------
def _card(type_, **fields) -> dict:
    """A card as the maker writes it (cards/maker.py CARD_FORMAT), every field present."""
    out = {k: None for k in ("question", "text", "answer", "choices", "explanation", "unit", "tolerance", "rubric", "varies", "exact_py")}
    return {**out, "type": type_, "tags": fields.pop("tags", ["zorblatts"]), **fields}


RINSE = _card("calculation", question="A zorblatt is rinsed for 6 seconds a leg and has three legs. What is its rinse time?", answer="18", unit="s",
              explanation="Three legs at 6 seconds.", varies=True, exact_py="def exact(params):\n    return 3 * 6\n")  # fmt: skip
NEW_DECK = [  # (reason, card): a new deck on zorblatt care
    ("", _card("self_check", question="What is a zorblatt rinsed in?", answer="Cold tea.", explanation="Page 2.")),
    ("", RINSE),  # verified
    ("", _card("calculation", question="A zorblatt is soaked twice for 5 minutes and dried for 2. How long does it take?", answer="12", unit="min",
               explanation="Two soaks and a drying.", varies=False, exact_py="def exact(params):\n    return 2 * 5 + 2\n")),  # the solver disagrees
    ("", _card("choice", question="Which colour are zorblatts?", choices=["Green", "Blue", "Red"], answer=1, explanation="They are blue.")),  # the solver picks Red
    ("", _card("fill_in", text="A zorblatt has {{c1::seven}} legs and {{c2::two}} tails.", explanation="")),
    ("", _card("calculation", question="How many legs do two zorblatts have?", answer="14", explanation="Seven each.", varies=False)),  # no exact code
    ("", {"type": "essay", "question": "Write about zorblatts.", "tags": []}),  # not a type: an error
]


def make_like_a_model(prompt: str) -> dict:
    """The scripted maker: a fixed deck for a new request, fixed decisions on the test cards
    (tests/cards_util.py) when improving, and a few follow-ups it understands."""
    entry = lambda id_, action, cards=(), reason="": {"id": id_, "action": action, "reason": reason, "cards": list(cards)}
    if "<learner_feedback>\n" in prompt:
        feedback = prompt.split("<learner_feedback>\n")[1].split("</learner_feedback>")[0]
        out = {"deck": None, "note": "Done.", "entries": []}
        for n in re.findall(r"drop #(\d+)", feedback):
            out["entries"].append(entry(int(n), "remove"))
        for n in re.findall(r"#(\d+) as true or false", feedback):
            out["entries"].append(entry(int(n), "rewrite", [_card("truefalse", question="Zorblatts are blue.", answer=True, explanation="They are.")], "as asked"))
        for n in re.findall(r"keep #(\d+)", feedback):
            out["entries"].append(entry(int(n), "keep", reason="as you asked"))
        if "one on rinsing" in feedback:
            out["entries"].append(entry(None, "add", [RINSE]))
        if "rename" in feedback:
            out["deck"] = "Zorblatt basics"
        return out
    if "<cards>\n" in prompt:  # improving the learner's cards
        cards = json.loads(prompt.split("<cards>\n")[1].split("</cards>")[0])
        entries = []
        for c in cards:
            text = c.get("question") or c.get("text") or ""
            if "How long is a zorblatt rinsed" in text:
                entries.append(entry(c["id"], "rewrite", [RINSE], "a number to work out"))
            elif "Where must a zorblatt never be stored" in text:
                entries.append(entry(c["id"], "split", [
                    _card("truefalse", question="A zorblatt may be stored near a window.", answer=False, explanation="Never near a window."),
                    _card("choice", question="Where must a zorblatt never be stored?", choices=["Near a window", "In a cupboard", "In a drawer"], answer=0, explanation="Page 1."),
                ], "two questions in one"))  # fmt: skip
            elif c["type"] == "truefalse":
                entries.append(entry(c["id"], "rewrite", [_card("self_check", question=text, answer="No.")], "simpler"))  # refused: answered cards stay answered
            elif c["type"] == "calculation":
                entries.append(entry(c["id"], "rewrite", [_card("calculation", question="A zorblatt is boiled for 4 minutes a leg and has five legs. What is its boil time?", answer="24",
                                                                unit="min", explanation="Five legs.", varies=True, exact_py="def exact(params):\n    return 5 * 4\n")], "clearer"))  # fmt: skip
            elif c["type"] == "short_answer":
                continue  # left out: an error on that item
            else:
                entries.append(entry(c["id"], "keep", reason="already good"))
        return {"deck": None, "note": "", "entries": entries}
    request = prompt.split("<request>\n")[1].split("</request>")[0]
    if "nothing usable" in request:
        raise llm_mod.LLMError("the scripted maker has nothing to say")
    entries = [entry(None, "add", [card], reason) for reason, card in NEW_DECK]
    if "<book_text title=" in prompt:  # from a chapter: the book's words reach the request
        entries = entries[:2]
    return {"deck": "Zorblatt care", "note": "I left out storage.", "entries": entries}


def vary_like_a_model(prompt: str) -> dict:
    """The scripted varier: the new version for the first card phrase in the question."""
    question = prompt.split("<question>")[1].split("</question>")[0]
    for phrase, out in CARD_VARIANTS.items():
        if phrase in question:
            return dict(out)
    raise llm_mod.LLMError("the scripted varier knows no such card")


def grade_like_a_model(prompt: str) -> dict:
    """The scripted grader: a rubric point is met when the answer shares two of its longer
    words; the word "multiplies" is the planted wrong claim."""
    rubric = prompt.split("## Rubric: key points (by id)")[1].split("## The learner's answer")[0]
    answer = prompt.split("<answer>")[1].split("</answer>")[0].lower()
    points = []
    for m in re.finditer(r"^(\d+)\. (.*)$", rubric, re.M):
        words = {w.strip(".,:;").lower() for w in m.group(2).split() if len(w.strip(".,:;")) >= 6}
        points.append({"id": int(m.group(1)), "met": sum(1 for w in words if w in answer) >= 2, "note": ""})
    wrong = ["Conditioning does not multiply the probabilities."] if "multiplies" in answer else []
    return {"points": points, "wrong_claims": wrong, "feedback_md": "You left out part of the idea." if not all(p["met"] for p in points) else ""}


def _chunks(system: str) -> list[tuple[int, str]]:
    return [(int(m.group(1)), m.group(2).strip()) for m in re.finditer(r"\[\[chunk (\d+)[^\]]*\]\]\n(.*?)(?=\n\n\[\[chunk|\Z)", system, re.S)]


def _quote(text: str) -> str:
    body = [ln for ln in text.splitlines() if ln.strip() and not ln.startswith("#")]
    return " ".join((body[0] if body else text).split()[:9])


class Scripted:
    """Plays the model. `calls` records (role, kind-of-task) for assertions."""

    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.break_first_concept = True  # first concept's first draft contains BAD

    def __call__(self, role, system, prompt, schema, docs):
        if role == "varier":  # cards (tests/test_cards*.py)
            self.calls.append((role, "vary"))
            return vary_like_a_model(prompt)
        if role == "maker":  # Make a deck / Improve with Claude (tests/test_cards_maker.py)
            self.calls.append((role, "follow-up" if "<learner_feedback>\n" in prompt else "improve" if "<cards>\n" in prompt else "new"))
            return make_like_a_model(prompt)
        if role == "transcribe":
            self.calls.append((role, "transcribe"))
            pages = [int(x) for x in re.search(r"in the same order: ([\d, ]+)\.", prompt).group(1).split(",")]
            return {"pages": [{"page": p, "markdown": f"# Page {p}\n\nModel transcription of page {p} with $x^2$."} for p in pages]}
        if role == "structure":
            self.calls.append((role, "structure"))
            return {"chapters": [{"number": 1, "title": "Counting Outcomes", "start_page": 1}, {"number": 2, "title": "Conditional Probability", "start_page": 2}]}
        if role in ("grader", "examiner") and "## Rubric" in prompt:
            self.calls.append((role, "grade"))
            return grade_like_a_model(prompt)
        if role == "solver" and "## The student's solution" in prompt:
            self.calls.append((role, "review"))
            if "so both heads is one half" in prompt:
                return {"correct": False, "first_wrong_step": 2, "reason": "Independent events multiply."}
            return {"correct": True, "first_wrong_step": None, "reason": "Every step holds."}
        if role == "examiner" and "## Planted errors" in prompt:
            self.calls.append((role, "referee"))
            flagged = [int(x) for x in re.findall(r"\d+", prompt.split("Steps flagged as wrong:")[1].split("\n")[0])]
            argument = prompt.split("<argument>")[1].split("</argument>")[0].lower()
            return {
                "bugs": [{"id": int(i), "found": int(step) in flagged, "sound": int(step) in flagged and "independent" in argument, "note": ""} for i, step in re.findall(r"- id (\d+), step (\d+)", prompt)],
                "wrong_claims": [],
            }
        if role == "apprentice":
            self.calls.append((role, "reply"))
            return "(apprentice: " + prompt.split("## How to respond: ")[1].split("\n")[0] + ")"
        if role == "solver" and "## Drawings to check" in prompt:
            # The scripted checker knows the book by two words planted in a question.
            self.calls.append((role, "diagrams"))
            verdicts = []
            for m in re.finditer(r"### Drawing (\d+)\n(.*?)(?=\n\n### Drawing|\Z)", prompt, re.S):
                verdicts.append({"id": int(m.group(1)), "faithful": "UNLIKE-THE-BOOK" not in m.group(2), "reveals_answer": "GIVEAWAY" in m.group(2), "reason": "compared with the chapter"})
            return {"verdicts": verdicts}
        if role == "solver":
            self.calls.append((role, "solve"))
            answers = []
            for m in re.finditer(r"### Problem (\d+)\n(.*?)(?=\n\n### Problem|\Z)", prompt, re.S):
                text = m.group(2)
                if "right tool for this situation" in text:  # a mission's tool choice: the fixture marks the tool in the text
                    n_opts = len(re.findall(r"^\(\d+\) ", text, re.M))
                    mark = re.search(r"TOOL(\d|NONE)", text).group(1)
                    answers.append({"id": int(m.group(1)), "solve_py": None, "choice_index": n_opts - 1 if mark == "NONE" else int(mark), "ambiguous": False, "note": "marked"})
                    continue
                sol = next((v for k, v in SOLUTIONS.items() if k in text), None)
                if isinstance(sol, dict):  # a graph question: marks / direction / xy
                    answers.append({"id": int(m.group(1)), "solve_py": None, "choice_index": None, "marks": None, "direction": None, "xy": None, "ambiguous": False, "note": "read off the figure", **sol})
                    continue
                if isinstance(sol, int):
                    # The solver sees shuffled-free authored order, so the authored index is right.
                    answers.append({"id": int(m.group(1)), "solve_py": None, "choice_index": sol, "ambiguous": False, "note": "by definition"})
                elif sol is None:
                    answers.append({"id": int(m.group(1)), "solve_py": None, "choice_index": None, "ambiguous": True, "note": "unknown problem"})
                else:
                    answers.append({"id": int(m.group(1)), "solve_py": sol, "choice_index": None, "ambiguous": False, "note": "counting"})
            return {"answers": answers}
        if role == "cartographer":
            if "Earlier components" in prompt:
                self.calls.append((role, "reconcile"))
                first = re.search(r"- (\d+) \[ch", prompt)
                dst = re.search(r"- ([a-z0-9-]+): ", prompt.split("## This chapter's components")[1])
                return {
                    "duplicates": [],
                    "edges": [{"src": int(first.group(1)), "dst": dst.group(1), "type": "prerequisite", "rationale": "builds on it", "confidence": 0.9}],
                }
            self.calls.append((role, "extract"))
            chunks = [c for c in _chunks(system) if "Exercises" not in c[1][:20]]
            nodes = []
            for i, (cid, text) in enumerate(chunks[:3]):
                nodes.append(
                    {"key": f"k{i}", "name": f"Idea {i} of {cid}", "kind": "concept", "description": "Can use this idea.", "citations": [{"chunk": cid, "quote": _quote(text)}]}
                )
            nodes.append({"key": "ghost", "name": "Unsupported", "kind": "concept", "description": "No real citation.", "citations": [{"chunk": 999999, "quote": "not in the book"}]})
            edges = [
                {"src": "k0", "dst": "k1", "type": "prerequisite", "rationale": "first", "confidence": 0.9},
                {"src": "k1", "dst": "k2", "type": "prerequisite", "rationale": "second", "confidence": 0.8},
                {"src": "k2", "dst": "k0", "type": "prerequisite", "rationale": "a cycle the code must break", "confidence": 0.2},
                {"src": "k0", "dst": "k2", "type": "contrasts_with", "rationale": "contrast", "confidence": 0.6},
            ]
            return {"nodes": nodes, "edges": edges}
        # smith
        if "The verifier rejected" in prompt:
            self.calls.append((role, "repair"))
            return {"variants": [GOOD_A, GOOD_B, BAD_FIXED], "misconception": MISCONCEPTION}
        if "Build the practice material" in prompt:
            self.calls.append((role, "concept"))
            if self.break_first_concept:
                self.break_first_concept = False
                return {"variants": [GOOD_A, GOOD_B, BAD], "misconception": MISCONCEPTION}
            return {"variants": [GOOD_A, GOOD_B, GOOD_C], "misconception": MISCONCEPTION}
        if "List this chapter's end-of-chapter exercises" in prompt:
            self.calls.append((role, "exercises"))
            ex = [c for c in _chunks(system) if "exercises" in system.split(f"[[chunk {c[0]}")[1].split("]]")[0]]
            cid = ex[0][0] if ex else 0
            return {
                "exercises": [
                    {"label": "1", "chunk": cid, "statement": "A fair die is rolled once. What is the probability of rolling a number greater than four?", "concepts": ["k0"], "numeric": True},
                    {"label": "2", "chunk": cid, "statement": "Two fair coins are tossed. What is the probability of at least one head?", "concepts": ["k1"], "numeric": True},
                    {"label": "3", "chunk": cid, "statement": "Explain why the complement rule works.", "concepts": ["k1"], "numeric": False},
                ]
            }
        if "Turn each of the textbook exercises" in prompt:
            self.calls.append((role, "exercise_items"))
            items = []
            for label in re.findall(r"Exercise (\w+) \(chunk", prompt):
                prob = {"1": GOOD_C, "2": GOOD_B}.get(label)
                items.append({"label": label, "convertible": prob is not None, "problem": prob})
            return {"items": items}
        if "Turn each of the textbook's end-of-chapter exercises below into a practice problem" in prompt:
            self.calls.append((role, "exercise_practice"))
            items = []
            for label in re.findall(r"Exercise (\w+) \(chunk", prompt):
                prob = {"1": GOOD_C, "2": GOOD_B}.get(label)
                items.append({"label": label, "convertible": prob is not None, "problem": prob})
            return {"items": items}
        if "far-transfer test item" in prompt:
            self.calls.append((role, "transfer"))
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt, re.M)
            return {"items": [{"node": k, "problem": [GOOD_A, COUNT, GOOD_B][i % 3]} for i, k in enumerate(keys)]}
        if "Write one Flawed Apprentice episode" in prompt:
            self.calls.append((role, "apprentice"))
            clean = "This episode is a CLEAN one" in prompt
            half = "from fractions import Fraction\ndef claimed(params):\n    return Fraction(1, 2)\n"
            quarter = "from fractions import Fraction\ndef claimed(params):\n    return Fraction(1, 4)\n"
            steps = ["There are two coins, a penny and a dime.", "Each lands heads half the time, so both heads is one half." if not clean else "The coins are independent, so the chances multiply: one half times one half.", "So the answer is " + ("1/4." if clean else "1/2.")]
            bugs = [] if clean else [{"step": 2, "misconception_md": "Treats the joint event as if it were a single coin.", "why_wrong_md": "Independent events multiply.", "counterexample_md": "List the four outcomes: only one is two heads.", "defence_md": "Each coin is fifty-fifty, so it is fifty-fifty."}]
            return {"problem": BAD_FIXED, "persona": "brisk", "steps": steps, "claimed_py": quarter if clean else half, "bugs": bugs, "correct_solution_md": "One outcome in four."}
        if "Write one transfer mission" in prompt:
            self.calls.append((role, "mission"))
            cid, text = _chunks(system)[1]
            same_surface = "SAME SURFACE" in prompt
            ans = {"kind": "probability", "unit": None, "integer": False}
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt.split("The tools the learner chooses between")[1].split("The learner's world")[0], re.M)
            c1 = {"text_md": "TOOL0 Your app shows three banners; each is tapped or not with equal chance, like three fair coins tossed.", "question_md": "What is the probability that all three land heads?", "tool": keys[0], "answer": ans, "exact_py": REVIEW_1["exact_py"], "solution_md": "The first tool applies."}
            c2 = {"text_md": ("TOOL1" if same_surface else "TOOL0") + " Two fair six-sided dice are rolled at game night.", "question_md": "What is the probability that the faces sum to seven?", "tool": keys[1] if same_surface else keys[0], "answer": ans, "exact_py": REVIEW_2["exact_py"], "solution_md": "Count the six pairs."}
            return {"theme": "app banners", "cases": [c1, c2], "boundary": {**RECALL, "prompt_md": "When would this idea not apply to situations like these?", "citations": [{"chunk": cid, "quote": _quote(text)}]}}
        if "Write review material" in prompt:
            self.calls.append((role, "review_stock"))
            cid, text = _chunks(system)[1]
            cite = [{"chunk": cid, "quote": _quote(text)}]
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt, re.M)
            return {"items": [{"node": k, "variants": [REVIEW_1, REVIEW_2], "recall": {**RECALL, "citations": cite}} for k in keys]}
        if "Write formula cards" in prompt:
            # The first component has a formula, the second none; a third's front shows its formula.
            self.calls.append((role, "formulas"))
            cid, text = _chunks(system)[1]
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt, re.M)
            out = []
            for i, k in enumerate(keys):
                if i % 3 == 1:
                    out.append({"node": k, "has_formula": False, "front_md": "", "back_md": "", "points": [], "wrong_answer_md": "", "citations": []})
                    continue
                front = "What is the probability of an event $A$ given an event $B$, and what does it measure?"
                if i % 3 == 2:
                    front += " Is it $$P(A \\mid B) = P(A \\cap B)/P(B)$$?"
                out.append({"node": k, "has_formula": True, "front_md": front, **FORMULA_CARD, "citations": [{"chunk": cid, "quote": _quote(text)}]})
            return {"items": out}
        if "placement-test items" in prompt:
            self.calls.append((role, "diagnostic"))
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt, re.M)
            out = []
            for i, k in enumerate(keys):
                out.append({"node": k, "problem": [GOOD_A, CHOICE, GOOD_C][i % 3]})
                out.append({"node": k, "problem": [GOOD_B, COUNT, GOOD_A][i % 3]})
            return {"items": out}
        if "Lay out one section of this chapter" in prompt:
            # The Reader's editor: the first paragraph is called filler (it holds a citation or
            # not, the code decides), a recall stop follows the second paragraph, a predict stop
            # hides the paragraph after that, and the last paragraph is a worked example.
            self.calls.append((role, "reader"))
            blocks = [(int(i), t) for i, t in re.findall(r"^\[\[block (\d+) \| (\w+)\]\]", prompt, re.M)]
            paras = [i for i, t in blocks if t == "para"]
            keys = re.findall(r"^- ([a-z0-9-]+): ", prompt.split("Knowledge components this section introduces")[1].split("Return:")[0], re.M)
            key = keys[0] if keys else None
            wrong = [{"option": k, "value": None, "why_md": f"Option {k} mixes up the rule."} for k in (1, 2, 3)]
            stops = []
            if len(paras) >= 2:
                stops.append({"kind": "recall", "after_block": paras[1], "reveal_to": None, "concept": key, "problem": {**CHOICE, "setup_md": "", "mistakes": wrong}})
            if len(paras) >= 4:
                stops.append({"kind": "predict", "after_block": paras[1], "reveal_to": paras[2], "concept": key, "problem": {**GOOD_A, "mistakes": [{"option": None, "value": 0.5, "why_md": "One half ignores that the result is known to be even."}]}})
                # Not allowed: it would hide a section heading.
                stops.append({"kind": "predict", "after_block": paras[0], "reveal_to": paras[1], "concept": None, "problem": {**GOOD_C, "mistakes": []}})
            return {"cut": paras[:1] + [blocks[0][0]], "asides": [], "stops": stops, "examples": [{"from_block": paras[-1], "to_block": paras[-1], "concept": key}] if len(paras) >= 3 else []}
        if "Write a faded sequence of practice problems" in prompt:
            self.calls.append((role, "ladder"))
            ask = lambda prob: {**prob, "setup_md": "", "solution_md": "", "mistakes": []}  # noqa: E731
            return {
                "n_steps": 2,
                "step_names": ["Count the outcomes", "Divide"],
                "rungs": [
                    {"title": "Two Coins", "setup_md": "Two fair coins are tossed.", "steps": [{"work_md": "There are four outcomes.", "ask": None}, {"work_md": "Three of four have a head: $3/4$.", "ask": ask(GOOD_B)}]},
                    {"title": "Skipped Middle", "setup_md": "Not used: two steps fade in two problems.", "steps": [{"work_md": "x", "ask": None}, {"work_md": "y", "ask": None}]},
                    {"title": "Two Dice", "setup_md": "Two dice with six faces each are rolled.", "steps": [{"work_md": "There are $36$ ordered pairs.", "ask": ask(COUNT)}, {"work_md": "Two faces of six exceed four: $1/3$.", "ask": ask(GOOD_C)}]},
                ],
            }
        raise AssertionError(f"unscripted call: role={role} prompt={prompt[:120]!r}")


# ---------------------------------------------------------------------- environment


@pytest.fixture
def env(tmp_path, monkeypatch):
    """An isolated Margin home with a scripted model. Yields (settings, db, script)."""
    home = tmp_path / "home"
    monkeypatch.setenv("MARGIN_HOME", str(home))
    monkeypatch.delenv("MARGIN_AUTH_MODE", raising=False)
    config_mod.reset_settings_cache()
    s = config_mod.get_settings()
    s.transcribe = "none"
    s.sealed_delays_days = [7]
    s.prepare_formula_cards = False  # on in tests/test_formulas.py: elsewhere its cards would change the card counts
    db_mod.set_db(None)
    d = db_mod.get_db()
    script = Scripted()
    llm_mod.set_llm(llm_mod.FakeLLM(script))
    yield s, d, script
    llm_mod.set_llm(None)
    db_mod.set_db(None)
    config_mod.reset_settings_cache()
    # The placement quiz caches its model by run id: a run left open here must not be found by
    # the next test's run of the same id in another database.
    from margin.diagnostic import service as diag_service

    diag_service._models.clear()


@pytest.fixture
def pdf_path(tmp_path) -> Path:
    return make_pdf(tmp_path / "tiny.pdf")


@pytest.fixture
def epub_path(tmp_path) -> Path:
    return make_epub(tmp_path / "tiny.epub")


@pytest.fixture
async def graph_book(env, pdf_path):
    """The whole fixture book mapped; chapter 2 also has Stage 0 study material. Yields
    (client, db, book_id, chapter 1 id, chapter 2 id, script)."""
    from fastapi.testclient import TestClient

    from margin import util
    from margin.ingest.structure import add_book
    from margin.jobs import create_job
    from margin.pipeline.build import run_job

    s, db, script = env
    s.prepare_auto = False
    book_id, _ = add_book(pdf_path)
    ch1 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 1", [book_id])["id"]
    ch2 = db.one("SELECT id FROM chapters WHERE book_id = ? AND number = 2", [book_id])["id"]
    await run_job(create_job(db, "chapter", book_id, chapter_ids=[ch2]))
    await run_job(create_job(db, "graph", book_id, chapter_ids=[]))
    from margin.api.app import create_app

    with TestClient(create_app()) as client:
        yield client, db, book_id, ch1, ch2, script
    util.shift_clock(None)


async def reading_only(db, book_id: int, chapter_id: int) -> int:
    """Make a chapter the reading-only arm of a running self-experiment, as registration would
    (its text, concepts, sections and unseen tests at +1, +7 and +28 days), with a shortcut: the
    experiment holds this one chapter, unpaired. Returns the experiment's id."""
    from margin import experiment as ex
    from margin.jobs import create_job
    from margin.pipeline.build import run_job
    from margin.util import now_iso

    eid = db.insert(
        "experiments", book_id=book_id, name="Fixture", status="registered", prereg_md="# Fixture", prereg_sha="x", registered_at=now_iso(), seed=1, created_at=now_iso()
    )
    db.insert("experiment_units", experiment_id=eid, chapter_id=chapter_id, pair_no=1, condition="baseline")
    target = ex.FORM_TARGET
    ex.FORM_TARGET = 1  # no extra rounds of far-transfer questions: each is checked in the sandbox
    try:
        await run_job(create_job(db, "experiment", book_id, experiment_id=eid))
    finally:
        ex.FORM_TARGET = target
    return eid
