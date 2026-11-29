# exec-worker: runs workspace shell commands for the dashboard in its own container.
# No npm dependencies; git is included because agents commonly run it.
FROM node:26-alpine AS base
RUN apk add --no-cache git \
    # Workspace files may belong to another uid (e.g. a bind-mounted host folder);
    # trust only the workspace and repositories below it.
    && git config --system --add safe.directory /workspace \
    && git config --system --add safe.directory '/workspace/*'
WORKDIR /app
COPY server.mjs init.mjs ./

# ---- test stage ----
FROM base AS test
COPY tests ./tests
# Run the suite as the same non-root user the worker uses.
USER node
CMD ["node", "--test", "tests/"]

# ---- production stage ----
FROM base AS prod
USER node
ENV EXEC_WORKER_ROOT=/workspace \
    EXEC_WORKER_PORT=3300
EXPOSE 3300
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3300/health',(r)=>{r.resume();r.on('end',()=>process.exit(r.statusCode===200?0:1))}).on('error',()=>process.exit(1))"
CMD ["node", "server.mjs"]
