import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const root = join(__dirname, '..');
const dockerfile = readFileSync(join(root, 'tools', 'content-gen', 'Dockerfile'), 'utf8');
const lines = dockerfile.split('\n');

describe('content-gen image user', () => {
  it('runs the server as the node user', () => {
    const userLines = lines.filter(line => line.startsWith('USER '));
    const user = userLines[userLines.length - 1];
    assert.equal(user, 'USER node');
    const userIndex = userLines.findIndex(line => line === user);
    const cmdIndex = lines.findIndex(line => line.startsWith('CMD ['));
    assert.ok(userIndex !== -1 && cmdIndex !== -1 && userIndex < cmdIndex);
  });
  it('needs no scan exception', () => {
    assert.doesNotMatch(dockerfile, /nosemgrep/);
  });
});