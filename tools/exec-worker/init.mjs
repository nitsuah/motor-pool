#!/usr/bin/env node
/**
 * One-shot setup for the exec worker (compose service `exec-init`, runs as root,
 * no network):
 *   1. Creates the shared dashboard <-> worker token on the exec_token volume if
 *      it is missing, readable by root (the dashboard) and the worker's group.
 *      The value is never printed.
 *   2. When WORKSPACE_CHOWN=1 (the sandbox volume), hands workspace entries to
 *      the worker's uid so commands can edit them. Left off for a bind-mounted
 *      host folder, whose ownership belongs to the host.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, lchownSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const log = (level, eventType, data = {}) => console.log(JSON.stringify({ level, eventType, ...data }));
const TOKEN_FILE = process.env.EXEC_WORKER_TOKEN_FILE || '/run/exec-token/token';
const UID = Number(process.env.EXEC_WORKER_UID || 1000);
const GID = Number(process.env.EXEC_WORKER_GID || 1000);
const ROOT = process.env.EXEC_WORKER_ROOT || '/workspace';

function ensureToken() {
  let existing = '';
  try { existing = readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* missing */ }
  mkdirSync(dirname(TOKEN_FILE), { recursive: true });
  if (existing.length < 24) {
    writeFileSync(TOKEN_FILE, randomBytes(32).toString('hex'), { mode: 0o440 });
    log('info', 'exec_token_created', { file: TOKEN_FILE });
  } else {
    log('info', 'exec_token_present', { file: TOKEN_FILE });
  }
  chownSync(TOKEN_FILE, 0, GID);
  chmodSync(TOKEN_FILE, 0o440);
}

function chownTree(path) {
  let changed = 0;
  const stack = [path];
  while (stack.length) {
    const p = stack.pop();
    const st = lstatSync(p);
    if (st.uid !== UID || st.gid !== GID) { lchownSync(p, UID, GID); changed++; }
    if (st.isDirectory()) for (const name of readdirSync(p)) stack.push(join(p, name));
  }
  return changed;
}

try {
  ensureToken();
  if (process.env.WORKSPACE_CHOWN === '1') {
    log('info', 'workspace_chown_done', { root: ROOT, changed: chownTree(ROOT) });
  }
} catch (err) {
  log('error', 'exec_init_failed', { error: err.message });
  process.exit(1);
}
