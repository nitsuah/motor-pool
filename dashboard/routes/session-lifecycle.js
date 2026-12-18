import { randomBytes } from 'crypto';
import express from 'express';

/** Registers these session routes on the shared sessions router (same order as before the split). */
export function registerSessionLifecycleRoutes(router, {
  sessions,
  eventBus,
  logStructured,
  LLM_CONFIG,
  upsertSessionContext,
}) {
  router.get('/:id/health', async (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

    // Probe the endpoint to verify reachability
    let endpointReachable = false;
    try {
      const epUrl = session.llmUrl || LLM_CONFIG[session.endpoint]?.url;
      if (epUrl) {
        const ctrl = AbortSignal.timeout(2000);
        const probe = await fetch(`${epUrl}/api/tags`, { signal: ctrl }).catch(() =>
          fetch(`${epUrl}/v1/models`, { signal: AbortSignal.timeout(2000) }).catch(() => null)
        );
        endpointReachable = !!(probe?.ok);
      }
    } catch { /* unreachable */ }

    res.json({
      success: true,
      health: {
        sessionId: session.id,
        status: session.status || 'idle',
        lastActivity: session.lastActivity || session.updatedAt,
        messageCount: session.messages.length,
        errorCount: session.errorCount || 0,
        endpoint: session.endpoint,
        endpointReachable,
        uptime: Math.floor((Date.now() - new Date(session.createdAt).getTime()) / 1000),
      },
    });
  });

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
}
