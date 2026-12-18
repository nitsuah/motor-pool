import express from 'express';
import { createSessionLifecycleRouter } from './session-lifecycle.js';
import { createSessionModelRouter } from './session-model.js';
import { createSessionFeedbackRouter } from './session-feedback.js';
import { handleSessionMessage } from './session-message.js';
import { handleSessionStream } from './session-stream.js';

export function createSessionsRouter(deps) {
  const router = express.Router();

  // Shared deps passed to the extracted message/stream handlers
  const handlerDeps = {
    sessions: deps.sessions,
    eventBus: deps.eventBus,
    logStructured: deps.logStructured,
    LLM_CONFIG: deps.LLM_CONFIG,
    MAX_OUTPUT_CHARS: deps.MAX_OUTPUT_CHARS,
    DEVICE_PROFILE: deps.DEVICE_PROFILE,
    runPromptHandlers: deps.runPromptHandlers,
    prepareSessionForLlmCall: deps.prepareSessionForLlmCall,
    resolveEndpointUrl: deps.resolveEndpointUrl,
    getExperienceTools: deps.getExperienceTools,
    runAgentLoop: deps.runAgentLoop,
    upsertSessionContext: deps.upsertSessionContext,
    activeDockerRunnerModelRef: deps.activeDockerRunnerModelRef,
    TOOL_SERVERS: deps.TOOL_SERVERS,
    serviceRegistry: deps.serviceRegistry,
    dockerControlEnabled: deps.dockerControlEnabled,
    runComposeAction: deps.runComposeAction,
    tokenEconomizer: deps.tokenEconomizer,
  };

  // Mount sub-routers
  router.use('/', createSessionLifecycleRouter(deps));
  router.use('/:id', createSessionModelRouter(deps));
  router.use('/:id', createSessionFeedbackRouter(deps));
  router.post('/:id/message', (req, res) => handleSessionMessage(req, res, handlerDeps));
  router.post('/:id/stream', (req, res) => handleSessionStream(req, res, handlerDeps));

  return router;
}
