import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExecWorker, resolveCwd } from '../server.mjs';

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

async function exec(body, token = TOKEN) {
  const res = await fetch(`http://127.0.0.1:${port}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('refuses to start without a long enough token', () => {
  assert.throws(() => createExecWorker({ root, token: '' }));
  assert.throws(() => createExecWorker({ root, token: 'short' }));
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

test('passes no worker environment to commands', async () => {
  process.env.EXEC_WORKER_TOKEN = TOKEN;
  try {
    const { body } = await exec({ command: 'env' });
    assert.doesNotMatch(body.stdout, /EXEC_WORKER_TOKEN|shared-worker-token/);
  } finally {
    delete process.env.EXEC_WORKER_TOKEN;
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
  assert.equal((await exec({ command: 'pwd', cwd: '/etc' })).status, 400, 'absolute paths are taken as workspace-relative');
  const sub = await exec({ command: 'pwd', cwd: 'sub' });
  assert.equal(sub.body.stdout.trim(), realpathSync(join(root, 'sub')));
  assert.equal(resolveCwd(root, 'a\0b'), null);
});

test('caps concurrent commands with 429', async () => {
  const limited = createExecWorker({ root, token: TOKEN, timeoutMs: 5000, maxConcurrent: 1 });
  await new Promise((r) => limited.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${limited.address().port}/exec`;
  const send = (command) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ command }),
  });
  try {
    const first = send('sleep 1; echo first');
    await new Promise((r) => setTimeout(r, 200)); // let the first command start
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
