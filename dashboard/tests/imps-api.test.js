/**
 * Imps API tests against a real database.
 *
 * Skips unless DATABASE_URL points at a disposable database.
 */
import assert from 'node:assert/strict';
import pg from 'pg';
import express from 'express';
import {
  migrateAuthTables,
  migrateJobTables,
  initPersistence,
} from '../persistence.js';
import { createTasksRouter } from '../routes/tasks.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.log('imps-api: skipped (DATABASE_URL not set)');
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: url, max: 3 });

async function setup() {
  await pool.query('DROP TABLE IF EXISTS job_events, jobs, api_tokens, principals, schema_version CASCADE');
  await migrateAuthTables(pool);
  await migrateJobTables(pool);
  await initPersistence(() => {});

  // Bootstrap two test principals
  await pool.query(`
    INSERT INTO principals (id, name, role, tenant)
    VALUES ('imp-user-1', 'imp-user-1', 'dispatcher', 'default'),
           ('imp-user-2', 'imp-user-2', 'dispatcher', 'default')
    ON CONFLICT (id) DO NOTHING
  `);
}

async function runTests() {
  console.log('Imps API tests');
  await setup();

  // Create Express app with tasks router
  const app = express();
  app.use(express.json());

  // Mock principal auth middleware
  function mockPrincipalAuth(principalId) {
    return (req, res, next) => {
      req.principal = { id: principalId };
      next();
    };
  }

  const tasksRouter = createTasksRouter({
    tasks: new Map(),
    sessions: new Map(),
    eventBus: { emit: () => {} },
    logStructured: () => {},
    normalizeTaskStatus: (s) => s,
    normalizeTaskPriority: (p) => p,
    buildTaskSummary: (t) => t,
    resolveTaskAssignment: () => null,
  });

  app.use('/api', mockPrincipalAuth('imp-user-1'), tasksRouter);

  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/api`;

  async function request(method, path, body = null, principalId = 'imp-user-1') {
    const headers = { 'Content-Type': 'application/json' };
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  }

  try {
    // Test 1: Create job returns job ID
    console.log('  Test 1: Create job...');
    const createRes = await request('POST', '/imps', { type: 'imp', payload: { task: 'test' } });
    assert.equal(createRes.status, 200);
    assert.ok(createRes.data.success);
    assert.ok(createRes.data.job?.id);
    assert.equal(createRes.data.job.type, 'imp');
    assert.equal(createRes.data.job.status, 'pending');
    const jobId = createRes.data.job.id;
    console.log('    ✓ Create job works');

    // Test 2: List jobs returns created job
    console.log('  Test 2: List jobs...');
    const listRes = await request('GET', '/imps');
    assert.equal(listRes.status, 200);
    assert.ok(listRes.data.success);
    assert.equal(listRes.data.total, 1);
    assert.equal(listRes.data.jobs[0].id, jobId);
    console.log('    ✓ List jobs works');

    // Test 3: Claim job succeeds, second claim returns 404 (no more pending)
    console.log('  Test 3: Claim job...');
    const claimRes = await request('POST', `/imps/${jobId}/claim`);
    assert.equal(claimRes.status, 200);
    assert.ok(claimRes.data.success);
    assert.equal(claimRes.data.job.status, 'claimed');
    assert.equal(claimRes.data.job.claimed_by, 'imp-user-1');

    // Second claim should return 404 (no pending jobs left)
    const claimRes2 = await request('POST', `/imps/${jobId}/claim`);
    assert.equal(claimRes2.status, 404);
    console.log('    ✓ Claim job works');

    // Test 4: Heartbeat extends lease
    console.log('  Test 4: Heartbeat...');
    const jobId2 = await new Promise(resolve => {
      pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2) RETURNING id`,
        ['imp-claim-test-' + Date.now(), 'imp-user-1', 'imp', JSON.stringify({})]
      ).then(r => resolve(r.rows[0].id));
    });

    // Claim it first
    await request('POST', `/imps/${jobId2}/claim`);
    const jobBefore = (await request('GET', `/imps/${jobId2}`)).data.job;
    const leaseBefore = jobBefore.lease_expires_at;

    await new Promise(r => setTimeout(r, 500));

    const hbRes = await request('POST', `/imps/${jobId2}/heartbeat`, { attempt: 1 });
    assert.equal(hbRes.status, 200);
    assert.ok(hbRes.data.success);

    const jobAfter = (await request('GET', `/imps/${jobId2}`)).data.job;
    assert.ok(new Date(jobAfter.lease_expires_at) > new Date(leaseBefore), 'Lease should be extended');
    console.log('    ✓ Heartbeat works');

    // Test 5: Complete by claimer succeeds, other worker gets 403
    console.log('  Test 5: Complete fence...');
    const jobId3 = await new Promise(resolve => {
      pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2) RETURNING id`,
        ['imp-complete-test-' + Date.now(), 'imp-user-1', 'imp', JSON.stringify({})]
      ).then(r => resolve(r.rows[0].id));
    });

    await request('POST', `/imps/${jobId3}/claim`);
    const completeRes = await request('POST', `/imps/${jobId3}/complete`, { attempt: 1, result: { output: 'done' } });
    assert.equal(completeRes.status, 200);
    assert.ok(completeRes.data.success);
    assert.equal(completeRes.data.job.status, 'completed');

    // Other principal cannot complete
    const app2 = express();
    app2.use(express.json());
    const tasksRouter2 = createTasksRouter({
      tasks: new Map(),
      sessions: new Map(),
      eventBus: { emit: () => {} },
      logStructured: () => {},
      normalizeTaskStatus: (s) => s,
      normalizeTaskPriority: (p) => p,
      buildTaskSummary: (t) => t,
      resolveTaskAssignment: () => null,
    });
    app2.use('/api', mockPrincipalAuth('imp-user-2'), tasksRouter2);
    const server2 = app2.listen(0, '127.0.0.1');
    await new Promise(r => server2.once('listening', r));
    const port2 = server2.address().port;

    const completeFail = await fetch(`http://127.0.0.1:${port2}/api/imps/${jobId3}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attempt: 1, result: { output: 'fail' } }),
    });
    assert.equal(completeFail.status, 403);
    server2.close();
    console.log('    ✓ Complete fence works');

    // Test 6: Fail requeues on first attempt, fails on second
    console.log('  Test 6: Fail requeue...');
    const jobId4 = await new Promise(resolve => {
      pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2) RETURNING id`,
        ['imp-fail-test-' + Date.now(), 'imp-user-1', 'imp', JSON.stringify({})]
      ).then(r => resolve(r.rows[0].id));
    });

    await request('POST', `/imps/${jobId4}/claim`);
    const fail1 = await request('POST', `/imps/${jobId4}/fail`, { attempt: 1, error: 'First error' });
    assert.equal(fail1.status, 200);
    assert.ok(fail1.data.success);
    assert.ok(fail1.data.requeued);

    // Claim again (requeued job)
    const claim2 = await request('POST', `/imps/${jobId4}/claim`);
    assert.equal(claim2.status, 200);
    assert.equal(claim2.data.job.attempts, 2);

    // The first claim's attempt is refused while the second claim is live
    const stale = await request('POST', `/imps/${jobId4}/fail`, { attempt: 1, error: 'late' });
    assert.equal(stale.status, 403);
    assert.equal((await request('GET', `/imps/${jobId4}`)).data.job.status, 'claimed');
    const outOfRange = await request('POST', `/imps/${jobId4}/heartbeat`, { attempt: 2147483648 });
    assert.equal(outOfRange.status, 400);

    // Second fail - should NOT requeue
    const fail2 = await request('POST', `/imps/${jobId4}/fail`, { attempt: 2, error: 'Second error' });
    assert.equal(fail2.status, 200);
    assert.ok(fail2.data.success);
    assert.ok(!fail2.data.requeued);

    const job4 = (await request('GET', `/imps/${jobId4}`)).data.job;
    assert.equal(job4.status, 'failed');
    const unfenced = await request('POST', `/imps/${jobId4}/complete`, { result: {} });
    assert.equal(unfenced.status, 400);
    console.log('    ✓ Fail requeue works');

    // Test 7: Cancel by owner succeeds, other principal gets 403
    console.log('  Test 7: Cancel fence...');
    const jobId5 = await new Promise(resolve => {
      pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2) RETURNING id`,
        ['imp-cancel-test-' + Date.now(), 'imp-user-1', 'imp', JSON.stringify({})]
      ).then(r => resolve(r.rows[0].id));
    });

    const cancelRes = await request('POST', `/imps/${jobId5}/cancel`);
    assert.equal(cancelRes.status, 200);
    assert.ok(cancelRes.data.success);
    assert.equal(cancelRes.data.job.status, 'cancelled');

    // Other principal cannot cancel
    const jobId6 = await new Promise(resolve => {
      pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2) RETURNING id`,
        ['imp-cancel-test2-' + Date.now(), 'imp-user-1', 'imp', JSON.stringify({})]
      ).then(r => resolve(r.rows[0].id));
    });

    const server3 = app2.listen(0, '127.0.0.1');
    await new Promise(r => server3.once('listening', r));
    const port3 = server3.address().port;

    const cancelFail = await fetch(`http://127.0.0.1:${port3}/api/imps/${jobId6}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(cancelFail.status, 403);
    server3.close();
    console.log('    ✓ Cancel fence works');

    // Test 8: Get job returns full details
    console.log('  Test 8: Get job...');
    const jobId7 = await new Promise(resolve => {
      pool.query(
        `INSERT INTO jobs (id, principal_id, type, payload, status, max_attempts)
         VALUES ($1, $2, $3, $4, 'pending', 2) RETURNING id`,
        ['imp-get-test-' + Date.now(), 'imp-user-1', 'imp', JSON.stringify({ foo: 'bar' })]
      ).then(r => resolve(r.rows[0].id));
    });

    const getRes = await request('GET', `/imps/${jobId7}`);
    assert.equal(getRes.status, 200);
    assert.ok(getRes.data.success);
    assert.equal(getRes.data.job.id, jobId7);
    assert.equal(getRes.data.job.type, 'imp');
    assert.deepEqual(getRes.data.job.payload, { foo: 'bar' });
    console.log('    ✓ Get job works');

    console.log('imps-api: all passed');
    server.close();
  } catch (err) {
    console.error('imps-api: FAILED', err);
    server.close();
    process.exit(1);
  } finally {
    await pool.end();
  }
}

runTests();
