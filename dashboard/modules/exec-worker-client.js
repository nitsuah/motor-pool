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

// The worker caps command output (1 MiB by default); this bounds what we accept from it.
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RESPONSE_BYTES) {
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
export async function runInExecWorker(command, { env = process.env, timeoutMs = 40000, fetchImpl = fetch } = {}) {
  const url = execWorkerUrl(env);
  if (!url) throw new ExecWorkerError('Exec worker not configured', 503);
  const token = execWorkerToken(env);
  if (!token) throw new ExecWorkerError('Exec worker token not available', 503);
  let res;
  try {
    res = await fetchImpl(new URL('/exec', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ command: String(command) }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch {
    throw new ExecWorkerError('Exec worker unavailable');
  }
  let body;
  try {
    body = JSON.parse(await readCapped(res));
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
