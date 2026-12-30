// Everything that happens only when server.js really listens: workspace sandbox
// check, auth startup policy, HTTP + WebSocket listeners, task runner, shutdown.
import { startTaskRunner } from '../../task-runner.js';
import { flushSessionSnapshot } from '../session-snapshot.js';
import { shutdown as shutdownTracing } from '../../tracing.js';
import { createUpgradeVerifier } from '../origin-guard.js';
import { attachEventWebSocketServer, eventBus } from '../event-bus.js';
import { configureNineRouter, isTruthyEnv, LLM_CONFIG, NEMOCLAW_URL, BB_MCP_ENABLED, BB_MCP_URL, DOCKER_RUNNER_URL, TOOL_SERVERS } from '../llm-config.js';
import { logStructured } from '../logger.js';
import { ensureWorkspaceSandbox, isSandboxSeeded } from '../workspace-sandbox.js';
import { DOCKER_CONTROL_ENABLED, PORT, WORKSPACE_ROOT } from './config.js';
import { hostGuardOptions } from './middleware.js';
import { checkHttpService, getServiceRegistry, runComposeAction } from './services.js';
import { tasks } from './state.js';
import { createTaskDispatcher } from './task-dispatch.js';

export async function startServer({ app, dashboardAuth, principalAuth, authBootstrapError, getExperienceTools, runAgentLoop }) {
  // Agents work in their own checkout, not the host repo (see modules/workspace-sandbox.js).
  // Under compose the `workspace-seed` service seeds it; WORKSPACE_SANDBOX_SOURCE lets
  // a non-compose run seed in-process. Either way, never serve agents from an
  // empty or half-seeded workspace: refuse to start instead.
  if (WORKSPACE_ROOT && isTruthyEnv(process.env.WORKSPACE_SANDBOX)) {
    try {
      if (process.env.WORKSPACE_SANDBOX_SOURCE) {
        await ensureWorkspaceSandbox({ root: WORKSPACE_ROOT, source: process.env.WORKSPACE_SANDBOX_SOURCE, logStructured });
      }
      if (!(await isSandboxSeeded(WORKSPACE_ROOT))) {
        throw new Error(`${WORKSPACE_ROOT} has not been seeded (run the workspace-seed service, or set WORKSPACE_SANDBOX_SOURCE)`);
      }
    } catch (err) {
      logStructured('error', 'workspace_sandbox_failed', { root: WORKSPACE_ROOT, error: err.message });
      process.exit(1);
    }
  }

  // Loopback by default; containers set HOST=0.0.0.0 and publish the port on 127.0.0.1.
  const HOST = process.env.HOST || '127.0.0.1';
  try {
    dashboardAuth.assertStartupPolicy(HOST);
  } catch (err) {
    logStructured('error', 'dashboard_auth_config_invalid', { host: HOST, error: err.message });
    process.exit(1);
  }
  if (dashboardAuth.generated) {
    console.log(`Dashboard access token (generated for this run): ${dashboardAuth.token}`);
  }
  if (authBootstrapError) {
    logStructured('error', 'auth_config_invalid', { error: authBootstrapError.message });
    process.exit(1);
  }
  if (principalAuth.devModeRequested()) {
    logStructured('warn', principalAuth.isProduction() ? 'auth_dev_mode_ignored' : 'auth_dev_mode_enabled', { reason: principalAuth.isProduction() ? 'production' : 'MP_AUTH_DEV_MODE' });
  }
  if (dashboardAuth.optOutRequested() && dashboardAuth.isProduction()) {
    logStructured('warn', 'dashboard_auth_optout_ignored', { reason: 'production' });
  }
  const server = app.listen(PORT, HOST, () => {
    logStructured('info', 'server_started', {
      host: HOST,
      port: PORT,
      endpoints: Object.fromEntries(Object.entries(LLM_CONFIG).map(([key, config]) => [key, config.url])),
      nemoClawUrl: NEMOCLAW_URL,
      bbMcpEnabled: BB_MCP_ENABLED,
      bbMcpUrl: BB_MCP_URL,
      websocketPath: '/ws/events',
    });
    configureNineRouter({ log: logStructured })
      .catch((err) => logStructured('warn', 'ninerouter_check_failed', { error: err.message }));
    checkHttpService(`${DOCKER_RUNNER_URL}/models`, 3000)
      .then(() => logStructured('info', 'docker_runner_reachable', { url: DOCKER_RUNNER_URL }))
      .catch(() => logStructured('warn', 'docker_runner_unreachable', {
        url: DOCKER_RUNNER_URL,
        hint: 'Enable Docker Desktop Model Runner or set DOCKER_RUNNER_URL in .env',
      }));
  });

  const verifyOriginAndHost = createUpgradeVerifier(hostGuardOptions);
  attachEventWebSocketServer(server, (request) => verifyOriginAndHost(request), {
    authenticate: principalAuth.authenticate,
    authenticateToken: principalAuth.authenticateToken,
    revalidate: principalAuth.revalidate,
    isGateAuthorized: (request) => dashboardAuth.isAuthorized(request),
  });

  // dispatchMessage: creates or reuses a session, then runs the agent loop non-streaming
  const dispatchTaskMessage = createTaskDispatcher({ getExperienceTools, runAgentLoop });
  startTaskRunner(tasks, eventBus, dispatchTaskMessage, {
    TOOL_SERVERS, serviceRegistry: getServiceRegistry(),
    dockerControlEnabled: DOCKER_CONTROL_ENABLED, runComposeAction, logStructured,
  });

  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    // Persist immediately so open WebSocket connections cannot keep the
    // shutdown callback from protecting the most recent session changes.
    flushSessionSnapshot(logStructured);
    try {
      await shutdownTracing();
    } catch (err) {
      logStructured('warn', 'tracing_shutdown_failed', { error: err.message });
    }
    server.close(() => {
      flushSessionSnapshot(logStructured);
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
