"""Crucible: a personal ultra-learning tool built on the Claude Agent SDK."""

import os as _os

__version__ = "0.1.0"

# Keep BLAS single-threaded. The server forks sandbox processes from its event loop while the
# learner model does linear algebra in a worker thread; OpenBLAS's fork handler then waits for
# its own thread pool and the whole process deadlocks. The matrices here are small, so one
# thread costs nothing. This must run before NumPy is first imported.
for _var in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    _os.environ.setdefault(_var, "1")


def main() -> None:
    from .cli import app

    app()
