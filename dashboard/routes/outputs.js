/**
 * Session outputs — per-session file storage for generated outputs.
 * Files are saved under <cwd>/tmp/<sessionId>/<filename>.
 * Cleaned up when the session is deleted.
 */
import { Router } from 'express';
import { createReadStream, mkdirSync, writeFileSync } from 'fs';
import { readdir, stat } from 'fs/promises';
import path from 'path';
import { sanitizeSegment } from '../modules/path-segment.js';

const router = Router();
const TMP_ROOT = path.join(process.cwd(), 'tmp');
const TMP_ROOT_ABS = path.resolve(TMP_ROOT);
const SESSION_ID = /^[\w-]+$/;

/**
 * Save a file to the session's output directory.
 * Called from server code when a tool or agent produces output.
 */
export function saveOutput(sessionId, filename, content) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error('Invalid session id');
  const safeId = path.basename(String(sessionId));
  const safeName = path.basename(filename);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the id matches SESSION_ID and is reduced to its basename
  const dir = path.resolve(TMP_ROOT, safeId);
  mkdirSync(dir, { recursive: true });
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- basename only, and the next line refuses results outside dir
  const filePath = path.resolve(dir, safeName);
  if (!filePath.startsWith(dir + path.sep)) throw new Error('Invalid output path');
  writeFileSync(filePath, content);
  return filePath;
}

router.get('/sessions/:id/outputs', async (req, res) => {
  if (!SESSION_ID.test(req.params.id)) return res.status(400).end();
  const dir = path.resolve(TMP_ROOT, sanitizeSegment(req.params.id)); // id already validated as one plain name
  if (!dir.startsWith(TMP_ROOT_ABS + path.sep)) return res.status(403).end();
  try {
    const files = await readdir(dir).catch(() => []);
    const results = await Promise.all(files.map(async f => {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- f is a name from readdir of the checked session directory
      const s = await stat(path.join(dir, f)).catch(() => null);
      return s ? { filename: f, size: s.size, createdAt: s.birthtime } : null;
    }));
    res.json(results.filter(Boolean));
  } catch { res.json([]); }
});

router.get('/sessions/:id/outputs/:filename', (req, res) => {
  if (!SESSION_ID.test(req.params.id)) return res.status(400).end();
  const dir = path.resolve(TMP_ROOT, sanitizeSegment(req.params.id)); // id already validated as one plain name
  if (!dir.startsWith(TMP_ROOT_ABS + path.sep)) return res.status(403).end();
  const name = sanitizeSegment(req.params.filename);
  if (name === null) return res.status(403).end();
  const safe = path.resolve(dir, name);
  if (safe === dir) return res.status(404).end(); // the session directory itself is not a file
  if (!safe.startsWith(dir + path.sep)) return res.status(403).end();
  res.download(safe, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

export default router;
