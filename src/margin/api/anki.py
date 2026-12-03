"""Migrating from Anki (docs/api.md, "Questions: migrating from Anki"; cards/anki.py)."""

from __future__ import annotations

from fastapi import APIRouter

router = APIRouter(prefix="/api")
