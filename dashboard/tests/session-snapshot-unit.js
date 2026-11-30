/**
 * Unit tests for session-snapshot module.
 * Verifies initSessionSnapshot and flushSessionSnapshot behavior with various scenarios.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'snap-unit-'));
const originalSnapshotPath = process.env.SESSION_SNAPSHOT_PATH;
process.env.SESSION_SNAPSHOT_PATH = join(dir, 'nested', 'snap.json');
process.on('exit', () => {
  if (originalSnapshotPath === undefined) delete process.env.SESSION_SNAPSHOT_PATH;
  else process.env.SESSION_SNAPSHOT_PATH = originalSnapshotPath;
  rmSync(dir, { recursive: true, force: true });
});

const { initSessionSnapshot, flushSessionSnapshot } = await import('../modules/session-snapshot.js');

const logs = [];
const log = (level, event, data) => logs.push([level, event, data]);

// 1. Before any initSessionSnapshot call, flushSessionSnapshot(log) returns false.
assert.equal(flushSessionSnapshot(log), false, 'flush before init returns false');

// 2. initSessionSnapshot(new Map(), log) with no file creates the nested directory, leaves the map empty and logs nothing.
const map1 = new Map();
initSessionSnapshot(map1, log);
assert.equal(map1.size, 0, 'map is empty after init with no file');
assert.equal(logs.length, 0, 'no logs when no snapshot file exists');

// 3. Write a snapshot file by hand and verify restoration.
const map2 = new Map();
const snapshotData = {
  sessions: [
    {
      id: 'a',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messages: [
        { timestamp: '2026-01-01T01:00:00.000Z' },
        {}
      ]
    },
    {
      id: 'b',
      endedAt: '2026-01-03T00:00:00.000Z'
    },
    {
      id: 'c'
    }
  ]
};
writeFileSync(process.env.SESSION_SNAPSHOT_PATH, JSON.stringify(snapshotData), 'utf8');

const restoreStartedAt = Date.now();
initSessionSnapshot(map2, log);
const restoreFinishedAt = Date.now();
assert.equal(map2.size, 2, 'map has 2 sessions (a and c, b ended)');
assert.ok(map2.has('a'), 'session a restored');
assert.ok(map2.has('c'), 'session c restored');
assert.ok(!map2.has('b'), 'ended session b not restored');

const a = map2.get('a');
assert.ok(a.createdAt instanceof Date, 'a.createdAt is Date');
assert.strictEqual(a.createdAt.toISOString(), '2026-01-01T00:00:00.000Z', 'a.createdAt has correct ISO value');
assert.ok(a.lastActivity instanceof Date, 'a.lastActivity is Date');
assert.strictEqual(a.lastActivity.getTime(), new Date('2026-01-02T00:00:00.000Z').getTime(), 'a.lastActivity equals a.updatedAt');
assert.ok(a.messages[0].timestamp instanceof Date, 'a.messages[0].timestamp is Date');
assert.strictEqual(a.messages[0].timestamp.toISOString(), '2026-01-01T01:00:00.000Z', 'a.messages[0].timestamp has correct ISO value');
assert.ok(a.messages[1].timestamp instanceof Date, 'a.messages[1].timestamp is Date');
assert.ok(a.messages[1].timestamp.getTime() >= restoreStartedAt && a.messages[1].timestamp.getTime() <= restoreFinishedAt, 'missing message timestamp defaults to restore time');

const c = map2.get('c');
assert.ok(c.createdAt instanceof Date, 'c.createdAt is Date');
assert.ok(c.createdAt.getTime() >= restoreStartedAt && c.createdAt.getTime() <= restoreFinishedAt, 'missing createdAt defaults to restore time');
assert.ok(c.updatedAt instanceof Date, 'c.updatedAt is Date');
assert.ok(c.updatedAt.getTime() >= restoreStartedAt && c.updatedAt.getTime() <= restoreFinishedAt, 'missing updatedAt defaults to restore time');
assert.ok(c.lastActivity instanceof Date, 'c.lastActivity is Date');
assert.strictEqual(c.lastActivity.getTime(), c.updatedAt.getTime(), 'missing lastActivity defaults to updatedAt');

const lastLog = logs[logs.length - 1];
assert.deepEqual(lastLog, ['info', 'session_snapshot_restored', { restored: 2 }], 'last log is session_snapshot_restored with restored=2');

// 4. With that map, add ended session e, flush, verify file filters ended sessions.
map2.set('e', { id: 'e', endedAt: new Date().toISOString() });
const flushResult = flushSessionSnapshot(log);
assert.equal(flushResult, true, 'flushSessionSnapshot returns true');

const writtenRaw = JSON.parse(readFileSync(process.env.SESSION_SNAPSHOT_PATH, 'utf8'));
const writtenIds = writtenRaw.sessions.map(s => s.id).sort();
assert.deepEqual(writtenIds, ['a', 'c'], 'file contains only a and c (ended sessions filtered)');

// Verify .tmp file does not exist
assert.equal(existsSync(process.env.SESSION_SNAPSHOT_PATH + '.tmp'), false, '.tmp file does not exist after flush');

// 5. Overwrite file with invalid JSON, init leaves map empty, does not throw, logs warn.
writeFileSync(process.env.SESSION_SNAPSHOT_PATH, '{not json', 'utf8');
const map3 = new Map();
initSessionSnapshot(map3, log);
assert.equal(map3.size, 0, 'map empty after invalid JSON');
const warnLog = logs[logs.length - 1];
assert.equal(warnLog[0], 'warn', 'last log level is warn');
assert.equal(warnLog[1], 'session_snapshot_load_failed', 'last log event is session_snapshot_load_failed');

rmSync(dir, { recursive: true, force: true });
console.log('ok');
