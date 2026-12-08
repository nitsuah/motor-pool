/**
 * GET /models honours config/model-manifest.json's enabled list (#313).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadModelManifest, filterModelsByManifest } from '../modules/llm-config.js';

assert.equal(loadModelManifest('/nonexistent.json'), null);

const models = [
  { name: 'llama3.1:8b-instruct-q4_K_M', model: 'llama3.1' },
  { name: 'mistral:7b', model: 'mistral' },
  { name: 'codellama:7b', model: 'codellama' },
];

assert.deepEqual(filterModelsByManifest(models, null), models);
assert.deepEqual(filterModelsByManifest(models, { enabled: [] }), []);
assert.deepEqual(filterModelsByManifest(models, { default: 'x' }), models);
assert.deepEqual(
  filterModelsByManifest(models, { enabled: ['llama3.1:8b-instruct-q4_K_M'] }).map(m => m.name),
  ['llama3.1:8b-instruct-q4_K_M'],
);
assert.deepEqual(filterModelsByManifest(models, { enabled: ['mistral'] }).map(m => m.name), ['mistral:7b']);
assert.deepEqual(filterModelsByManifest(models, { enabled: ['nope'] }), []);

const tmp = join(mkdtempSync(join(tmpdir(), 'mp-manifest-')), 'model-manifest.json');
writeFileSync(tmp, JSON.stringify({ enabled: ['mistral:7b'] }));
assert.deepEqual(loadModelManifest(tmp), { enabled: ['mistral:7b'] });

// MODEL_MANIFEST_PATH is honoured when no explicit path is passed.
process.env.MODEL_MANIFEST_PATH = tmp;
assert.deepEqual(loadModelManifest(), { enabled: ['mistral:7b'] });
delete process.env.MODEL_MANIFEST_PATH;

console.log('model-manifest-filter: ok');
