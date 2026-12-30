// Containers a job started keep running in the Docker sidecar after the job ends.
// The sidecar is the runner's alone and jobs run one at a time, so everything in
// it can go.
import { run } from './proc.mjs';

export async function cleanSidecar(docker, { timeoutMs = 60_000 } = {}) {
  if (!docker) return;
  const env = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST ?? '', HOME: '/root' };
  const call = (...args) => run(docker, args, { env, timeoutMs });
  const ids = (await call('ps', '-aq')).split('\n').filter(Boolean);
  if (ids.length) await call('rm', '-f', '-v', ...ids);
  await call('volume', 'prune', '-af');
  await call('network', 'prune', '-f');
}
