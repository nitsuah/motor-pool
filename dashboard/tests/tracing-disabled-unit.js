/**
 * Unit tests for tracing.js when OTEL_ENABLED is not set (disabled mode).
 */
import assert from 'node:assert/strict';

// Must delete before import so the module reads the env at import time
delete process.env.OTEL_ENABLED;

const { initTracing, withSpan, recordEvent, getStatus, shutdown } = await import('../tracing.js');

const logs = [];
function captureLog(e) { logs.push(e); }

try {
  // ── Case 1: getStatus before initTracing ───────────────────────────────────────
  const before = getStatus();
  assert.deepStrictEqual(before, {
    initialized: false,
    enabled: false,
    endpoint: null
  }, 'getStatus before initTracing');

  // ── Case 2: initTracing with logger ─────────────────────────────────────────────
  logs.length = 0;
  await initTracing(captureLog);
  assert.strictEqual(logs.length, 1, 'logger called exactly once');
  assert.strictEqual(logs[0].eventType, 'tracing_disabled', 'eventType is tracing_disabled');
  assert.strictEqual(logs[0].level, 'info', 'level is info');

  const afterInit = getStatus();
  assert.deepStrictEqual(afterInit, {
    initialized: true,
    enabled: false,
    endpoint: null
  }, 'getStatus after initTracing with logger');

  // initTracing without logger does not throw
  await initTracing();

  // ── Case 3: withSpan while disabled ─────────────────────────────────────────────
  // Three-argument form
  const result1 = await withSpan('x', { a: 1 }, async () => 42);
  assert.strictEqual(result1, 42, 'withSpan three-arg returns callback result');

  // Two-argument form (spanName, callback)
  const result2 = await withSpan('x', () => 'two');
  assert.strictEqual(result2, 'two', 'withSpan two-arg returns callback result');

  // Callback that throws
  await assert.rejects(
    withSpan('x', {}, async () => { throw new Error('nope'); }),
    /nope/,
    'withSpan propagates callback rejection'
  );

  // ── Case 4: recordEvent and shutdown ────────────────────────────────────────────
  const recordResult = recordEvent('e', { a: 1 });
  assert.strictEqual(recordResult, undefined, 'recordEvent returns undefined');

  await assert.doesNotReject(shutdown(), 'shutdown resolves without throwing');

  console.log('ok');
} catch (err) {
  console.error(err);
  process.exit(1);
}
