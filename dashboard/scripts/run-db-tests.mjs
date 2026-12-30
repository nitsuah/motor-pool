#!/usr/bin/env node
// Runs the database-backed suites one after another against DATABASE_URL.
// They drop and recreate tables, so only a disposable database is accepted
// (compose: `--profile test run --rm db-test`).
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUITES = ['job-queue.test.js', 'job-queue-module.test.js', 'job-queue-fencing.test.js', 'imp-runner-api.test.js'];

if (!process.env.DATABASE_URL || process.env.DATABASE_IS_DISPOSABLE !== '1') {
  console.error('test:db needs DATABASE_URL and DATABASE_IS_DISPOSABLE=1: these suites drop tables.');
  process.exit(1);
}

const testsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests');
let failed = 0;

for (const suite of SUITES) {
  const result = spawnSync(process.execPath, [join(testsDir, suite)], { encoding: 'utf8', timeout: 120_000 });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  // A skipped suite exits 0, so its message has to count as a failure.
  if (result.status !== 0 || /\bskipped\b/.test(result.stdout)) {
    failed++;
    console.error(`✗ FAILED: ${suite}`);
  }
}

console.log(`\n${SUITES.length - failed} passed, ${failed} failed out of ${SUITES.length} database suites`);
if (failed > 0) process.exit(1);
