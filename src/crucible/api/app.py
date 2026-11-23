"""FastAPI application: the JSON API under /api and the built web UI everywhere else."""

from __future__ import annotations

import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .. import __version__
from ..db import get_db
from ..jobs import JobRunner
from . import books, graph, learn, stage3, study, tests


def web_dist() -> Path | None:
    """The built web UI: $CRUCIBLE_WEB_DIST, or web/dist in a source checkout."""
    cands = []
    if os.environ.get("CRUCIBLE_WEB_DIST"):
        cands.append(Path(os.environ["CRUCIBLE_WEB_DIST"]))
    cands.append(Path(__file__).resolve().parents[3] / "web" / "dist")
    for c in cands:
        if (c / "index.html").exists():
            return c
    return None


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.runner = JobRunner(get_db())
    app.state.runner.recover()
    yield
    for t in list(app.state.runner.tasks.values()) + list(app.state.runner.timers.values()):
        t.cancel()


def create_app() -> FastAPI:
    app = FastAPI(title="Crucible", version=__version__, lifespan=lifespan)
    for r in (books.router, study.router, tests.router, graph.router, learn.router, stage3.router):
        app.include_router(r)

    @app.get("/api/{rest:path}", include_in_schema=False)
    def api_not_found(rest: str):
        raise HTTPException(404, f"no such endpoint: /api/{rest}")

    dist = web_dist()
    if dist is not None:
        if (dist / "assets").is_dir():
            app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            # Real files (favicon, fonts ...) are served as-is; every other path is a client-side
            # route and gets index.html.
            target = (dist / path).resolve()
            if path and target.is_file() and dist.resolve() in target.parents:
                return FileResponse(target)
            return FileResponse(dist / "index.html", headers={"Cache-Control": "no-cache"})

    else:

        @app.get("/", include_in_schema=False)
        def no_ui():
            return JSONResponse(
                {"detail": "The API is running, but the web UI has not been built. Run `npm install && npm run build` in web/, then restart."}
            )

    return app


app = create_app()
