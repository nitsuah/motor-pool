// One bare mirror per allowlisted repo, one worktree per job. Nothing is pushed:
// the job's commits stay on its branch in the mirror for review.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// Hooks are disabled: the agent can write to the mirror, and the runner must not run what it leaves there.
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

export async function prepareWorktree({ repos, reposDir, workDir, job }) {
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

  const dir = join(workDir, job.id, 'wt');
  const branch = `imp/${job.id}-${job.attempts}`;
  await removeWorktree({ mirror, dir });
  await git(mirror, 'worktree', 'add', '-B', branch, dir, baseSha);
  await git(dir, 'config', 'user.name', '9router imp');
  await git(dir, 'config', 'user.email', 'noreply@anthropic.com');
  return { mirror, dir, branch, baseSha };
}

export async function removeWorktree({ mirror, dir }) {
  await rm(dir, { recursive: true, force: true });
  await git(mirror, 'worktree', 'prune');
}
