// Runs the headless agent in a clone, under its own uid so it cannot read the
// runner's memory or environment or signal it, with a scrubbed environment, a
// wall-clock limit and an abort signal (lost claim or shutdown).
import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { HoldError } from './workspace.mjs';

export const DEFAULT_TOOLS = [
  'Read', 'Edit', 'Write', 'Glob', 'Grep',
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git log:*)',
  'Bash(docker run:*)', 'Bash(docker compose:*)',
];

export function claudeArgs({ model, maxCostUsd }) {
  return ['-p', '--model', model, '--permission-mode', 'acceptEdits', '--strict-mcp-config',
    '--setting-sources', 'project', '--allowedTools', DEFAULT_TOOLS.join(','),
    '--max-budget-usd', String(maxCostUsd), '--output-format', 'stream-json', '--verbose'];
}

/** Only what the agent needs; the runner's own token is never passed on. */
export function agentEnv(env) {
  const out = {};
  for (const key of ['PATH', 'HOME', 'DOCKER_HOST', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY']) {
    if (env[key]) out[key] = env[key];
  }
  return out;
}

/**
 * SIGKILL every process of the agent uid, including ones that left the process
 * group. `kill -1` hits all the caller may signal, so it only ever runs as a
 * non-root uid other than our own.
 */
export function killAgentProcesses(agent) {
  if (!agent || !(agent.uid > 0) || agent.uid === process.getuid()) return Promise.resolve();
  return new Promise((resolve) => execFile('/bin/sh', ['-c', 'kill -s KILL -- -1'], agent, () => resolve()));
}

export function runAgent({ command, args, cwd, env, input, logFile, timeoutMs, signal, agent, killGraceMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    // Its own process group, so a kill also reaches the tools it started.
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'], ...agent });
    const log = createWriteStream(logFile, { flags: 'a' });
    log.on('error', () => {});
    let last = '';
    let pending = '';
    let stopped = null;
    let killTimer;
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const stop = (why) => {
      if (stopped) return;
      stopped = why;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), killGraceMs);
    };
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    const onAbort = () => stop('aborted');
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      log.end();
    };

    child.stdout.on('data', (chunk) => {
      log.write(chunk);
      const lines = (pending + chunk).split('\n');
      pending = lines.pop().slice(-1_000_000);
      for (const line of lines) if (line.trim()) last = line;
    });
    child.stderr.on('data', (chunk) => log.write(chunk));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', (err) => {
      done();
      reject(err.code === 'ENOENT' ? new HoldError(`agent command "${command}" is not installed`) : err);
    });
    child.on('close', (code) => {
      killGroup('SIGKILL'); // anything the agent left running
      done();
      let result = null;
      try { result = JSON.parse((pending.trim() || last)); } catch { /* not stream-json */ }
      resolve({ code, stopped, summary: String(result?.result ?? '').slice(0, 4000), costUsd: result?.total_cost_usd ?? null });
    });
  });
}
