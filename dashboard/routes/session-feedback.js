import express from 'express';

export function createSessionFeedbackRouter(deps) {
  const {
    sessions,
    eventBus,
    logStructured,
    upsertSessionContext,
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

  return router;
}
