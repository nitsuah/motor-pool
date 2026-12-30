// imp-runner: claim a job from the dashboard, run the agent in a worktree, report
// back. Idle until a runner token, a repo list and a model key are all set.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentEnv, claudeArgs, runAgent } from './agent.mjs';
import { git, HoldError, parseRepos, prepareWorktree, removeWorktree } from './workspace.mjs';

const num = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
const sleep = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

export function loadConfig(env = process.env) {
  const router = String(env.NINEROUTER_URL || 'http://host.docker.internal:20128').replace(/\/+$/, '');
  const config = {
    url: String(env.MP_URL || 'http://agent-dashboard:3000').replace(/\/+$/, ''),
    token: String(env.MP_RUNNER_TOKEN || '').trim(),
    repos: parseRepos(env.IMP_REPOS),
    apiKey: String(env.NINEROUTER_API_KEY || '').trim(),
    command: 'claude',
    args: claudeArgs({ model: env.IMP_MODEL || env.NINEROUTER_MODEL || 'MAX', maxCostUsd: num(env.IMP_MAX_COST_USD, 5) }),
    env: agentEnv({ ...env, ANTHROPIC_BASE_URL: `${router}/v1`, ANTHROPIC_API_KEY: env.NINEROUTER_API_KEY }),
    timeoutMs: num(env.IMP_MAX_MINUTES, 30) * 60_000,
    heartbeatMs: num(env.IMP_HEARTBEAT_SECONDS, 30) * 1000,
    pollMs: num(env.IMP_POLL_SECONDS, 30) * 1000,
    reposDir: env.IMP_REPOS_DIR || '/repos',
    workDir: env.IMP_WORK_DIR || '/work',
    runsDir: env.IMP_RUNS_DIR || '/runs',
  };
  config.missing = [
    !config.token && 'MP_RUNNER_TOKEN', !config.repos.size && 'IMP_REPOS', !config.apiKey && 'NINEROUTER_API_KEY',
  ].filter(Boolean);
  return config;
}

export function createApi({ url, token, fetchImpl = fetch }) {
  return async (path, body = {}) => {
    const res = await fetchImpl(`${url}/api/runner${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
}

export async function runJob({ job, leaseSeconds, config, api, log, shutdown }) {
  const attempt = job.attempts;
  const lost = new AbortController();
  let leaseEnds = Date.now() + leaseSeconds * 1000;
  // 409 means the claim is gone (cancelled, held or reaped). Network errors are
  // tolerated only until the lease would have run out.
  const beat = setInterval(async () => {
    const res = await api(`/jobs/${job.id}/heartbeat`, { attempt }).catch(() => null);
    if (res?.status === 200) leaseEnds = Date.now() + leaseSeconds * 1000;
    else if (res?.status === 409 || Date.now() >= leaseEnds) lost.abort();
  }, config.heartbeatMs);

  const report = async (action, body) => {
    const res = await api(`/jobs/${job.id}/${action}`, { attempt, ...body });
    if (res.status !== 200) log('warn', 'report_refused', { jobId: job.id, action, status: res.status });
    return res.status;
  };

  let tree;
  try {
    const brief = job.payload?.brief;
    if (typeof brief !== 'string' || !brief.trim()) throw new HoldError('payload.brief is required');
    tree = await prepareWorktree({ repos: config.repos, reposDir: config.reposDir, workDir: config.workDir, job });
    await mkdir(config.runsDir, { recursive: true });
    const run = await runAgent({
      command: config.command, args: config.args, env: config.env, cwd: tree.dir, input: brief,
      logFile: join(config.runsDir, `${job.id}-${attempt}.jsonl`),
      timeoutMs: config.timeoutMs, signal: AbortSignal.any([lost.signal, shutdown]),
    });
    if (lost.signal.aborted) return 'lost';
    if (run.stopped === 'aborted') { await report('fail', { error: 'runner shut down' }); return 'failed'; }
    if (run.stopped === 'timeout') { await report('fail', { error: 'time limit reached' }); return 'failed'; }
    if (run.code !== 0) { await report('fail', { error: `agent exited with code ${run.code}: ${run.summary}` }); return 'failed'; }
    const commits = Number(await git(tree.dir, 'rev-list', '--count', `${tree.baseSha}..HEAD`));
    const result = {
      outcome: commits ? 'branch_ready' : 'no_change', branch: tree.branch, baseSha: tree.baseSha,
      headSha: await git(tree.dir, 'rev-parse', 'HEAD'), commits, summary: run.summary, costUsd: run.costUsd,
    };
    return (await report('complete', { result })) === 200 ? 'completed' : 'lost';
  } catch (err) {
    if (lost.signal.aborted) return 'lost';
    const hold = err instanceof HoldError;
    await report(hold ? 'hold' : 'fail', hold ? { reason: err.message } : { error: err.message });
    return hold ? 'held' : 'failed';
  } finally {
    clearInterval(beat);
    if (tree) await removeWorktree(tree).catch((err) => log('warn', 'cleanup_failed', { jobId: job.id, error: err.message }));
  }
}

export async function runLoop({ config, api, log, shutdown }) {
  while (!shutdown.aborted) {
    let claimed = null;
    try {
      const res = await api('/claim');
      if (res.status !== 200) log('warn', 'claim_refused', { status: res.status });
      else if (res.body.job) claimed = res.body;
    } catch (err) {
      log('warn', 'claim_failed', { error: err.message });
    }
    if (!claimed) { await sleep(config.pollMs, shutdown); continue; }
    const { job, leaseSeconds } = claimed;
    log('info', 'job_started', { jobId: job.id, attempt: job.attempts });
    try {
      const outcome = await runJob({ job, leaseSeconds, config, api, log, shutdown });
      log('info', 'job_finished', { jobId: job.id, outcome });
    } catch (err) {
      // Reporting failed: the lease runs out and the dashboard's reaper requeues the job.
      log('error', 'job_report_failed', { jobId: job.id, error: err.message });
      await sleep(config.pollMs, shutdown);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const log = (level, event, data = {}) => console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...data }));
  const config = loadConfig();
  const shutdown = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => shutdown.abort());
  if (config.missing.length) {
    log('warn', 'runner_idle', { missing: config.missing });
    const keepAlive = setInterval(() => {}, 60_000);
    shutdown.signal.addEventListener('abort', () => clearInterval(keepAlive));
  } else {
    log('info', 'runner_started', { url: config.url, repos: [...config.repos.keys()] });
    await runLoop({ config, api: createApi(config), log, shutdown: shutdown.signal });
  }
}
