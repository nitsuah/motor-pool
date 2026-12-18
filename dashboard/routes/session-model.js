import express from 'express';
import { isEndpointAllowed } from '../safety.js';

export function createSessionModelRouter(deps) {
  const {
    sessions,
    eventBus,
    logStructured,
    upsertSessionContext,
    LLM_CONFIG,
    PUBLIC_DEMO_MODE,
    coerceModelForEndpoint,
    resolveEndpointUrl,
  } = deps;

  const router = express.Router();

  router.use('/:id', (req, res, next) => {
    const principal = req.principal;
    if (!principal?.id || !principal?.role) {
      return res.status(401).json({ success: false, error: 'Principal authentication required' });
    }
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    if (principal.role !== 'superadmin' && session.userId !== principal.id) {
      return res.status(404).json({ success: false, error: 'Session not found' });
    }
    return next();
  });

  router.put('/:id/model', async (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

    const { endpoint, model } = req.body;
    if (!endpoint || !LLM_CONFIG[endpoint]) {
      return res.status(400).json({ success: false, error: 'Invalid endpoint' });
    }
    if (!isEndpointAllowed(session.experience, endpoint)) {
      return res.status(403).json({ success: false, error: 'Endpoint is not allowed for this experience' });
    }
    if (PUBLIC_DEMO_MODE && endpoint !== 'primary') {
      return res.status(403).json({ success: false, error: 'Public demo mode only allows the primary endpoint' });
    }

    const prevEndpoint = session.endpoint;
    session.endpoint = endpoint;
    session.model = coerceModelForEndpoint(endpoint, model) || LLM_CONFIG[endpoint].defaultModel;
    session.llmUrl = await resolveEndpointUrl(endpoint);
    session.updatedAt = new Date();
    upsertSessionContext(session, logStructured);

    eventBus.emit('model_switched', {
      session_id: session.id, user_id: session.userId,
      model: session.model, endpoint, experience: session.experience,
      metadata: { from: prevEndpoint, to: endpoint },
    });

    res.json({
      success: true,
      message: `Switched to ${LLM_CONFIG[endpoint].name}`,
      session: { endpoint, model: session.model, llmUrl: session.llmUrl },
    });
  });

  return router;
}
