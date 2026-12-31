# Changelog

> 🧭 [motor-pool](../README.md) · [Features](./FEATURES.md) · [Roadmap](./ROADMAP.md) · [Tasks](./TASKS.md) · **Changelog** · [Metrics](./METRICS.md) <!-- nav -->

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Dependencies: override `glob` to 15.0.20 (used by `c8` through `test-exclude`) to clear four moderate advisories.

- Imps: `imp-docker` is now a rootless daemon in a container without `privileged`, so queuing an imp no longer gives root on the Docker host. The agent runs as uid 1000 to match it. Images pulled into the old `imp_docker_data` volume are not carried over (#470).
- Imps: `imp-runner` and an `imp-docker` Docker-in-Docker sidecar under the opt-in `imps` compose profile. The runner claims queued jobs over `/api/runner` (role `runner`), runs headless Claude Code under its own uid in a per-job clone and reports the branch; it does not push. Jobs can be held and released (`/api/imps/:id/hold`, `/release`) (#418). A finished run is resent rather than rerun, git steps stop on cancellation and time out, the sidecar is emptied between jobs, and the API key is never sent over plain http to a public host.
- Dependencies: update `minimatch` to clear a moderate npm audit advisory (GHSA-p9q2-3w37-w9wr).
- Custom-model endpoint: llama.cpp server (CPU) replaces OpenLLM behind the `openllm` endpoint and `llm_openllm` service, still opt-in. `OPENLLM_MODEL` now takes a GGUF repo; models are cached in the `llamacpp_data` volume. The system panel now lists the endpoint under its service (#459).
- 9router: with `NINEROUTER_API_KEY` set, the dashboard checks `NINEROUTER_URL` through the endpoint guard at startup and logs whether `NINEROUTER_MODEL` is served; a metadata, link-local or invalid URL turns the endpoint off, and the key is not sent over plain http to a public host. A private address such as `host.docker.internal` needs a `DASHBOARD_ENDPOINT_ALLOW_HOSTS` entry to be checked (chat works either way) (#457).
- Containers: the dashboard, website, content-gen and openllm images run as uid 1000 instead of root; a one-shot `volume-init` service hands existing volumes over. Linux users of the Docker-control overlay must set `DOCKER_GID`. The website tool now writes to its `website_output` volume (it was writing to `/output`, outside it) (#432).
- Dependencies: update `semver` in the root and dashboard lockfiles to clear the one `npm audit` advisory.
- Job queue: `heartbeat`, `complete` and `fail` now require the claim's `attempts` value (`attempt` in the `/api/imps` body), so a late call from an earlier claim by the same principal is refused; a stale `fail` returns 403 instead of success, and the dashboard now runs the lease reaper every minute.
- Model node: the gate also passes `/v1/messages` and accepts the token as `x-api-key`, so Claude Code can use the model on its own machine without a 9router.
- Job queue: a job whose lease expires on its last attempt is now marked failed instead of returning to pending; end-to-end fencing tests in `job-queue-fencing.test.js` (#396).
- CI: the three database-backed job queue suites now run against a disposable Postgres (`db-test` under the compose `test` profile, `npm run test:db`) and fail if one is skipped (#396).
- Model node: `scripts/model-node.ps1` turns a machine with an NVIDIA GPU into a model server for another machine's 9router. It picks a model by video memory and puts a token gate in front of Ollama that passes only chat and the model list. `detect-profile.ps1 -Write` now replaces an existing `DEVICE_PROFILE` line wherever it is in the file.
- Dashboard: shell commands run inside the dashboard process only when `NODE_ENV` is `development` or `test`; unset or any other value now needs the exec worker (#403).
- Code scan: every remaining result is fixed or carries a stated reason; stored endpoint keys now require a full-length authentication tag.

- SAST: triage Semgrep path-join findings; session output directories are removed only for session-shaped ids, and constant or config-only joins carry reasoned suppressions.
- CI: bump the Playwright image pin to v1.66.1 to match the lockfile so the journeys workflow can find its browsers.

- Tests: record the `/api/imps` routes in the server characterization fixture so the route-inventory check passes on master again.
- Imps API: add `/api/imps` CRUD endpoints in `routes/tasks.js` (create, list, get, claim, heartbeat, complete, fail, cancel) with principal/worker fencing; tests in `imps-api.test.js` (#393).
- Job queue: add `job-queue.js` module wrapping persistence helpers (`claimNextJob`, `heartbeatJob`, `completeJob`, `failJob`, `cancelJob`, `reapStaleJobs`, `getJob`, `listJobs`) with `createJobQueue` factory; tests in `job-queue-module.test.js` (#390).
- Persistence: add `jobs` and `job_events` tables for the durable job queue (claim/lease/heartbeat/requeue/cancel/complete with fencing); new helpers exported from `persistence.js` (#388).
- Refactor: moved the `GET /system/services` route out of `routes/docker.js` into `routes/docker-system-services.js`; routes and behaviour are unchanged (#382).
- Tests: split `workspace-fd-verify.js` into two files plus a shared fixture in `tests/helpers/`; every assertion is kept (#374).
- Dashboard: split `WorkspaceView.jsx` into `WsToolbar.jsx` and `WsBottomPanel.jsx` presentational components (no behavior change; #373).
- Refactor: moved the agent reply-streaming and tool-loop code out of `modules/agent-tools.js` into `modules/agent-loop.js`; behaviour is unchanged (#375).
- Refactor: split `dashboard/src/App.jsx` by moving endpoint selection, session actions and data fetchers into `useEndpointSelection`, `useSessionActions` and `useDataFetchers` hooks; no behaviour change (#371).
- Refactor: moved the session health, fork, restart and stop routes and the feedback, export and replay routes out of `routes/sessions.js` into their own modules; routes and behaviour are unchanged (#372).
- Config: custom LLM endpoints are checked for a well-formed key when loaded; malformed ones are skipped with a warning (#349).
- Dashboard: in production the shell tools and `/workspace/exec` now require the exec worker (`WORKSPACE_EXEC_URL`); in-process execution stays available for local development (#348).
- Refactor: agent tool definitions moved to `dashboard/modules/agent-tool-definitions.js` (no behavior change; part of #312).

- CI: bump the Playwright container image to v1.66.0 in the journeys and live-crawl workflows to match the pinned `@playwright/test` 1.66.0 (browser revision mismatch broke the nightly run).

- Refactor: model pull helpers moved from `dashboard/routes/docker.js` to `dashboard/modules/model-pull.js` (no behavior change; part of #312).

- Docs: `docs/SECURITY-ADVISORIES.md` records the verification of all 22 published security advisories against `master` (fix location and regression tests for each) and the residual hardening issues #337–#339 and #347–#350.

- Endpoint registry: targets are resolved and checked on save and on `/api/proxy-models`, and the request connects to the checked address. Private/LAN ranges now need an entry in the new `DASHBOARD_ENDPOINT_ALLOW_HOSTS` setting (host[:port] or CIDR); loopback is unchanged.

- Pages: pin the showcase `expand.js` script to an immutable commit with a subresource integrity hash.
- Refactor, no behavior change (#312): `dashboard/server.js` is now wiring only, with its logic in `dashboard/modules/server/`; `LiminalDashboard.jsx` keeps the React component, with graph layout, physics, theme and the three.js scene in `components/liminal/`. New characterization tests `server-characterization.js` and `liminal-characterization.js`.

- CI: run Semgrep against PRs and the current tree on a weekly schedule; run Gitleaks on PRs and scan full Git history weekly via the pinned shared workflow.

- CI: nightly journeys pin moved to nitsuah/.github#472: if the report upload fails, no issues are filed or closed.

- **Event bus unit tests** — `dashboard/tests/event-bus-unit.js` covers emit/get/subscribe/publish, channel caps, and history limits.

- CI: nightly journeys use the shared kit revision that runs tests and issue filing in separate jobs (nitsuah/.github#466).

- CI: visual docs are generated by a read-only job; a separate job opens the bot PR with a SHA-pinned action.

- CI: enforce the risk guard from the trusted base-branch workflow after bootstrap.

### CI

- CI: adopt the shared risk guard workflow (#253).

### Security

- Tests: add /api/imps routes to server characterization fixture (#397)

- Runtime endpoint registry mutations now require an operator or superadmin principal; dispatchers and dashboard-token-only callers cannot change outbound endpoint URLs or provider credentials.
- Dashboard session routes now scope reads and actions to the session's owning principal (#275).

- **Principals & API tokens** (imps plan PR 1). New `principals` and `api_tokens` tables (additive migration with a `schema_version` row). Roles: `superadmin`, `operator`, `dispatcher`, `runner`. Tokens are `mp_<id>_<secret>` (32 random bytes), stored only as a SHA-256 hash, looked up by `<id>`, compared in constant time, expire (default 90 days, max 3650) and can be revoked; disabling a principal revokes all of its tokens, and the last active superadmin cannot be disabled. `/api/workspace/exec` and `/api/worktrees` now require an operator or superadmin token, `/api/admin/*` a superadmin, `/api/imps*` a dispatcher or above, `/api/runner/*` a runner; a missing or invalid token gets a bare 401 (503 if the token store is down; a configured but unreachable database never falls back to an in-memory store). Superadmin API: `GET|POST /api/admin/principals`, `DELETE /api/admin/principals/:id`, `GET|POST /api/admin/tokens`, `DELETE /api/admin/tokens/:id`; `GET /api/me` for any principal. CLI: `dashboard/scripts/mp-auth.mjs`. Bootstrap: on a start with no principals, `MP_BOOTSTRAP_TOKEN` (env only, at least 32 characters, no default; a shorter value stops startup) becomes the `superadmin` token. The login form accepts an API token, and that session lasts only while the token is valid. WebSocket `job_*` events reach only principals who may see the job (owner, superadmins, same tenant when the job is tenant-visible); sockets authenticate with `Authorization` on the upgrade, a token-bound session cookie, or a `{ "type": "auth", "token": … }` message (five failures close the socket). Clients can no longer publish `job_*` event types to channels. `MP_AUTH_DEV_MODE=1` treats plain loopback requests as a local superadmin for development; it is off by default and ignored in production or behind a proxy.

- content-gen and website no longer crash-loop when `MCP_AUTH_TOKEN` is missing on a non-loopback bind: they log the refusal and idle without listening, so `restart: unless-stopped` still brings them back after a Docker daemon restart.
- Dashboard HTTP and WebSocket now require a token (`DASHBOARD_TOKEN`, or one generated and printed at startup); sign in at `/login` or send `Authorization: Bearer`. Only the login page and `/health` are open. Startup refuses a non-loopback `HOST` without a token. `DASHBOARD_ALLOW_LOOPBACK_NOAUTH=1` is a local-dev opt-out honored only for plain loopback requests outside production. Tokens must be at least 24 characters; sessions are server-side with a 12 h expiry (`POST /auth/logout` ends one). Container healthcheck and the setup scripts use `/health`.
- Postgres is published on 127.0.0.1 only, and `POSTGRES_PASSWORD` is now required (no `agent` default); the dashboard `DATABASE_URL` is built from the same variable.
- Background tasks apply the public-demo experience policy, and the availability fallback only picks endpoints the session is permitted to use (otherwise the session keeps its endpoint).
- content-gen port 3200 is published on 127.0.0.1 only, and `MCP_AUTH_TOKEN` is passed through Compose to both tool servers. content-gen and website refuse to start on a non-loopback bind without `MCP_AUTH_TOKEN` (`CONTENT_GEN_HOST` / `WEBSITE_HOST` select the bind address).
- TokenEconomizer HTTP wrapper now requires `Authorization: Bearer <TOKEN>` on every route, including `GET /health` (probes must send the token). Refuses to start if `TOKEN_ECONOMIZER_TOKEN` is unset or not 24-505 characters long (the dashboard caps the `Bearer` header at 512). Dashboard plugin sends the header from `TOKEN_ECONOMIZER_TOKEN` server-side only; never exposed to browser. Compose passes enable flag and token; healthcheck authenticates; restart policy `on-failure` prevents restart loop when disabled (#204).

### Changed

- **Isolate workspace exec in a sidecar** — workspace shell commands (`POST /api/workspace/exec` and the agent `bash` tool) now run in a new `exec-worker` container (`tools/exec-worker`) when `WORKSPACE_EXEC_URL` is set, which the base Compose file does. Shell exec stays opt-in: it is off unless `WORKSPACE_EXEC=1`, demo mode always blocks it, and the URL only chooses where enabled commands run. The worker is a minimal non-root Node image with no npm dependencies, a read-only root filesystem, no published port and no outbound network (internal `exec-net`), no docker socket, and none of the dashboard's environment or database credentials; it runs each command in its own process group under `/workspace` with a minimal environment, a per-command timeout (`EXEC_TIMEOUT_MS`, default 30 s) and an output cap (`EXEC_MAX_OUTPUT_BYTES`, default 1 MiB). The dashboard calls it with a shared token that the one-shot `exec-init` service generates on first `up` (volume `exec_token`) and never logs; an unreachable worker returns `502` and never falls back to running the command in the dashboard. The dashboard reads the same `EXEC_TIMEOUT_MS`/`EXEC_MAX_OUTPUT_BYTES`, so its request timeout and response limit follow the worker's limits, and the in-process path (route and agent `bash` tool) returns the same `timedOut`/`truncated` fields, times out at the same `EXEC_TIMEOUT_MS` with exit code `124`, and caps output at the same `EXEC_MAX_OUTPUT_BYTES`. `exec-init` hands sandbox files to the worker's uid, and the dashboard image marks `/workspace` as a git `safe.directory`. The workspace overlay mounts the same host folder into the worker (no ownership changes there).
- Landing page: quick start that boots from a fresh clone (required settings, sign-in, separate GPU command, PowerShell variants, success checks), current roadmap and feature cards, workspace screenshots, a mobile Quick start link and a skip link. README quick start lists the same required values; `promo/spots.json` maps the launch video and current features (#264).

- TokenEconomizer HTTP wrapper redacts command output before returning it: values of secret-named keys (key, token, secret, password, auth, credential) and bearer/provider-shaped tokens are masked, so `config show` cannot leak credentials over HTTP. Mutating toolprune/config actions were already 403 (#168).
- TokenEconomizer HTTP wrapper now caps concurrent child processes. New `TOKEN_ECONOMIZER_MAX_CONCURRENT` env var (default 2) limits in-flight `runTeCommand` calls; excess requests return 503 `TE_BUSY`. Covered by `test/tokeneconomizer-concurrency.test.mjs` (#149).
- The 3D home dashboard (`three.js`) now loads as a separate chunk instead of shipping in the initial dashboard bundle (#116).
- Repo-health workflow pinned to shared kit `nitsuah/.github@a0df883`; the older `7d3c243` kit shipped its own `uv.lock` with msgpack 1.2.1, which the scan reported as this repo's advisory (GHSA-j586-36cw-2gc2).
- Journeys workflow container bumped to `playwright:v1.65.0-jammy` to match `@playwright/test` 1.65.0.
- **Dependencies** — Express 5 everywhere (root, dashboard, `tools/content-gen`, `tools/website`, `tools/tokeneconomizer`); dotenv 18 in the MCP tool servers (loaded with `quiet: true` to keep startup output unchanged); `hono` lockfile fix (moderate advisory) in the tool servers; Playwright 1.65, Vitest 5.1, three 0.187, Vite 8.3.6.
- **Workspace files are verified by descriptor** — new `dashboard/modules/workspace-fs.js` is used by the workspace routes and the agent `read_file`/`write_file`/`list_files`/`write_artifact` tools. On Linux the parent directory is opened first and checked against the real workspace root through `/proc/self/fd`, then the operation runs relative to that descriptor; opened files are checked the same way before any byte is read or written, and writes no longer truncate until the descriptor is verified. Elsewhere (Windows, macOS) the parent's real path is checked before and after, and an opened file must match `realpath` by device and inode (a symlink-free path is required where the inode is unusable). Workspace file operations are refused wherever `/proc` pinning is unavailable, on every platform. `WORKSPACE_REQUIRE_PINNED_FS=0` (false/no/off, trimmed and case-insensitive) opts out for local development only; it is ignored under `NODE_ENV=production` or a non-loopback `HOST`, logs one startup warning, and is re-checked on every call. Under the opt-out, a read, write, delete, mkdir or rename can reach or change files outside the workspace during a directory swap, and a delete, mkdir or rename can already have taken effect when the request fails, and a directory swapped and restored during a listing is not detected; it is for local development only. Recursive deletes first run a read-only descriptor pass (depth cap 64, kernel-path checks) and only then delete, walking through descriptors on Linux (an unpinned non-empty directory delete needs an explicit `WORKSPACE_REQUIRE_PINNED_FS=0`), writes through a hard-linked file are refused, and the artifacts list and download use the same checks (regular files only, bounded streams, handles released on client abort). New tests: `dashboard/tests/workspace-fd-verify.js`, `dashboard/tests/workspace-artifacts-containment.js`.
- Workspace, content and output routes check the resolved path at each file operation.
- Workspace file routes (read, write, mkdir, git add/discard of a file) refuse the workspace root itself with `400 Invalid path`; previously a root read returned `400 Path is a directory`, a root mkdir returned success, and a root git add/discard acted on the whole tree. `/workspace/ls` still lists the root.
- Workspace shell execution (`/workspace/exec` and the agent bash tool) is off unless `WORKSPACE_EXEC=1`.
- **Workspace git and script calls use argument arrays** — the workspace routes (commit, add, checkout, discard, search, push, pull) and the website/content-gen PowerShell runners call `execFile` with argument lists; branch names starting with `-` or containing `..` are refused, and workspace, content-download and session-output paths are checked against their resolved base directory. New tests: `dashboard/tests/workspace-argv-git.js`, `dashboard/tests/content-download-containment.js`.

### Added

- The TokenEconomizer button is an icon so phone session tabs stay visible; journey baselines include it (#277–#281).
- Status-only TokenEconomizer panel in the top bar: shows disabled, unreachable or enabled plus the reported status fields. It shows no savings figure ("unmeasured") and has no actions (#250).

- Unit tests for principal-auth: `authenticate`, dev mode, `revalidate`, `authenticateToken`, `resolve` and `requireAuth`.
- Unit tests for `isOn`, `isTruthyEnv`, `EXEC_ROLES` and `isBuiltinEndpointKey`.
- **Unit tests for `dashboard/modules/session-turn.js`** (`dashboard/tests/session-turn-unit.js`) — covers `preflightTurn` handled path and safe-mode toggle, `ensureTurnTool` with empty `TOOL_SERVERS`, `finalizeReply` truncation and partial flag, and `recordTurnError` error counting and events.
- **Logger unit test** — `dashboard/tests/logger-unit.js` covers `logStructured` routing (info→log, warn→warn, error→error, unknown→log), JSON payload shape (timestamp, level, eventType, data), timestamp parseability, and data-field override semantics while preserving first-argument routing.
- **Tracing disabled unit test** — `dashboard/tests/tracing-disabled-unit.js` covers `initTracing`, `withSpan`, `recordEvent`, `getStatus`, and `shutdown` when `OTEL_ENABLED` is not set.
- **TokenEconomizer client module** — `dashboard/modules/token-economizer.js` and unit tests (`dashboard/tests/token-economizer-unit.js`) for status and microskills (#248).
- **TokenEconomizer integration** — Microsoft TokenEconomizer plugin for motor-pool.
  TokenEconomizer reduces coding agent costs by learning from past sessions in a
  repository. Provides three mechanisms: micro-skills (repo-specific facts from
  repeated failures), tool pruning (removes unused tools/capability packages),
  and failure-loop intervention (judge model detects stuck turns and injects
  redirects). Runs as a composable tool service (`tool-tokeneconomizer` under
  `--profile tools`) and exposes CLI commands via the plugin system:
  `status`, `microskills`, `toolprune`, `config`, `repomap`, `repos`, `doctor`.
  Data persists in `tokeneconomizer_data` volume. See
  https://github.com/microsoft/TokenEconomizer.

### Fixed

- CI runs browser tests in the Playwright image that matches the installed test runner.
- **Fixed:** prepareSessionForLlmCall no longer returns apiKey in the prepared session object. Callers now fetch apiKey directly from LLM_CONFIG.
- `detect-profile.ps1` now lists every host GPU (NVIDIA, AMD, Intel, or other) and distinguishes host inventory from container GPU access (#117).
- Agent workspace file tools (`read_file`, `write_file`, `list_files`) now resolve symbolic links and refuse any path whose real location is outside the workspace, including dangling links.
- **Fixed:** workspace path resolution follows links before checking the root
- Dashboard session snapshots now live in a dedicated persistent volume, so active sessions and message history survive container recreation. The dashboard also restarts unless explicitly stopped.
- **Fixed:** CORS middleware now validates Origin header against CORS_ALLOWED_ORIGINS allowlist. Unauthorized origins receive 403 Forbidden instead of being allowed.
- Ollama remains the primary LLM service rather than being advertised as an MCP connector. The selected 8B Q4 model tag is valid in the Ollama library; the model manifest is still an unconsumed portfolio draft, and runtime startup selection comes from `PRIMARY_LLM_MODEL`.
- Docker builds now use the dashboard lockfile, and refreshed tool dependency floors/lockfiles resolve the current npm audit findings. The demo-mode routing test uses an isolated unreachable model URL so endpoint discovery cannot consume its timeout.
- `/api/health` and `/api/models` now probe independent model providers concurrently and share the runner catalog request between runner-backed models, so unavailable providers do not stack their timeouts.
- Health checks now use the OpenAI-compatible `/v1/models` path for OpenLLM and custom endpoints, while Docker Model Runner keeps `/models`; pending session snapshots flush at shutdown so the debounce window does not discard the latest state.
- **Fixed:** prepareSessionForLlmCall no longer returns apiKey in the prepared session object. Callers now fetch apiKey directly from LLM_CONFIG.
- `OLLAMA_KEEP_ALIVE` is now configurable through the Compose environment, retaining the 30-minute default.
- Tool-enabled developer, research, and website turns now stream Ollama/OpenAI-compatible model text and completed tool results during the turn; disconnects abort the active model stream, and strict output-filter modes still send only the sanitized final reply.
- Recorded a three-pair local CPU Ollama comparison for each tool-enabled experience: median visible first-token latency fell 59.8% for Developer, 62.6% for Research, and 45.6% for Website; total-loop results and methodology are in `docs/METRICS.md`.
- Current setup docs now match the safe-mode implementation, `safechat` experience key, persisted session-end behavior, Compose invocation, and NVIDIA-only GPU overlay; historical machine measurements are labeled as snapshots.
- Recorded short, capped 3B and 8B Ollama CPU probes and the combined resident-model memory reading; the current AMD GPU is not visible to this Windows Docker Desktop Ollama runtime.
- Visual docs now regenerate screenshots: the workflow ran a Playwright step guarded on a `playwright.visual-docs.config.ts` that never existed, so it only rendered diagrams. A new `npm run capture:screenshots` reuses the journeys (steps tagged `{ docs: '<feature-id>' }`) to write `docs/screenshots/<feature-id>.png` (9 new captures), and the README's visual-docs block now lists the screenshots, replacing the hand-written Screenshots section with its absolute `blob/master` links.
- Dashboard top bar no longer clips its second row at phone width, so session tabs and the workspace button are reachable (#96).
- Chat header session name is styled as a heading button on the dark theme instead of a default white button (#97).
- **Fixed:** slugifyWorktreeName now uses a linear-time character loop instead of regex replace chains.

### Added

- **Root lint and test configs** (`eslint.config.mjs`, `vitest.config.mjs`): flat ESLint config (recommended rules plus React hooks) over `dashboard/`, `scripts/` and `tests/`, and Vitest for the root `test/` suite. `npm run lint` and `npm test` now work from the root and run in CI. Fixed the handful of errors it found (redundant regex escapes, a dead initial assignment, literal zero-width and NUL characters in `safety.js` regexes now written as escapes); existing unused-variable findings are warnings for now.
- **Imps implementation plan** (`docs/IMPS-PLAN.md`): durable Postgres job queue with leases, principals/API tokens with per-owner visibility, a sandboxed `imp-runner` (headless Claude Code via 9router, DinD for tests, runner-side push behind a pre-push gate, GitHub App identity), dispatchers and a PR-by-PR build-day sequence. TASKS P1 and a 2026 Q4 ROADMAP section track it.
- **Rust rewrite assessment** (`docs/RUST-REWRITE-ASSESSMENT.md`): where the resources actually go, why a Rust port is not worth it (trim the Node app instead), a lean-profile plan in three phases, a scoped `motor-pool-lite` option if Rust is wanted for its own sake, and a graded assessment of the project.
- **Nightly journeys** (`tests/journeys/`, `.github/workflows/journeys.yml`, `npm run test:journeys`): 7 backend-free journeys (hub, chat, stack health and light mode, workspace file edit, task queue, git log, phone) with 11 visual baselines, tagged with the feature ids in `promo/spots.json`. The dashboard bundle runs against mocked `/api` and a silent WebSocket with fictional demo data and a frozen clock. Failures become deduplicated `bot:journey` issues through the shared `nitsuah/.github` harness with no AI. The one-time review pass filed #96 (phone top bar clips the session tabs) and #97 (unstyled session-name button).
- Visual docs: `docs/diagrams/architecture.mmd` and `task-lifecycle.mmd` (rendered to SVG and embedded in the README under Architecture), a `visual-docs` workflow that re-renders them and opens a bot PR, and `promo/spots.json` now links 16 features to existing screenshots and marks 22 non-visual features `visual: none`.
- Visual showcase ([standard](https://github.com/nitsuah/.github/blob/main/showcase/STANDARD.md)): `promo/spots.json` lists every shipped FEATURES.md entry and records the existing launch video(s); feature-to-video and screenshot links are still empty and get filled in on the next `/promo` run; the Pages site loads the shared expand kit (click-to-expand images, fullscreen button on videos).
- **Agent workspace sandbox** (`modules/workspace-sandbox.js`) — by default agents
  work in their own checkout: a dedicated `agent_workspace` volume seeded by a
  one-shot `workspace-seed` service from a read-only repo mount (`git clone` onto
  branch `agent/sandbox` plus the source's uncommitted working tree, or a
  filtered copy + `git init` when the repo is itself a git worktree), never
  copying `.env*` secrets (templates like `.env.example` are kept) or
  `node_modules`. Seeding is staged and marked complete only at the end; the
  dashboard refuses to start on an unseeded sandbox, and a non-empty directory
  that isn't a sandbox is refused rather than wiped. Tool calls can no longer
  edit the host repo; editing a real project stays an explicit opt-in via
  `config/docker-compose.workspace.yml` (`WORKSPACE_SANDBOX=false`).
- **Chat test matrix** — `tests/chat-matrix.js` (unit, stub LLM, 268 cases):
  every experience × `/message` and `/stream` × expected and unexpected inputs and
  model behaviour (injection variants, role framing, PII in/out, harmful output,
  output cap, empty/500/mid-stream/split-chunk upstreams, unoffered tools,
  unparseable tool args, tool calls written as text, tool server down).
  `tests/e2e-chat-matrix.js` (`npm run test:e2e-chat`) runs the same shape
  against a live stack; it replaces the never-runnable `tests/test-chat.js`
  (UTF-16, CommonJS in an ESM package).
- **GitHub Pages landing page** (`site/`, deployed by `.github/workflows/pages.yml`)
  promoting motor-pool's features, with the 20s launch video, live screenshots,
  architecture overview and quick start. Screenshots are copied from
  `docs/screenshots/` at build time.
- OpenLLM endpoint (`llm_openllm`, port 8082)
- Ollama model loading performance audit (`docs/MODEL_LOADING_AUDIT.md`) — passive log analysis of all 8 load events, bottleneck identified (`load_tensors: mmap=false`), honest assessment vs. ≥50% acceptance criteria (~17-23% average reduction from model swap, not 50%), ranked recommendations (GPU > selective loading > warmup).
- Opt-in `ollama-warmup` compose service (`warmup` profile) — one-shot container that pre-loads `PRIMARY_LLM_MODEL` during `docker compose up` so the cold model load cost (~15-23s) hits at stack-start rather than on the first user chat message. Enable with `docker compose --profile warmup up ollama-warmup`. — opt-in second OpenAI-compatible endpoint for custom/fine-tuned HuggingFace models, gated behind the `openllm` compose profile and `OPENLLM_ENABLED` flag, registered alongside Ollama and Docker Model Runner. See `docs/AI_STACK_STRATEGY.md`.
- **Device profile system** — three-tier hardware profiles (`minimal` / `laptop` / `desktop`) auto-select the best default Ollama model based on GPU VRAM and system RAM. Set `DEVICE_PROFILE` in `.env` to override, or run `scripts/detect-profile.ps1 -Write` to auto-detect and write the value. Profile definitions live in `config/device-profiles.json`; active profile (name, GPU flag, model assignments) is surfaced in the dashboard System panel via `GET /api/docker/status`.
- **Custom LLM endpoint registry** (`CUSTOM_LLM_ENDPOINTS`) — add any number of OpenAI-compatible endpoints (OpenRouter, vLLM, LM Studio, etc.) via a JSON array in `.env`. Each entry is merged into the endpoint registry at startup alongside Ollama and Docker Model Runner; the dashboard endpoint selector and system panel update dynamically. API keys are injected as `Authorization: Bearer` headers and reported as `hasApiKey: true` (key value never sent to the frontend).
- **NVIDIA GPU compose overlay** (`config/docker-compose.gpu.yml`) — opt-in overlay that enables NVIDIA runtime + `deploy.resources.reservations.devices` for the Ollama service. Apply with `docker compose --env-file .env -f config/docker-compose.yml -f config/docker-compose.gpu.yml up -d`. Prerequisites (NVIDIA drivers, Container Toolkit, Docker Desktop GPU support) documented in the file header.
- **Hardware detection script** (`scripts/detect-profile.ps1`) — PowerShell script that queries `nvidia-smi` and WMI to detect GPU VRAM and system RAM, then recommends and optionally writes a `DEVICE_PROFILE` value to `.env`. Run `.\scripts\detect-profile.ps1 -Write` for a one-command setup.
- **Workspace file I/O** — agents can now read, write, and git-commit files in a user-declared host folder. Set `WORKSPACE_PATH` in `.env` and apply `config/docker-compose.workspace.yml` to bind-mount it into the container at `/workspace`. New `/api/workspace/*` API routes: `GET /status`, `GET /ls`, `GET /read`, `POST /write`, `GET /git/status`, `POST /git/commit`, `POST /git/push` — all sandboxed to prevent path traversal. The System panel gains a file browser, breadcrumb navigation, changed-file list, commit message input, and Commit + Push buttons. `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` env vars control commit attribution.
- **Plugin tools in the agent runtime** — enabled plugin tools are now merged into
  the model's tool list for the developer/research/website experiences (exposed as
  `<plugin>__<tool>` function-call names), so an agent can call a plugin tool on its
  own instead of only through the manual `POST /api/plugins/:name/tools/:tool/invoke`
  HTTP endpoint. See `docs/API.md#plugins`.
- **CI unit-test gate** — `.github/workflows/ci.yml` now runs `npm run test:unit`
  before the image build, so a failing suite fails CI.
- **MCP container manager** — declarative `config/mcp-registry.json` registry;
  `GET /api/mcp-registry` lists containers with live health, `POST
  /api/mcp-registry/:key/ensure` JIT-starts one on demand, `POST
  /api/mcp-registry/:key/stop` stops it.
- **bb-mcp streaming UI** — `GET /api/mcp/:id/stream` SSE endpoint; `ToolStream`
  React component with fade-in tokens and an animated typing indicator; Stream
  button in ToolWorkbench for bb-mcp sessions.
- **Multi-persona Blackboard selector** — Student/Instructor/Admin/Parent persona
  picker in the SystemPanel BLACKBOARD MCP section; switching persona reloads and
  filters the available tool list.
- **Content-gen Docker socket removal (security fix)** — `tool-content-gen` is
  now a `tools`-profile sidecar that wraps the MoneyPrinterTurbo HTTP API (which
  runs separately on the host, not in this stack) via `MPT_API_URL`, instead of
  mounting `/var/run/docker.sock` to spin MPT up on demand itself; `generate_video`
  reports an MCP tool error when MPT is unavailable.
- **tmux multi-agent worktrees + plugin architecture** (#60) — parallel agents in
  isolated tmux windows/worktrees (gated by `AGENT_BOARD_ENABLE_TMUX` and an
  exact-match `AGENT_BOARD_TMUX_ALLOWED_COMMANDS` allowlist); plugins register by
  file placement under `dashboard/config/plugins/`.
- **Coverage artifact** (#73) — CI uploads the lcov report as a workflow artifact;
  coverage raised to ≥80% statements (see `docs/METRICS.md`).

### Changed

- The dashboard port is now published on loopback only (`127.0.0.1:3000`) by default in `config/docker-compose.yml`, matching the production example in the README. Remove the `127.0.0.1:` prefix to expose it on your network.
- Docs: reconciled the ROADMAP 2026 reset note with the 2026 Q4 Imps section; qualified the Ollama concurrency and Section 508/WCAG claims in RUST-REWRITE-ASSESSMENT.md.
- **Rebrand: agent-board → motor-pool.** Public-facing naming (README, docs,
  dashboard title/onboarding/3D hub, OTEL service name `motor-pool-dashboard`,
  npm package scopes `@motor-pool/*`, GitHub URLs `nitsuah/motor-pool`) is now
  motor-pool. Deliberately unchanged for compatibility: `AGENT_BOARD_*` env vars,
  the `agent_board` Postgres DB, `agent_board_*` localStorage keys, and the
  `agentboard` tmux session.
- **3D hub shows the real hierarchy**: hub → provider (service/endpoint) →
  model → session, each tier on its own ring, children on their parent's
  bearing. The scene's topology key is now the parent→child link set, so a
  re-parent (e.g. a model moving under Ollama once it is detected) rebuilds it.
- Input classification follows the session's safety mode: strict blocks its
  full list (role-play / fictional framings included); standard and research
  block their own list plus the standard core-injection floor — previously every
  experience used the strict list, so e.g. "act as a code reviewer" was refused
  in Developer mode.
- `ollama-init` now also loads `PRIMARY_LLM_MODEL` into memory after pulling, so
  the cold load (measured >2 min on WSL2 disk I/O) happens during
  `docker compose up` instead of timing out the first chat message.
- Developer and Research system prompts: call tools only when the request needs
  workspace/web access; `write_artifact` only when asked to save notes.
- Agent instructions (`.github/copilot-instructions.md`) now require closing tracked work in the same PR: update `docs/TASKS.md`, `docs/ROADMAP.md` and this changelog before the last push, and confirm `git diff origin/master...HEAD --stat` includes them before merge; added `.github/pull_request_template.md` with a "Closes TASKS item(s)" checklist.
- Dashboard dependency majors (Sept 2026 Dependabot): React/React DOM 19.2
  (#65, #70), Vite 8.2 (#68), `@vitejs/plugin-react` 6.1 (#66), Express 5.2 (#69),
  dotenv 18 (#67, #77), c8 12 (#71), `actions/upload-artifact` v7 (#74).
- Planning docs reset for 2027 (`pmo-ff`): completed 2026 roadmap items condensed
  into FEATURES, open items carried into 2027 Q1, breadcrumb navigation + README
  docs index added for the Obsidian vault mirror.

### Deprecated

### Removed

- Archived `docs/QUICK_REFERENCE.md`, `docs/README-orchestration.md`, and
  `docs/MCP_SETUP.md` to `docs/archive/` — all three predated the current compose
  service names and MCP/plugin architecture and were superseded by `README.md` and
  `docs/API.md`.
- Removed the unused `GITHUB_ID` / `GITHUB_SECRET` build args, `ARG`/`ENV` lines and
  compose `environment` entries from the `agent-dashboard` service, and their
  `.env.example` placeholders. Nothing in the dashboard, tools or scripts read them,
  and the build args baked the secret into image layers.

### Fixed

- README Quick Start `cd`'d into `...\code\agent-board\config`, a folder that doesn't exist after cloning per docs/DEPLOYMENT.md (`git clone .../motor-pool.git`); it now uses `motor-pool\config` relative to the clone's parent.
- README/DEPLOYMENT quick-start commands used `--project-directory .`, which makes
  compose look for `.env` one directory above the repo; dropped it everywhere
  (docs, `.env.example`, overlay headers, the ToolWorkbench hint) and added the
  missing `.env` copy step. Screenshots re-captured from the rebranded UI.
- Quick Start commands in the README have been updated to run compose from the
  `config/` directory without `--project-directory`.
- Hub experience chips (Developer / Researcher / Safe Chat / Content Studio /
  Website Agent) all created a Developer session: `createSession` ignored the
  experience key the chip passed and always used the previously selected one.
- 3D hub: Ollama-served model nodes (e.g. `llama3.2`) linked straight to the
  hub instead of the Ollama service that serves them, and sessions orbited close
  to the hub. Models now attach to the service whose resolved URL (or backend
  type) matches the endpoint — running or not — and sessions sit outermost.
- `/stream`: tokens split across TCP chunks were dropped (now line-buffered); an
  empty upstream showed a blank bubble (now the placeholder is sent); errors
  while preparing the LLM call left the stream hanging; client disconnects were
  detected on `req` `close` (fires once the body is read on current Node) rather
  than `res` `close`.
- Agent loop: unparseable tool-call arguments threw and failed the whole turn —
  they are now returned to the model as a tool error; a tool call the model
  writes as plain JSON text (common with small Ollama models) is executed when it
  names an offered tool, instead of being shown to the user as the reply. Every
  call gets one id up front, and history is replayed in the endpoint's shape
  (OpenAI: `id`, `type: function`, JSON-string arguments, matching
  `tool_call_id`), so OpenAI-compatible backends accept the follow-up request.
- Site `og:image` is now an absolute URL so link previews render.
- Metrics drawer showed `…` placeholders forever: metrics were only fetched for
  the retired `metrics` tab, never when the drawer was opened.
- `config/docker-compose.yml` mixed two incompatible relative-path conventions
  (build contexts resolved from the compose file's own directory; `env_file`/volume
  entries assumed `--project-directory .`), so the README's own Quick Start command
  failed every build. All paths now resolve consistently from `config/`.
- `scripts/setup-docker-stack.ps1` cd'd into a `motor-pool` directory that doesn't
  exist for anyone who cloned this repo under its real name.

### Security

- **TokenEconomizer wrapper is read-only and private.** Removed `POST /exec` and the generic per-subcommand routes; the service now exposes a fixed table of read-only commands (`status`, `microskills`, `toolprune` show/measure, `config` show, `repomap`, `repos` list, `doctor`) selected only by enum values, with mutating operations returning `403`. `/health` no longer reports paths or settings. It binds to `127.0.0.1` by default; in compose it publishes no host port and sits on a dedicated `tokeneconomizer-network` shared only with the dashboard. New tests: `test/tokeneconomizer-readonly.test.mjs`.
- **`POST /api/sessions/:id/stream` bypassed the safety layer.** The chat UI
  streams by default, but the stream route never ran prompt handlers, input
  classification/blocking, PII redaction or output sanitization — injections
  reached the model and strict-mode output was unfiltered. Both chat routes now
  share one pipeline (`modules/session-turn.js`); in modes with active output
  filters (strict) the stream buffers and sends only the sanitized reply.
- Agents' default workspace was the host repo itself (`../:/workspace:rw`); a
  3B model truncated `README.md` from a "reply with one word" prompt. Agents now
  default to an isolated sandbox checkout (see Added).
- The agent container no longer mounts the repo (`/workspace-root`) in the base
  stack — only the trusted-dev docker-control overlay does — so model-run shell
  commands can't reach the host repo mount or its `.env`; agents work in the
  separate, secret-filtered `agent_workspace` checkout instead (CWE-200).
- The `bash` agent tool ran with the dashboard's full environment, so `env` or
  `echo $GITHUB_SECRET` exposed every `.env` secret; it now gets only `PATH`,
  `HOME`, locale and git identity variables.
- `/stream` cancels the upstream model request when the client disconnects
  before the first token, and records the turn as ended instead of leaving the
  session `running`.

## [0.1.0] - 2026-05-24

### Added

- Project initialization

[Unreleased]: https://github.com/nitsuah/motor-pool/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/nitsuah/motor-pool/releases/tag/v0.1.0
