/**
 * Runner API and hold/release against a real database, including stale-lease
 * writes. Skips unless DATABASE_URL points at a disposable database.
 */
import assert from 'node:assert/strict';

if (!process.env.DATABASE_URL) {
  console.log('imp-runner-api: skipped (DATABASE_URL not set)');
  process.exit(0);
}

process.env.AGENT_DASHBOARD_DISABLE_LISTEN = '1';
process.env.MP_AUTH_DEV_MODE = '0';
process.env.DASHBOARD_ALLOW_LOOPBACK_NOAUTH = '1';

const RUN = `runner-${Date.now().toString(36)}`;
const { app } = await import('../server.js');
const { initPersistence, getPool } = await import('../persistence.js');
const { createPgStore, createPrincipalService } = await import('../modules/principals.js');
await initPersistence(() => {});

const service = createPrincipalService({ store: createPgStore(getPool()), logStructured: () => {} });
async function tokenFor(id, role) {
  await service.createPrincipal({ id: `${RUN}-${id}`, role, tenant: RUN });
  return (await service.mintToken({ principalId: `${RUN}-${id}` })).token;
}
const owner = await tokenFor('owner', 'dispatcher');
const runnerA = await tokenFor('runner-a', 'runner');
const runnerB = await tokenFor('runner-b', 'runner');

const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
async function call(token, path, body = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const row = async (id) => (await getPool().query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0];
const claim = async (token) => (await call(token, '/api/runner/claim')).body.job;
const stale = async (token, id, attempt) => {
  for (const action of ['heartbeat', 'complete', 'fail', 'hold']) {
    assert.equal((await call(token, `/api/runner/jobs/${id}/${action}`, { attempt })).status, 409, `stale ${action}`);
  }
};

try {
  assert.equal((await call(owner, '/api/runner/claim')).status, 403, 'only runners use the runner API');
  assert.equal((await call(runnerA, '/api/imps')).status, 403, 'runners cannot dispatch');

  const id = (await call(owner, '/api/imps', { payload: { repo: 'demo', brief: 'x' } })).body.job.id;

  // Hold parks the job; release makes it claimable again.
  assert.equal((await call(owner, `/api/imps/${id}/hold`, { reason: 'wait' })).status, 200);
  assert.equal(await claim(runnerA), null, 'held jobs are not claimed');
  assert.equal((await call(owner, `/api/imps/${id}/release`)).status, 200);

  const first = await claim(runnerA);
  assert.equal(first.id, id);
  assert.equal((await call(runnerA, `/api/runner/jobs/${id}/heartbeat`, { attempt: first.attempts })).status, 200);
  await stale(runnerB, id, first.attempts);

  // Lease expiry: another runner takes over and the first one is fenced out.
  await getPool().query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
  const { reapStaleJobs } = await import('../persistence.js');
  await reapStaleJobs();
  const second = await claim(runnerB);
  assert.equal(second.attempts, first.attempts + 1);
  await stale(runnerA, id, first.attempts);
  assert.equal((await row(id)).claimed_by, `${RUN}-runner-b`);

  // A runner hold drops the claim; releasing never lowers the fencing token.
  assert.equal((await call(runnerB, `/api/runner/jobs/${id}/hold`, { attempt: second.attempts, reason: 'no repo' })).status, 200);
  await stale(runnerB, id, second.attempts);
  assert.equal((await call(owner, `/api/imps/${id}/release`)).status, 200);
  const third = await claim(runnerA);
  assert.equal(third.attempts, second.attempts + 1);
  await stale(runnerA, id, first.attempts); // same runner, older attempt
  assert.equal((await row(id)).status, 'claimed');

  // Owner hold and cancel both take the claim away from the runner.
  assert.equal((await call(owner, `/api/imps/${id}/hold`)).status, 200);
  await stale(runnerA, id, third.attempts);
  assert.equal((await call(owner, `/api/imps/${id}/cancel`)).status, 200);
  assert.equal((await row(id)).status, 'cancelled');
  assert.equal((await call(owner, `/api/imps/${id}/release`)).status, 403);

  const { rows } = await getPool().query(`SELECT DISTINCT event_type FROM job_events WHERE job_id = $1`, [id]);
  for (const type of ['held', 'released', 'claimed', 'cancelled']) assert.ok(rows.some(r => r.event_type === type), type);
  console.log('✅ imp runner API tests passed');
} finally {
  server.close();
  await getPool().end();
}
process.exit(0);
