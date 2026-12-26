/**
 * WORKSPACE_EXEC_URL only chooses where enabled commands run: exec stays off
 * unless WORKSPACE_EXEC=1, and demo mode always blocks it. When enabled with a
 * worker URL, the /workspace/exec route and the agent bash tool forward commands
 * to the exec-worker sidecar with the shared token, and never fall back to
 * running them in this process when the worker is unreachable.
 * A marker file shows whether anything ran locally.
 */
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { exec } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createWorkspaceRouter } from '../routes/workspace.js';
import { createAgentHelpers } from '../modules/agent-tools.js';
import { shellExecEnabled } from '../modules/exec-flag.js';
import { runInExecWorker, execWorkerRequestTimeoutMs, execWorkerResponseLimit } from '../modules/exec-worker-client.js';

const TOKEN = 'worker-shared-token-0123456789abcdef';
const base = mkdtempSync(join(tmpdir(), 'ws-exec-worker-'));
const root = join(base, 'ws');
const marker = join(root, 'LOCAL_MARKER.txt');
const tokenFile = join(base, 'token');
mkdirSync(root, { recursive: true });
writeFileSync(tokenFile, `${TOKEN}\n`);

const KEYS = ['EXEC_TIMEOUT_MS', 'EXEC_MAX_OUTPUT_BYTES', 'WORKSPACE_EXEC', 'WORKSPACE_EXEC_URL', 'EXEC_WORKER_TOKEN', 'EXEC_WORKER_TOKEN_FILE', 'WORKSPACE_EXEC_TOKEN', 'PUBLIC_DEMO_MODE', 'NODE_ENV'];
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
const reset = () => { for (const k of KEYS) delete process.env[k]; process.env.NODE_ENV = 'test'; rmSync(marker, { force: true }); };

// Fake worker: records what it was sent and answers like the real one.
const received = [];
const worker = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    received.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Authentication required' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stdout: 'from-worker\n', stderr: '', exitCode: 0, timedOut: false, truncated: false }));
  });
});
await new Promise(r => worker.listen(0, '127.0.0.1', r));
const workerUrl = `http://127.0.0.1:${worker.address().port}`;

// An address nothing listens on: bind, read the port, close.
const dead = http.createServer();
await new Promise(r => dead.listen(0, '127.0.0.1', r));
const deadUrl = `http://127.0.0.1:${dead.address().port}`;
await new Promise(r => dead.close(r));

const app = express();
app.use('/api', createWorkspaceRouter(root));
const server = app.listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const { port } = server.address();

function post(command) {
  const payload = JSON.stringify({ command });
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/api/workspace/exec',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || 'null') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// Minimal scripted LLM that asks for one bash call, so the agent tool path runs.
const llm = express();
llm.use(express.json());
let llmTurn = 0;
llm.post('/api/chat', (req, res) => {
  llmTurn++;
  res.json({ message: llmTurn % 2 === 1
    ? { content: '', tool_calls: [{ function: { name: 'bash', arguments: { command: 'touch LOCAL_MARKER.txt' } } }] }
    : { content: 'done' } });
});
const llmServer = llm.listen(0, '127.0.0.1');
await new Promise(r => llmServer.once('listening', r));
const LLM_URL = `http://127.0.0.1:${llmServer.address().port}`;
const agent = createAgentHelpers({ WORKSPACE_ROOT: root, execAsync: promisify(exec), TOOL_SERVERS: {}, TOOL_CALL_TIMEOUT_MS: 5000 });
const runBashViaAgent = async () => {
  const out = await agent.runAgentLoop(
    [{ role: 'user', content: 'go' }], 'ollama', LLM_URL, {}, agent.getExperienceTools('developer'), { model: 'test-model', id: 'sess_worker' },
  );
  return out.toolLog[0].result;
};

try {
  console.log('Workspace exec worker forwarding tests');
  reset();

  // Flag: the worker URL never enables exec on its own.
  assert.equal(shellExecEnabled({}), false, 'off with neither setting');
  assert.equal(shellExecEnabled({ WORKSPACE_EXEC_URL: workerUrl }), false, 'a worker URL alone does not enable exec');
  assert.equal(shellExecEnabled({ WORKSPACE_EXEC_URL: workerUrl, WORKSPACE_EXEC: '0' }), false, 'explicit 0 keeps it off');
  assert.equal(shellExecEnabled({ WORKSPACE_EXEC_URL: workerUrl, WORKSPACE_EXEC: '1' }), true, 'WORKSPACE_EXEC=1 enables it');
  assert.equal(shellExecEnabled({ WORKSPACE_EXEC_URL: workerUrl, WORKSPACE_EXEC: '1', PUBLIC_DEMO_MODE: '1' }), false, 'demo mode wins');

  // Same through both entry points: with the URL set, nothing reaches the worker
  // unless WORKSPACE_EXEC=1, and demo mode blocks it even then.
  process.env.WORKSPACE_EXEC_URL = workerUrl;
  process.env.EXEC_WORKER_TOKEN_FILE = tokenFile;
  const seen = received.length;
  let r = await post('touch LOCAL_MARKER.txt');
  assert.equal(r.status, 403, 'URL set, WORKSPACE_EXEC unset: refused');
  assert.match(r.body.error, /WORKSPACE_EXEC=1/);
  let out = await runBashViaAgent();
  assert.match(out.error || '', /not in the active tool list|disabled/, 'agent bash refused while exec is off');
  process.env.WORKSPACE_EXEC = '0';
  assert.equal((await post('touch LOCAL_MARKER.txt')).status, 403, 'URL set, WORKSPACE_EXEC=0: refused');
  process.env.WORKSPACE_EXEC = '1';
  process.env.PUBLIC_DEMO_MODE = 'true';
  r = await post('touch LOCAL_MARKER.txt');
  assert.equal(r.status, 403, 'URL set, demo mode: refused');
  assert.match(r.body.error, /public demo mode/);
  out = await runBashViaAgent();
  assert.match(out.error || '', /not in the active tool list|disabled/, 'agent bash refused in demo mode');
  delete process.env.PUBLIC_DEMO_MODE;
  assert.equal(received.length, seen, 'no request reached the worker');
  assert.equal(existsSync(marker), false);
  console.log('  ok the worker URL never enables exec; WORKSPACE_EXEC=1 is required and demo mode blocks it');

  // Enabled: the route forwards with the token from the token file.
  r = await post('touch LOCAL_MARKER.txt');
  assert.equal(r.status, 200);
  assert.equal(r.body.stdout, 'from-worker');
  assert.equal(r.body.exitCode, 0);
  assert.equal(existsSync(marker), false, 'command did not run in the dashboard process');
  const last = received.at(-1);
  assert.equal(last.url, '/exec');
  assert.equal(last.method, 'POST');
  assert.equal(last.auth, `Bearer ${TOKEN}`);
  assert.equal(last.body.command, 'touch LOCAL_MARKER.txt');
  console.log('  ok route forwards the command to the worker with the shared token');

  // The safety blocklist still applies before forwarding.
  const before = received.length;
  r = await post('rm -rf / --no-preserve-root');
  assert.equal(r.status, 403);
  assert.equal(received.length, before, 'blocked command never reached the worker');
  console.log('  ok blocklisted commands are refused before forwarding');

  // A wrong token is reported as a worker error, not as success.
  process.env.EXEC_WORKER_TOKEN = 'not-the-right-token-xxxxxxxxxxxx';
  r = await post('echo hi');
  assert.equal(r.status, 502);
  assert.match(r.body.error, /rejected the dashboard token/);
  assert.doesNotMatch(JSON.stringify(r.body), /not-the-right-token/, 'token is not echoed');
  delete process.env.EXEC_WORKER_TOKEN;
  console.log('  ok worker auth failure surfaces as 502 without echoing the token');

  // Missing token: refused before any request.
  process.env.EXEC_WORKER_TOKEN_FILE = join(base, 'missing');
  r = await post('echo hi');
  assert.equal(r.status, 503);
  process.env.EXEC_WORKER_TOKEN_FILE = tokenFile;
  console.log('  ok missing worker token is refused');

  // Unreachable worker: 502 and no local fallback.
  process.env.WORKSPACE_EXEC_URL = deadUrl;
  r = await post('touch LOCAL_MARKER.txt');
  assert.equal(r.status, 502);
  assert.match(r.body.error, /unavailable/);
  assert.equal(existsSync(marker), false, 'no in-process fallback');
  console.log('  ok unreachable worker is rejected with 502 and nothing runs locally');

  // Agent bash tool takes the same path.
  process.env.WORKSPACE_EXEC_URL = workerUrl;
  const beforeAgent = received.length;
  out = await runBashViaAgent();
  assert.equal(received.length, beforeAgent + 1, 'the agent call reached the worker');
  assert.equal(received.at(-1).body.command, 'touch LOCAL_MARKER.txt', 'the worker got the agent\'s own command');
  assert.equal(out.stdout, 'from-worker');
  assert.deepEqual(Object.keys(out).sort(), ['exitCode', 'stderr', 'stdout', 'timedOut', 'truncated'], 'same shape as the route');
  assert.equal(existsSync(marker), false);
  process.env.WORKSPACE_EXEC_URL = deadUrl;
  out = await runBashViaAgent();
  assert.match(out.error, /unavailable/);
  assert.equal(existsSync(marker), false);
  console.log('  ok agent bash tool forwards to the worker and has no local fallback');

  // Client limits follow the worker's configured limits.
  assert.equal(execWorkerRequestTimeoutMs({}), 40000, 'default: worker 30 s + 10 s margin');
  assert.equal(execWorkerRequestTimeoutMs({ EXEC_TIMEOUT_MS: '120000' }), 130000, 'tracks a raised EXEC_TIMEOUT_MS');
  assert.equal(execWorkerResponseLimit({ EXEC_MAX_OUTPUT_BYTES: '1000' }), 6000 + 64 * 1024, 'derived from EXEC_MAX_OUTPUT_BYTES');
  console.log('  ok request timeout and response limit derive from the worker limits');

  // Oversized responses are refused; a response at the worker's cap is accepted.
  let bigSize = 0;
  const big = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stdout: 'x'.repeat(bigSize), exitCode: 0 }));
  });
  await new Promise(res => big.listen(0, '127.0.0.1', res));
  const bigEnv = { WORKSPACE_EXEC_URL: `http://127.0.0.1:${big.address().port}`, EXEC_WORKER_TOKEN: TOKEN, EXEC_MAX_OUTPUT_BYTES: '1024' };
  bigSize = 1024;
  assert.equal((await runInExecWorker('echo', { env: bigEnv })).stdout.length, 1024, 'output at the cap is accepted');
  bigSize = 200 * 1024;
  await assert.rejects(runInExecWorker('echo', { env: bigEnv }), /too large/);
  big.close();
  console.log('  ok oversized worker responses are refused');

  // A worker that outlives the request timeout is reported as a timeout, not as unreachable.
  const slow = http.createServer((req) => { req.resume(); });
  await new Promise(res => slow.listen(0, '127.0.0.1', res));
  await assert.rejects(
    runInExecWorker('echo', { env: { WORKSPACE_EXEC_URL: `http://127.0.0.1:${slow.address().port}`, EXEC_WORKER_TOKEN: TOKEN }, timeoutMs: 200 }),
    (err) => err.status === 504 && /did not answer within 200 ms/.test(err.message),
  );
  slow.closeAllConnections();
  slow.close();
  console.log('  ok a slow worker is reported as a timeout (504)');

  // Without WORKSPACE_EXEC_URL the route keeps today's behaviour: off by default.
  reset();
  r = await post('touch LOCAL_MARKER.txt');
  assert.equal(r.status, 403);
  assert.equal(existsSync(marker), false);
  console.log('  ok without a worker URL exec stays off unless WORKSPACE_EXEC=1');

  // In-process path returns the same response shape as the worker path.
  process.env.WORKSPACE_EXEC = '1';
  r = await post('echo local; exit 3');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['exitCode', 'stderr', 'stdout', 'timedOut', 'truncated']);
  assert.equal(r.body.exitCode, 3);
  assert.equal(r.body.timedOut, false);
  assert.equal(r.body.truncated, false);
  console.log('  ok in-process exec returns timedOut and truncated like the worker');

  // In-process output is capped by the same EXEC_MAX_OUTPUT_BYTES as the worker.
  process.env.EXEC_MAX_OUTPUT_BYTES = '1000';
  r = await post('yes x | head -c 5000');
  assert.equal(r.body.truncated, true, 'output past EXEC_MAX_OUTPUT_BYTES is truncated');
  assert.ok(r.body.stdout.length <= 1000);
  r = await post('yes x | head -c 800');
  assert.equal(r.body.truncated, false, 'output under the cap is untouched');
  delete process.env.EXEC_MAX_OUTPUT_BYTES;
  console.log('  ok in-process exec caps output at EXEC_MAX_OUTPUT_BYTES');

  // In-process timeout follows EXEC_TIMEOUT_MS and reports 124, like the worker.
  process.env.EXEC_TIMEOUT_MS = '300';
  r = await post('sleep 5');
  assert.equal(r.body.timedOut, true);
  assert.equal(r.body.exitCode, 124);
  delete process.env.EXEC_TIMEOUT_MS;
  console.log('  ok in-process exec times out at EXEC_TIMEOUT_MS with exit code 124');
} finally {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  server.close();
  worker.close();
  llmServer.close();
  rmSync(base, { recursive: true, force: true });
}
