# imp-runner: claims queued jobs and runs headless Claude Code in a git worktree.
# Test containers run on the imp-docker sidecar, never on the host's Docker.
FROM node:22-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /repos /work /runs \
    && chown node:node /repos /work /runs
WORKDIR /app
COPY agent.mjs runner.mjs workspace.mjs package.json ./

# ---- test stage ----
FROM base AS test
COPY tests ./tests
USER node
CMD ["node", "--test"]

# ---- production stage ----
FROM base AS prod
RUN npm install -g @anthropic-ai/claude-code@2.1.358
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
USER node
CMD ["node", "runner.mjs"]
