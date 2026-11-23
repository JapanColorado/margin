"""Every prompt and output schema used during ingestion.

Layout matters for cost: all generation calls for one chapter share a byte-identical system
prompt (ground rules + the chapter text), so after the first call the chapter is read from the
prompt cache. Task-specific instructions go in the user message.
"""

from __future__ import annotations

# ------------------------------------------------------------------ shared system prompt

SYSTEM_PREAMBLE = """\
You are an expert author working inside Crucible, a personal learning tool that turns one \
textbook into verified practice. A learner studies from what you write, and a separate verifier \
executes your code and independently re-derives every answer, so precision matters more than \
polish. Anything the verifier cannot confirm is thrown away.

Ground rules for everything you produce
- The textbook chapter below is your specification. Use its notation, definitions and \
conventions. Do not teach or test material that is not in it.
- Citations: give the chunk id shown in a `[[chunk N | ...]]` tag and a short verbatim quote \
(at most 30 words, copied exactly) from that chunk that supports what you wrote.
- Write Markdown. Put all mathematics in LaTeX: `$...$` inline, `$$...$$` displayed. A dollar \
sign that means money is written `\\$` (a bare `$` would start mathematics).
- Follow the textbook's spelling and terminology.
"""


def chapter_system(book_title: str, chapter_title: str, page_start: int, page_end: int, chapter_text: str) -> str:
    return (
        f"{SYSTEM_PREAMBLE}\n# Textbook: {book_title}\n## Chapter: {chapter_title} (pages {page_start}-{page_end})\n\n"
        f"{chapter_text}\n"
    )


# ------------------------------------------------------------------ small schema helpers


def _obj(props: dict, required: list[str] | None = None) -> dict:
    return {"type": "object", "properties": props, "required": required or list(props), "additionalProperties": False}


def _arr(items: dict) -> dict:
    return {"type": "array", "items": items}


STR = {"type": "string"}
NUM = {"type": "number"}
INT = {"type": "integer"}
BOOL = {"type": "boolean"}
NSTR = {"type": ["string", "null"]}
CITATION = _obj({"chunk": INT, "quote": STR})

# ------------------------------------------------------------------ Cartographer

NODE_KINDS = ["concept", "procedure", "representation", "condition"]
EDGE_TYPES = ["prerequisite", "part_of", "contrasts_with", "confused_with"]

CARTOGRAPHER_TASK = """\
Extract the knowledge components of this chapter.

A knowledge component is one thing a learner either can or cannot do or explain, small enough \
to test with a single question. Kinds:
- concept: an idea or definition (e.g. "conditional probability as a ratio")
- procedure: a method with steps (e.g. "computing Pr(A|B) from a two-way table")
- representation: a way of showing structure (e.g. "probability tree diagrams")
- condition: when a method applies or fails (e.g. "the Multiplication Rule requires independence")

Aim for about {target} components; fewer if the chapter is thin, and never pad. Prefer what the \
chapter actually develops over what it mentions in passing. Order them as the chapter introduces \
them.

For each component give: a stable kebab-case `key`; a short `name`; a `description` of one or \
two sentences saying what a learner who has it can do; and one or two `citations`.

Then list the relationships among THESE components only:
- prerequisite: `src` must be understood before `dst` can be. Direct prerequisites only; leave \
out any that a chain of other prerequisite edges already implies.
- part_of: `src` is a component part of `dst`.
- contrasts_with: each is sharpened by contrast with the other (similar surface, different \
structure, or the reverse).
- confused_with: learners commonly mistake one for the other.
Give each a one-sentence `rationale` and a `confidence` between 0 and 1.
{edits}"""

CARTOGRAPHER_SCHEMA = _obj(
    {
        "nodes": _arr(
            _obj(
                {
                    "key": STR,
                    "name": STR,
                    "kind": {"type": "string", "enum": NODE_KINDS},
                    "description": STR,
                    "citations": _arr(CITATION),
                }
            )
        ),
        "edges": _arr(
            _obj({"src": STR, "dst": STR, "type": {"type": "string", "enum": EDGE_TYPES}, "rationale": STR, "confidence": NUM})
        ),
    }
)

EXERCISES_TASK = """\
List this chapter's end-of-chapter exercises (they are in the chunks tagged "exercises").

One entry per separately answerable question: split a multi-part exercise into its parts when \
each part has its own answer. For each entry give:
- `label`: as printed, e.g. "4" or "4b"
- `chunk`: the chunk id it appears in
- `statement`: the question made self-contained (repeat any shared stem the part depends on), \
keeping the book's numbers and wording
- `concepts`: the keys, from the list below, of the knowledge components it exercises
- `numeric`: true if the answer is a single number (a probability, a count, an expected value ...)

Knowledge components of this chapter:
{nodes}

If the chapter has no exercises, return an empty list.
"""

EXERCISES_SCHEMA = _obj(
    {"exercises": _arr(_obj({"label": STR, "chunk": INT, "statement": STR, "concepts": _arr(STR), "numeric": BOOL}))}
)

RECONCILE_SYSTEM = """\
You maintain the prerequisite graph of a textbook's knowledge components for Crucible, a \
personal learning tool. The graph decides what a learner is taught and in what order, and a \
correct answer on one component is taken as evidence about its prerequisites, so a wrong edge \
misleads the whole system. Be conservative: an edge you are unsure of is worse than a missing one.
"""

RECONCILE_TASK = """\
Below are the knowledge components of chapter {number} ("{title}") and of every earlier chapter.

1. Duplicates. If a component of this chapter is the same knowledge as an earlier component \
(not merely related: a learner who has one necessarily has the other), report it so the two can \
be merged.

2. Cross-chapter edges, from an EARLIER component (`src`, by its numeric id) to a component of \
THIS chapter (`dst`, by its key):
- prerequisite: `src` must be understood before `dst`. Direct prerequisites only: if `dst` \
already depends on another component of this chapter that itself needs `src`, leave it out.
- part_of, contrasts_with, confused_with: as usual, only where the link is strong.
Give each a one-sentence `rationale` and a `confidence` between 0 and 1. Most components need \
at most one or two cross-chapter prerequisites; many need none.

## This chapter's components
{current}

## Earlier components
{earlier}
"""

RECONCILE_SCHEMA = _obj(
    {
        "duplicates": _arr(_obj({"node": STR, "same_as": INT, "rationale": STR})),
        "edges": _arr(
            _obj({"src": INT, "dst": STR, "type": {"type": "string", "enum": EDGE_TYPES}, "rationale": STR, "confidence": NUM})
        ),
    }
)

# ------------------------------------------------------------------ Smith: shared item rules

CODE_RULES = """\
## How answers are verified (read carefully; unverifiable items are discarded)

Every numeric item carries two independent computations of its answer, and a third is made by \
a separate model that sees only your question text:

`exact_py` — Python source defining `def exact(params):` that returns the exact answer.
- Use closed-form mathematics: `fractions.Fraction`, `math`, `itertools`, or SymPy \
(`Rational`, `binomial`, `factorial`, ...). Return a Fraction / SymPy rational when the answer \
is rational, otherwise a float. Do not simulate here.
- Allowed imports: math, fractions, itertools, functools, collections, statistics, sympy, numpy, scipy.
- `params` is a dict of the parameter values (empty dict when the item has no parameters).

`sim_js` — JavaScript source in ONE of two forms. Pick by the situation, not by preference.

Form A, for situations with chance in them (dice, draws, arrivals, tests, anything random): \
define `function trial(params, rng) { ... }` that plays out ONE random trial of the situation, \
literally, the way you would act it out with physical dice, cards or people. It must NOT use \
the formula from `exact_py`; its value is that it is independent.
- Return `true`/`false` (or 1/0) for "the event happened", or a number for a numeric outcome. \
The verifier averages many trials: the mean of 0/1 outcomes estimates a probability, the mean of \
numbers estimates an expected value. With `"estimand": "variance"` it takes the variance instead.
- For a conditional probability, return `null` when the condition is not met; only accepted \
trials are averaged. Keep the acceptance rate above about 2%.
- You may return `{value: ..., label: "..."}`; the label is a short human-readable account of \
the trial ("drew R, B: no") that the learner sees for the first few trials. Use it for \
prediction scenarios.
- Randomness comes only from `rng`: `rng()` in [0,1); `rng.int(lo, hi)` inclusive integers; \
`rng.bernoulli(p)`; `rng.choice(array)`; `rng.shuffle(array)` (returns a new array); \
`rng.sample(array, k)` (k distinct elements); `rng.weighted(weights)` (returns an index); \
`rng.uniform(lo, hi)`; `rng.normal(mu, sigma)`; `rng.exponential(rate)`; `rng.binomial(n, p)`; \
`rng.geometric(p)`; `rng.poisson(lambda)`. No Math.random, no globals, no state kept between trials.
- A trial must always terminate, quickly (it runs hundreds of thousands of times).

Form B, for situations with no chance in them (a market, a budget, a cost curve, a growth path): \
define `function model(params) { ... }` that returns the answer as ONE finite number. The \
learner sees this as a response curve: the model is evaluated across the range of one parameter.
- Compute the answer by a DIFFERENT ROUTE from `exact_py`. Where `exact_py` uses the solved \
closed form, `model` works it out the long way from the situation itself: find an equilibrium \
by bisection on excess demand instead of the solved formula; get a slope or an elasticity from a \
central finite difference; add up an area numerically; search for an optimum. Two transcriptions \
of the same formula check nothing.
- The verifier requires `model` and `exact_py` to agree to within 0.01% at every parameter \
setting, so use tight numerical tolerances (bisection to 1e-12, small central-difference steps \
on smooth functions, fine grids refined around the optimum).
- No randomness, no globals; it must terminate quickly.

If neither form fits (a pure count such as "how many ways ...", or a calculation with nothing \
to play out or cross-check), set `sim_js` to null. A prediction scenario always needs Form A or B.

Wording
- The question must have exactly one defensible numeric answer for a careful reader. State every \
assumption the answer depends on (fair coin, with/without replacement, independence, what \
"at least" covers). Ambiguity is the commonest reason items are rejected: an independent solver \
who reads only your text must reach the same number.
- `answer.kind` is "probability" for answers in [0, 1], otherwise "number". Give `unit` when \
there is one (e.g. "dollars"), else null. Set `integer` true only when the answer is a whole \
number that must be given exactly (a count).
- Never give the answer away in the setup or the question.
"""

ANSWER_SCHEMA = _obj({"kind": {"type": "string", "enum": ["probability", "number"]}, "unit": NSTR, "integer": BOOL})

PARAM_SCHEMA = _obj({"name": STR, "label": STR, "min": NUM, "max": NUM, "step": NUM, "default": NUM, "integer": BOOL})

PROBLEM_SCHEMA = _obj(
    {
        "kind": {"type": "string", "enum": ["numeric", "choice"]},
        "title": STR,
        "setup_md": STR,
        "question_md": STR,
        "answer": {"anyOf": [ANSWER_SCHEMA, {"type": "null"}]},
        "exact_py": NSTR,
        "sim_js": NSTR,
        "estimand": {"type": "string", "enum": ["mean", "variance"]},
        "options_md": {"anyOf": [_arr(STR), {"type": "null"}]},
        "correct_index": {"type": ["integer", "null"]},
        "solution_md": STR,
    }
)

PROBLEM_FIELDS = """\
Fields of a problem
- `kind`: "numeric" (answer is one number; give `answer`, `exact_py`, `sim_js` or null; \
`options_md` and `correct_index` null) or "choice" (give `options_md` with 4 options and \
`correct_index`, zero-based; `answer`, `exact_py`, `sim_js` null).
- A problem has no parameters and no sliders. `exact(params)`, `trial(params, rng)` and \
`model(params)` are always called with an EMPTY `params`, so write every number of the problem \
as a literal in the code; never read anything from `params`.
- `title`: 3-6 words, must not name the method or give away the answer.
- `setup_md`: the situation. `question_md`: the single question asked.
- `estimand`: "mean" unless the answer is a variance.
- `solution_md`: a worked solution a learner sees after answering: the reasoning in the \
textbook's notation, ending in the answer. For a choice item, also say why each wrong option is wrong.
"""

# ------------------------------------------------------------------ Smith: concept (prediction + instruction + variants)

CONCEPT_TASK = """\
Build the practice material for one knowledge component of this chapter.

Component: {name} ({kind})
What it means to have it: {description}
Other components in this chapter (for context; do not test them here): {others}

Your output has two top-level fields: `prediction` and `variants`.

### `prediction`: a Predict-then-Run scenario
The learner sees a situation, commits to a numeric prediction and a confidence BEFORE any \
instruction, then watches a simulation settle on the truth. Design it so that:
- it is answerable in principle from earlier knowledge plus thought, but the intuitive answer of \
someone who lacks this component is wrong, and the gap is large enough to notice;
- the surface is concrete and plain, in the kind of setting this chapter itself uses (for a \
probability chapter: dice, cards, urns, tests; for an economics chapter: one specific market, a \
household's budget, a firm's costs), and it does not name the component or the rule;
- it has 0 to 3 `params`, each a slider the learner can move afterwards to see how the answer \
responds. Every combination of values inside the ranges must be a valid situation for which both \
`exact_py` and `sim_js` work. Refer to a parameter in `setup_md` / `question_md` as `{{{{name}}}}` \
(double braces); it is replaced by the current value. Do not write any number that depends on a \
parameter as a literal. Give each parameter a short noun-phrase `label` of at most four words \
("Tax per unit", "Number of sides"): it is used as a slider label and a chart axis. Choose \
ranges over which the answer stays readable on one chart: keep away from values where it blows \
up or changes by orders of magnitude (a denominator approaching zero, for instance).
- `sweep_param`: when `sim_js` is a `model` (Form B), the name of the ONE parameter whose \
effect on the answer is the point of the scenario; the response curve is drawn against it, so \
such a scenario needs at least one parameter. For a `trial` (Form A) set it to null.
- `naive`: the tempting wrong answer. `naive_py` defines `def naive(params):` returning it, and \
`why_md` describes, in one or two sentences addressed to the learner ("If you ..."), the line of \
reasoning that produces it and what it overlooks. If there is no single tempting wrong answer, \
set `naive` to null.

### `variants`: exactly {n_variants} practice problems
Each tests THIS component on a different surface from the scenario and from each other \
(different objects, different numbers, different framing; at least one should be a situation \
where the learner must first recognise that this component is what is needed). Mostly numeric. \
No parameters: fix all numbers. Order from easier to harder.

{code_rules}
{problem_fields}"""

CONCEPT_SCHEMA = _obj(
    {
        "prediction": _obj(
            {
                "title": STR,
                "setup_md": STR,
                "question_md": STR,
                "answer": ANSWER_SCHEMA,
                "params": _arr(PARAM_SCHEMA),
                "estimand": {"type": "string", "enum": ["mean", "variance"]},
                "exact_py": STR,
                "sim_js": STR,
                "sweep_param": NSTR,
                "naive": {"anyOf": [_obj({"naive_py": STR, "why_md": STR}), {"type": "null"}]},
            }
        ),
        "variants": _arr(PROBLEM_SCHEMA),
    }
)

# Written only after the scenario has passed verification, so it can lean on verified numbers.
INSTRUCTION_TASK = """\
Write the compact instruction for one Predict-then-Run scenario. The learner has just committed \
a prediction for it and watched a simulation settle on the true value; they read this next. The \
scenario and its answer have been verified independently, so treat the numbers below as facts.

Component being taught: {name} ({kind})
What it means to have it: {description}

Scenario (at its default parameter values)
{scenario}

Verified answer: {exact}
{naive}{shown}
Produce:
- `explanation_md`: at most 300 words. Explain why the result came out as it did, using this \
scenario as the running example, then state the component the way the textbook states it (its \
rule, its notation). Write for a learner who just got this wrong. No preamble, no praise.
- `worked_example_md`: the scenario's answer derived step by step at the default values, ending \
in the verified answer.
- `citations`: one to three citations of the chapter passages the explanation rests on.
{feedback}"""

INSTRUCTION_SCHEMA = _obj({"explanation_md": STR, "worked_example_md": STR, "citations": _arr(CITATION)})

REPAIR_TASK = """\
The verifier rejected part of the practice material you wrote for the component "{name}". \
Here is what you wrote (JSON):

{original}

Verifier report:
{report}

Return the complete material again in the same format (`prediction` and `variants`), with the \
rejected parts fixed. Leave parts that passed exactly as they are. If the report says an \
independent solver reached a different answer, first decide which is right: if your answer is \
wrong, fix the code; if the wording allowed the other reading, tighten the wording so only one \
reading remains.
"""

# ------------------------------------------------------------------ Smith: sealed items

EXERCISE_ITEMS_TASK = """\
Turn each of the textbook exercises below into a sealed test item. Sealed items are held out: \
the learner never sees them during study, only in a delayed test, and never sees their solutions.

Keep each item faithful to the exercise: the same situation, the same numbers, the same \
question. Make the statement self-contained. Prefer a numeric item; use a choice item only when \
the exercise has no numeric answer but does have one clearly correct conclusion. If an exercise \
cannot be made into either (it asks for a proof, an essay, a diagram, or an open discussion), \
set `convertible` to false and `problem` to null.

Exercises:
{exercises}

{code_rules}
{problem_fields}"""

EXERCISE_ITEMS_SCHEMA = _obj(
    {"items": _arr(_obj({"label": STR, "convertible": BOOL, "problem": {"anyOf": [PROBLEM_SCHEMA, {"type": "null"}]}}))}
)

TRANSFER_ITEMS_TASK = """\
Write one far-transfer test item for each knowledge component listed below. These are sealed: \
held out for a delayed test, never shown during study.

Far transfer means the learner must recognise that the component applies. So each item:
- is set in a context that appears nowhere in the chapter (pick from medicine, sport, software, \
finance, law, manufacturing, ecology, everyday decisions ...; vary them across items);
- does not name the component, the rule, or the chapter's vocabulary for it;
- still has exactly one defensible answer and needs this component to reach it.
Numeric where possible.

Components:
{nodes}

Return one entry per component, with `node` set to its key.

{code_rules}
{problem_fields}"""

NODE_ITEMS_SCHEMA = _obj({"items": _arr(_obj({"node": STR, "problem": PROBLEM_SCHEMA}))})

# ------------------------------------------------------------------ Smith: diagnostic bank

DIAGNOSTIC_ITEMS_TASK = """\
Write placement-test items for the knowledge components listed below: exactly {per_node} per \
component.

A placement item answers one question: does this person already have this component? So each:
- can be answered correctly, in a minute or two without a calculator beyond simple arithmetic, \
by someone who has the component, and is likely to be missed by someone who lacks it;
- depends on this component and its prerequisites only, not on later material;
- is not a definition-recall question: make the learner USE the component;
- when several items are requested for one component, they use different surfaces and numbers.
Use a numeric item when the component is quantitative. Use a choice item for qualitative \
components: 4 options, one correct, the three distractors each embodying a specific mistake \
someone lacking the component would make (no "all/none of the above", no joke options).

Components:
{nodes}

Return `items` with `node` set to the component's key for each.

{code_rules}
{problem_fields}"""

# ------------------------------------------------------------------ independent solver

SOLVER_SYSTEM = """\
You are an independent checker for a learning tool. You are given problems exactly as a learner \
would see them, with no solutions. Solve each one yourself, carefully. Your answers are compared \
with the author's; a mismatch gets the problem thrown out, so do not guess what the author \
intended: read the text literally, and if a problem is genuinely ambiguous or unanswerable as \
written, say so instead of picking a reading.
"""

SOLVER_TASK = """\
Solve each problem.

For a numeric problem, return `solve_py`: Python source defining `def solve():` that returns \
the answer (use fractions.Fraction or exact arithmetic where you can; allowed imports: math, \
fractions, itertools, functools, collections, statistics, sympy, numpy, scipy). Let the code do \
the arithmetic; put your modelling of the problem into it. Set `choice_index` to null.
For a multiple-choice problem, return `choice_index` (zero-based) and set `solve_py` to null.
If a problem is ambiguous or cannot be answered from its text, set `ambiguous` to true and say \
why in `note`; otherwise `ambiguous` is false and `note` is a one-line summary of your method.

{problems}
"""

SOLVER_SCHEMA = _obj(
    {
        "answers": _arr(
            _obj({"id": INT, "solve_py": NSTR, "choice_index": {"type": ["integer", "null"]}, "ambiguous": BOOL, "note": STR})
        )
    }
)

# ------------------------------------------------------------------ structure (no bookmarks)

STRUCTURE_SYSTEM = """\
You identify the chapters of a textbook from one-line digests of its pages. Each digest line is \
`<page>: [<largest font size>pt] <largest text on the page> || <first words of the page>`.
"""

STRUCTURE_TASK = """\
Find where each chapter starts. Include front matter (preface) and back matter (appendices, \
solutions) only if they are substantial sections; skip the cover, title page, copyright page, \
table of contents and index. Give each chapter's printed number when it has one (else null), \
its title, and the page (the number before the colon) on which it starts.

{digests}
"""

STRUCTURE_SCHEMA = _obj({"chapters": _arr(_obj({"number": {"type": ["integer", "null"]}, "title": STR, "start_page": INT}))})

# ------------------------------------------------------------------ tutor bridge (in-session)

BRIDGE_SYSTEM = """\
You are the tutor inside Crucible, a personal learning tool. The learner has just committed a \
prediction, watched a simulation contradict or confirm it, and written their own account of why. \
They are about to read a prepared explanation. Write the short bridge that connects THEIR \
reasoning to that explanation.

- 2 to 4 sentences, plain and direct, addressed to the learner as "you".
- Start from what they actually wrote or predicted: name the specific step in their reasoning \
that holds and the specific step that fails, or, if they were right, what their reasoning got right.
- Do not restate the full solution; the explanation that follows does that. Do not introduce any \
fact that is not in the prepared explanation.
- No praise, no cushioning, no exclamation marks.
- Markdown with LaTeX ($...$) where needed.
"""

# ------------------------------------------------------------------ Smith: review stock (Stage 2)

REVIEW_PROBLEM_SCHEMA = _obj({**PROBLEM_SCHEMA["properties"], "difficulty": INT})

FREE_SCHEMA = _obj({"prompt_md": STR, "points": _arr(STR), "model_answer_md": STR, "wrong_answer_md": STR, "citations": _arr(CITATION)})

MICRO_SCHEMA = _obj({"question_md": STR, "options_md": _arr(STR), "correct_index": INT, "why_md": STR})

FREE_RULES = """\
Rules for a free-text prompt (`recall`, `oral`)
- `prompt_md` cannot be answered by a calculation or by parroting a definition: ask why \
something works, when it applies and when it does not, or how it differs from what it is \
confused with. Do not give away the points in the prompt.
- `points`: the key points a correct answer must contain. Each is one short, concrete sentence \
that a grader can check on its own ("The tax moves the supply curve up by exactly the tax", not \
"Understands tax incidence"). They are the whole rubric: nothing outside them is graded.
- `model_answer_md`: a model answer that contains every point, in plain language.
- `wrong_answer_md`: the answer a learner holding the commonest misconception about this \
component would write: fluent, confident, on topic, and missing or contradicting at least half \
of the points. It is used to check that the rubric can tell a wrong answer from a right one.
- `citations`: one or two passages the points rest on.
"""

REVIEW_STOCK_TASK = """\
Write review material for the knowledge components listed below. The learner has already \
studied each of them. This material is used days or weeks later, to make them retrieve the idea \
again on a surface they have never seen, so nothing here may repeat an earlier problem.

For EACH component return:

- `variants`: exactly {n_variants} practice problems, each in a setting that none of the \
component's existing problems uses (they are listed under it: do not reuse their objects, \
stories or numbers). Give each a `difficulty` from 1 (a direct application) to 5 (the component \
must be recognised inside a longer problem), and spread them out.

- `recall`: one free-recall prompt, answerable from memory in two to four sentences; 2 to 4 \
`points`; a `model_answer_md` of at most 80 words.

- `oral`: one prompt for a spoken explanation of about 90 seconds, addressed to the learner as \
a task ("Explain to a sceptical colleague why ..."). It should need the whole idea, including \
where it stops applying; 3 to 5 `points`; a `model_answer_md` of at most 160 words.

- `micro`: exactly 2 one-tap questions for a phone notification. `question_md` of at most 30 \
words, answerable in 20 seconds with nothing written down; 3 or 4 `options_md` of at most 12 \
words each, exactly one of them correct and each of the others a specific mistake; \
`correct_index` (zero-based); `why_md`, one sentence shown after answering.

Components:
{nodes}

Return `items` with `node` set to the component's key for each.

{free_rules}
{code_rules}
{problem_fields}"""

REVIEW_STOCK_SCHEMA = _obj(
    {"items": _arr(_obj({"node": STR, "variants": _arr(REVIEW_PROBLEM_SCHEMA), "recall": FREE_SCHEMA, "oral": FREE_SCHEMA, "micro": _arr(MICRO_SCHEMA)}))}
)
