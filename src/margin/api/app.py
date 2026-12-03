"""FastAPI application: the JSON API under /api and the built web UI everywhere else."""

from __future__ import annotations

import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from .. import __version__, access
from ..db import get_db
from ..jobs import JobRunner
from . import books, configure, graph, learn, memory, offline, onboarding, reader, stage3, stage4, study, tests
from . import anki as anki_api
from . import cards as cards_api
from . import questions as questions_api


def web_dist() -> Path | None:
    """The built web UI: $MARGIN_WEB_DIST, or web/dist in a source checkout."""
    cands = []
    if os.environ.get("MARGIN_WEB_DIST"):
        cands.append(Path(os.environ["MARGIN_WEB_DIST"]))
    cands.append(Path(__file__).resolve().parents[3] / "web" / "dist")
    for c in cands:
        if (c / "index.html").exists():
            return c
    return None


@asynccontextmanager
async def lifespan(app: FastAPI):
    import asyncio

    app.state.runner = JobRunner(get_db())
    app.state.runner.recover()
    pusher = asyncio.create_task(stage4.push_loop())
    yield
    pusher.cancel()
    for t in list(app.state.runner.tasks.values()) + list(app.state.runner.timers.values()):
        t.cancel()


def create_app() -> FastAPI:
    app = FastAPI(title="Margin", version=__version__, lifespan=lifespan)
    for r in (books.router, study.router, tests.router, graph.router, learn.router, offline.router, stage3.router, stage4.router, onboarding.router, memory.router, reader.router, configure.router):
        app.include_router(r)
    app.include_router(questions_api.router)  # error reports, drafts by Claude, undoing a rewrite (api/questions.py)
    app.include_router(anki_api.router)  # migrating from Anki (api/anki.py)
    app.include_router(cards_api.router)  # cards, decks, card practice, rewards, media (api/cards.py)

    @app.middleware("http")
    async def require_token(request, call_next):
        # With server.token set (anything beyond 127.0.0.1 should), every API call needs it,
        # as a cookie (set by POST /api/auth) or a Bearer header. The page shell itself is public.
        path = request.url.path
        if path.startswith("/api/") and path != "/api/auth" and not stage4.token_ok(request):
            return JSONResponse({"detail": "This server needs its access token."}, status_code=401)
        return await call_next(request)

    @app.middleware("http")
    async def require_cloudflare_access(request, call_next):
        # Behind Cloudflare Access (MARGIN_ACCESS_TEAM and _AUD set; see access.py), every request,
        # the page shell included, must carry the token Access adds. Registered last, so it runs first.
        if access.configured():
            why = await run_in_threadpool(access.check, request.headers)
            if why:
                if request.url.path.startswith("/api/"):
                    return JSONResponse({"detail": f"Refused: {why}."}, status_code=403)
                return PlainTextResponse(f"Refused: {why}.", status_code=403)
        return await call_next(request)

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
