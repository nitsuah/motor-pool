// One bare mirror per allowlisted repo (runner only), one standalone clone per
// job (the agent's). Nothing is pushed: the job's commits come back to its branch
// in the mirror for review.
//
// The boundary: the runner never runs git with a config the agent can write.
// Git in the agent's clone runs as the agent, and commits cross over as a bundle,
// which is plain data.
import { execFile, spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// Runner-side git: only for the mirror, and for a clone before the agent gets it.
export const git = async (cwd, ...args) =>
  (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, maxBuffer: 10 * 1024 * 1024 })).stdout.trim();

/** A problem an operator has to fix; the job is held instead of burning an attempt. */
export class HoldError extends Error {}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function parseRepos(raw) {
  if (!String(raw || '').trim()) return new Map();
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('IMP_REPOS must be a JSON object of name to git URL'); }
  const repos = new Map();
  for (const [name, url] of Object.entries(parsed ?? {})) {
    if (!NAME.test(name) || typeof url !== 'string' || !url || url.startsWith('-')) throw new Error(`IMP_REPOS entry "${name}" is invalid`);
    repos.set(name, url);
  }
  return repos;
}

export async function prepareWorktree({ repos, reposDir, workDir, job, agent }) {
  const { repo, baseBranch = 'main' } = job.payload ?? {};
  const url = repos.get(repo);
  if (!url) throw new HoldError(`repo "${repo}" is not listed in IMP_REPOS`);
  if (!NAME.test(job.id)) throw new HoldError('job id is not usable as a directory name');
  if (typeof baseBranch !== 'string' || baseBranch.startsWith('-')) throw new HoldError('baseBranch is invalid');
  await git(undefined, 'check-ref-format', `refs/heads/${baseBranch}`).catch(() => { throw new HoldError('baseBranch is invalid'); });

  await mkdir(reposDir, { recursive: true });
  const mirror = join(reposDir, `${repo}.git`);
  if (!existsSync(mirror)) await git(undefined, 'clone', '--bare', '--', url, mirror);
  await git(mirror, 'remote', 'set-url', 'origin', url);
  // Into refs/remotes so a fetch never overwrites an earlier job's imp/ branch.
  await git(mirror, 'fetch', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*');
  const baseSha = await git(mirror, 'rev-parse', '--verify', `refs/remotes/origin/${baseBranch}^{commit}`)
    .catch(() => { throw new HoldError(`branch "${baseBranch}" does not exist in ${repo}`); });

  const jobDir = join(workDir, job.id);
  const dir = join(jobDir, 'wt');
  const home = join(jobDir, 'home');
  const branch = `imp/${job.id}-${job.attempts}`;
  await removeWorktree({ jobDir });
  await mkdir(home, { recursive: true });
  // --no-hardlinks: handing the clone to the agent must not hand over mirror objects.
  await git(undefined, 'clone', '--no-checkout', '--no-hardlinks', '--', mirror, dir);
  await git(dir, 'fetch', '--no-tags', 'origin', `refs/remotes/origin/${baseBranch}`);
  await git(dir, 'checkout', '-q', '-B', branch, baseSha);
  if (agent) await exec('chown', ['-R', `${agent.uid}:${agent.gid}`, dir, home]);
  return { mirror, jobDir, dir, home, branch, baseSha };
}

function bundle({ dir, home, branch, baseSha }, agent, file) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['bundle', 'create', '-', `${baseSha}..refs/heads/${branch}`], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: home }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000, ...agent,
    });
    const out = createWriteStream(file, { mode: 0o600 });
    out.on('error', reject);
    child.on('error', reject);
    child.stdout.pipe(out);
    child.on('close', (code) => out.end(() => (code === 0 ? resolve() : reject(new Error(`git bundle failed (${code})`)))));
  });
}

/** Bring the job branch back into the mirror and report what is on it. */
export async function collectBranch(tree, { reposDir, agent }) {
  const { mirror, dir, home, branch, baseSha } = tree;
  const ref = `refs/heads/${branch}`;
  const { stdout } = await exec('git', ['rev-parse', '--verify', ref],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: home }, ...agent });
  await git(mirror, 'update-ref', ref, baseSha);
  if (stdout.trim() !== baseSha) {
    const scratch = await mkdtemp(join(reposDir, '.bundle-'));
    try {
      const file = join(scratch, 'job.bundle');
      await bundle(tree, agent, file);
      await git(mirror, '-c', 'transfer.fsckObjects=true', 'fetch', '--no-tags', file, `+${ref}:${ref}`);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  return {
    headSha: await git(mirror, 'rev-parse', ref),
    commits: Number(await git(mirror, 'rev-list', '--count', `${baseSha}..${ref}`)),
  };
}

export async function removeWorktree({ jobDir }) {
  await rm(jobDir, { recursive: true, force: true });
}
