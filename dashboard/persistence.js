import { readFileSync } from 'node:fs';
import pg from 'pg';

const { Pool } = pg;

function isTruthyEnv(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

const DATABASE_URL = process.env.DATABASE_URL || '';

// Compose embeds POSTGRES_PASSWORD in DATABASE_URL without encoding it, so only
// URL-safe characters are accepted.
function assertUrlSafeDbPassword(env = process.env) {
  const password = env.POSTGRES_PASSWORD;
  if (password && !/^[A-Za-z0-9._~-]+$/.test(password)) {
    throw new Error('POSTGRES_PASSWORD may contain only letters, digits and . _ ~ - (it is embedded in DATABASE_URL)');
  }
}

// TLS options for the Postgres connection. Certificates are verified by default.
// DATABASE_SSL_CA is a PEM string or a path to a PEM file (for a private CA).
// DATABASE_SSL_INSECURE=1 skips verification for local development only and is
// ignored under NODE_ENV=production.
function buildSslOption(env = process.env) {
  if (!isTruthyEnv(env.DATABASE_SSL)) return false;
  const insecure = isTruthyEnv(env.DATABASE_SSL_INSECURE) && env.NODE_ENV !== 'production';
  // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification -- only when DATABASE_SSL_INSECURE is set for local development; ignored under NODE_ENV=production
  if (insecure) return { rejectUnauthorized: false };
  const ssl = { rejectUnauthorized: true };
  const ca = String(env.DATABASE_SSL_CA || '').trim();
  if (ca) ssl.ca = readCa(ca);
  return ssl;
}

// Inline PEM is used as-is; anything else must be a readable PEM file. A bad
// value throws (initPersistence reports it) instead of reaching pg as a CA.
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

// Additive, idempotent migration for principals and API tokens (imps plan D6).
// Token rows hold only the SHA-256 of the token; `id` is the lookup prefix.
const AUTH_SCHEMA_VERSION = 1;
async function migrateAuthTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_version (
      component TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS principals (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('superadmin','operator','dispatcher','runner')),
      tenant TEXT NOT NULL DEFAULT 'default',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      disabled_at TIMESTAMPTZ
    );
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT,
      scopes TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
  `);
  await db.query('CREATE INDEX IF NOT EXISTS api_tokens_principal_idx ON api_tokens (principal_id)');
  await db.query(
    `INSERT INTO schema_version (component, version) VALUES ('auth', $1)
     ON CONFLICT (component) DO UPDATE SET version = GREATEST(schema_version.version, EXCLUDED.version), updated_at = now()`,
    [AUTH_SCHEMA_VERSION],
  );
}

// Additive, idempotent migration for jobs and job_events (durable job queue for imps).
const JOB_SCHEMA_VERSION = 1;
async function migrateJobTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      type TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','running','completed','failed','cancelled','held')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 2,
      lease_expires_at TIMESTAMPTZ,
      claimed_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ,
      error TEXT
    );
  `);
  await db.query('CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs (status)');
  await db.query('CREATE INDEX IF NOT EXISTS jobs_principal_idx ON jobs (principal_id)');
  await db.query('CREATE INDEX IF NOT EXISTS jobs_lease_idx ON jobs (lease_expires_at) WHERE lease_expires_at IS NOT NULL');

  await db.query(`
    CREATE TABLE IF NOT EXISTS job_events (
      id BIGSERIAL PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor TEXT,
      metadata JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await db.query('CREATE INDEX IF NOT EXISTS job_events_job_idx ON job_events (job_id)');

  await db.query(
    `INSERT INTO schema_version (component, version) VALUES ('jobs', $1)
     ON CONFLICT (component) DO UPDATE SET version = GREATEST(schema_version.version, EXCLUDED.version), updated_at = now()`,
    [JOB_SCHEMA_VERSION],
  );
}

/** The live pool when persistence is enabled, else null. */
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

// `attempt` is the fencing token: the `attempts` value returned by the claim. Each
// claim raises it, so a late call from an earlier claim matches no row, even when
// the same worker id holds the newer one.
async function heartbeatJob(jobId, workerId, attempt, leaseSeconds = 300) {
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
       AND attempts = $5
     RETURNING id`,
    [jobId, workerId, leaseExpiresAt, now, attempt]
  );
  if (result.rowCount === 0) return false;
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'heartbeat', $2, '{}')`,
    [jobId, workerId]
  );
  return true;
}

async function completeJob(jobId, workerId, attempt, resultData) {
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
       AND attempts = $5
     RETURNING id`,
    [jobId, workerId, now, JSON.stringify(resultData || {}), attempt]
  );
  if (result.rowCount === 0) return false;
  await pool.query(
    `INSERT INTO job_events (job_id, event_type, actor, metadata) VALUES ($1, 'completed', $2, $3)`,
    [jobId, workerId, JSON.stringify(resultData || {})]
  );
  return true;
}

async function failJob(jobId, workerId, attempt, error) {
  if (!enabled || !pool) return { requeued: false };
  const now = new Date();
  const jobResult = await pool.query(
    `UPDATE jobs
       SET updated_at = $3,
           error = $4,
           status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
           lease_expires_at = NULL,
           claimed_by = NULL
     WHERE id = $1
       AND claimed_by = $2
       AND status IN ('claimed', 'running')
       AND attempts = $5
     RETURNING id, attempts, max_attempts, status`,
    [jobId, workerId, now, error, attempt]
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

// Runners claim on behalf of every owner in their tenant; the fencing token works
// the same way as for claimNextJob.
async function claimRunnerJob(tenant, workerId, leaseSeconds = 300) {
  if (!enabled || !pool) return null;
  const now = new Date();
  const result = await pool.query(
    `WITH claimed AS (
       UPDATE jobs
          SET status = 'claimed', claimed_by = $2, lease_expires_at = $3, updated_at = $4, attempts = attempts + 1
        WHERE id = (
          SELECT j.id FROM jobs j
            JOIN principals p ON p.id = j.principal_id
           WHERE p.tenant = $1 AND p.disabled_at IS NULL AND j.type = 'imp'
             AND j.status = 'pending' AND j.attempts < j.max_attempts
           ORDER BY j.created_at
           FOR UPDATE OF j SKIP LOCKED
           LIMIT 1
        )
        RETURNING id, principal_id, type, payload, status, attempts, max_attempts, lease_expires_at, claimed_by
     ), logged AS (
       INSERT INTO job_events (job_id, event_type, actor, metadata)
       SELECT id, 'claimed', $2, '{}' FROM claimed
     )
     SELECT * FROM claimed`,
    [tenant, workerId, new Date(now.getTime() + leaseSeconds * 1000), now]
  );
  return result.rows[0] || null;
}

// A held job is parked: it cannot be claimed or reaped until its owner releases it.
// A runner holds only its own live claim; an owner holds a pending or claimed job.
async function holdJob(jobId, { workerId, attempt, principalId }, reason = null) {
  if (!enabled || !pool) return false;
  const byRunner = workerId !== undefined;
  const result = await pool.query(
    `WITH held AS (
       UPDATE jobs
          SET status = 'held', error = $2, claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = $1 AND ${byRunner
    ? "claimed_by = $3 AND attempts = $4 AND status = 'claimed'"
    : "principal_id = $3 AND status IN ('pending', 'claimed')"}
        RETURNING id
     )
     INSERT INTO job_events (job_id, event_type, actor, metadata)
     SELECT id, 'held', $3, jsonb_build_object('reason', $2::text) FROM held`,
    byRunner ? [jobId, reason, workerId, attempt] : [jobId, reason, principalId]
  );
  return result.rowCount > 0;
}

// Attempts is the fencing token and never goes down; a release raises the cap
// instead, so a released job always has at least one claim left.
async function releaseJob(jobId, principalId) {
  if (!enabled || !pool) return false;
  const result = await pool.query(
    `WITH released AS (
       UPDATE jobs
          SET status = 'pending', error = NULL, max_attempts = GREATEST(max_attempts, attempts + 1), updated_at = now()
        WHERE id = $1 AND principal_id = $2 AND status = 'held'
        RETURNING id
     )
     INSERT INTO job_events (job_id, event_type, actor, metadata)
     SELECT id, 'released', $2, '{}' FROM released`,
    [jobId, principalId]
  );
  return result.rowCount > 0;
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
       AND status IN ('pending', 'claimed', 'running', 'held')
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
  // One statement, so a job never changes state without its history event.
  const result = await pool.query(
    `WITH reaped AS (
       UPDATE jobs
          SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
              error = CASE WHEN attempts >= max_attempts THEN 'lease expired on the last attempt' ELSE error END,
              lease_expires_at = NULL,
              claimed_by = NULL,
              updated_at = $1
        WHERE status = 'claimed'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < $1
        RETURNING id, status
     )
     INSERT INTO job_events (job_id, event_type, actor, metadata)
     SELECT id, CASE WHEN status = 'failed' THEN 'failed' ELSE 'requeued' END, 'reaper', $2::jsonb
       FROM reaped`,
    [new Date(), JSON.stringify({ reason: 'lease_expired', leaseSeconds })]
  );
  return result.rowCount;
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
  claimRunnerJob,
  holdJob,
  releaseJob,
  claimNextJob,
  heartbeatJob,
  completeJob,
  failJob,
  cancelJob,
  reapStaleJobs,
  getJob,
  listJobs,
};
