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

const OWNER = 'fence-owner';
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

async function assertFencedOut(queue, id) {
  assert.equal(await queue.heartbeat(id), false);
  assert.equal(await queue.complete(id, { by: 'late' }), false);
  assert.equal((await queue.fail(id, 'late')).requeued, false);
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
  await addJob('exclusive');
  const claims = await Promise.all([first.claim(), second.claim()]);
  assert.equal(claims.filter(Boolean).length, 1);
  const winner = claims[0] ? first : second;
  assert.equal(await winner.complete('exclusive', { ok: true }), true);
  assert.equal(await winner.complete('exclusive', { ok: false }), false);

  // Lease expiry requeue and stale-complete fence
  await addJob('stale');
  await first.claim();
  await expireLease('stale');
  assert.equal(await first.reap(), 1);
  assert.equal((await first.get('stale')).status, 'pending');
  assert.equal((await second.claim()).attempts, 2);
  await assertFencedOut(first, 'stale');
  assert.equal(await second.complete('stale', { by: 'second' }), true);
  assert.equal((await second.get('stale')).payload.result.by, 'second');

  // Two-attempt cap when the lease expires both times
  await addJob('capped');
  await first.claim();
  await expireLease('capped');
  await first.reap();
  await second.claim();
  await expireLease('capped');
  assert.equal(await second.reap(), 1);
  const capped = await second.get('capped');
  assert.equal(capped.status, 'failed');
  assert.equal(capped.error, 'lease expired on the last attempt');
  assert.equal(capped.claimed_by, null);
  assert.equal(await first.claim(), null);
  assert.deepEqual(await eventTypes('capped'), ['claimed', 'requeued', 'claimed', 'failed']);

  // Cancel fence
  await addJob('cancelled');
  await first.claim();
  assert.equal(await queueFor('worker-c', 'someone-else').cancel('cancelled'), false);
  assert.equal(await first.cancel('cancelled'), true);
  await assertFencedOut(first, 'cancelled');
  assert.equal((await first.get('cancelled')).status, 'cancelled');

  console.log('job-queue-fencing: all passed');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('job-queue-fencing: FAILED', err);
    process.exit(1);
  });
