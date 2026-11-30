"""The learner model behind the adaptive diagnostic.

A Bayesian network over the prerequisite graph. Each knowledge component v has a hidden
mastery bit m_v. Prior (noisy-AND over prerequisites):

    P(m_v = 1 | every prerequisite mastered) = b_chapter(v)
    P(m_v = 1 | some prerequisite missing)   = leak      (small: you rarely know the
                                                           advanced thing without its basis)

b_chapter is itself unknown, one rate per chapter with a flat Beta prior: "how much of this
chapter does this person already know?". It is what lets a handful of answers speak for a
whole chapter: three correct answers on advanced nodes of a chapter pull its rate up and
the untested nodes with it; one miss keeps them in doubt.

Each answer on an item for v is evidence about m_v, BKT-style with per-item slip and guess:

    P(correct | m_v = 1) = 1 - slip        P(correct | m_v = 0) = guess

That is all it takes for the two inferences the design asks for: a correct answer on an
advanced node raises belief in everything beneath it, and a wrong answer on a basic node
lowers belief in everything built on it.

Inference is Gibbs sampling over many parallel chains (exact inference is intractable on a
general DAG; a few hundred binary nodes sample in well under a second). Plain single-site
Gibbs gets stuck here: "knows the advanced node, so knows the whole chain beneath it" and
"lucky guess, knows none of it" are far apart, one flip at a time. So the chains run at
several leak levels at once and swap states between neighbouring levels (parallel
tempering): the high-leak chains cross between explanations freely and feed the true-leak
chains, whose samples are the ones used.

The posterior samples also give the question-selection rule directly: for each candidate
question, reweight the samples by each possible outcome and measure how much the total
uncertainty over all nodes would fall on average (expected information gain). Ask the best.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

RATE_PRIOR = (1.0, 1.0)  # Beta prior on each chapter's "share already known"
LEAK = 0.03
LEAK_LADDER = (1.0, 2.5, 6.0, 14.0)  # tempering levels, as multiples of the leak
CLEARED = 0.90
NOT_MASTERED = 0.25

# Likelihoods. A confident wrong-knower is rarer than a hesitant lucky guesser, so the
# confidence tap scales the guess rate of a correct answer.
SLIP = 0.15
GUESS_NUMERIC = 0.04
GUESS_CHOICE = 0.20
CONF_GUESS_SCALE = {1: 1.6, 2: 1.0, 3: 0.5}
DONT_KNOW = (0.05, 1.0)  # P("I don't know" | mastered), P(... | not mastered), up to a constant


def state_of(p: float | None) -> str:
    if p is None:
        return "unknown"
    if p >= CLEARED:
        return "cleared"
    if p <= NOT_MASTERED:
        return "not_mastered"
    return "borderline"


def likelihoods(kind: str, correct: bool, confidence: int | None = 2, dont_know: bool = False, n_options: int = 4) -> tuple[float, float]:
    """(P(response | mastered), P(response | not mastered))."""
    if dont_know:
        return DONT_KNOW
    guess = GUESS_CHOICE * 4 / max(2, n_options) if kind == "choice" else GUESS_NUMERIC
    if correct:
        guess = min(0.6, guess * CONF_GUESS_SCALE.get(confidence or 2, 1.0))
        return 1 - SLIP, guess
    return SLIP, 1 - guess


@dataclass
class Candidate:
    node_id: int
    kind: str = "numeric"
    n_options: int = 4


class DiagnosticModel:
    def __init__(
        self,
        node_ids: list[int],
        prereq_edges: list[tuple[int, int]],
        *,
        groups: dict[int, int] | None = None,
        chains: int = 256,
        seed: int = 0,
        leak: float = LEAK,
        prior: tuple[float, float] = RATE_PRIOR,
    ):
        self.ids = list(node_ids)
        self.index = {n: i for i, n in enumerate(self.ids)}
        n = len(self.ids)
        self.n = n
        self.prior = prior
        # Group (chapter) of each node, as a dense index.
        keys = sorted({(groups or {}).get(nid, 0) for nid in self.ids})
        gindex = {k: i for i, k in enumerate(keys)}
        self.group = np.array([gindex[(groups or {}).get(nid, 0)] for nid in self.ids], dtype=int)
        self.n_groups = len(keys)
        self.members = [np.where(self.group == g)[0] for g in range(self.n_groups)]
        self.parents: list[list[int]] = [[] for _ in range(n)]
        self.children: list[list[int]] = [[] for _ in range(n)]
        for a, b in prereq_edges:
            if a in self.index and b in self.index and a != b:
                ia, ib = self.index[a], self.index[b]
                if ia not in self.parents[ib]:
                    self.parents[ib].append(ia)
                    self.children[ia].append(ib)
        self.order = self._topological()
        self.rng = np.random.default_rng(seed)
        self.chains = chains
        self.levels = [min(0.45, leak * m) for m in LEAK_LADDER]
        self.total = chains * len(self.levels)
        # Chain k of level t is row t * chains + k; the first `chains` rows are the real model.
        self.leak_vec = np.repeat(np.array(self.levels), chains)
        self._log_leak = np.log(self.leak_vec)
        self._log_1leak = np.log1p(-self.leak_vec)
        self.llr = np.zeros(n)  # sum over answers of log P(r | m=1) - log P(r | m=0)
        # Node indices whose uncertainty question selection tries to reduce (None: all of them).
        self.focus: np.ndarray | None = None
        self.B = np.clip(self.rng.beta(prior[0], prior[1], size=(self.total, self.n_groups)), 0.03, 0.97)
        self.X = self._prior_sample()
        self.samples = self.X[:chains].copy()
        self._sweep_no = 0
        self.run(sweeps=60, keep=10)

    # ------------------------------------------------------------------ structure

    def _topological(self) -> list[int]:
        indeg = [len(p) for p in self.parents]
        todo = [i for i in range(self.n) if indeg[i] == 0]
        out = []
        while todo:
            v = todo.pop()
            out.append(v)
            for c in self.children[v]:
                indeg[c] -= 1
                if indeg[c] == 0:
                    todo.append(c)
        if len(out) != self.n:  # a cycle slipped through: fall back to index order
            out = list(range(self.n))
        return out

    def _prior_sample(self) -> np.ndarray:
        X = np.zeros((self.total, self.n), dtype=bool)
        for v in self.order:
            ok = X[:, self.parents[v]].all(axis=1) if self.parents[v] else np.ones(self.total, dtype=bool)
            p = np.where(ok, self.B[:, self.group[v]], self.leak_vec)
            X[:, v] = self.rng.random(self.total) < p
        return X

    def _eligible(self, X: np.ndarray, v: int) -> np.ndarray:
        pa = self.parents[v]
        return X[:, pa].all(axis=1) if pa else np.ones(X.shape[0], dtype=bool)

    def _resample_rates(self) -> None:
        """b_g | X ~ Beta(a + #on, b + #off) over the group's nodes whose prerequisites are all on."""
        X = self.X
        a0, b0 = self.prior
        for g, idx in enumerate(self.members):
            on = np.zeros(self.total)
            off = np.zeros(self.total)
            for v in idx:
                el = self._eligible(X, v)
                on += el & X[:, v]
                off += el & ~X[:, v]
            self.B[:, g] = np.clip(self.rng.beta(a0 + on, b0 + off), 0.03, 0.97)

    def _swap_levels(self) -> None:
        """Replica exchange between neighbouring leak levels. Only the leak terms of the
        log-probability differ between levels, and they depend on a state only through how
        many nodes are on (or off) while a prerequisite is missing."""
        X = self.X
        leak_on = np.zeros(self.total)
        leak_off = np.zeros(self.total)
        for v in range(self.n):
            if not self.parents[v]:
                continue
            missing = ~X[:, self.parents[v]].all(axis=1)
            leak_on += missing & X[:, v]
            leak_off += missing & ~X[:, v]
        C = self.chains
        start = self._sweep_no % 2
        for t in range(start, len(self.levels) - 1, 2):
            i = np.arange(t * C, (t + 1) * C)
            j = i + C
            log_a = (leak_on[j] - leak_on[i]) * (self._log_leak[i] - self._log_leak[j]) + (leak_off[j] - leak_off[i]) * (
                self._log_1leak[i] - self._log_1leak[j]
            )
            swap = np.log(self.rng.random(C)) < log_a
            a, b = i[swap], j[swap]
            X[a], X[b] = X[b].copy(), X[a].copy()
            self.B[a], self.B[b] = self.B[b].copy(), self.B[a].copy()
            leak_on[a], leak_on[b] = leak_on[b].copy(), leak_on[a].copy()
            leak_off[a], leak_off[b] = leak_off[b].copy(), leak_off[a].copy()

    # ------------------------------------------------------------------ evidence + inference

    def observe(self, node_id: int, p_given_mastered: float, p_given_not: float) -> None:
        i = self.index.get(node_id)
        if i is not None:
            self.llr[i] += np.log(max(p_given_mastered, 1e-9)) - np.log(max(p_given_not, 1e-9))

    def run(self, sweeps: int = 40, keep: int = 10) -> None:
        """Gibbs sweeps with replica exchange; the last `keep` sweeps of the true-leak chains
        become the posterior sample."""
        X = self.X
        kept = []
        log_leak = self._log_leak
        log_1leak = self._log_1leak
        prior0 = log_leak - log_1leak
        for s in range(sweeps):
            B = self.B
            log_b = np.log(B)
            log_1b = np.log1p(-B)
            on_term = log_b - log_leak[:, None]  # log P(child on | all parents on) / P(child on | not)
            off_term = log_1b - log_1leak[:, None]
            u = self.rng.random((self.n, self.total))
            for v in self.order:
                g = self.group[v]
                pa = self.parents[v]
                ok = X[:, pa].all(axis=1) if pa else True
                logit = np.where(ok, log_b[:, g] - log_1b[:, g], prior0) + self.llr[v]
                for c in self.children[v]:
                    gc = self.group[c]
                    others = [w for w in self.parents[c] if w != v]
                    rest_on = X[:, others].all(axis=1) if others else True
                    term = np.where(X[:, c], on_term[:, gc], off_term[:, gc])
                    logit = logit + np.where(rest_on, term, 0.0)
                X[:, v] = u[v] < 1.0 / (1.0 + np.exp(-logit))
            self._resample_rates()
            self._sweep_no += 1
            self._swap_levels()
            if s >= sweeps - keep:
                kept.append(X[: self.chains].copy())
        self.samples = np.concatenate(kept, axis=0)

    def marginals(self) -> np.ndarray:
        """P(mastered) per node, shrunk slightly so a finite sample never claims certainty."""
        s = self.samples
        return (s.sum(axis=0) + 0.5) / (s.shape[0] + 1.0)

    def marginal_map(self) -> dict[int, float]:
        m = self.marginals()
        return {nid: float(m[i]) for nid, i in self.index.items()}

    # ------------------------------------------------------------------ question selection

    @staticmethod
    def _entropy(p: np.ndarray) -> np.ndarray:
        p = np.clip(p, 1e-6, 1 - 1e-6)
        return -(p * np.log2(p) + (1 - p) * np.log2(1 - p))

    def expected_gain(self, candidates: list[Candidate], focus: np.ndarray | None = None) -> np.ndarray:
        """Expected reduction, in bits, of the summed uncertainty over the focus nodes (all
        nodes by default) from asking one question on each candidate node."""
        if not candidates:
            return np.zeros(0)
        full = self.samples.astype(np.float32)  # S x N
        S = full.shape[0]
        cols = np.array([self.index[c.node_id] for c in candidates])
        Mv = full[:, cols]  # S x K
        focus = self.focus if focus is None else focus
        M = full if focus is None else full[:, focus]
        pm = np.array([likelihoods(c.kind, True, 2, n_options=c.n_options) for c in candidates], dtype=np.float32)  # K x 2
        w_correct = Mv * pm[:, 0] + (1 - Mv) * pm[:, 1]  # S x K
        w_wrong = 1.0 - w_correct
        h_now = self._entropy((M.sum(axis=0) + 0.5) / (S + 1.0)).sum()

        def after(W: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            tot = W.sum(axis=0)  # K
            marg = (W.T @ M + 0.5 * (tot / S)[:, None]) / (tot + tot / S)[:, None]  # K x N
            return tot / S, self._entropy(marg).sum(axis=1)

        p_c, h_c = after(w_correct)
        p_w, h_w = after(w_wrong)
        return np.maximum(0.0, h_now - (p_c * h_c + p_w * h_w))
