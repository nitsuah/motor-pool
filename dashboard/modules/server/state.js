// In-memory session / task state shared by the routers, plus the task helpers that read it.

// Session / task state
export const sessions = new Map();
export const sessionCounterRef = { current: 0 };
export const tasks = new Map();
let taskCounter = 0;
const TASK_STATUSES = new Set(['pending', 'in_progress', 'blocked', 'completed']);
const TASK_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
export const pullStatus = new Map();

export function normalizeTaskStatus(value) {
  if (!value) return 'pending';
  const normalized = String(value).toLowerCase();
  return TASK_STATUSES.has(normalized) ? normalized : null;
}

export function normalizeTaskPriority(value) {
  if (!value) return 'medium';
  const normalized = String(value).toLowerCase();
  return TASK_PRIORITIES.has(normalized) ? normalized : null;
}

export function buildTaskSummary(task) {
  return {
    id: task.id, title: task.title, description: task.description,
    status: task.status, priority: task.priority, sessionId: task.sessionId,
    assignedSessionName: task.assignedSessionName, assignedUserId: task.assignedUserId,
    createdAt: task.createdAt, updatedAt: task.updatedAt, completedAt: task.completedAt || null,
  };
}

export function resolveTaskAssignment(sessionId) {
  if (!sessionId) return { sessionId: null, assignedSessionName: null, assignedUserId: null };
  const session = sessions.get(sessionId);
  if (!session) return null;
  return { sessionId, assignedSessionName: session.name, assignedUserId: session.userId };
}

export function getNextTaskId() {
  return `task_${Date.now()}_${++taskCounter}`;
}
