import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(__dirname, '..', 'config', 'docker-compose.yml'), 'utf8');

describe('endpoint store secret compose', () => {
  it('does not contain the old public default string', () => {
    assert.doesNotMatch(raw, /motor-pool-default-secret/);
  });
  it('uses empty default for ENDPOINT_STORE_SECRET', () => {
    assert.match(raw, /ENDPOINT_STORE_SECRET=\$\{ENDPOINT_STORE_SECRET:-\}/);
  });
});
