/**
 * Tests for the descriptor checks in modules/workspace-fs.js, exercised through
 * routes/workspace.js.
 *
 * A directory inside the workspace is replaced by a symlink to a directory
 * outside it at a chosen point between the path check and the file operation
 * (the testHooks.before seam). Every operation must refuse, or stay inside the
 * workspace, and nothing may be read from or written to the outside directory.
 * Both the /proc based mode (Linux) and the fallback mode are covered.
 */
import assert from 'node:assert/strict';
import { readlinkSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { createWorkspaceRouter } from '../routes/workspace.js';
import { testHooks, pinnedFsRequired, warnIfPinningOptOut, resetOptOutWarning } from '../modules/workspace-fs.js';
import { ROOT, OUTSIDE, get, post, del, q, seed, armSwap, outsideUntouched, treeOf, cleanup } from './helpers/workspace-fd-fixture.js';

try {
  // ── recursive delete walks through descriptors (Linux) ──────────────────
  if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
    testHooks.disableProc = false;
    testHooks.strict = false;
    const mkTree = () => {
      seed();
      mkdirSync(join(ROOT, 'a', 'tree', 'sub'), { recursive: true });
      writeFileSync(join(ROOT, 'a', 'tree', 'sub', 'file.txt'), 'inside\n');
      writeFileSync(join(ROOT, 'a', 'tree', 'top.txt'), 'inside\n');
      writeFileSync(join(OUTSIDE, 'b', 'keep.txt'), 'keep\n');
    };
    const outsideKept = () => assert.equal(readFileSync(join(OUTSIDE, 'b', 'keep.txt'), 'utf8'), 'keep\n', 'outside contents survive');
    mkTree();
    testHooks.before = null;
    let dr = await del('a/tree');
    assert.equal(dr.status, 200, 'a normal tree is deleted');
    assert.ok(!existsSync(join(ROOT, 'a', 'tree')));

    // A child directory swapped for a symlink after it was seen as a directory.
    mkTree();
    let swapped = false;
    testHooks.before = async (st, _abs, o) => {
      if (swapped || st !== 'walk-entry' || o !== 'delete') return;
      swapped = true;
      renameSync(join(ROOT, 'a', 'tree', 'sub'), join(ROOT, 'a', 'tree', 'sub.orig'));
      symlinkSync(join(OUTSIDE, 'b'), join(ROOT, 'a', 'tree', 'sub'), 'dir');
    };
    dr = await del('a/tree');
    assert.ok(swapped, 'the swap ran mid-walk');
    assert.equal(dr.status, 400, 'a swapped child directory is refused');
    outsideKept();

    // A child directory already swapped when the walk lists it: only the link is removed.
    mkTree();
    swapped = false;
    testHooks.before = async (st, _abs, o) => {
      if (swapped || st !== 'walk' || o !== 'delete') return;
      swapped = true;
      renameSync(join(ROOT, 'a', 'tree', 'sub'), join(ROOT, 'a', 'tree', 'sub.orig'));
      symlinkSync(join(OUTSIDE, 'b'), join(ROOT, 'a', 'tree', 'sub'), 'dir');
    };
    dr = await del('a/tree');
    assert.ok(swapped, 'the swap ran before the listing');
    outsideKept();
    testHooks.before = null;

    // A tree deeper than the cap is refused before the deeper levels are opened.
    seed();
    const deep = join(ROOT, 'a', 'deep', ...Array.from({ length: 70 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(ROOT, 'a', 'deep', 'aaa-top.txt'), 'keep');
    dr = await del('a/deep');
    assert.equal(dr.status, 400, 'a tree deeper than the cap is refused');
    assert.ok(existsSync(join(ROOT, 'a', 'deep', 'aaa-top.txt')), 'a shallow file was not unlinked before the refusal');
    assert.ok(existsSync(deep), 'the deep levels were not touched');
    rmSync(join(ROOT, 'a', 'deep'), { recursive: true, force: true });
    console.log('  ✅ recursive delete never follows a directory swapped for a symlink mid-walk');
  }

  // ── without pinning, a recursive delete runs only under the explicit opt-out ──
  testHooks.strict = null;
  testHooks.disableProc = true;
  testHooks.before = null;
  seed();
  mkdirSync(join(ROOT, 'a', 'full'));
  writeFileSync(join(ROOT, 'a', 'full', 'x.txt'), 'x');
  testHooks.env = {};
  let dd = await del('a/full');
  assert.equal(dd.status, 400, 'delete refused by default without pinning');
  assert.ok(existsSync(join(ROOT, 'a', 'full', 'x.txt')), 'nothing was deleted');
  testHooks.env = { NODE_ENV: 'production', WORKSPACE_REQUIRE_PINNED_FS: 'off' };
  dd = await del('a/full');
  assert.equal(dd.status, 400, 'the opt-out is ignored in production');
  assert.ok(existsSync(join(ROOT, 'a', 'full', 'x.txt')), 'nothing was deleted in production');
  testHooks.env = { WORKSPACE_REQUIRE_PINNED_FS: 'off' };
  dd = await del('a/full');
  assert.equal(dd.status, 200, 'the explicit opt-out allows the recursive delete');
  testHooks.env = null;
  console.log('  ✅ unpinned recursive delete runs only under the explicit opt-out');

  // ── strict mode: refuse everything that cannot be pinned ─────────────────
  testHooks.disableProc = true;
  testHooks.strict = true;
  for (const stage of ['before-parent', 'before-op']) {
    const cases = [
      ['delete', () => del('a/gone.txt')],
      ['mkdir', () => post('/workspace/mkdir', { path: 'a/b/made' })],
      ['write', () => post('/workspace/write', { path: 'a/b/new.txt', content: 'planted' })],
      ['read', () => get(`/workspace/read?path=${q('a/f.txt')}`)],
      ['rename', () => post('/workspace/rename', { from: 'a/mv.txt', to: 'a/moved.txt' })],
      ['rename-dest-parent', () => post('/workspace/rename', { from: 'c/y.txt', to: 'a/z.txt' })],
      ['list', () => get(`/workspace/ls?path=${q('a')}`)],
    ];
    for (const [name, call] of cases) {
      seed();
      const snapshot = treeOf(OUTSIDE);
      armSwap(stage);
      const r = await call();
      assert.equal(r.status, 400, `strict ${stage}: ${name} refused`);
      assert.ok(!(await r.text()).includes('gone.txt'), `strict ${stage}: ${name} returned no outside names`);
      outsideUntouched();
      // Full state: deleted files still exist, no new files or directories, same sizes.
      assert.deepEqual(treeOf(OUTSIDE), snapshot, `strict ${stage}: ${name} left the outside tree unchanged`);
    }
  }
  // A swap that is replaced by a different directory (or restored) during a listing: strict never reads it.
  seed();
  writeFileSync(join(OUTSIDE, 'outside-only.txt'), '1234567890');
  let phase = 0;
  testHooks.before = async (st, _abs, o) => {
    if (o !== 'list') return;
    if (st === 'before-op' && phase === 0) {
      phase = 1;
      renameSync(join(ROOT, 'a'), join(ROOT, 'a.orig'));
      symlinkSync(OUTSIDE, join(ROOT, 'a'), 'dir');
    } else if (st === 'after-meta' && phase === 1) {
      phase = 2;
      rmSync(join(ROOT, 'a'), { force: true });
      renameSync(join(ROOT, 'a.orig'), join(ROOT, 'a'));
    }
  };
  const sr = await get(`/workspace/ls?path=${q('a')}`);
  assert.equal(sr.status, 400, 'strict listing without pinning is refused');
  assert.ok(!(await sr.text()).includes('outside-only'), 'no outside names returned');
  assert.equal(phase, 0, 'the listing was refused before any read');
  testHooks.before = null;
  testHooks.strict = null;
  console.log('  ✅ strict mode without /proc refuses delete/mkdir/write/read/rename/list even with a swap in the window');

  // ── zero inode: only symlink-free paths are accepted ─────────────────────
  testHooks.strict = false;
  testHooks.disableProc = true;
  testHooks.zeroIno = true;
  testHooks.before = null;
  seed();
  symlinkSync(join(ROOT, 'a'), join(ROOT, 'alias'), 'dir');
  let r = await get(`/workspace/read?path=${q('a/f.txt')}`);
  assert.equal(r.status, 200, 'symlink-free path is accepted when the inode is unusable');
  r = await get(`/workspace/read?path=${q('alias/f.txt')}`);
  assert.ok(r.status >= 400, 'a path with a symlink component is refused when the inode is unusable');
  console.log('  ✅ unusable inode: symlink-free path accepted, symlinked path refused');

  // ── /proc present but the file descriptor lookup fails: refuse, no fallback ─
  if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
    testHooks.disableProc = false;
    testHooks.strict = false;
    testHooks.before = null;
    seed();
    testHooks.procReadlink = (fd, kind) => {
      if (kind === 'file') throw new Error('lookup failed');
      return readlinkSync(`/proc/self/fd/${fd}`);
    };
    let lr = await get(`/workspace/read?path=${q('a/f.txt')}`);
    assert.equal(lr.status, 400, 'read refused when the descriptor lookup fails');
    assert.ok(!(await lr.text()).includes('inside'), 'no content returned');
    lr = await post('/workspace/write', { path: 'a/f.txt', content: 'planted' });
    assert.equal(lr.status, 400, 'write refused when the descriptor lookup fails');
    assert.equal(readFileSync(join(ROOT, 'a', 'f.txt'), 'utf8'), 'inside\n', 'file was not truncated or written');
    testHooks.procReadlink = null;
    lr = await get(`/workspace/read?path=${q('a/f.txt')}`);
    assert.equal(lr.status, 200, 'works again once the lookup works');
    console.log('  ✅ a failed descriptor lookup with /proc present is a refusal, not a fallback');
  }

  // ── /proc disappears after the strict check, before a listing reads anything ──
  if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
    testHooks.env = {};
    testHooks.strict = null;
    testHooks.disableProc = false;
    seed();
    writeFileSync(join(OUTSIDE, 'outside-only.txt'), 'x');
    let gone = false;
    testHooks.before = async (st, _abs, o) => {
      if (gone || st !== 'before-parent' || o !== 'list') return;
      gone = true;
      testHooks.disableProc = true;
    };
    const lr2 = await get(`/workspace/ls?path=${q('a')}`);
    assert.ok(gone, 'pinning was lost before the listing');
    assert.equal(lr2.status, 400, 'listing refused when pinning is lost after the strict check');
    testHooks.before = null;
    testHooks.disableProc = false;

    // The first availability answer is true, the next false: the listing still refuses and returns nothing.
    seed();
    writeFileSync(join(OUTSIDE, 'outside-only.txt'), 'x');
    testHooks.procSequence = [true, false];
    const lr3 = await get(`/workspace/ls?path=${q('a')}`);
    testHooks.procSequence = null;
    assert.equal(lr3.status, 400, 'listing refused when availability flips between checks');
    const lbody3 = await lr3.text();
    assert.ok(!lbody3.includes('outside-only') && !lbody3.includes('entries'), 'no entries or outside names returned');
    console.log('  ✅ losing /proc after the strict check refuses a listing');
  }

  // ── strict is the default everywhere; the opt-out is local development only ──
  for (const platform of ['linux', 'win32', 'darwin']) {
    assert.equal(pinnedFsRequired({}, platform), true, `${platform} is strict by default`);
  }
  for (const v of ['0', 'false', 'no', 'off', ' OFF ', 'False']) {
    assert.equal(pinnedFsRequired({ WORKSPACE_REQUIRE_PINNED_FS: v }), false, `"${v}" opts out`);
  }
  for (const v of ['1', 'true', 'yes', 'on', ' TRUE ', '  ', 'bogus']) {
    assert.equal(pinnedFsRequired({ WORKSPACE_REQUIRE_PINNED_FS: v }), true, `"${v}" stays strict`);
  }
  assert.equal(pinnedFsRequired({ NODE_ENV: ' Production ', WORKSPACE_REQUIRE_PINNED_FS: 'off' }), true, 'the opt-out is ignored in production');
  assert.equal(pinnedFsRequired({ NODE_ENV: 'development', WORKSPACE_REQUIRE_PINNED_FS: 'off' }), false, 'the opt-out works in development');
  assert.equal(pinnedFsRequired({ HOST: '0.0.0.0', WORKSPACE_REQUIRE_PINNED_FS: '0' }), true, 'the opt-out is ignored for a non-loopback HOST');
  for (const h of ['127.0.0.1', '::1', '[::1]', 'localhost', ' LOCALHOST ', '']) {
    assert.equal(pinnedFsRequired({ HOST: h, WORKSPACE_REQUIRE_PINNED_FS: 'off' }), false, `loopback HOST "${h}" allows the opt-out`);
  }

  // Behaviour without /proc.
  testHooks.strict = null;
  testHooks.disableProc = true;
  testHooks.before = null;
  seed();
  const readOk = async () => (await get(`/workspace/read?path=${q('a/f.txt')}`)).status;
  for (const platform of ['linux', 'win32', 'darwin']) {
    testHooks.platform = platform;
    testHooks.env = {};
    assert.equal(await readOk(), 400, `${platform} without /proc refuses by default`);
    testHooks.env = { WORKSPACE_REQUIRE_PINNED_FS: ' Off ' };
    assert.equal(await readOk(), 200, `${platform}: the explicit opt-out uses the fallback`);
    testHooks.env = { NODE_ENV: 'Production ', WORKSPACE_REQUIRE_PINNED_FS: '0' };
    assert.equal(await readOk(), 400, `${platform}: the opt-out is ignored in production`);
    testHooks.env = { HOST: '0.0.0.0', WORKSPACE_REQUIRE_PINNED_FS: '0' };
    assert.equal(await readOk(), 400, `${platform}: the opt-out is ignored for a non-loopback HOST`);
    testHooks.env = { HOST: '127.0.0.1', WORKSPACE_REQUIRE_PINNED_FS: 'false' };
    assert.equal(await readOk(), 200, `${platform}: a loopback HOST allows the opt-out`);
  }
  testHooks.platform = null;
  console.log('  ✅ strict by default on every platform; opt-out ignored in production and for a non-loopback HOST');

  // ── one startup warning when the opt-out is active ───────────────────────
  const logged = [];
  resetOptOutWarning();
  testHooks.env = {};
  assert.equal(warnIfPinningOptOut((...a) => logged.push(a)), false, 'no warning in the default');
  testHooks.env = { NODE_ENV: 'production', WORKSPACE_REQUIRE_PINNED_FS: 'off' };
  assert.equal(warnIfPinningOptOut((...a) => logged.push(a)), false, 'no warning when the opt-out is ignored');
  testHooks.env = { WORKSPACE_REQUIRE_PINNED_FS: 'off' };
  assert.equal(warnIfPinningOptOut((...a) => logged.push(a)), true, 'warns when the opt-out is active');
  assert.equal(warnIfPinningOptOut((...a) => logged.push(a)), false, 'warns only once');
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], 'warn');
  resetOptOutWarning();
  console.log('  ✅ the opt-out logs a single warning');

  // ── /proc disappearing mid-run: strict refuses instead of falling back ───
  if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
    testHooks.env = {};
    testHooks.strict = null;
    testHooks.disableProc = false;
    seed();
    let lost = false;
    testHooks.before = async (st, _abs, o) => {
      if (lost || st !== 'after-open' || o !== 'open') return;
      lost = true;
      testHooks.disableProc = true;
    };
    let tr = await post('/workspace/write', { path: 'a/f.txt', content: 'planted' });
    assert.ok(lost, 'pinning was lost mid-request');
    assert.equal(tr.status, 400, 'write refused when pinning is lost after the open');
    assert.equal(readFileSync(join(ROOT, 'a', 'f.txt'), 'utf8'), 'inside\n', 'file untouched');

    testHooks.disableProc = false;
    seed();
    mkdirSync(join(ROOT, 'a', 'tree', 'sub'), { recursive: true });
    writeFileSync(join(ROOT, 'a', 'tree', 'sub', 'file.txt'), 'inside\n');
    lost = false;
    testHooks.before = async (st, _abs, o) => {
      if (lost || st !== 'before-op' || o !== 'delete') return;
      lost = true;
      testHooks.disableProc = true;
    };
    tr = await del('a/tree');
    assert.ok(lost, 'pinning was lost mid-delete');
    assert.equal(tr.status, 400, 'delete refused when pinning is lost');
    assert.ok(existsSync(join(ROOT, 'a', 'tree', 'sub', 'file.txt')), 'nothing was deleted');
    testHooks.before = null;
    testHooks.disableProc = false;
    console.log('  ✅ losing /proc mid-run refuses (strict) instead of falling back');
  }

  // ── a symlinked workspace root works for files directly under it ─────────
  testHooks.strict = null;
  testHooks.disableProc = false;
  testHooks.env = {};
  testHooks.before = null;
  if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
    const linkRoot = join(tmpdir(), `ab-ws-linkroot-${process.pid}`);
    rmSync(linkRoot, { force: true });
    symlinkSync(ROOT, linkRoot, 'dir');
    writeFileSync(join(ROOT, 'top.txt'), 'top\n');
    const app2 = express();
    app2.use('/api', createWorkspaceRouter(linkRoot));
    const srv2 = app2.listen(0, '127.0.0.1');
    await new Promise((resolve) => srv2.once('listening', resolve));
    const b2 = `http://127.0.0.1:${srv2.address().port}/api`;
    try {
      const rr = await fetch(`${b2}/workspace/read?path=top.txt`);
      assert.equal(rr.status, 200, 'a file directly under a symlinked root can be read');
      assert.equal((await rr.json()).content, 'top\n');
      const ww = await fetch(`${b2}/workspace/write`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'top2.txt', content: 'x' }) });
      assert.equal(ww.status, 200, 'a file directly under a symlinked root can be written');
    } finally {
      srv2.close();
      rmSync(linkRoot, { force: true });
    }
    console.log('  ✅ a symlinked workspace root works');
  }
} finally {
  testHooks.platform = null;
  testHooks.env = null;
  testHooks.procReadlink = null;
  testHooks.procSequence = null;
  testHooks.before = null;
  testHooks.disableProc = false;
  testHooks.zeroIno = false;
  testHooks.strict = null;
  cleanup();
}
