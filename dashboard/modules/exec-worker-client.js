import { readFileSync } from 'node:fs';

/**
 * Client for the exec-worker sidecar (tools/exec-worker). When
 * WORKSPACE_EXEC_URL is set, workspace shell commands (the /workspace/exec route
 * and the agent bash tool) run in that container instead of this process. There
 * is no in-process fallback: an unreachable worker is an error.
 *
 * The shared token comes from EXEC_WORKER_TOKEN, else from the file named by
 * EXEC_WORKER_TOKEN_FILE (written by compose's exec-init service). It is read
 * per call and never logged or returned.
 */

export const execWorkerUrl = (env = process.env) => String(env.WORKSPACE_EXEC_URL ?? '').trim();

export function execWorkerToken(env = process.env) {
  const direct = String(env.EXEC_WORKER_TOKEN ?? '').trim();
  if (direct) return direct;
  const file = String(env.EXEC_WORKER_TOKEN_FILE ?? '').trim();
  if (!file) return '';
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

export class ExecWorkerError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'ExecWorkerError';
    this.status = status;
  }
}

// Same defaults as the worker (tools/exec-worker/server.mjs). Compose passes
// EXEC_TIMEOUT_MS and EXEC_MAX_OUTPUT_BYTES to both containers, so the limits
// here follow whatever the worker is configured with.
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
// Time for the worker to kill the process tree and answer after its own timeout.
const TIMEOUT_MARGIN_MS = 10000;
// Room for the JSON envelope and the worker's notes on top of the output itself.
const RESPONSE_OVERHEAD_BYTES = 64 * 1024;

const positiveInt = (v, fallback) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** How long to wait for the worker: its command timeout plus a margin. */
export const execWorkerRequestTimeoutMs = (env = process.env) =>
  execTimeoutMs(env) + TIMEOUT_MARGIN_MS;

/** Per-command timeout (EXEC_TIMEOUT_MS, default 30 s), shared with the worker. */
export const execTimeoutMs = (env = process.env) => positiveInt(env.EXEC_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);

/** Exit code reported for a command killed on its timeout (as the worker and timeout(1) do). */
export const TIMEOUT_EXIT_CODE = 124;

/** Output cap for one command (EXEC_MAX_OUTPUT_BYTES, default 1 MiB), shared with the worker. */
export const execMaxOutputBytes = (env = process.env) =>
  positiveInt(env.EXEC_MAX_OUTPUT_BYTES, DEFAULT_MAX_OUTPUT_BYTES);

/**
 * Result shape for a command run in this process (WORKSPACE_EXEC=1 without a
 * worker), matching the worker path: execAsync kills on its timeout (SIGTERM)
 * and reports ERR_CHILD_PROCESS_STDIO_MAXBUFFER past maxBuffer.
 * Pass the resolved value, or the rejection error with failed=true.
 */
export function inProcessExecResult(value, failed = false) {
  if (!failed) return { stdout: value.stdout.trim(), stderr: value.stderr.trim(), exitCode: 0, timedOut: false, truncated: false };
  const truncated = value.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  const timedOut = !truncated && value.killed === true && value.signal === 'SIGTERM';
  let exitCode = Number.isInteger(value.code) ? value.code : 1;
  if (timedOut) exitCode = TIMEOUT_EXIT_CODE;
  return {
    stdout: String(value.stdout || '').trim(),
    stderr: String(value.stderr || value.message).trim(),
    exitCode,
    timedOut,
    truncated,
  };
}

/**
 * Largest response accepted from the worker, derived from its output cap.
 * JSON escaping can grow output up to 6x (a control byte becomes a six-character
 * escape), so a legitimate response at the cap always fits.
 */
export const execWorkerResponseLimit = (env = process.env) =>
  execMaxOutputBytes(env) * 6 + RESPONSE_OVERHEAD_BYTES;

async function readCapped(res, limit) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new ExecWorkerError('Exec worker response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Runs `command` in the worker. Resolves to { stdout, stderr, exitCode, ... } as
 * the worker reports it; rejects with ExecWorkerError when the worker cannot be
 * reached, refuses the request, or answers with something unexpected.
 */
export async function runInExecWorker(command, { env = process.env, timeoutMs = execWorkerRequestTimeoutMs(env), fetchImpl = fetch } = {}) {
  const url = execWorkerUrl(env);
  if (!url) throw new ExecWorkerError('Exec worker not configured', 503);
  const token = execWorkerToken(env);
  if (!token) throw new ExecWorkerError('Exec worker token not available', 503);
  let res;
  try {
    res = await fetchImpl(new URL('exec', String(url).endsWith('/') ? url : `${url}/`), { // keeps a path prefix in WORKSPACE_EXEC_URL
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ command: String(command) }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (err) {
    if (err?.name === 'TimeoutError') throw new ExecWorkerError(`Exec worker did not answer within ${timeoutMs} ms`, 504);
    throw new ExecWorkerError('Exec worker unavailable');
  }
  let body;
  try {
    body = JSON.parse(await readCapped(res, execWorkerResponseLimit(env)));
  } catch (err) {
    if (err instanceof ExecWorkerError) throw err;
    throw new ExecWorkerError('Exec worker sent an invalid response');
  }
  if (res.status === 401) throw new ExecWorkerError('Exec worker rejected the dashboard token');
  if (!res.ok) throw new ExecWorkerError(`Exec worker refused the command: ${String(body?.error || res.status)}`, res.status === 429 ? 429 : 502);
  return {
    stdout: String(body.stdout ?? ''),
    stderr: String(body.stderr ?? ''),
    exitCode: Number.isInteger(body.exitCode) ? body.exitCode : 1,
    timedOut: body.timedOut === true,
    truncated: body.truncated === true,
  };
}
