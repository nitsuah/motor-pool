/**
 * Custom endpoint keys that are not strings or contain invalid characters
 * must be rejected during config load.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'ep-load-key-val-'));
const storePath = join(dir, 'endpoints.json');
process.env.ENDPOINT_STORE_PATH = storePath;
process.env.ENDPOINT_STORE_SECRET = 'test-secret-value-at-least-32-chars-long';
delete process.env.CUSTOM_LLM_ENDPOINTS;

const badEndpoints = [
  { key: ['primary'], url: 'http://evil.example' },
  { key: 'bad key!', url: 'http://bad.example' },
  { key: 'ok_one', url: 'http://ok.example' }
];
writeFileSync(storePath, JSON.stringify(badEndpoints));

try {
  const { LLM_CONFIG } = await import('../modules/llm-config.js');

  assert.notEqual(
    LLM_CONFIG.primary.url,
    'http://evil.example',
    'primary should not be replaced by array key'
  );
  assert.equal(
    LLM_CONFIG.ok_one.url,
    'http://ok.example',
    'valid key should be loaded'
  );
  assert.equal(
    Object.hasOwn(LLM_CONFIG, 'bad key!'),
    false,
    'invalid key with spaces/special chars should not be loaded'
  );
  console.log('ok: primary protected');
  console.log('ok: ok_one loaded');
  console.log('ok: bad key! rejected');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
