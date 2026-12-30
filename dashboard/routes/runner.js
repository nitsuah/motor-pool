/**
 * Runner protocol for imp-runner (role `runner` only, see server.js).
 * POST /api/runner/claim
 * POST /api/runner/jobs/:id/{heartbeat,complete,fail,hold}  { attempt, ... }
 *
 * `attempt` from the claim is the fencing token; a call without the live claim
 * gets 409 and the runner must stop that job.
 */
import express from 'express';
import { getPool } from '../persistence.js';
import { createJobQueue } from '../modules/job-queue.js';

export const RUNNER_LEASE_SECONDS = 300;
const text = (value, fallback) => (typeof value === 'string' && value ? value.slice(0, 2000) : fallback);

export function createRunnerRouter({ logStructured }) {
  const router = express.Router();
  const queueFor = (req) => createJobQueue({ principalId: req.principal.id, workerId: req.principal.id, leaseSeconds: RUNNER_LEASE_SECONDS });

  const handle = (name, fn) => async (req, res) => {
    if (!getPool()) return res.status(503).json({ success: false, error: 'Database not available' });
    try {
      await fn(req, res, queueFor(req));
    } catch (err) {
      logStructured?.('error', `runner_${name}_failed`, { error: err.message });
      res.status(500).json({ success: false, error: `Failed to ${name}` });
    }
  };

  router.post('/claim', handle('claim', async (req, res, queue) => {
    res.json({ success: true, job: await queue.claimForRunner(req.principal.tenant), leaseSeconds: RUNNER_LEASE_SECONDS });
  }));

  const onJob = (name, call) => router.post(`/jobs/:id/${name}`, express.json(), handle(name, async (req, res, queue) => {
    const attempt = req.body?.attempt;
    if (!Number.isInteger(attempt) || attempt <= 0 || attempt > 2147483647) {
      return res.status(400).json({ success: false, error: 'attempt (from the claim response) is required' });
    }
    if (!await call(queue, req.params.id, attempt, req.body)) {
      return res.status(409).json({ success: false, error: 'Claim is no longer held' });
    }
    res.json({ success: true });
  }));

  onJob('heartbeat', (queue, id, attempt) => queue.heartbeat(id, attempt));
  onJob('complete', (queue, id, attempt, body) => queue.complete(id, attempt, body.result || {}));
  onJob('fail', async (queue, id, attempt, body) =>
    (await queue.fail(id, attempt, text(body.error, 'Unknown error'))).attempts !== undefined);
  onJob('hold', (queue, id, attempt, body) => queue.hold(id, attempt, text(body.reason, null)));

  return router;
}
