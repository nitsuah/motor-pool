/**
 * Output-directory cleanup only applies to ids this server generates.
 * A restored or hand-named session such as "cache" must never map to tmp/cache.
 */
import assert from 'node:assert/strict';
import { isGeneratedSessionId } from '../modules/session-ids.js';

console.log('Session cleanup id shape tests');

// Shapes produced by routes/sessions.js, routes/session-lifecycle.js and modules/server/task-dispatch.js.
assert.equal(isGeneratedSessionId('sess_1766700000000_0123456789'), true, 'session id shape');
assert.equal(isGeneratedSessionId('sess_task_1766700000000_abcdef'), true, 'task-dispatch id shape');

for (const id of [
  'cache',
  'sess_cache',
  'sess_1766700000000_0123456789ab', // twelve hex digits: one pair too many
  'sess_1766700000000_012345678',     // nine hex digits: one short
  'sess_task_1766700000000_0123456789', // task ids carry 6 hex digits
  'sess_1766700000000_ABCDEF0123',    // uppercase hex is never generated
  'sess_../1766700000000_0123456789',
  '../sess_1766700000000_0123456789',
  '',
]) {
  assert.equal(isGeneratedSessionId(id), false, `rejected: ${JSON.stringify(id)}`);
}
assert.equal(isGeneratedSessionId(undefined), false, 'non-string rejected');

console.log('✓ All session cleanup id shape tests passed');
