import express from 'express';
import { rmSync } from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { handleSessionMessage } from './session-message.js';
import { handleSessionStream } from './session-stream.js';
import { flushSessionSnapshot } from '../modules/session-snapshot.js';

export function createSessionsRouter(deps) {
  const {
    sessions,
    sessionCounterRef,
    eventBus,
    logStructured,
    LLM_CONFIG,
    PUBLIC_DEMO_MODE,
    DEMO_EXPERIENCE,
    MAX_INPUT_CHARS,
    MAX_OUTPUT_CHARS,
    DEVICE_PROFILE,
    resolveRequestedExperience,
    isKnownExperience,
    isKnownSafetyMode,
    resolveSessionEndpoint,
    resolveConfiguredSafetyMode,
    isEndpointAllowed,
    getExperienceConfig,
    getAllowedEndpoints,
    coerceModelForEndpoint,
    resolveEndpointUrl,
    prepareSessionForLlmCall,
    ensureRunnableModelForSession,
    getExperienceTools,
    runPromptHandlers,
    runAgentLoop,
    upsertSessionContext,
    markSessionEnded,
    persistEvent,
    activeDockerRunnerModelRef,
    TOOL_SERVERS,
    serviceRegistry,
    dockerControlEnabled,
    runComposeAction,
    tokenEconomizer,
  } = deps;

  const router = express.Router();

  // Session identifiers are not authorization credentials. Resolve ownership
  // from authenticated principal before every ID-scoped read or mutation.
  router.use('/:id', (req, res, next) => {
    const principal = req.principal;
    if (!principal?.id || !principal?.role) {
      return res.status(401).json({ success: false, error: 'Principal authentication required' });
    }
    const session = sessions.get(req.params.id);
    if (!session) {
      // Preserve the DELETE /:id idempotency contract: deleting an already
      // deleted session is a successful no-op. Other ID-scoped paths 404.
      if (req.method === 'DELETE' && req.path === '/') return next();
      return res.status(404).json({ success: false, error: 'Session not found' });
    }
    if (principal.role !== 'superadmin' && session.userId !== principal.id) {
      // Use the same response as a missing session to avoid confirming its existence.
      return res.status(404).json({ success: false, error: 'Session not found' });
    }
    return next();
  });

  // Shared deps passed to the extracted message/stream handlers
  const handlerDeps = {
    sessions,
    eventBus,
    logStructured,
    LLM_CONFIG,
    MAX_OUTPUT_CHARS,
    DEVICE_PROFILE,
    runPromptHandlers,
    prepareSessionForLlmCall,
    resolveEndpointUrl,
    getExperienceTools,
    runAgentLoop,
    upsertSessionContext,
    activeDockerRunnerModelRef,
    TOOL_SERVERS,
    serviceRegistry,
    dockerControlEnabled,
    runComposeAction,
    tokenEconomizer,
  };

  // POST / - Create session
  router.post('/', async (req, res) => {
    const {
      endpoint: requestedEndpoint = 'primary',
      name = `session-${++sessionCounterRef.current}`,
      userId: requestedUserId,
      userRole: requestedUserRole,
      experience: requestedExperience = 'developer',
      safetyMode,
    } = req.body;

    const experience = resolveRequestedExperience(requestedExperience);

    if (!isKnownExperience(experience)) {
      return res.status(400).json({ success: false, error: 'Invalid experience' });
    }

    if (safetyMode && !isKnownSafetyMode(safetyMode)) {
      return res.status(400).json({ success: false, error: 'Invalid safety mode' });
    }

    const endpoint = resolveSessionEndpoint(experience, requestedEndpoint);
    const endpointWasAdjusted = endpoint !== requestedEndpoint;
    const model = endpointWasAdjusted
      ? LLM_CONFIG[endpoint]?.defaultModel || LLM_CONFIG.primary.defaultModel
      : coerceModelForEndpoint(endpoint, req.body.model) || LLM_CONFIG[endpoint]?.defaultModel || LLM_CONFIG.primary.defaultModel;
    const resolvedSafetyMode = resolveConfiguredSafetyMode(experience, safetyMode);

    if (!req.principal?.id || !req.principal?.role) {
      return res.status(401).json({ success: false, error: 'Principal authentication required' });
    }

    const sessionId = `sess_${Date.now()}_${randomBytes(5).toString('hex')}`;
    const resolvedLlmUrl = await resolveEndpointUrl(endpoint);
    // Superadmins may create sessions on behalf of another principal for
    // administrative/dev workflows. Every other role is bound to its token.
    const sessionOwnerId = req.principal.role === 'superadmin'
      && typeof requestedUserId === 'string' && requestedUserId.trim()
      ? requestedUserId : req.principal.id;
    const sessionOwnerRole = req.principal.role === 'superadmin'
      && typeof requestedUserRole === 'string' && requestedUserRole.trim()
      ? requestedUserRole : req.principal.role;

    const session = {
      id: sessionId, name, model, endpoint,
      llmUrl: resolvedLlmUrl, messages: [],
      createdAt: new Date(), updatedAt: new Date(),
      userId: sessionOwnerId, userRole: sessionOwnerRole,
      experience, safetyMode: resolvedSafetyMode, useSafeModeEnabled: false,
      status: 'idle', lastActivity: new Date(), errorCount: 0,
    };

    sessions.set(sessionId, session);
    upsertSessionContext(session, logStructured);

    eventBus.emit('session_start', {
      session_id: sessionId, user_id: session.userId,
      model, endpoint, experience,
      metadata: {
        safetyMode: resolvedSafetyMode, userRole: session.userRole,
        endpointAdjusted: endpointWasAdjusted, publicDemoMode: PUBLIC_DEMO_MODE,
        requestedExperience: requestedExperience || null, resolvedExperience: experience,
      },
    });

    res.json({
      success: true,
      session: { id: sessionId, name, model, endpoint, experience, safetyMode: resolvedSafetyMode, endpointAdjusted: endpointWasAdjusted, createdAt: session.createdAt },
    });
  });

  // GET / - List sessions (with owner filtering)
  router.get('/', (req, res) => {
    if (!req.principal?.id || !req.principal?.role) {
      return res.status(401).json({ success: false, error: 'Principal authentication required' });
    }
    const { experience, userId: filterUserId, endpoint: filterEndpoint } = req.query;
    let sessionList = Array.from(sessions.values());
    if (req.principal.role !== 'superadmin') {
      sessionList = sessionList.filter(s => s.userId === req.principal.id);
    }
    if (filterUserId) {
      sessionList = sessionList.filter(s => s.userId === filterUserId);
    }
    if (experience) {
      sessionList = sessionList.filter(s => s.experience === experience);
    }
    if (filterEndpoint) {
      sessionList = sessionList.filter(s => s.endpoint === filterEndpoint);
    }
    res.json({
      success: true,
      sessions: sessionList.map(s => ({
        id: s.id,
        name: s.name,
        model: s.model,
        endpoint: s.endpoint,
        messageCount: s.messages.length,
        experience: s.experience,
        safetyMode: s.safetyMode,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        userId: s.userId,
      })),
    });
  });

  // GET /:id - Get session detail
  router.get('/:id', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    res.json({
      success: true,
      session: {
        id: session.id,
        name: session.name,
        model: session.model,
        endpoint: session.endpoint,
        messages: session.messages,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        userId: session.userId,
        userRole: session.userRole,
        experience: session.experience,
        safetyMode: session.safetyMode,
        status: session.status,
        lastActivity: session.lastActivity,
        errorCount: session.errorCount,
      },
    });
  });

  // GET /:id/health - Session health check
  router.get('/:id/health', async (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

    let endpointHealthy = false;
    let endpointError = null;
    const epUrl = session.llmUrl || LLM_CONFIG[session.endpoint]?.url;
    if (epUrl) {
      try {
        const ctrl = AbortSignal.timeout(2000);
        const probe = await fetch(`${epUrl}/api/tags`, { signal: ctrl }).catch(() =>
          fetch(`${epUrl}/v1/models`, { signal: AbortSignal.timeout(2000) }).catch(() => null)
        );
        endpointHealthy = probe?.ok === true;
      } catch (err) {
        endpointError = err.message;
      }
    }

    const uptime = session.createdAt ? Date.now() - new Date(session.createdAt).getTime() : 0;
    res.json({
      success: true,
      health: {
        sessionId: session.id,
        status: session.status,
        endpoint: session.endpoint,
        model: session.model,
        endpointReachable: endpointHealthy,
        endpointError,
        messageCount: session.messages.length,
        errorCount: session.errorCount,
        lastActivity: session.lastActivity,
        uptime,
      },
    });
  });

  // POST /:id/fork
  router.post('/:id/fork', express.json(), (req, res) => {
    const parent = sessions.get(req.params.id);
    if (!parent) return res.status(404).json({ success: false, error: 'Session not found' });
    const { atMessageIndex } = req.body || {};
    const cutoff = typeof atMessageIndex === 'number'
      ? Math.min(Math.max(0, atMessageIndex + 1), parent.messages.length)
      : parent.messages.length;

    const forkId = `sess_${Date.now()}_${randomBytes(5).toString('hex')}`;
    const forkName = `${parent.name} (fork)`.slice(0, 80);
    const fork = {
      id: forkId,
      name: forkName,
      model: parent.model,
      endpoint: parent.endpoint,
      llmUrl: parent.llmUrl,
      messages: parent.messages.slice(0, cutoff).map(m => ({ ...m })),
      createdAt: new Date(),
      updatedAt: new Date(),
      userId: parent.userId,
      userRole: parent.userRole,
      experience: parent.experience,
      safetyMode: parent.safetyMode,
      useSafeModeEnabled: false,
      status: 'idle',
      lastActivity: new Date(),
      errorCount: 0,
    };

    sessions.set(forkId, fork);
    upsertSessionContext(fork, logStructured);
    eventBus.emit('session_fork', {
      session_id: forkId, user_id: fork.userId,
      model: fork.model, endpoint: fork.endpoint, experience: fork.experience,
      metadata: { parentId: parent.id, cutoff },
    });
    logStructured('info', 'session_forked', { parentId: parent.id, forkId, cutoff });

    res.json({
      success: true,
      session: { id: forkId, name: forkName, messageCount: fork.messages.length, endpoint: fork.endpoint, model: fork.model, experience: fork.experience },
    });
  });

  // POST /:id/restart
  router.post('/:id/restart', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    const cleared = session.messages.length;
    session.messages = [];
    session.status = 'idle';
    session.errorCount = 0;
    session.lastActivity = new Date();
    session.updatedAt = new Date();
    upsertSessionContext(session, logStructured);
    eventBus.emit('session_restart', {
      session_id: session.id, user_id: session.userId,
      model: session.model, endpoint: session.endpoint, experience: session.experience,
      metadata: { cleared },
    });
    logStructured('info', 'session_restarted', { sessionId: session.id, cleared });
    res.json({ success: true, cleared, status: 'idle' });
  });

  // POST /:id/stop
  router.post('/:id/stop', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    if (session.status === 'stopped') return res.json({ success: true, already: true });
    session.status = 'stopped';
    session.lastActivity = new Date();
    session.updatedAt = new Date();
    upsertSessionContext(session, logStructured);
    eventBus.emit('session_stopped', {
      session_id: session.id, user_id: session.userId,
      model: session.model, endpoint: session.endpoint, experience: session.experience,
      metadata: { messageCount: session.messages.length },
    });
    logStructured('info', 'session_stopped', { sessionId: session.id });
    res.json({ success: true, status: 'stopped' });
  });

  // Message and stream handlers
  router.post('/:id/message', (req, res) => handleSessionMessage(req, res, handlerDeps));
  router.post('/:id/stream', (req, res) => handleSessionStream(req, res, handlerDeps));

  // PATCH /:id/name
  router.patch('/:id/name', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    const { name } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, error: 'name must be a non-empty string' });
    }
    session.name = name.trim().slice(0, 80);
    session.updatedAt = new Date();
    upsertSessionContext(session, logStructured);
    res.json({ success: true, name: session.name });
  });

  // PATCH /:id/experience
  router.patch('/:id/experience', express.json(), (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    const { experience } = req.body || {};
    if (!experience || !isKnownExperience(experience)) {
      return res.status(400).json({ success: false, error: 'Invalid experience' });
    }
    if (PUBLIC_DEMO_MODE && experience !== 'safechat') {
      return res.status(403).json({ success: false, error: 'Demo mode locked to safechat' });
    }
    session.experience = experience;
    session.updatedAt = new Date();
    upsertSessionContext(session, logStructured);
    res.json({ success: true, experience: session.experience });
  });

  // PUT /:id/model - Model/endpoint switching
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

  // DELETE / - Bulk delete sessions
  router.delete('/', express.json(), (req, res) => {
    const principal = req.principal;
    if (!principal?.id || !principal?.role) {
      return res.status(401).json({ success: false, error: 'Principal authentication required' });
    }
    const { ids, deleteAll } = req.body || {};
    if (!Array.isArray(ids) && !deleteAll) {
      return res.status(400).json({ success: false, error: 'Provide an ids array or set deleteAll: true' });
    }

    const isSuperadmin = principal.role === 'superadmin';
    const requestedIds = Array.isArray(ids) ? ids : Array.from(sessions.keys());

    // Validate the entire explicit batch before any side effect. Missing ids
    // remain idempotent no-ops; another principal's existing id returns the
    // same 404 as a missing id, and never causes a partial deletion.
    if (Array.isArray(ids) && !isSuperadmin) {
      const hasForeignSession = requestedIds.some((id) => {
        const session = sessions.get(id);
        return session && session.userId !== principal.id;
      });
      if (hasForeignSession) {
        return res.status(404).json({ success: false, error: 'Session not found' });
      }
    }

    const toDelete = requestedIds.filter((id) => {
      const session = sessions.get(id);
      return session && (isSuperadmin || session.userId === principal.id);
    });
    let deleted = 0;
    for (const id of toDelete) {
      const session = sessions.get(id);
      if (!session) continue;
      session.endedAt = new Date();
      eventBus.emit('session_end', {
        session_id: id, user_id: session.userId,
        model: session.model, endpoint: session.endpoint, experience: session.experience,
        metadata: { messageCount: session.messages.length },
      });
      upsertSessionContext(session, logStructured);
      markSessionEnded(id, session.endedAt, logStructured);
      sessions.delete(id);
      // Clean up any session output files
      try {
        rmSync(path.join(process.cwd(), 'tmp', id), { recursive: true, force: true });
      } catch { /* non-fatal */ }
      deleted++;
    }
    res.json({ success: true, deleted });
  });

  // DELETE /:id - Delete single session
  router.delete('/:id', (req, res) => {
    const exists = sessions.has(req.params.id);
    if (exists) {
      const session = sessions.get(req.params.id);
      session.endedAt = new Date();
      eventBus.emit('session_end', {
        session_id: req.params.id, user_id: session?.userId,
        model: session?.model, endpoint: session?.endpoint, experience: session?.experience,
        metadata: { messageCount: session?.messages.length },
      });
      upsertSessionContext(session, logStructured);
      markSessionEnded(req.params.id, session.endedAt, logStructured);
      sessions.delete(req.params.id);
      // Clean up any session output files
      try {
        rmSync(path.join(process.cwd(), 'tmp', req.params.id), { recursive: true, force: true });
      } catch { /* non-fatal */ }
    }
    res.json({ success: true, deleted: exists });
  });

  // DELETE /:id/messages - Clear session messages
  router.delete('/:id/messages', async (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    const count = session.messages.length;
    session.messages = [];
    session.updatedAt = new Date();
    // Persist the cleared state now so the on-disk snapshot drops the old messages.
    try {
      await upsertSessionContext(session, logStructured);
    } catch (err) {
      logStructured?.('warn', 'session_context_upsert_failed', { sessionId: session.id, error: err.message });
    }
    if (!flushSessionSnapshot(logStructured)) {
      return res.status(500).json({ success: false, error: 'Failed to persist cleared messages' });
    }
    logStructured?.('info', 'session_messages_cleared', { sessionId: session.id, cleared: count });
    eventBus.emit('session_messages_cleared', {
      session_id: session.id, user_id: session.userId,
      model: session.model, endpoint: session.endpoint, experience: session.experience,
      metadata: { cleared: count },
    });
    res.json({ success: true, cleared: count });
  });

  // POST /:id/feedback
  router.post('/:id/feedback', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

    const { messageIndex, positive } = req.body;
    if (typeof positive !== 'boolean') return res.status(400).json({ success: false, error: 'positive (boolean) is required' });
    if (!Number.isInteger(messageIndex)) return res.status(400).json({ success: false, error: 'messageIndex must be an integer' });
    if (messageIndex < 0 || messageIndex >= session.messages.length) return res.status(400).json({ success: false, error: 'messageIndex is out of range' });
    const idx = Number(messageIndex);
    const msg = session.messages[idx];
    if (msg?.role !== 'assistant') return res.status(400).json({ success: false, error: 'Feedback can only be recorded for assistant messages' });
    if (msg?.feedback) return res.status(409).json({ success: false, error: 'Feedback already submitted for this message' });

    msg.feedback = positive ? 'up' : 'down';
    msg.feedbackAt = new Date();
    session.updatedAt = new Date();
    upsertSessionContext(session, logStructured);

    const eventType = positive ? 'feedback_positive' : 'feedback_negative';
    eventBus.emit(eventType, {
      session_id: session.id, user_id: session.userId,
      model: session.model, endpoint: session.endpoint, experience: session.experience,
      metadata: { messageIndex },
    });

    res.json({ success: true, recorded: eventType });
  });

  // GET /:id/export - Export session transcript
  router.get('/:id/export', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: "Session not found" });
    const format = (req.query.format || "markdown").toLowerCase();
    if (format === "json") {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="${session.id}.json"`);
      return res.json({
        id: session.id, name: session.name, experience: session.experience,
        endpoint: session.endpoint, model: session.model,
        createdAt: session.createdAt, updatedAt: session.updatedAt,
        messages: session.messages.map(m => ({
          role: m.role, content: m.content,
          timestamp: m.timestamp, feedback: m.feedback || undefined,
        })),
      });
    }

    // Default: Markdown
    const lines = [
      `# ${session.name}`,
      ``,
      `*Experience: ${session.experience} . Endpoint: ${session.endpoint} . Model: ${session.model}*`,
      `*Exported: ${new Date().toISOString()}*`,
      ``,
    ];
    for (const msg of session.messages) {
      const role = msg.role === "assistant" ? "ASSISTANT" : msg.role === "user" ? "USER" : "TOOL";
      lines.push(``, `## ${role}`, ``, msg.content || JSON.stringify(msg, null, 2), ``);
    }
    res.setHeader("Content-Type", "text/markdown");
    res.setHeader("Content-Disposition", `attachment; filename="${session.id}.md"`);
    res.send(lines.join("\n"));
  });

  // GET /:id/replay - Get replay data
  router.get('/:id/replay', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
    const steps = (session.messages || []).map((msg, idx) => ({
      index: idx,
      role: msg.role,
      content: msg.content,
      timestamp: msg.timestamp || session.createdAt,
      toolCalls: msg.tool_calls || msg.toolCalls || [],
      feedback: msg.feedback || null,
    }));
    res.json({
      success: true,
      replay: {
        totalSteps: steps.length,
        steps,
        sessionId: session.id,
        name: session.name,
        model: session.model,
        experience: session.experience,
      },
    });
  });

  return router;
}
