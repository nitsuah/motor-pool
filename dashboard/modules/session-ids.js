/**
 * Shapes of the session ids this server generates:
 *  - sess_<Date.now()>_<5 random bytes as hex>          (routes/sessions.js, routes/session-lifecycle.js)
 *  - sess_task_<Date.now()>_<3 random bytes as hex>     (modules/server/task-dispatch.js)
 * Output directories are removed only for ids of exactly these shapes, so a
 * restored or hand-named session such as "cache" never maps onto tmp/<name>.
 */
const GENERATED_SESSION_ID = /^sess_(?:task_\d+_[0-9a-f]{6}|\d+_[0-9a-f]{10})$/;

export function isGeneratedSessionId(id) {
  return typeof id === 'string' && GENERATED_SESSION_ID.test(id);
}
