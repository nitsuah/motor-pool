#!/usr/bin/env node
/**
 * exec-worker: runs workspace shell commands for the dashboard in its own
 * container. It has no npm dependencies, sees only the workspace mount, and
 * answers only callers that present the shared token.
 *
 *   POST /exec   { command, cwd? }  -> { stdout, stderr, exitCode, timedOut, truncated, durationMs }
 *   GET  /health                    -> { ok: true }
 *
 * Each command runs in its own process group under /bin/sh with a minimal
 * environment, is killed when it passes the timeout, and is killed once its
 * combined output passes the output cap.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve as resolvePath, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MIN_TOKEN_LENGTH = 24;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_COMMAND_LENGTH = 16 * 1024;

function sameSecret(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function bearerToken(header) {
  const value = String(header ?? '');
  if (value.slice(0, 7).toLowerCase() !== 'bearer ') return '';
  return value.slice(7).trim();
}

/** Reads the shared token from EXEC_WORKER_TOKEN, else from EXEC_WORKER_TOKEN_FILE. */
export function loadToken(env = process.env) {
  const direct = String(env.EXEC_WORKER_TOKEN ?? '').trim();
  if (direct) return direct;
  const file = String(env.EXEC_WORKER_TOKEN_FILE ?? '').trim();
  if (!file) return '';
  try { return readFileSync(file, 'utf8').trim(); } catch (err) {
    // Name the real cause: otherwise this surfaces as a misleading "token too short".
    throw new Error(`cannot read EXEC_WORKER_TOKEN_FILE ${file}: ${err.code || err.message}`);
  }
}

const positiveInt = (v, fallback) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * Resolves an optional cwd (relative to root) and returns its real path when it
 * is the root or a directory below it, else null. Symlinks are resolved first,
 * so a link pointing outside the root is refused.
 */
export function resolveCwd(root, cwd) {
  const rootReal = realpathSync(root);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (cwd === undefined || cwd === null || cwd === '' || cwd === '.') return rootReal;
  if (typeof cwd !== 'string' || cwd.includes('\0')) return null;
  const rel = cwd.replace(/\\/g, '/').replace(/^\/+/, '');
  let real;
  try { real = realpathSync(resolvePath(rootReal, rel)); } catch { return null; }
  if (real !== rootReal && !real.startsWith(rootPrefix)) return null;
  try { if (!statSync(real).isDirectory()) return null; } catch { return null; }
  return real;
}

function killGroup(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/** Runs one command. Never rejects; failures come back as a non-zero exitCode. */
export function runCommand(command, { cwd, timeoutMs, maxOutputBytes, shell = '/bin/sh', onStart }) {
  return new Promise((done) => {
    const started = Date.now();
    const out = { stdout: [], stderr: [] };
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const child = spawn(shell, ['-c', command], {
      cwd,
      detached: true, // own process group, so the whole tree is killed on timeout
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: '/tmp',
        LANG: 'C.UTF-8',
        TERM: 'dumb',
      },
    });
    const onData = (stream) => (chunk) => {
      if (truncated) return;
      const room = maxOutputBytes - bytes;
      if (chunk.length > room) {
        if (room > 0) out[stream].push(chunk.subarray(0, room));
        bytes = maxOutputBytes;
        truncated = true;
        killGroup(child);
        return;
      }
      out[stream].push(chunk);
      bytes += chunk.length;
    };
    child.once('spawn', () => onStart?.(child.pid));
    child.stdout.on('data', onData('stdout'));
    child.stderr.on('data', onData('stderr'));
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
    const finish = (exitCode, signal, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let stderr = Buffer.concat(out.stderr).toString('utf8');
      if (extraErr) stderr = stderr ? `${stderr}\n${extraErr}` : extraErr;
      if (timedOut) stderr += `${stderr ? '\n' : ''}[exec-worker] killed after ${timeoutMs} ms`;
      if (truncated) stderr += `${stderr ? '\n' : ''}[exec-worker] output passed ${maxOutputBytes} bytes; command killed`;
      done({
        stdout: Buffer.concat(out.stdout).toString('utf8'),
        stderr,
        exitCode: timedOut ? 124 : (exitCode ?? 1),
        signal: signal || null,
        timedOut,
        truncated,
        durationMs: Date.now() - started,
      });
    };
    child.on('error', (err) => finish(127, null, err.message));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Builds the worker's HTTP server (not yet listening).
 * options: root, token, timeoutMs, maxOutputBytes, maxConcurrent, shell,
 * onCommandStart (called with the pid once a command's process has spawned).
 */
export function createExecWorker({ root, token, timeoutMs = 30000, maxOutputBytes = 1024 * 1024, maxConcurrent = 4, shell, onCommandStart } = {}) {
  if (!root) throw new Error('root is required');
  if (!token || String(token).length < MIN_TOKEN_LENGTH) {
    throw new Error(`a shared token of at least ${MIN_TOKEN_LENGTH} characters is required`);
  }
  realpathSync(root); // fail fast if the workspace is missing
  let running = 0;

  return http.createServer(async (req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && url === '/health') return sendJson(res, 200, { ok: true });
    if (url !== '/exec') return sendJson(res, 404, { error: 'Not found' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });

    const presented = bearerToken(req.headers.authorization);
    if (!presented || !sameSecret(presented, token)) {
      req.resume();
      return sendJson(res, 401, { error: 'Authentication required' });
    }

    let body;
    try {
      body = JSON.parse(await readBody(req, MAX_BODY_BYTES) || '{}');
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.status === 413 ? 'Request too large' : 'Invalid JSON' });
    }
    const command = body?.command;
    if (typeof command !== 'string' || !command.trim()) return sendJson(res, 400, { error: 'command is required' });
    if (command.length > MAX_COMMAND_LENGTH) return sendJson(res, 413, { error: 'command too long' });
    const cwd = resolveCwd(root, body.cwd);
    if (!cwd) return sendJson(res, 400, { error: 'Invalid cwd' });
    if (running >= maxConcurrent) return sendJson(res, 429, { error: 'Too many commands running' });

    running++;
    try {
      const result = await runCommand(command, { cwd, timeoutMs, maxOutputBytes, shell, onStart: onCommandStart });
      sendJson(res, 200, result);
    } finally {
      running--;
    }
  });
}

async function main() {
  const env = process.env;
  const root = env.EXEC_WORKER_ROOT || '/workspace';
  const token = loadToken(env);
  const server = createExecWorker({
    root,
    token,
    timeoutMs: positiveInt(env.EXEC_TIMEOUT_MS, 30000),
    maxOutputBytes: positiveInt(env.EXEC_MAX_OUTPUT_BYTES, 1024 * 1024),
    maxConcurrent: positiveInt(env.EXEC_MAX_CONCURRENT, 4),
  });
  // EXEC_WORKER_PORT=0 picks a free port (tests); the log line reports the real one.
  const port = env.EXEC_WORKER_PORT === '0' ? 0 : positiveInt(env.EXEC_WORKER_PORT, 3300);
  server.listen(port, env.EXEC_WORKER_HOST || '0.0.0.0', () => {
    console.log(JSON.stringify({ level: 'info', eventType: 'exec_worker_listening', port: server.address().port, root }));
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    // The message never includes the token value.
    console.error(JSON.stringify({ level: 'error', eventType: 'exec_worker_start_failed', error: err.message }));
    process.exit(1);
  });
}
