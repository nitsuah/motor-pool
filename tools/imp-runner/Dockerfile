# imp-runner: claims queued jobs and runs headless Claude Code in a git clone.
# The image defaults to a non-root user, in which the runner stays idle. Compose
# runs it as root with only the capabilities it adds back, so it can start the
# agent as `agent` (10001), which cannot read its token or write its mirrors.
# Test containers run on the imp-docker sidecar, never on the host's Docker.
FROM node:22-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 --user-group agent \
    && mkdir -p /repos /work /runs \
    && chmod 700 /repos /runs
WORKDIR /app
COPY agent.mjs proc.mjs router.mjs runner.mjs sidecar.mjs workspace.mjs package.json ./

# ---- test stage ----
FROM base AS test
COPY tests ./tests
USER node
CMD ["node", "--test"]

# ---- production stage ----
FROM base AS prod
RUN npm install -g @anthropic-ai/claude-code@2.1.358
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:27-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
USER node
CMD ["node", "runner.mjs"]
