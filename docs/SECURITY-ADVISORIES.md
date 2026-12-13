# Security advisory verification

> 🧭 [motor-pool](../README.md) · [Features](./FEATURES.md) · [Roadmap](./ROADMAP.md) · [Tasks](./TASKS.md) · [Changelog](./CHANGELOG.md) · [Metrics](./METRICS.md) <!-- nav -->

Verified 2026-12-13 against `master` at `744f8b8`. This covers the 22 repository security advisories published between 2026-10-25 and 2026-12-12: the CodeRabbit scan of revision `ff3ec5d5ce` and the 2026-10-28 inventory pass.

**Result:** every advisory is fixed in code on `master`, with one qualification for GHSA-c8q5. That one is fixed only when shell commands go to the exec worker (`WORKSPACE_EXEC_URL` set, as Compose does). With `WORKSPACE_EXEC=1` and `WORKSPACE_EXEC_URL` unset (a run outside Compose), agent commands still run inside the dashboard process as the dashboard user, in production too. #348 is an open proposal, not yet merged, to refuse that path under `NODE_ENV=production`. Even once it lands, a non-production run outside Compose keeps the exposure. Each advisory has a regression test except GHSA-f5q4 and GHSA-7wjq, which get theirs in #350. Five small residual hardening items are tracked as imp issues (#338, #339, #347, #348, #349). Apart from that GHSA-c8q5 path, none of them reopens an advisory.

## How it was verified

1. Re-read each advisory's evidence lines against current `master`, since several files have moved: `server.js` logic now lives in `dashboard/modules/server/`.
2. Ran the regression tests in Docker (`node:22`, plus `mcr.microsoft.com/powershell` for the invoice script):

| Suite | Result |
| --- | --- |
| 39 dashboard test files (listed in the table below), each run as `node --import ./scripts/test-env.mjs tests/<file>` in a throwaway container with no data volume and no `DATABASE_URL` ² | 39 / 39 pass |
| Root vitest: `test/mcp-auth`, `test/postgres-compose`, `test/website-output-path`, `test/tokeneconomizer-auth` | 36 / 36 pass ¹ |
| `tools/exec-worker/tests/server.test.mjs` | 11 / 11 pass |
| `test/invoice.Tests.ps1` | all checks pass |

¹ On a Windows checkout with `core.autocrlf=true`, one test in `test/mcp-auth.test.mjs` fails: its regex expects `\n` and the checked-out compose file has CRLF endings. It passes on an LF checkout, as in CI. Tolerating `\r?\n` there would make it pass on both.

² Some of these files write to the endpoint store. `byok-endpoints.js`, for example, adds and then deletes a `test_claude` endpoint. Never run them against a live install. On a host, use `npm run test:unit` from `dashboard/`, which gives each file its own temporary `ENDPOINT_STORE_PATH` and an empty `DATABASE_URL`. To run a single file by hand, set both yourself, for example `ENDPOINT_STORE_PATH=$(mktemp -d)/endpoints.json DATABASE_URL= node --import ./scripts/test-env.mjs tests/<file>`.

## Advisories

| Advisory | Sev | Finding | Fix on master | Regression tests |
| --- | --- | --- | --- | --- |
| [GHSA-h2hw-7hmj-h4pm](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-h2hw-7hmj-h4pm) | critical | No auth on REST API or `/ws/events` | `dashboard-auth.js` (token or session; refuses a non-loopback bind without `DASHBOARD_TOKEN`), `principal-auth.js`, Host guard + `origin-guard.js`, WS upgrade gate in `event-bus.js`; compose publishes `127.0.0.1:3000` | `dashboard-auth.js`, `dashboard-auth-helpers-unit.js`, `principal-auth-unit.js`, `origin-guard.js`, `ws-upgrade-guard.js`, `websocket-events.js` |
| [GHSA-vjf5-c9hr-59r9](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-vjf5-c9hr-59r9) | critical | `POST /api/workspace/exec` unauthenticated | `requireAuth(EXEC_ROLES)` on the route; exec is off unless `WORKSPACE_EXEC=1` and always off in demo mode (`exec-flag.js`); compose runs commands in the `exec-worker` sidecar | `workspace-exec-auth.js`, `workspace-exec-flag.js`, `workspace-exec-worker.js` |
| [GHSA-mjcj-pfcf-wf2p](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-mjcj-pfcf-wf2p) | high | Postgres on all interfaces with `agent/agent` | `127.0.0.1:5432`; `POSTGRES_PASSWORD` required, with no default | `test/postgres-compose.test.mjs` |
| [GHSA-cfxj-hj9h-f5jx](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-cfxj-hj9h-f5jx) | high | content-gen / website MCP unauthenticated and published | `127.0.0.1:3200` / `127.0.0.1:3201`; `mcp-auth.js` requires a bearer token and won't listen on a non-loopback bind without `MCP_AUTH_TOKEN` | `test/mcp-auth.test.mjs` |
| [GHSA-9pg2-rqww-5c9v](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-9pg2-rqww-5c9v) | high | Wildcard CORS | Exact-origin allowlist in `modules/server/middleware.js` (`CORS_ALLOWED_ORIGINS`, never `*`), plus an Origin guard on mutations | `cors-origin.js`, `cors.test.js`, `origin-guard.js` |
| [GHSA-cpjh-fmmw-88r2](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-cpjh-fmmw-88r2) | medium | Wildcard CORS exposes sessions | Same fix as GHSA-9pg2; `/api/sessions` also requires auth | as above |
| [GHSA-4v7w-j5pq-79r4](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-4v7w-j5pq-79r4) | medium | Endpoint registry SSRF | `endpoint-guard.js` resolves and blocks private/link-local targets on save and on `/proxy-models`, then connects to the checked address; writes need `superadmin`/`operator` | `endpoint-guard.js`, `byok-endpoint-validation.js`, `discover-ssrf-regression.test.js` |
| [GHSA-whjm-9rxp-vhw8](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-whjm-9rxp-vhw8) | medium | Array key bypasses the protected-key check | `routes/endpoints.js` requires a string key and checks it before validation and assignment | `byok-endpoint-validation.js`. Load path: #349 |
| [GHSA-jgh4-9h2v-9v43](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-jgh4-9h2v-9v43) | medium | Public fallback `ENDPOINT_STORE_SECRET` | `endpoint-store.js` never uses the public value; it generates a per-install `endpoints.key` (0600) and re-encrypts legacy stores | `endpoint-store-secret.js`, `endpoint-persistence.js`. Compose default: #338 |
| [GHSA-pxmh-43x7-mhr4](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-pxmh-43x7-mhr4) | medium | Cached session URL paired with the new provider's key | `prepareSessionForLlmCall` re-resolves the URL from the current endpoint config every turn | `llm-url-from-config.js`, `prepare-session-apikey-exposure.test.js` |
| [GHSA-5jh8-p3f6-x577](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-5jh8-p3f6-x577) | medium | Background tasks get developer tools in demo mode | `resolveTaskExperience` applies the demo policy before tools are chosen | `task-demo-policy.js`, `demo-mode.js`, `demo-experience-lock.js` |
| [GHSA-h66x-x4cj-wp7v](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-h66x-x4cj-wp7v) | medium | Commit message reaches a shell | `execFile('git', ['commit', '-m', message])` | `workspace-argv-git.js` |
| [GHSA-mxv2-rgc6-j3vg](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-mxv2-rgc6-j3vg) | medium | content-gen `run_setup` keys reach a shell | `execFile('pwsh', [...])`, no shell | Keys still in argv: #339 (adds a source test) |
| [GHSA-7wjq-rgjg-fv62](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-7wjq-rgjg-fv62) | medium | website `runPs1` reaches a shell | `execFile('pwsh', ['-File', script, ...argv])`, colon-bound params | None yet: #350 |
| [GHSA-84jc-m65g-4p74](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-84jc-m65g-4p74) | medium | Workspace routes follow symlinks | `resolveWorkspacePath` + lstat/realpath containment, `O_NOFOLLOW` opens via `workspace-fs.js` | `workspace-symlink-containment.js`, `workspace-symlink-final.js`, `workspace-fd-verify.js`, `workspace-root.js` |
| [GHSA-82rh-5jhx-wj74](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-82rh-5jhx-wj74) | medium | Agent file tools follow symlinks | `openInside` / `mkdirInside` / `readdirInside` (`workspace-fs.js`) | `agent-tools-unit.js`, `workspace-artifacts-containment.js`, `workspace-sandbox.js` |
| [GHSA-c8q5-vqwf-8rgm](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-c8q5-vqwf-8rgm) | medium | Agent shell shares the dashboard's identity | Compose sends commands to the `exec-worker` container (separate identity, workspace-only mount, own token); exec is opt-in | `workspace-exec-worker.js`, `tools/exec-worker/tests/server.test.mjs`. Outside Compose, commands still run in-process, production included; #348 (open) would refuse that under `NODE_ENV=production` only |
| [GHSA-f5q4-j549-8gf9](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-f5q4-j549-8gf9) | low | Availability fallback ignores endpoint policy | `getAvailabilityFallbackEndpoint` filters by experience and demo policy, and keeps the session endpoint when nothing qualifies | `review-blockers.js` (policy only). Dedicated test: #350 |
| [GHSA-2vx8-6m8h-j7hj](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-2vx8-6m8h-j7hj) | low | Cleared messages come back after restart | `DELETE /:id/messages` persists the snapshot before replying, and returns 500 on failure | `session-clear-persist.js` |
| [GHSA-63jv-3xmv-c3v8](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-63jv-3xmv-c3v8) | low | `DATABASE_SSL` disables cert checks | `rejectUnauthorized: true`; `DATABASE_SSL_CA` option; `DATABASE_SSL_INSECURE` is dev-only and ignored in production | `persistence-ssl.js` |
| [GHSA-r5x8-qxg8-fjqc](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-r5x8-qxg8-fjqc) | low | Invoice HTML injection | `ConvertTo-HtmlText` (HtmlEncode) for client name and description | `test/invoice.Tests.ps1` |
| [GHSA-2cfp-j3rf-6j86](https://github.com/nitsuah/motor-pool/security/advisories/GHSA-2cfp-j3rf-6j86) | low | 5 path-containment findings | `content.js` and `outputs.js` check with a separator (`root + sep`) and `outputs.js` validates the session id; `invoice.ps1` allows only `^[a-z0-9][a-z0-9-]{0,99}$` slugs; website `safeOutputPath` + `OUTPUT_PREFIX`; `read_leads` validates names through `leadsFileName` | `content-download-containment.js`, `content-artifacts.js`, `session-outputs.js`, `session-outputs-ids.js`, `test/website-output-path.test.mjs`, `test/invoice.Tests.ps1` |

Also run, for shared routing and policy: `byok-endpoints.js`, `custom-endpoint-routing.js`, `session-endpoint-filter.js`, `persistence-ssl.js`.

## Residual hardening (imp issues)

| Issue | What | From |
| --- | --- | --- |
| #337 | `dashboard/tests/session-stream-tools.js` can't be parsed by CodeQL, so the file drops out of code scanning | CodeQL status |
| #338 | Remove the legacy `ENDPOINT_STORE_SECRET` default from compose | GHSA-jgh4 |
| #339 | content-gen setup keys go via env, not argv | GHSA-mxv2 |
| #347 | Bind 8082, 9000, 3100, 16686 and 4318 to loopback. Ollama's 8081 stays on the LAN on purpose | GHSA-mjcj (same class) |
| #348 | Refuse in-process exec under `NODE_ENV=production` | GHSA-c8q5 |
| #349 | Validate endpoint keys on load | GHSA-whjm |
| #350 | Regression tests for the fallback policy and website `execFile` | GHSA-f5q4, GHSA-7wjq |
