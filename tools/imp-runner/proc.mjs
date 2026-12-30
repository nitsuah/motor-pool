// Subprocesses with a deadline and a cancellation signal. Each gets its own
// process group so a kill also reaches what it started.
import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

/**
 * SIGKILL every process of the agent uid, including ones that left the process
 * group. `kill -1` hits all the caller may signal, so it only ever runs as a
 * non-root uid other than our own.
 */
export function killAgentProcesses(agent) {
  if (!agent || !(agent.uid > 0) || agent.uid === process.getuid()) return Promise.resolve();
  return new Promise((resolve) => execFile('/bin/sh', ['-c', 'kill -s KILL -- -1'], agent, () => resolve()));
}

/**
 * A descendant that left the process group can hold the output pipes open past
 * the child's exit. Kill what the agent uid left, then stop waiting for them so
 * `close` always fires.
 */
export function settleAfterExit(child, agent, graceMs = 2000) {
  child.on('exit', async () => {
    await killAgentProcesses(agent);
    const timer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, graceMs);
    child.once('close', () => clearTimeout(timer));
  });
}

/** Resolves with trimmed stdout, or '' when stdout goes to `file`. */
export function run(command, args, { cwd, env, signal, timeoutMs = 600_000, agent, file } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'], ...agent });
    let stdout = '';
    let stderr = '';
    let failure = null;
    const out = file ? createWriteStream(file, { mode: 0o600 }) : null;
    out?.on('error', (err) => { failure = err; });
    if (out) child.stdout.pipe(out);
    else child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const kill = (why) => {
      failure ??= new Error(`${command} ${why}`);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => kill('timed out'), timeoutMs);
    const onAbort = () => kill('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => { failure = err; });
    settleAfterExit(child, agent);
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const done = () => {
        if (failure || code !== 0) reject(failure ?? new Error(`${command} ${args.join(' ')} failed (${code}): ${stderr.trim()}`));
        else resolve(stdout.trim());
      };
      if (out) out.end(done);
      else done();
    });
  });
}
