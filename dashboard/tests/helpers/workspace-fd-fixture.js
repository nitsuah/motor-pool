/**
 * Shared setup for the workspace descriptor tests (workspace-fd-verify*.js): temp workspace
 * and outside directories, the in-process workspace API, request helpers, the swap seam
 * and the checks that nothing leaked outside.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, symlinkSync, renameSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createWorkspaceRouter } from '../../routes/workspace.js';
import { testHooks } from '../../modules/workspace-fs.js';

export const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'ab-ws-fd-root-')));
export const OUTSIDE = realpathSync(mkdtempSync(join(tmpdir(), 'ab-ws-fd-outside-')));

const app = express();
app.use('/api', createWorkspaceRouter(ROOT));
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const BASE = `http://127.0.0.1:${server.address().port}/api`;
export const get = (p) => fetch(`${BASE}${p}`);
export const post = (p, body) => fetch(`${BASE}${p}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
});
export const del = (p) => fetch(`${BASE}/workspace/file?path=${encodeURIComponent(p)}`, { method: 'DELETE' });
export const q = (p) => encodeURIComponent(p);

export function seed() {
  rmSync(join(ROOT, 'a'), { recursive: true, force: true });
  rmSync(join(ROOT, 'a.orig'), { recursive: true, force: true });
  rmSync(join(ROOT, 'c'), { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });
  mkdirSync(join(ROOT, 'a', 'b'), { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });
  writeFileSync(join(ROOT, 'a', 'f.txt'), 'inside\n');
  writeFileSync(join(ROOT, 'a', 'gone.txt'), 'inside\n');
  writeFileSync(join(ROOT, 'a', 'mv.txt'), 'inside\n');
  writeFileSync(join(OUTSIDE, 'f.txt'), 'secret\n');
  writeFileSync(join(OUTSIDE, 'gone.txt'), 'secret\n');
  writeFileSync(join(OUTSIDE, 'mv.txt'), 'secret\n');
  mkdirSync(join(OUTSIDE, 'b'));
  mkdirSync(join(ROOT, 'c'), { recursive: true });
  writeFileSync(join(ROOT, 'c', 'y.txt'), 'inside\n');
}

// Replaces ROOT/a with a symlink to OUTSIDE once, at the given stage.
export function armSwap(stage, op) {
  let done = false;
  testHooks.before = async (s, _abs, o) => {
    if (done || s !== stage || (op && o !== op)) return;
    done = true;
    renameSync(join(ROOT, 'a'), join(ROOT, 'a.orig'));
    symlinkSync(OUTSIDE, join(ROOT, 'a'), 'dir');
  };
}

// A failed check may leave an empty file behind in the fallback mode; it must never hold bytes.
export function noBytesOutside(dir = OUTSIDE) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) noBytesOutside(full);
    else if (!['f.txt', 'gone.txt', 'mv.txt'].includes(e.name)) assert.equal(statSync(full).size, 0, `no bytes in ${full}`);
  }
}

// Every path under dir with its type and size, to compare the whole outside state.
export function treeOf(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    const rel = full.slice(base.length);
    if (e.isDirectory()) out.push(`${rel}/`, ...treeOf(full, base));
    else out.push(`${rel}:${statSync(full).size}`);
  }
  return out.sort();
}

export function outsideUntouched() {
  assert.equal(readFileSync(join(OUTSIDE, 'f.txt'), 'utf8'), 'secret\n', 'outside file was not modified');
  assert.ok(existsSync(join(OUTSIDE, 'gone.txt')), 'outside file was not removed');
  assert.ok(existsSync(join(OUTSIDE, 'mv.txt')), 'outside file was not moved');
  assert.deepEqual(readdirSync(OUTSIDE).sort(), ['b', 'f.txt', 'gone.txt', 'mv.txt'], 'nothing new appeared outside');
  assert.deepEqual(readdirSync(join(OUTSIDE, 'b')), [], 'no directory content created outside');
  for (const f of ['f.txt', 'gone.txt', 'mv.txt']) assert.equal(statSync(join(OUTSIDE, f)).size, 7);
}

export const modes = [
  { name: 'proc', disableProc: false },
  { name: 'fallback', disableProc: true },
];

/** Stops the test server and removes the temp directories. */
export function cleanup() {
  server.close();
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });
}
