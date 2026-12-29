/**
 * Job queue module wrapper tests against a real database.
 *
 * Skips unless DATABASE_URL points at a disposable database.
 */
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  migrateAuthTables,
  migrateJobTables,
  initPersistence,
} from '../persistence.js';
import { createJobQueue } from '../modules/job-queue.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.log('job-queue-module: skipped (DATABASE_URL not set)');
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: url, max: 3 });

async function setup() {
  await pool.query('DROP TABLE IF EXISTS job_events, jobs, api_tokens, principals, schema_version CASCADE');
  await migrateAuthTables(pool);
  await migrateJobTables(pool);
  await initPersistence(() => {});

  // Bootstrap a test principal
  await pool.query(`
    INSERT INTO principals (id, name, role, tenant)
    VALUES ('test-principal', 'test-principal', 'dispatcher', 'default')
    ON CONFLICT (id) DO NOTHING
  `);
}

async function createJob(principalId, type = 'imp', payload = {}) {
  const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await pool.query(
    `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
     VALUES ($1, $2, $3, $4, 'pending', 2)`,
    [id, principalId, type, JSON.stringify(payload)]
  );
  return id;
}

async function runTests() {
  console.log('Job queue module tests');
  await setup();

  const queue = createJobQueue({
    principalId: 'test-principal',
    workerId: 'test-worker',
    leaseSeconds: 1, // Short lease for testing
    pollIntervalMs: 1000
  });

  // Test 1: Claim exclusivity through module
  console.log('  Test 1: Claim exclusivity...');
  const jobId1 = await createJob('test-principal', 'imp', { task: 'test' });
  const claimed1 = await queue.claim();
  assert.ok(claimed1, 'First claim should succeed');
  assert.equal(claimed1.id, jobId1);
  assert.equal(claimed1.claimed_by, 'test-worker');

  // Second claim should return null (no more pending jobs)
  const claimed2 = await queue.claim();
  assert.equal(claimed2, null, 'No second pending job');
  console.log('    ✓ Claim exclusivity works');

  // Test 2: Heartbeat extends lease
  console.log('  Test 2: Heartbeat...');
  const jobId2 = await createJob('test-principal', 'workspace', { cmd: 'test' });
  const claimed = await queue.claim();
  assert.ok(claimed);
  const leaseBefore = claimed.lease_expires_at;

  await new Promise(r => setTimeout(r, 500));
  const hb = await queue.heartbeat(jobId2, 1);
  assert.ok(hb, 'Heartbeat should succeed');

  const job2 = await queue.get(jobId2);
  assert.ok(new Date(job2.lease_expires_at) > new Date(leaseBefore), 'Lease should be extended');
  console.log('    ✓ Heartbeat works');

  // Test 3: Fail requeues on first attempt, fails on second
  console.log('  Test 3: Fail requeue...');
  const jobId3 = await createJob('test-principal', 'imp', { fail: true });
  const claimed3 = await queue.claim();
  assert.ok(claimed3);

  // First fail - should requeue
  const fail1 = await queue.fail(jobId3, 1, 'First error');
  assert.ok(fail1.requeued, 'First fail should requeue');

  // Claim again (requeued job)
  const claimed3b = await queue.claim();
  assert.ok(claimed3b);
  assert.equal(claimed3b.attempts, 2);

  // Second fail - should NOT requeue (max_attempts=2)
  const fail2 = await queue.fail(jobId3, 2, 'Second error');
  assert.ok(!fail2.requeued, 'Second fail should NOT requeue');

  const job3 = await queue.get(jobId3);
  assert.equal(job3.status, 'failed');
  console.log('    ✓ Fail requeue works');

  // Test 4: Cancel fenced by principal
  console.log('  Test 4: Cancel fence...');
  const jobId4 = await createJob('test-principal', 'imp', { data: 'cancel' });
  const cancelFail = await queue.cancel(jobId4); // Same principal, should work
  assert.ok(cancelFail, 'Owner principal can cancel');

  const job4 = await queue.get(jobId4);
  assert.equal(job4.status, 'cancelled');

  // Try to cancel already cancelled job
  const cancelFail2 = await queue.cancel(jobId4);
  assert.equal(cancelFail2, false, 'Cannot cancel non-pending job');
  console.log('    ✓ Cancel fence works');

  // Test 5: Complete fenced by worker
  console.log('  Test 5: Complete fence...');
  const jobId5 = await createJob('test-principal', 'imp', { result: 'data' });
  await queue.claim();

  const completeFail = await queue.complete(jobId5, 1, { output: 'correct' });
  assert.ok(completeFail, 'Worker can complete');

  const job5 = await queue.get(jobId5);
  assert.equal(job5.status, 'completed');
  assert.ok(job5.payload?.result?.output === 'correct');

  // Try to complete already completed job
  const completeFail2 = await queue.complete(jobId5, 1, { output: 'again' });
  assert.equal(completeFail2, false, 'Cannot complete non-claimed job');
  console.log('    ✓ Complete fence works');

  // Test 6: Reaper requeues stale jobs
  console.log('  Test 6: Reaper...');
  const jobId6 = await createJob('test-principal', 'imp', { long: true });
  await queue.claim();

  // Wait for lease to expire
  await new Promise(r => setTimeout(r, 1500));

  const reaped = await queue.reap();
  assert.ok(reaped >= 1, 'At least our stale job should be reaped');

  const job6 = await queue.get(jobId6);
  assert.equal(job6.status, 'pending');
  assert.equal(job6.claimed_by, null);
  console.log('    ✓ Reaper works');

  // Test 7: List by status works
  console.log('  Test 7: List by status...');
  await pool.query('DELETE FROM jobs WHERE principal_id = $1', ['test-principal']);
  await createJob('test-principal', 'imp', { n: 1 });
  await createJob('test-principal', 'imp', { n: 2 });
  const job3Id = await createJob('test-principal', 'workspace', { n: 3 });
  await queue.claim(); // Claims the first pending

  const allJobs = await queue.list();
  assert.equal(allJobs.length, 3);

  const pendingJobs = await queue.list('pending');
  assert.equal(pendingJobs.length, 2);

  const claimedJobs = await queue.list('claimed');
  assert.equal(claimedJobs.length, 1);
  console.log('    ✓ List by status works');

  console.log('job-queue-module: all passed');
}

runTests()
  .catch(err => {
    console.error('job-queue-module: FAILED', err);
    process.exit(1);
  })
  .finally(() => pool.end());
