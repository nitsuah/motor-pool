/**
 * Behavioural tests for in-process execution refusal in production.
 * When WORKSPACE_EXEC_URL is unset, commands run in-process. In NODE_ENV=production
 * this must be refused (503). Local development (NODE_ENV !== 'production') keeps working.
 */
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { exec } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createWorkspaceRouter } from '../routes/workspace.js';
import { createAgentHelpers, DEVELOPER_TOOLS } from '../modules/agent-tools.js';
import { inProcessExecAllowed, IN_PROCESS_EXEC_REFUSED } from '../modules/exec-flag.js';

const execAsync = promisify(exec);
const base = mkdtempSync(join(tmpdir(), 'ws-exec-prod-'));
const root = join(base, 'ws');
const marker = join(root, 'EXEC_MARKER.txt');
const touchCommand = 'touch EXEC_MARKER.txt && echo WS_EXEC_OK';

function request(port, { method = 'GET', path, body, extraHeaders = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = payload
      ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...extraHeaders }
      : { ...extraHeaders };
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Minimal scripted LLM: each reply is taken from `script` in order. Every request
// is recorded so the tool list offered to the model can be inspected.
const requests = [];
let script = [];
const llmApp = express();
llmApp.use(express.json());
llmApp.post('/api/chat', (req, res) => {
  requests.push(req.body);
  res.json({ message: script.shift() ?? { content: 'done' } });
});
const llm = llmApp.listen(0);
const LLM_URL = `http://127.0.0.1:${llm.address().port}`;
const bashCall = { content: '', tool_calls: [{ function: { name: 'bash', arguments: { command: touchCommand } } }] };
const agent = createAgentHelpers({ WORKSPACE_ROOT: root, execAsync, TOOL_SERVERS: {}, TOOL_CALL_TIMEOUT_MS: 5000 });
const runAgent = (tools) => agent.runAgentLoop(
  [{ role: 'user', content: 'go' }], 'ollama', LLM_URL, {}, tools, { model: 'test-model', id: 'sess_exec' },
);

mkdirSync(root, { recursive: true });
const app = express();
app.use('/api', createWorkspaceRouter(root));
const server = app.listen(0);
const { port } = server.address();

// Save original env vars
const originalNodeEnv = process.env.NODE_ENV;
const originalExecUrl = process.env.WORKSPACE_EXEC_URL;

try {
  console.log('In-process execution production refusal tests');

  // ── helper parsing ─────────────────────────────────────────────────────────
  assert.ok(inProcessExecAllowed({ NODE_ENV: 'production' }) === false, 'inProcessExecAllowed returns false for production');
  assert.ok(inProcessExecAllowed({}) === false, 'inProcessExecAllowed returns false for empty env');
  assert.ok(inProcessExecAllowed({ NODE_ENV: 'development' }) === true, 'inProcessExecAllowed returns true for development');
  assert.ok(inProcessExecAllowed({ NODE_ENV: 'test' }) === true, 'inProcessExecAllowed returns true for test');
  assert.ok(inProcessExecAllowed({ NODE_ENV: 'production' }) === false, 'inProcessExecAllowed rejects production');
  assert.ok(inProcessExecAllowed({ NODE_ENV: 'staging' }) === false, 'inProcessExecAllowed rejects staging');
  console.log('  ok inProcessExecAllowed rejects production, staging, and empty env');

  // Ensure WORKSPACE_EXEC=1 but WORKSPACE_EXEC_URL unset (in-process path)
  process.env.WORKSPACE_EXEC = '1';
  delete process.env.WORKSPACE_EXEC_URL;

  // ── /workspace/exec in production ──────────────────────────────────────────
  process.env.NODE_ENV = 'production';
  process.env.WORKSPACE_EXEC_TOKEN = 'test-token';
  let res = await request(port, { method: 'POST', path: '/api/workspace/exec', body: { command: touchCommand }, extraHeaders: { authorization: 'Bearer test-token' } });
  assert.equal(res.status, 503, `production refuses with 503: ${res.text}`);
  assert.equal(res.body?.error, IN_PROCESS_EXEC_REFUSED);
  assert.equal(existsSync(marker), false, 'refused command did not create the marker in production');
  console.log('  ok /workspace/exec refuses with 503 in production');

  // ── agent bash tool in production ──────────────────────────────────────────
  script = [bashCall, { content: 'done' }];
  requests.length = 0;
  let out = await runAgent(DEVELOPER_TOOLS);
  // The tool result should contain the refusal error
  assert.ok(out.toolLog[0].result.error?.includes(IN_PROCESS_EXEC_REFUSED), `tool result contains refusal: ${out.toolLog[0].result.error}`);
  assert.equal(existsSync(marker), false, 'refused bash call did not create the marker in production');
  console.log('  ok agent bash is refused in production');

  // ── /workspace/exec in development (NODE_ENV restored) ────────────────────
  process.env.NODE_ENV = 'development';
  res = await request(port, { method: 'POST', path: '/api/workspace/exec', body: { command: touchCommand }, extraHeaders: { authorization: 'Bearer test-token' } });
  assert.equal(res.status, 200, `development runs: ${res.text}`);
  assert.match(res.body.stdout, /WS_EXEC_OK/, 'stdout carries the echoed text');
  assert.equal(res.body.exitCode, 0);
  assert.equal(existsSync(marker), true, 'enabled command created the marker in development');
  rmSync(marker, { force: true });
  console.log('  ok /workspace/exec works in development');

  // ── agent bash tool in development ─────────────────────────────────────────
  script = [bashCall, { content: 'done' }];
  requests.length = 0;
  out = await runAgent(DEVELOPER_TOOLS);
  assert.match(out.toolLog[0].result.stdout, /WS_EXEC_OK/, 'enabled bash runs in development');
  assert.equal(existsSync(marker), true, 'enabled bash created the marker in development');
  rmSync(marker, { force: true });
  console.log('  ok agent bash works in development');

  console.log('In-process execution production refusal tests passed.');
} finally {
  // Restore env vars
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalExecUrl === undefined) delete process.env.WORKSPACE_EXEC_URL;
  else process.env.WORKSPACE_EXEC_URL = originalExecUrl;
  delete process.env.WORKSPACE_EXEC;
  server.close();
  llm.close();
  rmSync(base, { recursive: true, force: true });
}
