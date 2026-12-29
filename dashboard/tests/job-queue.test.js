/**
 * Job queue Postgres tests against a real database.
 *
 * Skips unless TEST_DATABASE_URL points at a disposable database, e.g.
 *   docker run -d --name mp-pg -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:16
 *   TEST_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:55432/postgres node tests/job-queue.test.js
 */
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  migrateAuthTables,
  migrateJobTables,
  claimNextJob,
  heartbeatJob,
  completeJob,
  failJob,
  cancelJob,
  reapStaleJobs,
  getJob,
  listJobs,
  initPersistence,
  getPool,
} from '../persistence.js';

const url = process.env.DATABASE_URL || process.env.TEST_DATABASE_URL;
if (!url) {
  console.log('job-queue: skipped (DATABASE_URL or TEST_DATABASE_URL not set)');
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: url, max: 3 });

async function setup() {
  await pool.query('DROP TABLE IF EXISTS job_events, jobs, api_tokens, principals, schema_version CASCADE');
  await migrateAuthTables(pool);
  await migrateJobTables(pool);
  const { rows: [ver] } = await pool.query(`SELECT version FROM schema_version WHERE component = 'jobs'`);
  assert.equal(ver.version, 1);

  // Bootstrap a superadmin principal
  const BOOT = 'p'.repeat(48);
  await pool.query(`
    INSERT INTO principals (id, name, role, tenant)
    VALUES ('superadmin', 'superadmin', 'superadmin', 'default')
    ON CONFLICT (id) DO NOTHING
  `);
  await pool.query(`
    INSERT INTO api_tokens (id, principal_id, token_hash, label, scopes)
    VALUES ('boot', 'superadmin', $1, 'bootstrap', ARRAY['*'])
    ON CONFLICT (id) DO NOTHING
  `, [BOOT]);
}

async function createTestPrincipal(principalId, role = 'dispatcher') {
  await pool.query(`
    INSERT INTO principals (id, name, role, tenant)
    VALUES ($1, $1, $2, 'default')
    ON CONFLICT (id) DO NOTHING
  `, [principalId, role]);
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
  console.log('Job queue Postgres tests');
  await setup();

  // Initialize persistence so helpers work
  const { initPersistence } = await import('../persistence.js');
  await initPersistence(() => {});

  // Test 1: Claim exclusivity - two concurrent claimers, only one succeeds
  console.log('  Test 1: Claim exclusivity...');
  await createTestPrincipal('claim-test-1');
  const jobId1 = await createJob('claim-test-1', 'imp', { task: 'test' });

  const claim1 = claimNextJob('claim-test-1', 'worker-a');
  const claim2 = claimNextJob('claim-test-1', 'worker-b');
  const [job1, job2] = await Promise.all([claim1, claim2]);

  const claimed = [job1, job2].filter(j => j !== null).length;
  assert.equal(claimed, 1, 'Exactly one claimer should succeed');
  const winner = job1 || job2;
  assert.equal(winner.claimed_by, job1 ? 'worker-a' : 'worker-b');
  console.log('    ✓ Claim exclusivity works');

  // Test 2: Lease expiry triggers requeue
  console.log('  Test 2: Lease expiry requeue...');
  await createTestPrincipal('lease-test');
  const jobId2 = await createJob('lease-test', 'workspace', { cmd: 'test' });

  // Claim with very short lease (1 second)
  const claimedJob = await claimNextJob('lease-test', 'worker-lease', 1);
  assert.ok(claimedJob, 'Job should be claimed');
  assert.equal(claimedJob.status, 'claimed');

  // Wait for lease to expire
  await new Promise(r => setTimeout(r, 1500));

  // Reap stale jobs
  const reaped = await reapStaleJobs(1);
  assert.equal(reaped, 1, 'One stale job should be reaped');

  const job = await getJob(jobId2);
  assert.equal(job.status, 'pending', 'Job should be back to pending');
  assert.equal(job.claimed_by, null, 'Claimed_by should be cleared');
  assert.equal(job.lease_expires_at, null, 'Lease should be cleared');
  console.log('    ✓ Lease expiry requeue works');

  // Test 3: Job fails after 2 attempts with correct error status
  console.log('  Test 3: Two-attempt cap...');
  await createTestPrincipal('fail-test');
  const jobId3 = await createJob('fail-test', 'imp', { fail: true });

  // First attempt - claim and fail
  const claimed1 = await claimNextJob('fail-test', 'worker-fail');
  assert.ok(claimed1);
  assert.equal(claimed1.attempts, 1);

  const fail1 = await failJob(jobId3, 'worker-fail', 1, 'First error');
  assert.ok(fail1.requeued, 'First fail should requeue');
  assert.equal(fail1.attempts, 1);

  // Second attempt - claim and fail
  const claimed2 = await claimNextJob('fail-test', 'worker-fail');
  assert.ok(claimed2);
  assert.equal(claimed2.attempts, 2);

  const fail2 = await failJob(jobId3, 'worker-fail', 2, 'Second error');
  assert.ok(!fail2.requeued, 'Second fail should NOT requeue (max_attempts=2)');
  assert.equal(fail2.attempts, 2);

  const job3 = await getJob(jobId3);
  assert.equal(job3.status, 'failed', 'Job should be failed after 2 attempts');
  assert.equal(job3.error, 'Second error');
  console.log('    ✓ Two-attempt cap works');

  // Test 4: Cancel is fenced by principal
  console.log('  Test 4: Cancel fence...');
  await createTestPrincipal('cancel-test-1');
  await createTestPrincipal('cancel-test-2');
  const jobId4 = await createJob('cancel-test-1', 'imp', { data: 'cancel' });

  // Try to cancel from different principal - should fail
  const cancelFail = await cancelJob(jobId4, 'cancel-test-2');
  assert.equal(cancelFail, false, 'Different principal cannot cancel');

  // Cancel from correct principal - should succeed
  const cancelSuccess = await cancelJob(jobId4, 'cancel-test-1');
  assert.equal(cancelSuccess, true, 'Owner principal can cancel');

  const job4 = await getJob(jobId4);
  assert.equal(job4.status, 'cancelled');
  console.log('    ✓ Cancel fence works');

  // Test 5: Stale-complete by wrong worker is refused
  console.log('  Test 5: Complete fence...');
  await createTestPrincipal('complete-test');
  const jobId5 = await createJob('complete-test', 'imp', { result: 'data' });

  // Claim by worker-a
  const claimed5 = await claimNextJob('complete-test', 'worker-a');
  assert.ok(claimed5);

  // Try to complete by worker-b - should fail
  const completeFail = await completeJob(jobId5, 'worker-b', 1, { output: 'wrong' });
  assert.equal(completeFail, false, 'Wrong worker cannot complete');

  // Complete by worker-a - should succeed
  const completeSuccess = await completeJob(jobId5, 'worker-a', 1, { output: 'correct' });
  assert.equal(completeSuccess, true, 'Correct worker can complete');

  const job5 = await getJob(jobId5);
  assert.equal(job5.status, 'completed');
  assert.ok(job5.payload?.result?.output === 'correct');
  console.log('    ✓ Complete fence works');

  // Test 6: Heartbeat extends lease
  console.log('  Test 6: Heartbeat...');
  await createTestPrincipal('heartbeat-test');
  const jobId6 = await createJob('heartbeat-test', 'imp', { long: true });

  const claimed6 = await claimNextJob('heartbeat-test', 'worker-heartbeat', 2);
  assert.ok(claimed6);
  const leaseBefore = claimed6.lease_expires_at;

  await new Promise(r => setTimeout(r, 500));
  const hb = await heartbeatJob(jobId6, 'worker-heartbeat', 1, 2);
  assert.ok(hb, 'Heartbeat should succeed');

  const job6 = await getJob(jobId6);
  assert.ok(new Date(job6.lease_expires_at) > new Date(leaseBefore), 'Lease should be extended');

  // Heartbeat by wrong worker should fail
  const hbFail = await heartbeatJob(jobId6, 'worker-wrong', 1, 2);
  assert.equal(hbFail, false, 'Wrong worker heartbeat fails');
  console.log('    ✓ Heartbeat works');

  // Test 7: List jobs by principal and status
  console.log('  Test 7: List jobs...');
  await createTestPrincipal('list-test');
  await createJob('list-test', 'imp', { n: 1 });
  await createJob('list-test', 'imp', { n: 2 });
  const job3Id = await createJob('list-test', 'workspace', { n: 3 });
  await claimNextJob('list-test', 'worker-list');

  const allJobs = await listJobs('list-test');
  assert.equal(allJobs.length, 3);

  const pendingJobs = await listJobs('list-test', 'pending');
  assert.equal(pendingJobs.length, 2);

  const claimedJobs = await listJobs('list-test', 'claimed');
  assert.equal(claimedJobs.length, 1);
  console.log('    ✓ List jobs works');

  console.log('job-queue: all passed');
}

runTests()
  .catch(err => {
    console.error('job-queue: FAILED', err);
    process.exit(1);
  })
  .finally(() => pool.end());
