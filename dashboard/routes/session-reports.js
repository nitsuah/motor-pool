
/** Registers these session routes on the shared sessions router (same order as before the split). */
export function registerSessionReportRoutes(router, {
  sessions,
  eventBus,
  logStructured,
  upsertSessionContext,
}) {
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

  router.get('/:id/export', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

    const fmt = (req.query.format || 'markdown').toLowerCase();
    if (fmt === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${session.id}.json"`);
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
      `*Experience: ${session.experience} · Endpoint: ${session.endpoint} · Model: ${session.model}*`,
      `*Exported: ${new Date().toISOString()}*`,
      ``,
    ];
    for (const m of session.messages) {
      const role = m.role === 'user' ? '**You**' : '**AI**';
      const ts = m.timestamp ? ` *(${new Date(m.timestamp).toISOString()})*` : '';
      lines.push(`${role}${ts}`, ``, m.content, ``);
    }

    const filename = session.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.md"`);
    res.send(lines.join('\n'));
  });

  // Replay endpoint — returns messages as ordered steps for step-through UI
  router.get('/:id/replay', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

    const steps = session.messages.map((m, i) => ({
      step: i,
      role: m.role,
      content: m.content,
      timestamp: m.timestamp,
      blocked: m.blocked || false,
      redacted: m.redacted || false,
      toolLog: m.toolLog || null,
      feedback: m.feedback || null,
      filterFlags: m.filterFlags || [],
    }));

    res.json({
      success: true,
      replay: {
        sessionId: session.id,
        name: session.name,
        experience: session.experience,
        endpoint: session.endpoint,
        model: session.model,
        createdAt: session.createdAt,
        totalSteps: steps.length,
        steps,
      },
    });
  });
}
