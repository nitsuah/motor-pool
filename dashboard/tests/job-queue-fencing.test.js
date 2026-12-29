/**
 * End-to-end fencing tests for the job queue against a real database.
 *
 * Skips unless DATABASE_URL points at a disposable database.
 */
import assert from 'node:assert/strict';
import { initPersistence, getPool } from '../persistence.js';
import { createJobQueue } from '../modules/job-queue.js';

if (!process.env.DATABASE_URL) {
  console.log('job-queue-fencing: skipped (DATABASE_URL not set)');
  process.exit(0);
}

// Every principal and job id is new on each run, so reruns on one database pass.
const RUN = `fence-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const OWNER = `${RUN}-owner`;
const queueFor = (workerId, principalId = OWNER) => createJobQueue({ principalId, workerId });
const first = queueFor('worker-a');
const second = queueFor('worker-b');

async function addJob(id) {
  await getPool().query(
    `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
     VALUES ($1, $2, 'imp', '{}', 'pending', 2)`,
    [id, OWNER]
  );
}

async function expireLease(id) {
  await getPool().query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
}

async function eventTypes(id) {
  const { rows } = await getPool().query('SELECT event_type FROM job_events WHERE job_id = $1 ORDER BY id', [id]);
  return rows.map((row) => row.event_type);
}

async function assertFencedOut(queue, id, attempt = 1) {
  assert.equal(await queue.heartbeat(id, attempt), false);
  assert.equal(await queue.complete(id, attempt, { by: 'late' }), false);
  assert.deepEqual(await queue.fail(id, attempt, 'late'), { requeued: false });
}

async function runTests() {
  await initPersistence(() => {});
  assert.ok(getPool(), 'persistence must be enabled');
  await getPool().query(
    `INSERT INTO principals (id, name, role, tenant)
     VALUES ($1, $1, 'dispatcher', 'default') ON CONFLICT (id) DO NOTHING`,
    [OWNER]
  );

  // Claim exclusivity
  const exclusiveId = `${RUN}-exclusive`;
  await addJob(exclusiveId);
  const claims = await Promise.all([first.claim(), second.claim()]);
  assert.equal(claims.filter(Boolean).length, 1);
  const winner = claims[0] ? first : second;
  assert.equal(await winner.complete(exclusiveId, 1, { ok: true }), true);
  assert.equal(await winner.complete(exclusiveId, 1, { ok: false }), false);

  // Lease expiry requeue and stale-complete fence
  const staleId = `${RUN}-stale`;
  await addJob(staleId);
  await first.claim();
  await expireLease(staleId);
  assert.ok((await first.reap()) >= 1);
  assert.equal((await first.get(staleId)).status, 'pending');
  assert.equal((await second.claim()).attempts, 2);
  await assertFencedOut(first, staleId);
  assert.equal(await second.complete(staleId, 2, { by: 'second' }), true);
  assert.equal((await second.get(staleId)).payload.result.by, 'second');

  // The same worker id reclaims: only the claim attempt tells the two apart
  const reclaimedId = `${RUN}-reclaimed`;
  await addJob(reclaimedId);
  await first.claim();
  await expireLease(reclaimedId);
  await first.reap();
  assert.equal((await first.claim()).attempts, 2);
  await assertFencedOut(first, reclaimedId, 1);
  assert.equal((await first.get(reclaimedId)).status, 'claimed');
  assert.equal(await first.complete(reclaimedId, 2, { by: 'current' }), true);

  // Two-attempt cap when the lease expires both times
  const cappedId = `${RUN}-capped`;
  await addJob(cappedId);
  await first.claim();
  await expireLease(cappedId);
  await first.reap();
  await second.claim();
  await expireLease(cappedId);
  assert.ok((await second.reap()) >= 1);
  const capped = await second.get(cappedId);
  assert.equal(capped.status, 'failed');
  assert.equal(capped.error, 'lease expired on the last attempt');
  assert.equal(capped.claimed_by, null);
  assert.equal(await first.claim(), null);
  assert.deepEqual(await eventTypes(cappedId), ['claimed', 'requeued', 'claimed', 'failed']);

  // Cancel fence
  const cancelledId = `${RUN}-cancelled`;
  await addJob(cancelledId);
  await first.claim();
  assert.equal(await queueFor('worker-c', `${RUN}-someone-else`).cancel(cancelledId), false);
  assert.equal(await first.cancel(cancelledId), true);
  await assertFencedOut(first, cancelledId);
  assert.equal((await first.get(cancelledId)).status, 'cancelled');

  console.log('job-queue-fencing: all passed');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('job-queue-fencing: FAILED', err);
    process.exit(1);
  });
