FROM node:26-slim AS base

# Raise libuv's threadpool size (default 4) so concurrent DNS lookups in
# /api/system/services don't starve each other: slow lookups for down hosts
# (e.g. nemoclaw, llm_openllm) were delaying lookups for healthy hosts past
# their own axios timeout, misreporting them as unavailable.
ENV UV_THREADPOOL_SIZE=16

# Docker CLI is opt-in. Build with --build-arg INSTALL_DOCKER_CLI=true only in
# trusted dev/CI environments where Docker socket access is explicitly required.
ARG INSTALL_DOCKER_CLI=false
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
# The sandbox workspace is owned by the exec-worker's uid (compose exec-init),
# so git here (root) must be told that /workspace is trusted.
RUN git config --system --add safe.directory /workspace \
    && git config --system --add safe.directory '/workspace/*' \
    && git config --system --add safe.directory /source \
    && git config --system --add safe.directory /source/.git
# The image runs as `node` (uid 1000). These are its only writable paths; a new
# named volume mounted on one copies this ownership.
RUN mkdir -p /app/data /data /workspace && chown node:node /app/data /data /workspace
RUN if [ "$INSTALL_DOCKER_CLI" = "true" ]; then \
      apt-get update \
      && (apt-get install -y --no-install-recommends docker.io docker-compose-plugin ca-certificates \
          || apt-get install -y --no-install-recommends docker.io docker-compose ca-certificates) \
      && rm -rf /var/lib/apt/lists/*; \
    fi

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- test stage ----
FROM base AS test
COPY server.js persistence.js tracing.js safety.js task-runner.js ./
COPY modules ./modules
COPY routes ./routes
COPY config ./config
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests
ENV AGENT_DASHBOARD_DISABLE_LISTEN=1
# Unit suites and c8 write scratch files and coverage under /app.
RUN chown -R node:node /app
USER node
CMD ["npm", "run", "test:unit"]

# ---- production stage ----
FROM base AS prod
COPY server.js persistence.js tracing.js safety.js task-runner.js ./
COPY modules ./modules
COPY routes ./routes
COPY config ./config
COPY src ./src
COPY index.html vite.config.js ./
COPY scripts ./scripts
COPY tests ./tests
RUN npm run build
# Bind all container interfaces; publish the port on 127.0.0.1 to keep it local.
ENV HOST=0.0.0.0
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', (r) => { r.resume(); r.on('end', () => process.exit(r.statusCode === 200 ? 0 : 1)); }).on('error', () => process.exit(1))"
USER node
CMD ["node", "server.js"]
