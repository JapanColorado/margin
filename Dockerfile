# Crucible on the VPS (https://crucible.rdwhite.fyi), run by compose.yml. One image, two containers: the server,
# and the sandbox service that checks model-written code with no network (src/crucible/sandbox/remote.py).
#
# Build stage: pixi resolves the locked environment (Python, Node and every library), the web UI is built, and
# Claude Code (which the Agent SDK runs for each model call; conda-forge's SDK does not bundle it) is installed.
# Final stage: those, and the code.
FROM ghcr.io/prefix-dev/pixi:0.72.0-bookworm-slim AS build
# The version of Claude Code to install. Bump it now and then (`claude --version` on the laptop).
ARG CLAUDE_CODE_VERSION=2.1.334
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# The environment, from the lock alone (cached until pixi.lock changes). Crucible itself is installed editable,
# pointing at /app/src, so a stand-in package is enough here; the real code is copied in below.
COPY pixi.toml pixi.lock pyproject.toml ./
RUN mkdir -p src/crucible && echo '__version__ = "0"' > src/crucible/__init__.py \
    && pixi install --locked && rm -rf /root/.cache/rattler src

RUN curl -fsSL https://claude.ai/install.sh | bash -s "$CLAUDE_CODE_VERSION" \
    && cp -L /root/.local/bin/claude /opt/claude && /opt/claude --version

# The web UI, with the environment's Node (on PATH rather than through `pixi run`, which would look for the
# package source removed above). Type checking is done on the laptop (`pixi run web-build`); vite alone needs
# far less memory.
ENV PATH=/app/.pixi/envs/default/bin:$PATH PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY web/package.json web/package-lock.json web/
RUN cd web && npm ci --no-audit --no-fund
COPY web web
# Shared with the Python verifier (see vite.config.ts).
COPY src/crucible/sandbox/sim_core.js src/crucible/sandbox/sim_core.js
RUN cd web && npx vite build

FROM debian:bookworm-slim
# tzdata for the learner's time zone (zoneinfo); ca-certificates for Claude, Web Push and Cloudflare's keys.
RUN apt-get update && apt-get install -y --no-install-recommends tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The environment has its install path baked in, so it must stay at /app/.pixi/envs/default.
COPY --from=build /app/.pixi/envs/default /app/.pixi/envs/default
COPY --from=build /opt/claude /usr/local/bin/claude
COPY --from=build /app/web/dist /app/web/dist
COPY pyproject.toml ./
COPY src ./src
# The starter textbooks offered on the first-run page (starter.py finds them beside src/).
COPY starters ./starters
# The socket the two containers share; a new named volume takes this owner from the image.
RUN mkdir -p /run/sandbox && chown 1000:1000 /run/sandbox
ENV PATH=/app/.pixi/envs/default/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    CRUCIBLE_HOME=/app/data \
    CRUCIBLE_WEB_DIST=/app/web/dist \
    DISABLE_AUTOUPDATER=1
USER 1000:1000
EXPOSE 8000
# One process: jobs and the push loop live in the server (docs/design.md, Operations).
CMD ["crucible", "serve", "--host", "0.0.0.0", "--port", "8000"]
