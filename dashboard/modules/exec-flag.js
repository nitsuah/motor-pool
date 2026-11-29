import { timingSafeEqual, createHash } from 'node:crypto';

export const isOn = (v) => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());

/**
 * Switch for workspace shell execution: the `/workspace/exec` route and the
 * agent `bash` tool. Always off in public demo mode (PUBLIC_DEMO_MODE).
 * Otherwise a non-empty WORKSPACE_EXEC decides: `1`/`true` turns it on and any
 * other value (`0`, `false`, ...) turns it off. Left unset, it is on only when
 * WORKSPACE_EXEC_URL names an exec-worker sidecar, so commands never run in
 * this process unless WORKSPACE_EXEC is set explicitly.
 * The parsing is deliberately asymmetric: PUBLIC_DEMO_MODE only ever turns
 * execution off, so it accepts any common truthy spelling, while
 * WORKSPACE_EXEC turns on shell access and accepts only `1` or `true`.
 * Read at call time so the value can change between requests (and in tests).
 */
export function shellExecEnabled(env = process.env) {
  if (isOn(env.PUBLIC_DEMO_MODE)) return false;
  const flag = String(env.WORKSPACE_EXEC ?? '').trim().toLowerCase();
  if (flag) return ['1', 'true'].includes(flag);
  return String(env.WORKSPACE_EXEC_URL ?? '').trim() !== '';
}

/** True when shell commands go to the exec-worker sidecar instead of running here. */
export const execViaWorker = (env = process.env) => String(env.WORKSPACE_EXEC_URL ?? '').trim() !== '';

/** Principal roles allowed to run shell commands and launch worktrees. */
export const EXEC_ROLES = Object.freeze(['superadmin', 'operator']);

// remoteAddress is always an IP literal, never a hostname.
const LOOPBACK = new Set(['127.0.0.1', '::1']);

function sameSecret(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

// Parses `Bearer <token>` without a regex (no backtracking on long input).
function bearerToken(header) {
  const value = String(header ?? '');
  if (value.slice(0, 7).toLowerCase() !== 'bearer ') return '';
  return value.slice(7).trim();
}

/**
 * Who may call the exec route. In the server, requireAuth already admitted an
 * operator or superadmin principal (req.principal), and that is sufficient.
 * Without one (the router mounted on its own), with WORKSPACE_EXEC_TOKEN set, the request must
 * carry it as `Authorization: Bearer <token>`. Without a token, only a loopback
 * peer is accepted, and never under NODE_ENV=production.
 * Returns { ok: true } or { ok: false, status, error }.
 */
export function authorizeExec(req, env = process.env) {
  if (req.principal && EXEC_ROLES.includes(req.principal.role)) return { ok: true };
  const token = String(env.WORKSPACE_EXEC_TOKEN ?? '').trim();
  if (token) {
    const presented = bearerToken(req.headers?.authorization);
    if (presented && sameSecret(presented, token)) return { ok: true };
    return { ok: false, status: 401, error: 'Authentication required' };
  }
  const peer = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (env.NODE_ENV !== 'production' && LOOPBACK.has(peer)) return { ok: true };
  return { ok: false, status: 403, error: 'Shell execution requires WORKSPACE_EXEC_TOKEN' };
}
