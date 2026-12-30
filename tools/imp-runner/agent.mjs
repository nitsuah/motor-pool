// Runs the headless agent in a clone, under its own uid so it cannot read the
// runner's memory or environment or signal it, with a scrubbed environment, a
// wall-clock limit and an abort signal (lost claim or shutdown).
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { killAgentProcesses } from './proc.mjs';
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
      killTimer = setTimeout(() => { killGroup('SIGKILL'); void killAgentProcesses(agent); }, killGraceMs);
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
    // Kill what the agent left running as soon as it exits: a descendant that holds
    // an output pipe would otherwise keep `close` from ever firing.
    child.on('exit', () => { killGroup('SIGKILL'); void killAgentProcesses(agent); });
    child.on('close', (code) => {
      done();
      let result = null;
      try { result = JSON.parse((pending.trim() || last)); } catch { /* not stream-json */ }
      resolve({ code, stopped, summary: String(result?.result ?? '').slice(0, 4000), costUsd: result?.total_cost_usd ?? null });
    });
  });
}
