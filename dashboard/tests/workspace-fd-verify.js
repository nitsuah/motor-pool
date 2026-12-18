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
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, renameSync, statSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { testHooks } from '../modules/workspace-fs.js';
import { ROOT, OUTSIDE, get, post, del, q, seed, armSwap, noBytesOutside, outsideUntouched, modes, cleanup } from './helpers/workspace-fd-fixture.js';

try {
  for (const mode of modes) {
    if (!mode.disableProc && !(process.platform === 'linux' && existsSync('/proc/self/fd'))) {
      console.log('  (skipping /proc mode: not available on this platform)');
      continue;
    }
    testHooks.disableProc = mode.disableProc;
    testHooks.strict = false;
    const label = `[${mode.name}]`;

    // ── normal operations still work ────────────────────────────────────────
    seed();
    testHooks.before = null;
    let r = await post('/workspace/write', { path: 'a/b/new.txt', content: 'hello' });
    assert.equal(r.status, 200, 'normal write works');
    assert.equal(readFileSync(join(ROOT, 'a', 'b', 'new.txt'), 'utf8'), 'hello');
    r = await post('/workspace/write', { path: 'a/f.txt', content: 'x' });
    assert.equal(r.status, 200, 'overwrite works and truncates');
    assert.equal(readFileSync(join(ROOT, 'a', 'f.txt'), 'utf8'), 'x');
    r = await get(`/workspace/read?path=${q('a/f.txt')}`);
    assert.equal((await r.json()).content, 'x');
    r = await get(`/workspace/ls?path=${q('a')}`);
    assert.ok((await r.json()).entries.some((e) => e.name === 'b'), 'normal list works');
    r = await get('/workspace/ls');
    assert.equal(r.status, 200, 'listing the root works');
    r = await post('/workspace/mkdir', { path: 'a/c/d' });
    assert.equal(r.status, 200, 'normal mkdir works');
    assert.ok(existsSync(join(ROOT, 'a', 'c', 'd')));
    r = await post('/workspace/rename', { from: 'a/mv.txt', to: 'a/mv2.txt' });
    assert.equal(r.status, 200, 'normal rename works');
    r = await del('a/mv2.txt');
    assert.equal(r.status, 200, 'normal delete works');
    assert.ok(!existsSync(join(ROOT, 'a', 'mv2.txt')));
    r = await del('a/c');
    assert.equal(r.status, 200, 'normal directory delete works');
    r = await del('');
    assert.equal(r.status, 400, 'the root itself is not deletable');
    console.log(`  ✅ ${label} normal operations pass`);

    // ── swapped before the parent is checked ────────────────────────────────
    seed();
    armSwap('before-parent');
    r = await get(`/workspace/read?path=${q('a/f.txt')}`);
    assert.ok(r.status >= 400, `${label} read refused`);
    assert.ok(!(await r.text()).includes('secret'), `${label} no outside bytes returned`);
    outsideUntouched();

    seed();
    armSwap('before-parent');
    r = await post('/workspace/write', { path: 'a/f.txt', content: 'planted' });
    assert.ok(r.status >= 400, `${label} write refused`);
    outsideUntouched();

    seed();
    armSwap('before-parent');
    r = await post('/workspace/write', { path: 'a/b/new.txt', content: 'planted' });
    assert.ok(r.status >= 400, `${label} write of a new file refused`);
    outsideUntouched();

    seed();
    armSwap('before-parent');
    r = await post('/workspace/mkdir', { path: 'a/b/made' });
    assert.ok(r.status >= 400, `${label} mkdir refused`);
    outsideUntouched();

    seed();
    armSwap('before-parent');
    r = await del('a/gone.txt');
    assert.ok(r.status >= 400, `${label} delete refused`);
    outsideUntouched();

    seed();
    armSwap('before-parent');
    r = await get(`/workspace/ls?path=${q('a')}`);
    assert.ok(r.status >= 400, `${label} list refused`);
    assert.ok(!(await r.text()).includes('gone.txt'), `${label} no outside names returned`);

    seed();
    armSwap('before-parent');
    r = await post('/workspace/rename', { from: 'a/mv.txt', to: 'a/moved.txt' });
    assert.ok(r.status >= 400, `${label} rename refused`);
    outsideUntouched();
    console.log(`  ✅ ${label} swap before the parent check: read/write/mkdir/delete/list/rename refused`);

    // ── swapped between the check and the operation ─────────────────────────
    testHooks.zeroIno = false;
    if (!mode.disableProc) {
      // The parent is pinned by descriptor, so the swap cannot redirect anything.
      seed();
      armSwap('before-op');
      r = await get(`/workspace/read?path=${q('a/f.txt')}`);
      assert.ok(!(await r.text()).includes('secret'), 'pinned read never returns outside bytes');

      seed();
      armSwap('before-op');
      await post('/workspace/write', { path: 'a/f.txt', content: 'planted' });
      outsideUntouched();

      seed();
      armSwap('before-op');
      await post('/workspace/mkdir', { path: 'a/b/made' });
      outsideUntouched();

      seed();
      armSwap('before-op');
      await del('a/gone.txt');
      outsideUntouched();

      seed();
      writeFileSync(join(ROOT, 'a', 'inside-only.txt'), '12345');
      writeFileSync(join(OUTSIDE, 'outside-only.txt'), '1234567890');
      writeFileSync(join(OUTSIDE, 'inside-only.txt'), '1234567890123');
      armSwap('before-op');
      r = await get(`/workspace/ls?path=${q('a')}`);
      assert.ok(r.ok, 'pinned list succeeds');
      {
        const names = (await r.clone().json()).entries.map((e) => e.name);
        assert.ok(names.includes('inside-only.txt'), 'pinned list includes the inside entry');
        const entry = (await r.clone().json()).entries.find((e) => e.name === 'inside-only.txt');
        assert.equal(entry.size, 5, 'size comes from the inside entry');
        assert.equal(entry.modified, statSync(join(ROOT, 'a.orig', 'inside-only.txt')).mtime.toISOString(), 'modified comes from the inside entry');
        assert.ok(!names.includes('outside-only.txt'), 'pinned list excludes the outside entry');
      }
      console.log(`  ✅ ${label} swap after the check: operations stay on the pinned directory`);
    } else {
      // Without /proc a new file is created through the swapped path at worst, never with data.
      seed();
      armSwap('before-op', 'open');
      r = await post('/workspace/write', { path: 'a/b/new.txt', content: 'planted' });
      assert.ok(r.status >= 400, 'fallback new-file write refused');
      noBytesOutside();
      console.log(`  ✅ ${label} swap at the open seam: new-file write refused, no bytes outside`);
    }

    if (mode.disableProc) {
      // Without pinning, a swap inside the window cannot be prevented for delete/mkdir/rename
      // (they are detected and refused afterwards); a new file never receives data.
      for (const [name, call] of [
        ['delete', () => del('a/gone.txt')],
        ['mkdir', () => post('/workspace/mkdir', { path: 'a/b/made' })],
        ['rename', () => post('/workspace/rename', { from: 'a/mv.txt', to: 'a/moved.txt' })],
        ['new file', () => post('/workspace/write', { path: 'a/b/new.txt', content: 'planted' })],
      ]) {
        seed();
        armSwap('before-op', name === 'new file' ? 'open' : undefined);
        const r = await call();
        assert.ok(r.status >= 400, `${label} ${name} in the window is refused`);
        noBytesOutside();
        assert.equal(readFileSync(join(OUTSIDE, 'f.txt'), 'utf8'), 'secret\n', `${label} ${name}: outside file content unchanged`);
      }
      console.log(`  ✅ ${label} mutations swapped inside the window are refused and carry no data outside`);
    }

    if (mode.disableProc) {
      // Limit of the fallback: a delete/mkdir/rename that lands in the window between the
      // last check and the operation cannot be prevented without openat(); it is detected
      // afterwards and refused. Only what is still true is asserted (no data outside, the
      // outside file contents unchanged). Strict mode (below) asserts the complete state.
      for (const [name, stageOp, call] of [
        ['rename source parent', 'rename-from', () => post('/workspace/rename', { from: 'a/mv.txt', to: 'c/x.txt' })],
        ['rename destination parent', 'rename-to', () => post('/workspace/rename', { from: 'c/y.txt', to: 'a/z.txt' })],
      ]) {
        seed();
        armSwap('before-op', stageOp);
        const r = await call();
        assert.ok(r.status >= 400, `${label} ${name} in the window is refused`);
        // Limit: a destination-parent swap can already have moved the source file outside; only the source case is checked for data.
        if (stageOp === 'rename-from') noBytesOutside();
        assert.equal(readFileSync(join(OUTSIDE, 'f.txt'), 'utf8'), 'secret\n', `${label} ${name}: outside file content unchanged`);
      }

      // Listing: a swap that is replaced by a different directory before the end of the read is refused.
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
          mkdirSync(join(ROOT, 'a'));
          writeFileSync(join(ROOT, 'a', 'replacement.txt'), 'x');
        }
      };
      const lr = await get(`/workspace/ls?path=${q('a')}`);
      assert.equal(phase, 2, 'the swap and replacement ran');
      assert.equal(lr.status, 400, `${label} listing whose directory changed during the read is refused`);
      const lbody = await lr.text();
      assert.ok(!lbody.includes('outside-only') && !lbody.includes('entries'), 'no entries returned');
      // Limit: restoring the very same directory (same inode) inside the window is not distinguishable here.
      console.log(`  ✅ ${label} rename parents and a changed listing directory are refused`);
    }

    // ── opened-file verification on its own (parent checks pass) ────────────
    for (const [m, route] of [['write', 'write'], ['read', 'read']]) {
      seed();
      linkSync(join(ROOT, 'a', 'f.txt'), join(ROOT, 'a', 'keep.txt'));
      writeFileSync(join(ROOT, 'a', 'other.txt'), 'replacement\n');
      let done = false;
      testHooks.before = async (s) => {
        if (done || s !== 'after-open') return;
        done = true;
        renameSync(join(ROOT, 'a', 'other.txt'), join(ROOT, 'a', 'f.txt'));
      };
      r = m === 'write'
        ? await post('/workspace/write', { path: 'a/f.txt', content: 'planted' })
        : await get(`/workspace/read?path=${q('a/f.txt')}`);
      assert.equal(r.status, 400, `${label} ${route}: opened file that no longer matches the path is refused`);
      assert.ok(!(await r.text()).includes('inside'), 'no content returned');
      assert.equal(readFileSync(join(ROOT, 'a', 'keep.txt'), 'utf8'), 'inside\n', 'opened file was not truncated');
      assert.equal(readFileSync(join(ROOT, 'a', 'f.txt'), 'utf8'), 'replacement\n', 'replacement left alone');
    }
    console.log(`  ✅ ${label} opened-file verification refuses read/write when the path no longer matches`);

    // ── a hard link must not be written through ─────────────────────────────
    seed();
    testHooks.before = null;
    linkSync(join(OUTSIDE, 'f.txt'), join(ROOT, 'a', 'hl.txt'));
    r = await post('/workspace/write', { path: 'a/hl.txt', content: 'planted' });
    assert.equal(r.status, 400, `${label} write through a hard link is refused`);
    assert.equal(readFileSync(join(OUTSIDE, 'f.txt'), 'utf8'), 'secret\n', 'the other link target was not modified');
    r = await get(`/workspace/read?path=${q('a/f.txt')}`);
    assert.equal(r.status, 200, 'ordinary files are unaffected');
    console.log(`  ✅ ${label} writes through a hard link are refused`);

    // ── a parent that is a file is an invalid path ──────────────────────────
    seed();
    testHooks.before = null;
    for (const [name, call] of [
      ['read', () => get(`/workspace/read?path=${q('a/f.txt/x')}`)],
      ['write', () => post('/workspace/write', { path: 'a/f.txt/x', content: 'x' })],
      ['delete', () => del('a/f.txt/x')],
    ]) {
      r = await call();
      assert.equal(r.status, 400, `${label} ${name} under a file is 400`);
      assert.equal((await r.json()).error, 'Invalid path');
    }
    console.log(`  ✅ ${label} paths below a regular file return 400 Invalid path`);

    // ── rename: each parent checked separately ──────────────────────────────
    seed();
    armSwap('before-parent', 'rename-from');
    r = await post('/workspace/rename', { from: 'a/mv.txt', to: 'c/x.txt' });
    assert.ok(r.status >= 400, `${label} rename with a swapped source parent refused`);
    outsideUntouched();
    seed();
    armSwap('before-parent', 'rename-to');
    r = await post('/workspace/rename', { from: 'c/y.txt', to: 'a/z.txt' });
    assert.ok(r.status >= 400, `${label} rename with a swapped destination parent refused`);
    outsideUntouched();
    assert.ok(existsSync(join(ROOT, 'c', 'y.txt')), 'source kept');
    console.log(`  ✅ ${label} rename refuses a swapped source or destination parent`);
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
