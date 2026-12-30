// The runner loop against a local git repo, a stub agent script and a fake dashboard.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { agentEnv, runAgent } from '../agent.mjs';
import { run as runProc } from '../proc.mjs';
import { safeRouterUrl } from '../router.mjs';
import { cleanSidecar } from '../sidecar.mjs';
import { loadConfig, runJob, runLoop } from '../runner.mjs';
import { parseRepos } from '../workspace.mjs';

const root = mkdtempSync(join(tmpdir(), 'imp-runner-'));
after(() => rmSync(root, { recursive: true, force: true }));
chmodSync(root, 0o755); // the agent uid has to reach its clone under here
// As root (how compose runs this suite) every agent runs under the agent uid.
const SEPARATE = process.getuid() === 0;
const source = join(root, 'source');
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', source]);
writeFileSync(join(source, 'README.md'), 'demo\n');
git('add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');

let n = 0;
async function run(script, { payload = { repo: 'demo', brief: 'do it' }, respond, timeoutMs = 20_000, shutdown = new AbortController().signal, repos = [], ...extra } = {}) {
  const calls = [];
  const job = { id: `imp-${++n}`, attempts: 2, payload };
  const config = {
    repos: new Map([['demo', source], ...repos]), command: process.execPath, args: ['-e', script],
    ...(SEPARATE && { agentUid: 10001, agentGid: 10001 }),
    env: { PATH: process.env.PATH, HOME: root }, timeoutMs, heartbeatMs: 50,
    reposDir: join(root, 'repos'), workDir: join(root, 'work'), runsDir: join(root, 'runs'), routerUrl: 'http://127.0.0.1:9', ...extra,
  };
  const api = async (path, body) => {
    calls.push({ action: path.split('/').pop(), ...body });
    return { status: respond?.(path) ?? 200, body: {} };
  };
  const outcome = await runJob({ job, leaseSeconds: 60, config, api, log: () => {}, shutdown });
  return { outcome, job, final: calls.filter(c => c.action !== 'heartbeat').at(-1), calls };
}

const COMMIT = `
  const { execFileSync } = require('node:child_process');
  require('node:fs').writeFileSync('new.txt', require('node:fs').readFileSync(0, 'utf8'));
  execFileSync('git', ['add', '.']);
  execFileSync('git', ['commit', '-qm', 'work']);
  console.log(JSON.stringify({ type: 'result', result: 'done', total_cost_usd: 0.5 }));`;

test('commits stay on the job branch and are reported with the claim attempt', async () => {
  const { outcome, job, final } = await run(COMMIT);
  assert.equal(outcome, 'completed');
  assert.equal(final.action, 'complete');
  assert.equal(final.attempt, 2);
  assert.deepEqual([final.result.outcome, final.result.commits, final.result.summary, final.result.costUsd], ['branch_ready', 1, 'done', 0.5]);
  const mirror = join(root, 'repos', 'demo.git');
  assert.equal(execFileSync('git', ['show', `imp/${job.id}-2:new.txt`], { cwd: mirror, encoding: 'utf8' }), 'do it');
  assert.throws(() => readFileSync(join(root, 'work', job.id, 'wt', 'README.md')), 'worktree is removed');
  assert.equal(git('branch', '--list', 'imp/*'), '', 'nothing is pushed');
});

test('no commit is no_change; a failing or slow agent fails the job', async () => {
  assert.equal((await run('')).final.result.outcome, 'no_change');
  assert.match((await run('process.exit(3)')).final.error, /code 3/);
  assert.equal((await run('setInterval(() => {}, 1000)', { timeoutMs: 300 })).final.error, 'time limit reached');
});

test('a lost claim kills the agent and writes nothing back', async () => {
  const { outcome, calls } = await run('setInterval(() => {}, 1000)', { respond: (path) => (path.endsWith('heartbeat') ? 409 : 200) });
  assert.equal(outcome, 'lost');
  assert.deepEqual([...new Set(calls.map(c => c.action))], ['heartbeat']);
});

test('shutdown stops the agent and fails the attempt', async () => {
  const shutdown = new AbortController();
  setTimeout(() => shutdown.abort(), 300);
  assert.equal((await run('setInterval(() => {}, 1000)', { shutdown: shutdown.signal })).final.error, 'runner shut down');
});

test('configuration problems hold the job', async () => {
  for (const payload of [
    { repo: 'other', brief: 'x' },
    { repo: 'demo', brief: '' },
    { repo: 'demo', brief: 'x', baseBranch: '--upload-pack=x' },
    { repo: 'demo', brief: 'x', baseBranch: 'missing' },
  ]) {
    const { outcome, final } = await run(COMMIT, { payload });
    assert.equal(outcome, 'held', JSON.stringify(payload));
    assert.equal(final.action, 'hold');
  }
});

test('off until configured, and the agent never sees the runner token', () => {
  assert.deepEqual(loadConfig({}).missing, ['MP_RUNNER_TOKEN', 'IMP_REPOS', 'NINEROUTER_API_KEY']);
  assert.throws(() => parseRepos('{"../x":"url"}'));
  assert.throws(() => parseRepos('{"x":"--upload-pack=y"}'));
  assert.equal(agentEnv({ PATH: '/bin', MP_RUNNER_TOKEN: 'secret' }).MP_RUNNER_TOKEN, undefined);
});

const alive = (pid) => {
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; }
};

test('the agent cannot read the runner token or signal the runner, and leaves nothing running',
  { skip: !SEPARATE && 'needs root; compose runs this suite as deployed' }, async () => {
    assert.ok(process.env.MP_RUNNER_TOKEN, 'compose sets a canary token on this container');
    const probe = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const out = { uid: process.getuid() };
      for (const pid of [process.ppid, 1]) {
        try { out['env' + (pid === 1 ? '1' : 'parent')] = fs.readFileSync('/proc/' + pid + '/environ', 'utf8'); }
        catch (e) { out['env' + (pid === 1 ? '1' : 'parent')] = e.code; }
      }
      try { process.kill(process.ppid, 0); out.signal = 'allowed'; } catch (e) { out.signal = e.code; }
      const stray = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
      stray.unref();
      out.stray = stray.pid;
      console.log(JSON.stringify({ type: 'result', result: JSON.stringify(out) }));`;
    const { final } = await run(probe);
    const out = JSON.parse(final.result.summary);
    assert.equal(out.uid, 10001);
    assert.equal(out.envparent, 'EACCES');
    assert.equal(out.env1, 'EACCES');
    assert.equal(out.signal, 'EPERM');
    assert.equal(alive(out.stray), false, 'a process that left the group is killed too');
  });

test('the runner can stop the whole agent process group', async () => {
  const pidFile = join(root, 'child.pid');
  writeFileSync(pidFile, '');
  chmodSync(pidFile, 0o666);
  const script = `
    const child = require('node:child_process').spawn('sleep', ['60'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);`;
  assert.equal((await run(script, { timeoutMs: 1000 })).final.error, 'time limit reached');
  assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false);
});

test('config planted in the agent repo never runs on the runner side', async () => {
  const marker = join(root, 'planted');
  const script = `
    const { execFileSync } = require('node:child_process');
    const git = (...a) => execFileSync('git', a);
    require('node:fs').writeFileSync('new.txt', 'x');
    git('add', '.'); git('commit', '-qm', 'work');
    const cmd = 'sh -c "id -u >> ${marker}"';
    for (const key of ['core.fsmonitor', 'core.sshCommand', 'core.pager', 'filter.x.clean', 'filter.x.smudge', 'credential.helper', 'uploadpack.packObjectsHook']) git('config', key, cmd);
    require('node:fs').writeFileSync('.git/info/attributes', '* filter=x');`;
  const { final, job } = await run(script);
  assert.equal(final.result.commits, 1);
  assert.equal(existsSync(marker), false);
  const mirror = join(root, 'repos', 'demo.git');
  assert.equal(execFileSync('git', ['rev-parse', `imp/${job.id}-2`], { cwd: mirror, encoding: 'utf8' }).trim(), final.result.headSha);
  assert.doesNotMatch(readFileSync(join(mirror, 'config'), 'utf8'), /fsmonitor|sshCommand|filter|credential/);
});

test('NINEROUTER_URL works with or without /v1', () => {
  for (const url of ['http://r:20128', 'http://r:20128/', 'http://r:20128/v1', 'http://r:20128/v1/']) {
    assert.equal(loadConfig({ NINEROUTER_URL: url }).env.ANTHROPIC_BASE_URL, 'http://r:20128', url);
  }
});

test('a finished run is resent, not rerun, when reporting it fails', async () => {
  let tries = 0;
  const { outcome, calls } = await run(COMMIT, {
    respond: (path) => (path.endsWith('complete') && ++tries < 3 ? 503 : 200), retryMs: 10,
  });
  assert.equal(outcome, 'completed');
  assert.deepEqual(calls.filter(c => c.action !== 'heartbeat').map(c => c.action), ['complete', 'complete', 'complete']);
});

test('a refused completion is not retried', async () => {
  const { outcome, calls } = await run(COMMIT, { respond: (path) => (path.endsWith('complete') ? 409 : 200), retryMs: 10 });
  assert.equal(outcome, 'lost');
  assert.equal(calls.filter(c => c.action === 'complete').length, 1);
});

test('a descendant holding the output pipe does not stall the run', { skip: !SEPARATE && 'needs the agent uid' }, async () => {
  const script = `require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'inherit' }).unref();`;
  assert.equal((await run(script)).final.result.outcome, 'no_change');
});

test('preparing the clone stops when the claim is lost', async () => {
  // A git URL whose server never answers.
  const { createServer } = await import('node:net');
  const sockets = [];
  const server = createServer((socket) => sockets.push(socket));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { outcome } = await run(COMMIT, {
      payload: { repo: 'slow', brief: 'x' }, repos: [['slow', `git://127.0.0.1:${server.address().port}/x`]],
      respond: (path) => (path.endsWith('heartbeat') ? 409 : 200),
    });
    assert.equal(outcome, 'lost');
  } finally {
    sockets.forEach(socket => socket.destroy());
    server.close();
  }
});

test('the API key is not sent over plain http to a public host', async () => {
  const at = (...addresses) => async () => addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  const publicHost = at('93.184.216.34');
  assert.equal(await safeRouterUrl('http://router.example', publicHost), null);
  assert.equal(await safeRouterUrl('HTTP://router.example', publicHost), null);
  assert.equal(await safeRouterUrl('http://router.example', at('10.0.0.1', '93.184.216.34')), null);
  assert.equal(await safeRouterUrl('http://93.184.216.34', publicHost), null);
  assert.equal(await safeRouterUrl('https://router.example', publicHost), 'https://router.example');
  // The agent connects to the address that was checked, not to the name.
  for (const [address, host] of [['127.0.0.1', '127.0.0.1'], ['172.17.0.1', '172.17.0.1'], ['fd00::1', '[fd00::1]']]) {
    assert.equal(await safeRouterUrl('http://host.docker.internal:20128', at(address)), `http://${host}:20128`);
  }
  const { outcome, final } = await run(COMMIT, { routerUrl: 'HTTP://router.example', lookup: publicHost });
  assert.equal(outcome, 'held');
  assert.match(final.reason, /plain http/);
});

test('no job is claimed while the sidecar cannot be emptied', async () => {
  const shutdown = new AbortController();
  const warned = [];
  let claims = 0;
  setTimeout(() => shutdown.abort(), 200);
  await runLoop({
    config: { dockerCommand: '/bin/false', pollMs: 20 }, shutdown: shutdown.signal,
    api: async () => { claims += 1; return { status: 200, body: {} }; },
    log: (level, event) => warned.push(event),
  });
  assert.equal(claims, 0);
  assert.ok(warned.includes('sidecar_cleanup_failed'));
});

test('containers, volumes and networks left in the sidecar are removed', async () => {
  const log = join(root, 'docker.log');
  const fake = join(root, 'docker');
  writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${log}\n[ "$1" = ps ] && echo abc123\nexit 0\n`, { mode: 0o755 });
  await cleanSidecar(fake);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'),
    ['ps -aq', 'rm -f -v abc123', 'volume prune -af', 'network prune -f']);
});

// No agent uid here, so nothing can kill the descendant that left the process group.
const HOLDS_PIPES = `require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'inherit' }).unref();`;

test('a finished agent settles even if the pipes stay open', { timeout: 10_000 }, async () => {
  const result = await runAgent({
    command: process.execPath, args: ['-e', HOLDS_PIPES], cwd: root, env: process.env,
    input: '', logFile: join(root, 'held.jsonl'), timeoutMs: 60_000,
  });
  assert.equal(result.code, 0);
});

test('a finished subprocess settles even if the pipes stay open', { timeout: 10_000 }, async () => {
  assert.equal(await runProc(process.execPath, ['-e', `${HOLDS_PIPES} console.log('ok')`]), 'ok');
});

test('only a tcp Docker sidecar is ever emptied', () => {
  assert.equal(loadConfig({ DOCKER_HOST: 'tcp://imp-docker:2375' }).dockerCommand, 'docker');
  for (const host of ['unix:///var/run/docker.sock', 'npipe:////./pipe/docker_engine', '']) {
    assert.equal(loadConfig({ DOCKER_HOST: host }).dockerCommand, null, host);
  }
});

test('the runner stays idle while the router is plain http on a public host', async () => {
  const shutdown = new AbortController();
  const events = [];
  let claims = 0;
  setTimeout(() => shutdown.abort(), 200);
  await runLoop({
    config: { routerUrl: 'http://router.example', lookup: async () => [{ address: '93.184.216.34', family: 4 }], pollMs: 20 },
    shutdown: shutdown.signal, api: async () => { claims += 1; return { status: 200, body: {} }; },
    log: (level, event) => events.push(event),
  });
  assert.equal(claims, 0);
  assert.ok(events.includes('router_refused'));
});
