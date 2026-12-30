// imp-runner: claim a job from the dashboard, run the agent in a worktree, report
// back. Idle until a runner token, a repo list and a model key are all set.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentEnv, claudeArgs, runAgent } from './agent.mjs';
import { killAgentProcesses } from './proc.mjs';
import { safeRouterUrl } from './router.mjs';
import { cleanSidecar } from './sidecar.mjs';
import { collectBranch, HoldError, parseRepos, prepareWorktree, removeWorktree } from './workspace.mjs';

const num = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
const sleep = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

export function loadConfig(env = process.env) {
  // Claude Code appends /v1/messages itself; NINEROUTER_URL may or may not end in /v1.
  const router = String(env.NINEROUTER_URL || 'http://host.docker.internal:20128').replace(/\/+$/, '').replace(/\/v1$/, '');
  const config = {
    url: String(env.MP_URL || 'http://agent-dashboard:3000').replace(/\/+$/, ''),
    token: String(env.MP_RUNNER_TOKEN || '').trim(),
    repos: parseRepos(env.IMP_REPOS),
    apiKey: String(env.NINEROUTER_API_KEY || '').trim(),
    command: 'claude',
    routerUrl: router,
    // Cleanup removes every container, so only ever on the tcp sidecar, never a host socket.
    dockerCommand: String(env.DOCKER_HOST || '').startsWith('tcp://') ? 'docker' : null,
    // The image's `node` user. Same uid as the rootless daemon in imp-docker, so
    // the agent's containers can write the clone they mount.
    agentUid: 1000,
    agentGid: 1000,
    args: claudeArgs({ model: env.IMP_MODEL || env.NINEROUTER_MODEL || 'MAX', maxCostUsd: num(env.IMP_MAX_COST_USD, 5) }),
    env: agentEnv({ ...env, ANTHROPIC_BASE_URL: router, ANTHROPIC_API_KEY: env.NINEROUTER_API_KEY }),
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

  const signal = AbortSignal.any([lost.signal, shutdown]);
  const cleanUp = async () => {
    await killAgentProcesses(agent);
    await cleanSidecar(config.dockerCommand).catch((err) => log('warn', 'sidecar_cleanup_failed', { jobId: job.id, error: err.message }));
  };
  // The result of a finished run is kept and resent while the claim can still be
  // live: running the agent again would repeat the work and its cost.
  const complete = async (result) => {
    for (;;) {
      const res = await api(`/jobs/${job.id}/complete`, { attempt, result }).catch(() => null);
      if (res?.status === 200) return 'completed';
      const refused = res && res.status >= 400 && res.status < 500 && res.status !== 429;
      if (refused || lost.signal.aborted || shutdown.aborted || Date.now() >= leaseEnds) {
        log('warn', 'completion_not_delivered', { jobId: job.id, status: res?.status, branch: result.branch, headSha: result.headSha });
        return 'lost';
      }
      await sleep(config.retryMs ?? 5000, signal);
    }
  };

  const report = async (action, body) => {
    const res = await api(`/jobs/${job.id}/${action}`, { attempt, ...body });
    if (res.status !== 200) log('warn', 'report_refused', { jobId: job.id, action, status: res.status });
    return res.status;
  };

  const agent = config.agentUid ? { uid: config.agentUid, gid: config.agentGid } : undefined;
  let tree;
  try {
    const brief = job.payload?.brief;
    if (typeof brief !== 'string' || !brief.trim()) throw new HoldError('payload.brief is required');
    const routerUrl = await safeRouterUrl(config.routerUrl, config.lookup);
    if (!routerUrl) throw new HoldError('NINEROUTER_URL is plain http to a public host; the API key is not sent. Use https.');
    tree = await prepareWorktree({ repos: config.repos, reposDir: config.reposDir, workDir: config.workDir, job, agent, signal });
    await mkdir(config.runsDir, { recursive: true, mode: 0o700 });
    const run = await runAgent({
      command: config.command, args: config.args, cwd: tree.dir, input: brief, agent,
      env: {
        ...config.env, ANTHROPIC_BASE_URL: routerUrl, HOME: tree.home, TMPDIR: tree.home,
        GIT_AUTHOR_NAME: '9router imp', GIT_AUTHOR_EMAIL: 'noreply@anthropic.com',
        GIT_COMMITTER_NAME: '9router imp', GIT_COMMITTER_EMAIL: 'noreply@anthropic.com',
      },
      logFile: join(config.runsDir, `${job.id}-${attempt}.jsonl`),
      timeoutMs: config.timeoutMs, signal,
    });
    await killAgentProcesses(agent); // nothing of this job runs while its commits are read
    if (lost.signal.aborted) return 'lost';
    if (run.stopped === 'aborted') { await report('fail', { error: 'runner shut down' }); return 'failed'; }
    if (run.stopped === 'timeout') { await report('fail', { error: 'time limit reached' }); return 'failed'; }
    if (run.code !== 0) { await report('fail', { error: `agent exited with code ${run.code}: ${run.summary}` }); return 'failed'; }
    const { headSha, commits } = await collectBranch(tree, { reposDir: config.reposDir, agent, signal });
    const result = {
      outcome: commits ? 'branch_ready' : 'no_change', branch: tree.branch, baseSha: tree.baseSha,
      headSha, commits, summary: run.summary, costUsd: run.costUsd,
    };
    return await complete(result);
  } catch (err) {
    if (lost.signal.aborted) return 'lost';
    if (shutdown.aborted) { await report('fail', { error: 'runner shut down' }); return 'failed'; }
    const hold = err instanceof HoldError;
    await report(hold ? 'hold' : 'fail', hold ? { reason: err.message } : { error: err.message });
    return hold ? 'held' : 'failed';
  } finally {
    clearInterval(beat);
    await cleanUp();
    if (tree) await removeWorktree(tree).catch((err) => log('warn', 'cleanup_failed', { jobId: job.id, error: err.message }));
  }
}

export async function runLoop({ config, api, log, shutdown }) {
  while (!shutdown.aborted) {
    // Idle rather than claim a job whose API key could not be sent safely.
    if (config.routerUrl && !(await safeRouterUrl(config.routerUrl, config.lookup).catch(() => null))) {
      log('warn', 'router_refused', { reason: 'NINEROUTER_URL does not resolve, or is plain http to a public host. Use https.' });
      await sleep(config.pollMs, shutdown);
      continue;
    }
    // Nothing new is claimed while an earlier job's containers may still be running.
    try {
      await cleanSidecar(config.dockerCommand);
    } catch (err) {
      log('warn', 'sidecar_cleanup_failed', { error: err.message });
      await sleep(config.pollMs, shutdown);
      continue;
    }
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
  // Without root the agent could not be given its own uid, so it must not run.
  if (process.getuid?.() !== 0) config.missing.push('root (to start the agent under its own uid)');
  if (config.missing.length) {
    log('warn', 'runner_idle', { missing: config.missing });
    const keepAlive = setInterval(() => {}, 60_000);
    shutdown.signal.addEventListener('abort', () => clearInterval(keepAlive));
  } else {
    log('info', 'runner_started', { url: config.url, repos: [...config.repos.keys()] });
    await runLoop({ config, api: createApi(config), log, shutdown: shutdown.signal });
  }
}
