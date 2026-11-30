"""The memory model's parameters: fitted to the learner's own reviews, or py-fsrs's defaults
(see learner/fit.py). Fitting is manual only, from the System page or `crucible fit`."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException

from ..learner import fit as fit_mod
from .common import db

router = APIRouter(prefix="/api")


@router.get("/memory-model")
def memory_model() -> dict:
    return fit_mod.status(db())


async def _off_loop(fn) -> dict:
    # A fit takes seconds to minutes of PyTorch, and a replay touches every node: neither runs
    # on the event loop.
    try:
        return await asyncio.to_thread(fn, db())
    except fit_mod.FitError as e:
        raise HTTPException(e.status, str(e)) from e


@router.post("/memory-model/fit")
async def fit_memory_model() -> dict:
    return await _off_loop(fit_mod.fit)


@router.post("/memory-model/reset")
async def reset_memory_model() -> dict:
    return await _off_loop(fit_mod.reset)
