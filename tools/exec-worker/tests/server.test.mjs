import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createExecWorker, resolveCwd, loadToken, MIN_TOKEN_LENGTH } from '../server.mjs';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');

const TOKEN = 'a'.repeat(16) + 'shared-worker-token';
const base = mkdtempSync(join(tmpdir(), 'exec-worker-'));
const root = join(base, 'workspace');
const outside = join(base, 'outside');
mkdirSync(join(root, 'sub'), { recursive: true });
mkdirSync(outside);
symlinkSync(outside, join(root, 'escape'));

let server;
let port;

before(async () => {
  server = createExecWorker({ root, token: TOKEN, timeoutMs: 1000, maxOutputBytes: 2048 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => { server.close(); rmSync(base, { recursive: true, force: true }); });

// A port that was free a moment ago: bind to 0, read it, release it.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: p } = probe.address();
      probe.close(() => resolve(p));
    });
  });
}

async function exec(body, token = TOKEN) {
  const res = await fetch(`http://127.0.0.1:${port}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('refuses to start without a long enough token', () => {
  assert.equal(MIN_TOKEN_LENGTH, 24);
  assert.throws(() => createExecWorker({ root, token: '' }));
  assert.throws(() => createExecWorker({ root, token: 'short' }));
  assert.throws(() => createExecWorker({ root, token: 't'.repeat(MIN_TOKEN_LENGTH - 1) }), /at least 24/);
  const atMin = createExecWorker({ root, token: 't'.repeat(MIN_TOKEN_LENGTH) });
  assert.ok(atMin, 'a token of exactly MIN_TOKEN_LENGTH is accepted');
});

test('health needs no token', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
});

test('rejects a missing or wrong token without running the command', async () => {
  const marker = join(root, 'NO_AUTH');
  assert.equal((await exec({ command: 'touch NO_AUTH' }, '')).status, 401);
  assert.equal((await exec({ command: 'touch NO_AUTH' }, 'wrong-token-wrong-token-wrong')).status, 401);
  assert.equal(existsSync(marker), false);
});

test('runs a command in the workspace root', async () => {
  const { status, body } = await exec({ command: 'pwd && echo hi >&2 && exit 3' });
  assert.equal(status, 200);
  assert.equal(body.stdout.trim(), realpathSync(root));
  assert.match(body.stderr, /hi/);
  assert.equal(body.exitCode, 3);
  assert.equal(body.timedOut, false);
});

test('passes none of the worker process environment to commands', async () => {
  // Start the real worker entry point as its own process, with its token and an
  // unrelated secret in its environment, then read `env` from a command it runs.
  const SECRET = 'dashboard-only-secret-value-0123456789';
  const workerPort = await freePort();
  const worker = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      EXEC_WORKER_ROOT: root,
      EXEC_WORKER_TOKEN: TOKEN,
      EXEC_WORKER_PORT: String(workerPort),
      EXEC_WORKER_HOST: '127.0.0.1',
      DASHBOARD_ONLY_SECRET: SECRET,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    // Ready when /health answers (no dependence on the log format).
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      if (worker.exitCode !== null) throw new Error(`worker exited early (${worker.exitCode})`);
      ready = await fetch(`http://127.0.0.1:${workerPort}/health`).then((r) => r.ok, () => false);
      if (!ready) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(ready, 'worker became ready');
    const res = await fetch(`http://127.0.0.1:${workerPort}/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ command: 'env' }),
    });
    const { stdout } = await res.json();
    assert.match(stdout, /^PATH=/m, 'the command did run and print its environment');
    assert.ok(!stdout.includes(SECRET), 'a secret in the worker env is not passed on');
    assert.ok(!stdout.includes(TOKEN), 'the worker token is not passed on');
    assert.doesNotMatch(stdout, /EXEC_WORKER_|DASHBOARD_ONLY_SECRET/);
  } finally {
    worker.kill('SIGKILL');
  }
});

test('enforces the timeout and kills the process tree', async () => {
  const started = Date.now();
  const { body } = await exec({ command: 'sleep 5 & sleep 5; echo done' });
  assert.equal(body.timedOut, true);
  assert.equal(body.exitCode, 124);
  assert.doesNotMatch(body.stdout, /done/);
  assert.ok(Date.now() - started < 4000, 'returned soon after the timeout');
});

test('enforces the output cap', async () => {
  const { body } = await exec({ command: 'yes x | head -c 100000' });
  assert.equal(body.truncated, true);
  assert.ok(Buffer.byteLength(body.stdout) <= 2048);
});

test('stays inside the workspace', async () => {
  assert.equal((await exec({ command: 'pwd', cwd: '../outside' })).status, 400);
  assert.equal((await exec({ command: 'pwd', cwd: 'escape' })).status, 400, 'symlink out of the root');
  assert.equal((await exec({ command: 'pwd', cwd: '/etc' })).status, 400, 'a leading slash is stripped, so /etc means <root>/etc, which does not exist');
  const sub = await exec({ command: 'pwd', cwd: 'sub' });
  assert.equal(sub.body.stdout.trim(), realpathSync(join(root, 'sub')));
  assert.equal(resolveCwd(root, 'a\0b'), null);
});

test('caps concurrent commands with 429', async () => {
  // The worker reports when the first command's process has spawned, so the
  // test knows the only slot is taken without timing assumptions.
  let markStarted;
  const firstStarted = new Promise((r) => { markStarted = r; });
  const limited = createExecWorker({ root, token: TOKEN, timeoutMs: 5000, maxConcurrent: 1, onCommandStart: () => markStarted() });
  await new Promise((r) => limited.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${limited.address().port}/exec`;
  const send = (command) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ command }),
  });
  try {
    const first = send('sleep 1; echo first');
    await firstStarted;
    const second = await send('echo second');
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error, 'Too many commands running');
    const firstRes = await first;
    assert.equal(firstRes.status, 200);
    assert.equal((await firstRes.json()).stdout.trim(), 'first');
    const third = await send('echo third');
    assert.equal(third.status, 200, 'slot is released after the command finishes');
    assert.equal((await third.json()).stdout.trim(), 'third');
  } finally {
    limited.close();
  }
});

test('rejects bad requests', async () => {
  assert.equal((await exec({})).status, 400);
  assert.equal((await exec({ command: 'x'.repeat(17 * 1024) })).status, 413);
});

test('an unreadable token file names the file, not a misleading "token too short"', () => {
  assert.throws(() => loadToken({ EXEC_WORKER_TOKEN_FILE: join(tmpdir(), 'exec-worker-no-such-token') }), /cannot read EXEC_WORKER_TOKEN_FILE .*ENOENT/);
  assert.equal(loadToken({ EXEC_WORKER_TOKEN: 'x'.repeat(30) }), 'x'.repeat(30));
  assert.equal(loadToken({}), '');
});
