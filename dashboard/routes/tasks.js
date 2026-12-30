import express from 'express';
import { createJobQueue } from '../modules/job-queue.js';
import { getPool, initPersistence } from '../persistence.js';

export function createTasksRouter({ tasks, sessions, eventBus, logStructured, normalizeTaskStatus, normalizeTaskPriority, buildTaskSummary, resolveTaskAssignment }) {
  const router = express.Router();
  let taskCounter = 0;

  router.get('/tasks', (req, res) => {
    const { status, sessionId, priority, q, limit: limitParam } = req.query;
    const normalizedStatus = status ? normalizeTaskStatus(status) : null;
    const normalizedPriorityFilter = priority ? normalizeTaskPriority(priority) : null;
    const searchTerm = q && typeof q === 'string' ? q.trim().toLowerCase() : null;
    const limit = limitParam ? Math.max(1, Math.min(500, parseInt(limitParam, 10) || 100)) : null;

    if (status && !normalizedStatus) {
      return res.status(400).json({ success: false, error: 'Invalid status filter' });
    }
    if (priority && !normalizedPriorityFilter) {
      return res.status(400).json({ success: false, error: 'Invalid priority filter' });
    }

    const allItems = Array.from(tasks.values())
      .filter((task) => (normalizedStatus ? task.status === normalizedStatus : true))
      .filter((task) => (normalizedPriorityFilter ? task.priority === normalizedPriorityFilter : true))
      .filter((task) => (sessionId ? task.sessionId === sessionId : true))
      .filter((task) => (searchTerm ? task.title.toLowerCase().includes(searchTerm) || task.description.toLowerCase().includes(searchTerm) : true))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const byStatus = { pending: 0, in_progress: 0, blocked: 0, completed: 0 };
    allItems.forEach((task) => {
      byStatus[task.status] = (byStatus[task.status] || 0) + 1;
    });

    const items = (limit ? allItems.slice(0, limit) : allItems).map(buildTaskSummary);

    res.json({
      success: true,
      tasks: items,
      total: allItems.length,
      summary: { total: allItems.length, byStatus }
    });
  });

  router.post('/tasks', express.json(), (req, res) => {
    const { title, description = '', priority, sessionId } = req.body || {};

    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ success: false, error: 'title is required' });
    }

    const normalizedPriority = normalizeTaskPriority(priority);
    if (!normalizedPriority) {
      return res.status(400).json({ success: false, error: 'Invalid priority' });
    }

    const assignment = resolveTaskAssignment(sessionId);
    if (sessionId && !assignment) {
      return res.status(400).json({ success: false, error: 'Assigned session does not exist' });
    }

    const taskId = `task_${Date.now()}_${++taskCounter}`;
    const now = new Date();
    const task = {
      id: taskId,
      title: title.trim().slice(0, 140),
      description: typeof description === 'string' ? description.trim().slice(0, 2000) : '',
      status: 'pending',
      priority: normalizedPriority,
      sessionId: assignment?.sessionId || null,
      assignedSessionName: assignment?.assignedSessionName || null,
      assignedUserId: assignment?.assignedUserId || null,
      createdAt: now,
      updatedAt: now,
      completedAt: null
    };

    tasks.set(taskId, task);

    logStructured?.('info', 'task_created', { taskId, priority: task.priority, sessionId: task.sessionId });

    eventBus.emit('task_created', {
      session_id: task.sessionId,
      user_id: task.assignedUserId || 'anonymous',
      model: null, endpoint: null, experience: null,
      metadata: { taskId, status: task.status, priority: task.priority, hasAssignment: Boolean(task.sessionId) }
    });

    if (task.sessionId) {
      eventBus.emit('task_routed', {
        session_id: task.sessionId,
        user_id: task.assignedUserId || 'anonymous',
        model: null, endpoint: null, experience: null,
        metadata: { taskId, toSessionId: task.sessionId }
      });
    }

    res.json({ success: true, task: buildTaskSummary(task) });
  });

  router.get('/tasks/:id', (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, task: buildTaskSummary(task) });
  });

  router.put('/tasks/:id', express.json(), (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, error: 'Task not found' });
    }

    const { title, description, status, priority, sessionId } = req.body || {};

    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim()) {
        return res.status(400).json({ success: false, error: 'title must be a non-empty string' });
      }
      task.title = title.trim().slice(0, 140);
    }

    if (description !== undefined) {
      if (typeof description !== 'string') {
        return res.status(400).json({ success: false, error: 'description must be a string' });
      }
      task.description = description.trim().slice(0, 2000);
    }

    if (priority !== undefined) {
      const normalizedPriority = normalizeTaskPriority(priority);
      if (!normalizedPriority) {
        return res.status(400).json({ success: false, error: 'Invalid priority' });
      }
      task.priority = normalizedPriority;
    }

    if (status !== undefined) {
      const normalizedStatus = normalizeTaskStatus(status);
      if (!normalizedStatus) {
        return res.status(400).json({ success: false, error: 'Invalid status' });
      }

      if (task.status !== normalizedStatus) {
        logStructured?.('info', 'task_status_changed', { taskId: task.id, from: task.status, to: normalizedStatus });
        task.status = normalizedStatus;
        eventBus.emit('task_status_changed', {
          session_id: task.sessionId,
          user_id: task.assignedUserId || 'anonymous',
          model: null, endpoint: null, experience: null,
          metadata: { taskId: task.id, status: normalizedStatus }
        });
      }
    }

    if (sessionId !== undefined) {
      const assignment = resolveTaskAssignment(sessionId);
      if (sessionId && !assignment) {
        return res.status(400).json({ success: false, error: 'Assigned session does not exist' });
      }

      const previousSessionId = task.sessionId;
      task.sessionId = assignment?.sessionId || null;
      task.assignedSessionName = assignment?.assignedSessionName || null;
      task.assignedUserId = assignment?.assignedUserId || null;

      if (previousSessionId !== task.sessionId) {
        eventBus.emit('task_routed', {
          session_id: task.sessionId,
          user_id: task.assignedUserId || 'anonymous',
          model: null, endpoint: null, experience: null,
          metadata: { taskId: task.id, fromSessionId: previousSessionId, toSessionId: task.sessionId }
        });
      }
    }

    if (task.status === 'completed' && !task.completedAt) {
      task.completedAt = new Date();
      eventBus.emit('task_completed', {
        session_id: task.sessionId,
        user_id: task.assignedUserId || 'anonymous',
        model: null, endpoint: null, experience: null,
        metadata: { taskId: task.id, priority: task.priority }
      });
    }

    if (task.status !== 'completed') {
      task.completedAt = null;
    }

    task.updatedAt = new Date();
    tasks.set(task.id, task);

    res.json({ success: true, task: buildTaskSummary(task) });
  });

  router.delete('/tasks/:id', (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, error: 'Task not found' });
    }

    logStructured?.('info', 'task_deleted', { taskId: task.id, status: task.status });
    tasks.delete(req.params.id);
    eventBus.emit('task_deleted', {
      session_id: task.sessionId,
      user_id: task.assignedUserId || 'anonymous',
      model: null, endpoint: null, experience: null,
      metadata: { taskId: task.id, status: task.status }
    });

    res.json({ success: true, deleted: true });
  });

  router.get('/sessions/:id/tasks', (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) {
      return res.status(404).json({ success: false, error: 'Session not found' });
    }

    const sessionTasks = Array.from(tasks.values())
      .filter((t) => t.sessionId === req.params.id)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map(buildTaskSummary);

    const byStatus = { pending: 0, in_progress: 0, blocked: 0, completed: 0 };
    sessionTasks.forEach((t) => { byStatus[t.status] = (byStatus[t.status] || 0) + 1; });

    res.json({ success: true, tasks: sessionTasks, summary: { total: sessionTasks.length, byStatus } });
  });

  // ============ IMPS JOB QUEUE ENDPOINTS ============
  // Principal is attached by principalAuth middleware
  function getJobQueue(req) {
    const principalId = req.principal?.id;
    const workerId = req.principal?.id || `worker-${Date.now()}`;
    if (!principalId) return null;
    return createJobQueue({ principalId, workerId, leaseSeconds: 300 });
  }

  // The claim's `attempts` value, echoed back by the worker as its fencing token.
  function claimAttempt(req, res) {
    const attempt = req.body?.attempt;
    // The upper bound is the INTEGER column's; past it Postgres errors instead.
    if (Number.isInteger(attempt) && attempt > 0 && attempt <= 2147483647) return attempt;
    res.status(400).json({ success: false, error: 'attempt (from the claim response) is required' });
    return null;
  }

  router.post('/imps', express.json(), async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    const { type = 'imp', payload = {} } = req.body || {};
    try {
      const jobId = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const pool = getPool();
      if (!pool) return res.status(503).json({ success: false, error: 'Database not available' });

      await pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2)`,
        [jobId, req.principal.id, type, JSON.stringify(payload)]
      );

      const job = await queue.get(jobId);
      res.json({ success: true, job });
    } catch (err) {
      logStructured?.('error', 'imp_create_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to create job' });
    }
  });

  router.get('/imps', async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    const { status } = req.query;
    try {
      const jobs = await queue.list(status);
      res.json({ success: true, jobs, total: jobs.length });
    } catch (err) {
      logStructured?.('error', 'imp_list_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to list jobs' });
    }
  });

  router.get('/imps/:id', async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    try {
      const job = await queue.get(req.params.id);
      if (!job) return res.status(404).json({ success: false, error: 'Job not found' });
      if (job.principal_id !== req.principal.id) return res.status(403).json({ success: false, error: 'Forbidden' });
      res.json({ success: true, job });
    } catch (err) {
      logStructured?.('error', 'imp_get_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to get job' });
    }
  });

  router.post('/imps/:id/claim', async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    try {
      const job = await queue.claim();
      if (!job) return res.status(404).json({ success: false, error: 'No pending jobs' });
      if (job.principal_id !== req.principal.id) return res.status(403).json({ success: false, error: 'Forbidden' });
      res.json({ success: true, job });
    } catch (err) {
      logStructured?.('error', 'imp_claim_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to claim job' });
    }
  });

  router.post('/imps/:id/heartbeat', express.json(), async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    const attempt = claimAttempt(req, res);
    if (attempt === null) return;
    try {
      const ok = await queue.heartbeat(req.params.id, attempt);
      if (!ok) return res.status(403).json({ success: false, error: 'Cannot heartbeat (not claimer or not claimed)' });
      const job = await queue.get(req.params.id);
      res.json({ success: true, job });
    } catch (err) {
      logStructured?.('error', 'imp_heartbeat_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to heartbeat' });
    }
  });

  router.post('/imps/:id/complete', express.json(), async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    const { result = {} } = req.body || {};
    const attempt = claimAttempt(req, res);
    if (attempt === null) return;
    try {
      const ok = await queue.complete(req.params.id, attempt, result);
      if (!ok) return res.status(403).json({ success: false, error: 'Cannot complete (not claimer or not claimed)' });
      const job = await queue.get(req.params.id);
      res.json({ success: true, job });
    } catch (err) {
      logStructured?.('error', 'imp_complete_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to complete job' });
    }
  });

  router.post('/imps/:id/fail', express.json(), async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    const { error = 'Unknown error' } = req.body || {};
    const attempt = claimAttempt(req, res);
    if (attempt === null) return;
    try {
      const result = await queue.fail(req.params.id, attempt, error);
      if (result.attempts === undefined) return res.status(403).json({ success: false, error: 'Cannot fail (not claimer or not claimed)' });
      const job = await queue.get(req.params.id);
      res.json({ success: true, job, requeued: result.requeued, attempts: result.attempts, maxAttempts: result.maxAttempts });
    } catch (err) {
      logStructured?.('error', 'imp_fail_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to fail job' });
    }
  });

  router.post('/imps/:id/hold', express.json(), async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null;
    try {
      const ok = await queue.ownerHold(req.params.id, reason);
      if (!ok) return res.status(403).json({ success: false, error: 'Cannot hold (not owner or not holdable)' });
      res.json({ success: true, job: await queue.get(req.params.id) });
    } catch (err) {
      logStructured?.('error', 'imp_hold_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to hold job' });
    }
  });

  router.post('/imps/:id/release', async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    try {
      const ok = await queue.release(req.params.id);
      if (!ok) return res.status(403).json({ success: false, error: 'Cannot release (not owner or not held)' });
      res.json({ success: true, job: await queue.get(req.params.id) });
    } catch (err) {
      logStructured?.('error', 'imp_release_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to release job' });
    }
  });

  router.post('/imps/:id/cancel', async (req, res) => {
    const queue = getJobQueue(req);
    if (!queue) return res.status(401).json({ success: false, error: 'Principal not found' });

    try {
      const ok = await queue.cancel(req.params.id);
      if (!ok) return res.status(403).json({ success: false, error: 'Cannot cancel (not owner or not cancellable)' });
      const job = await queue.get(req.params.id);
      res.json({ success: true, job });
    } catch (err) {
      logStructured?.('error', 'imp_cancel_failed', { error: err.message });
      res.status(500).json({ success: false, error: 'Failed to cancel job' });
    }
  });

  return router;
}
