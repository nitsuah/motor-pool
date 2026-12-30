// The runner loop against a local git repo, a stub agent script and a fake dashboard.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { agentEnv } from '../agent.mjs';
import { loadConfig, runJob } from '../runner.mjs';
import { parseRepos } from '../workspace.mjs';

const root = mkdtempSync(join(tmpdir(), 'imp-runner-'));
after(() => rmSync(root, { recursive: true, force: true }));
const source = join(root, 'source');
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', source]);
writeFileSync(join(source, 'README.md'), 'demo\n');
git('add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');

let n = 0;
async function run(script, { payload = { repo: 'demo', brief: 'do it' }, respond, timeoutMs = 20_000, shutdown = new AbortController().signal } = {}) {
  const calls = [];
  const job = { id: `imp-${++n}`, attempts: 2, payload };
  const config = {
    repos: new Map([['demo', source]]), command: process.execPath, args: ['-e', script],
    env: { PATH: process.env.PATH, HOME: root }, timeoutMs, heartbeatMs: 50,
    reposDir: join(root, 'repos'), workDir: join(root, 'work'), runsDir: join(root, 'runs'),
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
