/**
 * Characterization of server.js as a whole: exports, middleware/route table,
 * HTTP behaviour, model resolution, compose invocation, and the listening
 * entrypoint (WebSocket, task dispatch, shutdown).
 *
 * Expected values in fixtures/server-characterization.json were recorded from
 * server.js before it was split into modules/server/. Re-record only for an
 * intended behaviour change:  CHAR_RECORD=1 node tests/server-characterization.js
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const here = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = resolve(here, '..');
const FIXTURE = join(here, 'fixtures', 'server-characterization.json');
const COMPOSE_DIR = resolve(DASHBOARD_DIR, '..', 'config');
const work = mkdtempSync(join(tmpdir(), 'server-char-'));

// Fake credentials, used only against the in-process app.
const GATE_TOKEN = 'fake-dashboard-token-for-characterization';
const ADMIN_TOKEN = 'fake-bootstrap-token-for-characterization-tests';

// ---- fake Ollama ------------------------------------------------------------
let ollamaModels = ['llama3.2:3b', 'qwen:latest'];
const llmRequests = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: ollamaModels.map(name => ({ name })) }));
    if (req.url === '/api/chat') {
      llmRequests.push(JSON.parse(body));
      return res.end(JSON.stringify({ message: { role: 'assistant', content: 'pong from fake model' }, done: true }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
const FAKE_PORT = String(fake.address().port);
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const DEAD = 'http://127.0.0.1:1';

// ---- fake docker CLI (records argv) -------------------------------------------
const bin = join(work, 'bin');
mkdirSync(bin);
const dockerLog = join(work, 'docker.log');
writeFileSync(join(bin, 'docker'), `#!/bin/sh\nif [ "$1" = "compose" ]; then echo "$@" >> '${dockerLog}'; echo fake-ok; exit 0; fi\nexit 1\n`);
chmodSync(join(bin, 'docker'), 0o755);

// ---- environment ----------------------------------------------------------------
for (const key of [
  'CORS_ALLOWED_ORIGINS', 'ALLOWED_HOSTS', 'WORKSPACE_ROOT', 'WORKSPACE_SANDBOX', 'WEBHOOK_SECRET',
  'PUBLIC_DEMO_MODE', 'DASHBOARD_ALLOW_LOOPBACK_NOAUTH', 'MP_AUTH_DEV_MODE', 'DOCKER_COMPOSE_FILE',
  'DOCKER_PROJECT_DIR', 'DOCKER_ENV_FILE', 'WEBSITE_OUTPUT_DIR', 'MAX_INPUT_CHARS', 'MAX_OUTPUT_CHARS',
  'PRIMARY_LLM_MODEL', 'OPENLLM_ENABLED', 'BB_MCP_ENABLED', 'HOST', 'PORT',
  'AGENT_BOARD_ENABLE_TMUX', 'NINEROUTER_API_KEY', 'TOOL_CALL_TIMEOUT_MS', 'OTEL_ENABLED',
]) delete process.env[key];
process.chdir(work); // dotenv reads .env from here, so a developer's file is never picked up
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: '',
  AGENT_DASHBOARD_DISABLE_LISTEN: '1',
  DASHBOARD_TOKEN: GATE_TOKEN,
  MP_BOOTSTRAP_TOKEN: ADMIN_TOKEN,
  DOCKER_ENV_FILE: join(work, 'absent.env'),
  PRIMARY_LLM_URL: FAKE,
  PRIMARY_LLM_URL_CANDIDATES: `not-a-url, ${FAKE}/ ,${FAKE}`,
  DOCKER_RUNNER_URL: `${DEAD}/engines/v1`,
  NEMOCLAW_URL: DEAD,
  BB_MCP_URL: DEAD,
  OPENLLM_URL: DEAD,
  NINEROUTER_URL: DEAD,
  TOOL_CONTENT_GEN_URL: DEAD,
  TOOL_WEBSITE_URL: DEAD,
  AGENT_BOARD_ENABLE_DOCKER_CONTROL: '1',
  SESSION_SNAPSHOT_PATH: join(work, 'sessions.json'),
  ENDPOINT_STORE_PATH: join(work, 'endpoints.json'),
  PATH: `${bin}:${process.env.PATH}`,
});

const record = {};

function scrub(value) {
  const text = JSON.stringify(value)
    // Ids go first: the fake port's digits can also occur inside a timestamp.
    .replace(/(sess|task|evt|wh)_[a-z0-9_]*\d{10,}[a-z0-9_]*/gi, '$1_<ID>')
    .split(FAKE).join('<FAKE_LLM>')
    .split(FAKE_PORT).join('<FAKE_PORT>')
    .split(work).join('<WORK>')
    .split(`${COMPOSE_DIR}/docker-compose.yml`).join('<CONFIG>/docker-compose.yml')
    .split(`${COMPOSE_DIR}/.env`).join('<CONFIG>/.env')
    .split(`--project-directory ${COMPOSE_DIR} `).join('--project-directory <CONFIG> ')
    .split(DASHBOARD_DIR).join('<DASHBOARD>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<TIME>');
  return JSON.parse(text);
}

// ---- .env loading: a real file in the working directory reaches the config ----------------
{
  const envDir = join(work, 'dotenv');
  mkdirSync(envDir);
  writeFileSync(join(envDir, '.env'), 'PORT=45678\nWEBHOOK_SECRET=from-dotenv-file\n');
  const configUrl = new URL('../modules/server/config.js', import.meta.url).href;
  const env = { ...process.env };
  delete env.PORT;
  delete env.WEBHOOK_SECRET;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `const c = await import(${JSON.stringify(configUrl)}); console.log(JSON.stringify([c.PORT, c.WEBHOOK_SECRET]));`,
  ], { cwd: envDir, env, encoding: 'utf8', timeout: 30000 });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), ['45678', 'from-dotenv-file']);
}

const server = await import('../server.js');
const { app } = server;

// ---- exports ----------------------------------------------------------------------
record.exports = Object.fromEntries(Object.keys(server).sort().map(k => [k, typeof server[k]]));

// ---- middleware / route table, in order ----------------------------------------------
const PROBES = [
  '/', '/health', '/auth/login', '/login', '/api', '/api/x', '/api/sessions', '/api/sessions/1',
  '/api/workspace/exec', '/api/worktrees', '/api/admin', '/api/imps', '/api/runner',
  '/api/webhooks/trigger', '/api/metrics', '/api/demo-mode', '/api/persistence/status',
  '/api/tracing/status', '/api/me', '/api/experiences', '/api/health',
];
record.stack = app.router.stack.map((layer, i) => ({
  i,
  kind: layer.route ? 'route' : Array.isArray(layer.handle?.stack) ? 'router' : 'middleware',
  arity: layer.handle.length,
  ...(layer.route
    ? { path: layer.route.path, methods: Object.keys(layer.route.methods), handlers: layer.route.stack.length }
    : { matches: PROBES.filter(p => layer.matchers.some(m => m(p))) }),
  ...(Array.isArray(layer.handle?.stack)
    ? { routes: layer.handle.stack.map(l => (l.route ? `${Object.keys(l.route.methods).join(',')} ${l.route.path}` : 'use')) }
    : {}),
}));

// ---- HTTP behaviour --------------------------------------------------------------------
const listener = app.listen(0, '127.0.0.1');
await new Promise(r => listener.once('listening', r));
const PORT = listener.address().port;

function call(path, { method = 'GET', headers = {}, body, port = PORT } = {}) {
  return new Promise((done) => {
    let deadline;
    const settle = (value) => { clearTimeout(deadline); done(value); };
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => {
        let data = text;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        settle({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', (e) => settle({ status: 0, headers: {}, data: e.code }));
    // An absolute deadline: a response that trickles without ending must not hang the suite.
    deadline = setTimeout(() => {
      settle({ status: 0, headers: {}, data: 'ETIMEDOUT' });
      req.destroy();
    }, 15000);
    req.end(body);
  });
}
const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const gate = { Authorization: `Bearer ${GATE_TOKEN}` };
const json = { 'Content-Type': 'application/json' };
const brief = (r) => ({ status: r.status, data: r.data });
const cors = (r) => ({
  status: r.status,
  ...Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.startsWith('access-control-') || k.startsWith('ratelimit'))),
});

record.http = {};
const h = record.http;
h.health = brief(await call('/health'));
h.corsAllowed = cors(await call('/health', { headers: { Origin: 'http://localhost:5173' } }));
h.corsDenied = cors(await call('/health', { headers: { Origin: 'http://evil.example' } }));
h.preflight = cors(await call('/api/sessions', { method: 'OPTIONS', headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'PUT' } }));
h.badHost = brief(await call('/health', { headers: { Host: 'evil.example' } }));
h.badOriginWrite = brief(await call('/api/tasks', { method: 'POST', headers: { ...admin, Origin: 'http://evil.example' } }));
h.noToken = (await call('/api/demo-mode')).status;
h.gateOnlySessions = (await call('/api/sessions', { headers: gate })).status;
h.gateOnlyAdmin = (await call('/api/admin/principals', { headers: gate })).status;
h.gateOnlyExec = (await call('/api/workspace/exec', { method: 'POST', headers: gate })).status;
h.gateOnlyWorktrees = (await call('/api/worktrees', { headers: gate })).status;
h.gateOnlyImps = (await call('/api/imps', { headers: gate })).status;
h.gateOnlyRunner = (await call('/api/runner', { headers: gate })).status;
h.adminRunner = (await call('/api/runner', { headers: admin })).status;
const me = await call('/api/me', { headers: admin });
h.me = { status: me.status, keys: Object.keys(me.data).sort() };
h.demoMode = brief(await call('/api/demo-mode', { headers: gate }));
h.persistence = brief(await call('/api/persistence/status', { headers: gate }));
h.tracing = (await call('/api/tracing/status', { headers: gate })).status;
h.experiences = brief(await call('/api/experiences', { headers: gate }));
h.spa = (await call('/nope', { headers: gate })).status;
const health = (await call('/api/health', { headers: gate })).data;
h.apiHealth = {
  keys: Object.keys(health), status: health.status, endpoints: health.endpoints,
  sessions: health.sessions, tasks: health.tasks, serverKeys: Object.keys(health.server),
  observability: Object.keys(health.observability),
};
const hook = await call('/api/webhooks/trigger', {
  method: 'POST', headers: { ...gate, ...json },
  body: JSON.stringify({ event: 'build.done', source: 'ci', createTask: { title: 'from hook', priority: 'high' } }),
});
h.webhook = brief(hook);
h.webhookBadJson = brief(await call('/api/webhooks/trigger', { method: 'POST', headers: { ...gate, ...json }, body: '{nope' }));
h.webhookTooBig = brief(await call('/api/webhooks/trigger', { method: 'POST', headers: { ...gate, ...json }, body: JSON.stringify({ event: 'x'.repeat(300 * 1024) }) }));

const created = await call('/api/sessions', { method: 'POST', headers: { ...admin, ...json }, body: JSON.stringify({ name: 'char', experience: 'developer' }) });
h.createSession = brief(created);
const custom = await call('/api/sessions', { method: 'POST', headers: { ...admin, ...json }, body: JSON.stringify({ name: 'bad', experience: 'safechat', endpoint: 'nope' }) });
h.createSessionUnknownEndpoint = { status: custom.status, endpoint: custom.data?.session?.endpoint };
const task = await call('/api/tasks', { method: 'POST', headers: { ...admin, ...json }, body: JSON.stringify({ title: 'assigned', sessionId: created.data.session.id }) });
h.createTask = brief(task);

const services = await call('/api/system/services', { headers: admin });
h.systemServices = {
  status: services.status,
  // Live container stats vary from run to run, so they are left out.
  services: Object.fromEntries(Object.entries(services.data.services).map(
    ([k, s]) => [k, Object.fromEntries(Object.entries(s).filter(([field]) => field !== 'stats'))],
  )),
};
for (const [name, path] of [
  ['startNemoclaw', '/api/system/services/nemoclaw/start'],
  ['stopOllama', '/api/system/services/ollama/stop'],
  ['restartWebsite', '/api/system/services/tool_website/restart'],
  ['startBbDisabled', '/api/system/services/bb_mcp/start'],
]) {
  h[name] = (await call(path, { method: 'POST', headers: { ...admin, ...json }, body: '{}' })).status;
}
record.composeCalls = existsSync(dockerLog) ? readFileSync(dockerLog, 'utf8').trim().split('\n') : [];

// ---- exported helpers ---------------------------------------------------------------------
const session = { endpoint: 'primary', model: 'llama3.2:3b' };
record.helpers = {
  prompt: [
    await server.runPromptHandlers('   ', session, 'strict'),
    await server.runPromptHandlers('x'.repeat(4001), session, 'strict'),
    await server.runPromptHandlers('/safety', session, 'strict'),
    await server.runPromptHandlers('/bb-health', session, 'strict'),
    await server.runPromptHandlers('/nemoclaw-health', session, 'strict'),
    await server.runPromptHandlers('  hello  ', session, 'strict'),
  ],
  coerce: [
    server.coerceModelForEndpoint('primary', ''),
    server.coerceModelForEndpoint('primary', 'ai/qwen'),
    server.coerceModelForEndpoint('primary', 'docker.io/ai/qwen'),
    server.coerceModelForEndpoint('docker_runner', 'ai/qwen'),
    server.coerceModelForEndpoint('missing', 'mistral'),
  ],
  choose: [
    server.chooseRunnableOllamaModel('qwen', ['a', 'qwen:latest'], 'a'),
    server.chooseRunnableOllamaModel('zzz', ['a', 'b'], 'b:latest'),
    server.chooseRunnableOllamaModel('zzz', ['a', 'b'], 'c'),
    server.chooseRunnableOllamaModel('zzz', [], 'c'),
  ],
  normalizeModel: server.normalizeOllamaModelName(' qwen:LATEST '),
  inList: [
    server.checkModelInRunnerList([{ id: 'docker.io/ai/q:latest' }], 'ai/q'),
    server.checkModelInRunnerList([{ name: 'other' }], 'ai/q'),
    server.checkModelInRunnerList(null, 'ai/q'),
  ],
  taskExperience: [server.resolveTaskExperience({}), server.resolveTaskExperience({ experience: 'research' })],
  status: ['', 'COMPLETED', 'nope'].map(server.normalizeTaskStatus),
  priority: ['', 'URGENT', 'nope'].map(server.normalizeTaskPriority),
};

async function prepare(input, models) {
  ollamaModels = models;
  const s = { id: 's1', userId: 'u', experience: 'developer', llmUrl: FAKE, ...input };
  const result = await server.prepareSessionForLlmCall(s);
  const { updatedAt, ...rest } = s;
  return { result, session: rest, touched: Boolean(updatedAt) };
}
record.prepare = {
  exact: await prepare({ endpoint: 'primary', model: 'llama3.2:3b' }, ['llama3.2:3b']),
  latestSuffix: await prepare({ endpoint: 'primary', model: 'qwen' }, ['qwen:latest']),
  fallbackModel: await prepare({ endpoint: 'primary', model: 'gone' }, ['other:1b']),
  noModels: await prepare({ endpoint: 'primary', model: 'gone' }, []),
  noModelsSafechat: await prepare({ endpoint: 'primary', model: 'gone', experience: 'safechat' }, []),
};
ollamaModels = ['llama3.2:3b', 'qwen:latest'];
listener.close();

// ---- the listening entrypoint: startup, WebSocket, task runner, shutdown -------------------
const free = http.createServer();
await new Promise(r => free.listen(0, '127.0.0.1', r));
const childPort = free.address().port;
await new Promise(r => free.close(r));

const child = spawn(process.execPath, [join(DASHBOARD_DIR, 'server.js')], {
  cwd: work,
  env: { ...process.env, AGENT_DASHBOARD_DISABLE_LISTEN: '', PORT: String(childPort), SESSION_SNAPSHOT_PATH: join(work, 'child-sessions.json') },
});
let output = '';
const lines = []; // complete lines only; a chunk can end mid-line
for (const stream of [child.stdout, child.stderr]) {
  let partial = '';
  stream.on('data', c => {
    output += c;
    const parts = (partial + c).split('\n');
    partial = parts.pop();
    lines.push(...parts);
  });
}
const exited = new Promise(r => child.on('exit', (code, signal) => r({ code, signal })));
async function until(fn, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${label}\n${output}`);
}
const socket = (headers) => new Promise((done) => {
  const ws = new WebSocket(`ws://127.0.0.1:${childPort}/ws/events`, { headers });
  const timer = setTimeout(() => { ws.terminate(); done('timed out'); }, 15000);
  const settle = (value) => { clearTimeout(timer); done(value); };
  ws.once('message', m => { const msg = JSON.parse(m); ws.close(); settle(msg.type); });
  ws.once('error', e => settle(e.message));
});

try {
  const events = () => lines.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
  await until(() => events().some(e => e.eventType === 'docker_runner_unreachable'), 'startup');
  record.startup = events()
    .filter(e => e.eventType !== 'api_request')
    .map(({ timestamp: _t, port: _p, ...e }) => e);
  record.ws = {
    admin: await socket(admin),
    badOrigin: await socket({ ...admin, Origin: 'http://evil.example' }),
  };
  const queued = await call('/api/tasks', { port: childPort, method: 'POST', headers: { ...admin, ...json }, body: JSON.stringify({ title: 'characterize the task runner dispatch path please' }) });
  const taskId = queued.data.task.id;
  const done = await until(async () => {
    const r = await call(`/api/tasks/${taskId}`, { port: childPort, headers: admin });
    return ['completed', 'failed'].includes(r.data.task?.status) && r.data.task;
  }, 'task completion');
  record.dispatch = {
    status: done.status,
    sessionIdShape: /^sess_task_\d+_[0-9a-f]{6}$/.test(done.sessionId),
    llmModel: llmRequests.at(-1)?.model,
    llmRoles: llmRequests.at(-1)?.messages.map(m => m.role),
    llmToolCount: llmRequests.at(-1)?.tools?.length ?? 0,
  };
  child.kill('SIGTERM');
  record.shutdown = await Promise.race([
    exited,
    new Promise((_, fail) => setTimeout(() => fail(new Error(`server did not exit\n${output}`)), 20000).unref()),
  ]);
  const snapshot = readFileSync(join(work, 'child-sessions.json'), 'utf8');
  record.dispatch.snapshotted = snapshot.includes('[task] characterize the task runner dispat');
} finally {
  child.kill('SIGKILL');
  fake.close();
}

const actual = scrub(record);
if (process.env.CHAR_RECORD === '1') {
  mkdirSync(dirname(FIXTURE), { recursive: true });
  writeFileSync(FIXTURE, `${JSON.stringify(actual, null, 1)}\n`);
  console.log(`recorded ${FIXTURE}`);
} else {
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  for (const key of Object.keys(expected)) assert.deepEqual(actual[key], expected[key], `characterization mismatch: ${key}`);
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
  console.log('server-characterization: ok');
}
rmSync(work, { recursive: true, force: true });
process.exit(0);
