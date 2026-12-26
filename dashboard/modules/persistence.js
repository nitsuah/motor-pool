const { readFileSync } = require('fs');
const pg = require('pg');
const { Pool } = pg;

function isTruthyEnv(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

const DATABASE_URL = process.env.DATABASE_URL || '';

function assertUrlSafeDbPassword(env = process.env) {
  const password = env.POSTGRES_PASSWORD;
  if (password && !/^[A-Za-z0-9._~-]+$/.test(password)) {
    throw new Error('POSTGRES_PASSWORD may contain only letters, digits and . _ ~ - (it is embedded in DATABASE_URL)');
  }
}

function buildSslOption(env = process.env) {
  if (!isTruthyEnv(env.DATABASE_SSL)) return false;
  const insecure = isTruthyEnv(env.DATABASE_SSL_INSECURE) && env.NODE_ENV !== 'production';
  if (insecure) return { rejectUnauthorized: false };
  const ssl = { rejectUnauthorized: true };
  const ca = String(env.DATABASE_SSL_CA || '').trim();
  if (ca) ssl.ca = readCa(ca);
  return ssl;
}

function readCa(value) {
  if (value.startsWith('-----BEGIN ')) return value;
  let pem;
  try {
    pem = readFileSync(value, 'utf8');
  } catch (err) {
    throw new Error(`DATABASE_SSL_CA is neither inline PEM nor a readable file (${err.code || err.message})`, { cause: err });
  }
  if (!pem.includes('-----BEGIN ')) throw new Error('DATABASE_SSL_CA file does not contain a PEM certificate');
  return pem;
}

let pool = null;
let enabled = false;
let lastError = null;

function getStatus() {
  return {
    enabled,
    configured: Boolean(DATABASE_URL),
    lastError,
  };
}

async function initPersistence(logStructured) {
  if (!DATABASE_URL) {
    enabled = false;
    return getStatus();
  }
  assertUrlSafeDbPassword();

  try {
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: buildSslOption(),
      max: 5,
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT,
        user_id TEXT,
        timestamp TIMESTAMPTZ NOT NULL,
        event_type TEXT NOT NULL,
        model TEXT,
        endpoint TEXT,
        experience TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS session_contexts (
        session_id TEXT PRIMARY KEY,
        user_id TEXT,
        user_role TEXT,
        name TEXT,
        experience TEXT,
        safety_mode TEXT,
        endpoint TEXT,
        model TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        ended_at TIMESTAMPTZ
      );
    `);

    await migrateAuthTables(pool);
    await migrateJobTables(pool);

    enabled = true;
    lastError = null;
    logStructured('info', 'persistence_ready', { enabled: true });
    return getStatus();
  } catch (error) {
    enabled = false;
    lastError = error.message;
    logStructured('warn', 'persistence_unavailable', { error: error.message });
    return getStatus();
  }
}

function getPool() {
  return enabled ? pool : null;
}

async function persistEvent(event, logStructured) {
  if (!enabled || !pool) return;

  try {
    await pool.query(
      `
      INSERT INTO events (
        event_id, session_id, user_id, timestamp, event_type, model, endpoint, experience, metadata
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (event_id) DO NOTHING
      `,
      [
        event.event_id,
        event.session_id,
        event.user_id,
        event.timestamp,
        event.event_type,
        event.model,
        event.endpoint,
        event.experience,
        event.metadata || {},
      ]
    );
  } catch (error) {
    lastError = error.message;
    if (logStructured) {
      logStructured('warn', 'event_persist_failed', { error: error.message, eventType: event.event_type });
    }
  }
}

async function upsertSessionContext(session, logStructured) {
  if (!enabled || !pool || !session) return;

  try {
    await pool.query(
      `
      INSERT INTO session_contexts (
        session_id, user_id, user_role, name, experience, safety_mode, endpoint, model,
        created_at, updated_at, message_count, ended_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (session_id)
      DO UPDATE SET
        user_id = EXCLUDED.user_id,
        user_role = EXCLUDED.user_role,
        name = EXCLUDED.name,
        experience = EXCLUDED.experience,
        safety_mode = EXCLUDED.safety_mode,
        endpoint = EXCLUDED.endpoint,
        model = EXCLUDED.model,
        updated_at = EXCLUDED.updated_at,
        message_count = EXCLUDED.message_count,
        ended_at = EXCLUDED.ended_at
      `,
      [
        session.id,
        session.userId || 'anonymous',
        session.userRole || null,
        session.name || null,
        session.experience || null,
        session.safetyMode || null,
        session.endpoint || null,
        session.model || null,
        session.createdAt || new Date(),
        session.updatedAt || new Date(),
        Array.isArray(session.messages) ? session.messages.length : 0,
        session.endedAt || null,
      ]
    );
  } catch (error) {
    lastError = error.message;
    if (logStructured) {
      logStructured('warn', 'session_context_persist_failed', { error: error.message, sessionId: session.id });
    }
  }
}

async function markSessionEnded(sessionId, endedAt = new Date(), logStructured) {
  if (!enabled || !pool || !sessionId) return;

  try {
    await pool.query(
      `UPDATE session_contexts SET ended_at = $2, updated_at = $2 WHERE session_id = $1`,
      [sessionId, endedAt]
    );
  } catch (error) {
    lastError = error.message;
    if (logStructured) {
      logStructured('warn', 'session_end_persist_failed', { error: error.message, sessionId });
    }
  }
}

// Job queue helpers
async function claimNextJob(principalId, workerId, leaseSeconds = 300) {
  if (!enabled || !pool) return null;
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000);
  const result = await pool.query(
    `UPDATE jobs
       SET status = 'claimed',
           claimed_by = $2,
           lease_expires_at = $3,
           updated_at = $4,
           attempts = attempts + 1
     WHERE id = (
       SELECT id FROM jobs
       WHERE principal_id = $1
         AND status = 'pending'
         AND (attempts < max_attempts)
       ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
     )
     RETURNING id, principal_id, type, payload, status, attempts, max_attempts, lease_expires_at, claimed_by, created_at, updated_at, completed_at, error`,
    [principalId, workerId, leaseExpiresAt, now]
  );
  if (result.rowCount === 0) return null;
  const job = result.rows[0];
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'claimed', $2, '{}')`,
    [job.id, workerId]
  );
  return job;
}

async function heartbeatJob(jobId, workerId, leaseSeconds = 300) {
  if (!enabled || !pool) return false;
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000);
  const result = await pool.query(
    `UPDATE jobs
       SET lease_expires_at = $3,
           updated_at = $4
     WHERE id = $1
       AND claimed_by = $2
       AND status = 'claimed'
     RETURNING id`,
    [jobId, workerId, leaseExpiresAt, now]
  );
  if (result.rowCount === 0) return false;
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'heartbeat', $2, '{}')`,
    [jobId, workerId]
  );
  return true;
}

async function completeJob(jobId, workerId, resultData) {
  if (!enabled || !pool) return false;
  const now = new Date();
  const result = await pool.query(
    `UPDATE jobs
       SET status = 'completed',
           completed_at = $3,
           updated_at = $3,
           payload = jsonb_set(payload, '{result}', $4)
     WHERE id = $1
       AND claimed_by = $2
       AND status IN ('claimed', 'running')
     RETURNING id`,
    [jobId, workerId, now, JSON.stringify(resultData || {})]
  );
  if (result.rowCount === 0) return false;
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'completed', $2, $3)`,
    [jobId, workerId, JSON.stringify(resultData || {})]
  );
  return true;
}

async function failJob(jobId, workerId, error) {
  if (!enabled || !pool) return { requeued: false };
  const now = new Date();
  const jobResult = await pool.query(
    `UPDATE jobs
       SET updated_at = $3,
           error = $4,
           status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
           lease_expires_at = CASE WHEN attempts >= max_attempts THEN NULL ELSE lease_expires_at END,
           claimed_by = CASE WHEN attempts >= max_attempts THEN NULL ELSE claimed_by END
     WHERE id = $1
       AND claimed_by = $2
       AND status IN ('claimed', 'running')
     RETURNING id, attempts, max_attempts, status`,
    [jobId, workerId, now, error]
  );
  if (jobResult.rowCount === 0) return { requeued: false };
  const job = jobResult.rows[0];
  const requeued = job.status === 'pending';
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, $2, $3, $4)`,
    [jobId, requeued ? 'failed' : 'failed', workerId, JSON.stringify({ error, requeued, attempts: job.attempts, max_attempts: job.max_attempts })]
  );
  if (requeued) {
    await pool.query(
      `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'requeued', 'reaper', $2)`,
      [jobId, JSON.stringify({ reason: 'attempt_failed', attempts: job.attempts })]
    );
  }
  return { requeued, attempts: job.attempts, maxAttempts: job.max_attempts };
}

async function cancelJob(jobId, principalId) {
  if (!enabled || !pool) return false;
  const now = new Date();
  const result = await pool.query(
    `UPDATE jobs
       SET status = 'cancelled',
           updated_at = $3,
           completed_at = $3
     WHERE id = $1
       AND principal_id = $2
       AND status IN ('pending', 'claimed', 'running')
     RETURNING id`,
    [jobId, principalId, now]
  );
  if (result.rowCount === 0) return false;
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'cancelled', $2, '{}')`,
    [jobId, principalId]
  );
  return true;
}

async function reapStaleJobs(leaseSeconds = 300) {
  if (!enabled || !pool) return 0;
  const now = new Date();
  const result = await pool.query(
    `UPDATE jobs
       SET status = 'pending',
           lease_expires_at = NULL,
           claimed_by = NULL,
           updated_at = $1
     WHERE status = 'claimed'
       AND lease_expires_at IS NOT NULL
       AND lease_expires_at < $1
     RETURNING id`,
    [now]
  );
  const count = result.rowCount;
  for (const row of result.rows) {
    await pool.query(
      `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'requeued', 'reaper', $2)`,
      [row.id, JSON.stringify({ reason: 'lease_expired', leaseSeconds })]
    );
  }
  return count;
}

async function getJob(jobId) {
  if (!enabled || !pool) return null;
  const result = await pool.query(
    `SELECT id, principal_id, type, payload, status, attempts, max_attempts, lease_expires_at, claimed_by, created_at, updated_at, completed_at, error
     FROM jobs WHERE id = $1`,
    [jobId]
  );
  return result.rows[0] || null;
}

async function listJobs(principalId, status) {
  if (!enabled || !pool) return [];
  if (status) {
    const result = await pool.query(
      `SELECT id, principal_id, type, payload, status, attempts, max_attempts, lease_expires_at, claimed_by, created_at, updated_at, completed_at, error
       FROM jobs WHERE principal_id = $1 AND status = $2 ORDER BY created_at DESC`,
      [principalId, status]
    );
    return result.rows;
  }
  const result = await pool.query(
    `SELECT id, principal_id, type, payload, status, attempts, max_attempts, lease_expires_at, claimed_by, created_at, updated_at, completed_at, error
     FROM jobs WHERE principal_id = $1 ORDER BY created_at DESC`,
    [principalId]
  );
  return result.rows;
}

export {
  assertUrlSafeDbPassword,
  buildSslOption,
  getPool,
  getStatus,
  initPersistence,
  migrateAuthTables,
  migrateJobTables,
  markSessionEnded,
  persistEvent,
  upsertSessionContext,
  claimNextJob,
  heartbeatJob,
  completeJob,
  failJob,
  cancelJob,
  reapStaleJobs,
  getJob,
  listJobs,
};