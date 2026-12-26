/**
 * Artifact download: nested names (as the artifact list reports them) must
 * still download, and any name that climbs out of the artifacts directory
 * must be refused.
 */
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContentRouter } from '../routes/content.js';

const base = mkdtempSync(join(tmpdir(), 'artifact-nested-'));
const workspace = join(base, 'ws');
mkdirSync(join(workspace, 'artifacts', 'nested'), { recursive: true });
writeFileSync(join(workspace, 'artifacts', 'flat.txt'), 'FLAT');
writeFileSync(join(workspace, 'artifacts', 'nested', 'deep.txt'), 'DEEP');
// Outside the artifacts directory, two levels up from nested/.
writeFileSync(join(workspace, 'x'), 'OUTSIDE');

function get(port, path) {
  return new Promise((resolve, reject) => {
    // Raw path string: the client must not normalise encoded or ".." segments.
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
  });
}

const app = express();
app.use('/api', createContentRouter({ WEBSITE_OUTPUT_DIR: join(base, 'out'), WORKSPACE_ROOT: workspace }));
const server = app.listen(0);
const { port } = server.address();

try {
  console.log('Artifact nested download tests');

  const flat = await get(port, '/api/artifacts/flat.txt/download');
  assert.equal(flat.status, 200, `flat download: ${flat.status} ${flat.text}`);
  assert.equal(flat.text, 'FLAT');

  // The client sends the complete name in one encoded segment: nested%2Fdeep.txt.
  const nested = await get(port, '/api/artifacts/nested%2Fdeep.txt/download');
  assert.equal(nested.status, 200, `nested download: ${nested.status} ${nested.text}`);
  assert.equal(nested.text, 'DEEP');

  // Decodes to nested/../../x, which resolves to <workspace>/x.
  const climb = await get(port, '/api/artifacts/nested%2F..%2F..%2Fx/download');
  assert.equal(climb.status, 403, `climbing name refused: ${climb.status} ${climb.text}`);
  assert.ok(!climb.text.includes('OUTSIDE'), 'file outside artifacts not served');

  console.log('✓ All artifact nested download tests passed');
} catch (err) {
  console.error('✗ FAIL:', err.message);
  process.exitCode = 1;
} finally {
  server.close();
  rmSync(base, { recursive: true, force: true });
}
