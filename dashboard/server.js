import express from 'express';
import cors from 'cors';
import { createHostGuard, createOriginGuard } from './modules/origin-guard.js';
import { createDashboardAuth } from './modules/dashboard-auth.js';
import { createMemoryStore, createPgStore, createPrincipalService, createUnavailableStore } from './modules/principals.js';
import { createPrincipalAuth } from './modules/principal-auth.js';
import { EXEC_ROLES } from './modules/exec-flag.js';
import { createAdminRouter, whoAmIHandler } from './routes/admin.js';
import axios from 'axios';
import { join } from 'path';
import { initSessionSnapshot } from './modules/session-snapshot.js';
import {
  getPool,
  getStatus as getPersistenceStatus,
  initPersistence,
  persistEvent,
} from './persistence.js';
import { createJobQueue } from './modules/job-queue.js';
import {
  getStatus as getTracingStatus,
  initTracing,
} from './tracing.js';
import { createWorkspaceRouter } from './routes/workspace.js';
import { createTasksRouter } from './routes/tasks.js';
import { createRunnerRouter } from './routes/runner.js';
import { createMetricsRouter } from './routes/metrics.js';
import { createDockerRouter } from './routes/docker.js';
import { createSessionsRouter } from './routes/sessions.js';
import { createContentRouter } from './routes/content.js';
import { createModelsRouter } from './routes/models.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createToolsRouter } from './routes/tools.js';
import { createConnectorsRouter } from './routes/connectors.js';
import { createEndpointsRouter } from './routes/endpoints.js';
import { createDiscoverRouter } from './routes/discover.js';
import { createChannelsRouter } from './routes/channels.js';
import { createMcpRegistryRouter } from './routes/mcp-registry.js';
import { createPluginsRouter } from './routes/plugins.js';
import { createWorktreesRouter } from './routes/worktrees.js';
import { createPluginRegistry } from './modules/plugin-loader.js';
import { createTokenEconomizer } from './modules/token-economizer.js';
import outputsRouter from './routes/outputs.js';
import {
  isKnownExperience, isKnownSafetyMode, getExperienceConfig, getAllowedEndpoints,
  getPublicExperienceConfigs, isEndpointAllowed, resolveSessionEndpoint,
  resolveConfiguredSafetyMode, resolveEffectiveSafetyMode,
  classifyInput, detectPII, filterResponse, redactSensitiveText, sanitizeResponse,
  normalizePromptText, applyOutputControls, calculateAverageMessagesPerSession,
} from './safety.js';
import { logStructured } from './modules/logger.js';
import {
  DOCKER_RUNNER_URL, activeDockerRunnerModelRef,
  DEVICE_PROFILES, DEVICE_PROFILE,
  LLM_CONFIG, NEMOCLAW_URL, BB_MCP_URL, BB_MCP_ENABLED,
  TOOL_SERVERS,
} from './modules/llm-config.js';
import { parseMcpRpcResponse } from './modules/mcp-helpers.js';
import { eventBus, attachEventWebSocketServer } from './modules/event-bus.js';
import { createAgentHelpers } from './modules/agent-tools.js';
// Keep config.js first among the modules/server/ imports: it loads .env, and must
// run after the imports above.
import {
  DASHBOARD_DIR, DEMO_EXPERIENCE, DOCKER_COMPOSE_FILE, DOCKER_CONTROL_ENABLED, DOCKER_ENV_FILE,
  DOCKER_PROJECT_DIR, IN_DOCKER, MAX_INPUT_CHARS, MAX_OUTPUT_CHARS, MODEL_PULL_TIMEOUT_MS, PORT,
  PRIMARY_LLM_URL_CANDIDATES, PUBLIC_DEMO_MODE, TMUX_ALLOWED_COMMANDS, TMUX_ENABLED, TMUX_SESSION,
  TOOL_CALL_TIMEOUT_MS, WEBHOOK_SECRET, WEBSITE_OUTPUT_DIR, WORKSPACE_ROOT, WORKTREE_ROOT,
  execAsync, execFileAsync, resolveRequestedExperience, resolveTaskExperience,
} from './modules/server/config.js';
import {
  buildTaskSummary, getNextTaskId, normalizeTaskPriority, normalizeTaskStatus, pullStatus,
  resolveTaskAssignment, sessionCounterRef, sessions, tasks,
} from './modules/server/state.js';
import { checkHttpService, checkTcpService, getServiceRegistry, runComposeAction } from './modules/server/services.js';
import {
  checkModelInRunnerList, chooseRunnableOllamaModel, coerceModelForEndpoint, ensureRunnableModelForSession,
  fetchDockerRunnerModels, fetchOllamaModels, isEndpointAllowedWithCustom, normalizeOllamaModelName,
  prepareSessionForLlmCall, resolveEndpointUrl, resolvePrimaryLlmUrl, resolveSessionEndpointWithCustom,
} from './modules/server/llm-resolution.js';
import { markSessionEndedWithSnapshot, upsertSessionContextWithSnapshot } from './modules/server/session-persistence.js';
import { runPromptHandlers } from './modules/server/prompt-handlers.js';
import {
  apiLimiter, captureWebhookRawBody, corsAllowedOrigins, corsOptions, hostGuardOptions, logApiRequest,
} from './modules/server/middleware.js';
import { apiHealthHandler } from './modules/server/health.js';
import { startServer } from './modules/server/start.js';

const app = express();

await initTracing(logStructured);
await initPersistence(logStructured);
// Requeues (or fails) jobs whose lease ran out; a no-op without Postgres.
createJobQueue({ pollIntervalMs: 60_000 }).startReaper((err) => logStructured('warn', 'job_reap_failed', { error: err.message }));

// Principals & API tokens: Postgres when persistence is up; in-memory only when no
// database is configured. A configured but unreachable database fails closed.
function principalStore() {
  if (getPool()) return createPgStore(getPool());
  if (getPersistenceStatus().configured) return createUnavailableStore('database configured but unavailable');
  return createMemoryStore();
}
const principalService = createPrincipalService({ store: principalStore(), logStructured });
let authBootstrapError = null;
if (principalService.storeKind === 'unavailable') {
  logStructured('error', 'auth_store_unavailable', { reason: 'database configured but unavailable; principal routes will refuse every request' });
} else {
  try {
    const result = await principalService.bootstrap();
    logStructured('info', 'auth_store_ready', { store: principalService.storeKind, bootstrap: result.reason ?? 'created' });
  } catch (err) {
    authBootstrapError = err;
    logStructured('error', 'auth_bootstrap_failed', { error: err.message });
  }
}
initSessionSnapshot(sessions, logStructured);

// Plugin registry — scans dashboard/config/plugins/*.plugin.json at boot.
// Manifests are pure data; a bad file is logged and skipped, never fatal.
// Created before createAgentHelpers so enabled plugin tools can be merged into the
// tool list handed to the model for developer/research/website experiences.
const pluginRegistry = createPluginRegistry({ eventBus, logStructured });
pluginRegistry.reload();

const tokenEconomizer = createTokenEconomizer({
  isEnabled: () => pluginRegistry.get('tokeneconomizer')?.enabled === true,
  invoke: async (toolName, body) => {
    const plugin = pluginRegistry.get('tokeneconomizer');
    if (!plugin?.enabled) return { ok: false, reason: 'disabled' };
    const tool = pluginRegistry.getTool('tokeneconomizer', toolName);
    if (!tool) return { ok: false, reason: 'unknown_tool' };
    const response = await axios({
      method: tool.method,
      url: tool.endpoint,
      timeout: tool.timeoutMs,
      maxRedirects: 0,
      headers: plugin.headers,
      data: body,
    });
    return response.data;
  },
});

const { getExperienceTools, runAgentLoop } = createAgentHelpers({
  WORKSPACE_ROOT, execAsync, TOOL_SERVERS, TOOL_CALL_TIMEOUT_MS, pluginRegistry,
});

// Router instances (initialized after shared state + helpers are declared)
const tasksRouter = createTasksRouter({ tasks, sessions, eventBus, logStructured, normalizeTaskStatus, normalizeTaskPriority, buildTaskSummary, resolveTaskAssignment });
const workspaceRouter = createWorkspaceRouter(WORKSPACE_ROOT);

app.use(cors(corsOptions));
// Only known Host names are served (loopback, compose service, CORS/ALLOWED_HOSTS entries).
app.use(createHostGuard(hostGuardOptions));
// Non-read requests from a browser origin must be same-host or allowlisted.
app.use(createOriginGuard(() => corsAllowedOrigins()));
// Rate limiting middleware to prevent DoS
// Also covers /auth/ (login), so token guessing is throttled; this sits before the auth middleware.
app.use(['/api/', '/auth/'], apiLimiter);
// Everything below requires the dashboard token (login page, /auth/login and /health excepted).
const dashboardAuth = createDashboardAuth({ verifyPrincipalToken: (t) => principalService.verifyToken(t) });
const principalAuth = createPrincipalAuth({ service: principalService, sessionBinding: dashboardAuth.sessionBinding, logStructured });
app.use(dashboardAuth.loginRouter());
// Attach req.principal (API token, token-bound session, or dev mode) before the dashboard gate.
app.use(principalAuth.resolve());
app.use(dashboardAuth.middleware());
// Principal-only routes: shell, worktrees, administration, and the imps API.
app.use('/api/workspace/exec', principalAuth.requireAuth(EXEC_ROLES));
app.use('/api/worktrees', principalAuth.requireAuth(EXEC_ROLES));
app.use('/api/admin', principalAuth.requireAuth(['superadmin']));
app.use('/api/imps', principalAuth.requireAuth(['superadmin', 'operator', 'dispatcher']));
app.use('/api/runner', principalAuth.requireAuth(['runner']));
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.use('/api/webhooks/trigger', captureWebhookRawBody);
app.use(express.json());

app.use(logApiRequest);
app.use(express.static(join(DASHBOARD_DIR, 'dist')));

// ============ API ROUTES ============

app.use('/api', createDockerRouter({
  DOCKER_CONTROL_ENABLED, DOCKER_COMPOSE_FILE, DOCKER_PROJECT_DIR, DOCKER_ENV_FILE,
  LLM_CONFIG, DEVICE_PROFILE, DEVICE_PROFILES, PRIMARY_LLM_URL_CANDIDATES,
  DOCKER_RUNNER_URL, MODEL_PULL_TIMEOUT_MS,
  BB_MCP_ENABLED, BB_MCP_URL, NEMOCLAW_URL, IN_DOCKER, WORKSPACE_ROOT,
  getServiceRegistry, runComposeAction, resolvePrimaryLlmUrl,
  fetchOllamaModels, fetchDockerRunnerModels, checkModelInRunnerList,
  checkTcpService, checkHttpService, normalizeOllamaModelName,
  execFileAsync, pullStatus, eventBus, logStructured, activeDockerRunnerModelRef,
}));

app.use('/api', createContentRouter({ WEBSITE_OUTPUT_DIR, WORKSPACE_ROOT }));
app.use('/api', outputsRouter);

app.use('/api', createModelsRouter({
  LLM_CONFIG, resolvePrimaryLlmUrl, PRIMARY_LLM_URL_CANDIDATES,
  PUBLIC_DEMO_MODE, PORT, DOCKER_CONTROL_ENABLED, NEMOCLAW_URL,
  getPersistenceStatus, getTracingStatus, logStructured,
}));

app.get('/api/demo-mode', (req, res) => {
  res.json({
    success: true, enabled: PUBLIC_DEMO_MODE,
    enforcedExperience: PUBLIC_DEMO_MODE ? DEMO_EXPERIENCE : null,
    allowedEndpoints: PUBLIC_DEMO_MODE ? ['primary'] : Object.keys(LLM_CONFIG),
    websocketPath: '/ws/events',
  });
});

app.get('/api/persistence/status', (req, res) => {
  res.json({ success: true, persistence: getPersistenceStatus() });
});

app.get('/api/tracing/status', (req, res) => {
  res.json({ success: true, tracing: getTracingStatus() });
});

app.use('/api/sessions', principalAuth.requireAuth(), createSessionsRouter({
  sessions, sessionCounterRef, eventBus, logStructured,
  LLM_CONFIG, PUBLIC_DEMO_MODE, DEMO_EXPERIENCE, MAX_INPUT_CHARS, MAX_OUTPUT_CHARS,
  DEVICE_PROFILE, resolveRequestedExperience, isKnownExperience, isKnownSafetyMode,
  resolveSessionEndpoint: resolveSessionEndpointWithCustom, resolveConfiguredSafetyMode, isEndpointAllowed: isEndpointAllowedWithCustom,
  getExperienceConfig, getAllowedEndpoints, coerceModelForEndpoint,
  resolveEndpointUrl, prepareSessionForLlmCall, ensureRunnableModelForSession,
  tokenEconomizer,
  getExperienceTools, runPromptHandlers, runAgentLoop,
  upsertSessionContext: upsertSessionContextWithSnapshot, markSessionEnded: markSessionEndedWithSnapshot, persistEvent, activeDockerRunnerModelRef,
  TOOL_SERVERS, serviceRegistry: getServiceRegistry(), dockerControlEnabled: DOCKER_CONTROL_ENABLED, runComposeAction,
}));

app.use('/api', tasksRouter);

app.use('/api', createWebhooksRouter({
  tasks, getNextTaskId, eventBus, logStructured,
  webhookSecret: WEBHOOK_SECRET,
  normalizeTaskPriority, resolveTaskAssignment, buildTaskSummary,
}));

app.get('/api/me', principalAuth.requireAuth(), whoAmIHandler);
app.use('/api/admin', createAdminRouter({ service: principalService, logStructured }));
app.use('/api/runner', createRunnerRouter({ logStructured }));
app.use('/api/metrics', createMetricsRouter({ sessions, eventBus }));

app.get('/api/experiences', (req, res) => {
  res.json({
    success: true,
    experiences: getPublicExperienceConfigs(PUBLIC_DEMO_MODE),
    demoMode: { enabled: PUBLIC_DEMO_MODE, enforcedExperience: PUBLIC_DEMO_MODE ? DEMO_EXPERIENCE : null },
  });
});

app.use('/api', createToolsRouter({ TOOL_SERVERS, DOCKER_CONTROL_ENABLED, serviceRegistry: getServiceRegistry(), runComposeAction, eventBus, logStructured, TOOL_CALL_TIMEOUT_MS }));

app.use('/api', createConnectorsRouter({ BB_MCP_ENABLED, BB_MCP_URL, logStructured }));

app.use('/api', createEndpointsRouter({
  LLM_CONFIG, logStructured,
  requireEndpointWrite: principalAuth.requireAuth(['superadmin', 'operator']),
}));
app.use('/api', createDiscoverRouter({ LLM_CONFIG, logStructured }));
app.use('/api', createChannelsRouter({ eventBus, logStructured }));
app.use('/api', createMcpRegistryRouter({ logStructured, TOOL_SERVERS, serviceRegistry: getServiceRegistry(), DOCKER_CONTROL_ENABLED, runComposeAction }));
app.use('/api', createPluginsRouter({ pluginRegistry, logStructured }));
app.use('/api', createWorktreesRouter({
  execFileAsync, WORKSPACE_ROOT, WORKTREE_ROOT,
  TMUX_ENABLED, TMUX_SESSION, ALLOWED_COMMANDS: TMUX_ALLOWED_COMMANDS,
  EXEC_TIMEOUT_MS: process.env.AGENT_BOARD_TMUX_EXEC_TIMEOUT_MS,
  eventBus, logStructured,
}));

app.get('/api/health', apiHealthHandler);

app.use('/api', workspaceRouter);

// Serve SPA
app.get('/', (req, res) => {
  res.sendFile(join(DASHBOARD_DIR, 'dist', 'index.html'));
});

export {
  attachEventWebSocketServer,
  dashboardAuth,
  principalAuth,
  principalService,
  applyOutputControls,
  app,
  calculateAverageMessagesPerSession,
  checkModelInRunnerList,
  chooseRunnableOllamaModel,
  classifyInput,
  coerceModelForEndpoint,
  detectPII,
  filterResponse,
  getAllowedEndpoints,
  getExperienceConfig,
  isEndpointAllowed,
  normalizePromptText,
  normalizeOllamaModelName,
  normalizeTaskPriority,
  parseMcpRpcResponse,
  prepareSessionForLlmCall,
  TOOL_SERVERS,
  normalizeTaskStatus,
  redactSensitiveText,
  resolveConfiguredSafetyMode,
  resolveEffectiveSafetyMode,
  resolveSessionEndpoint,
  resolveTaskExperience,
  runPromptHandlers,
  sanitizeResponse,
};

if (process.env.AGENT_DASHBOARD_DISABLE_LISTEN !== '1') {
  await startServer({ app, dashboardAuth, principalAuth, authBootstrapError, getExperienceTools, runAgentLoop });
}
