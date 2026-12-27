import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const compose = read('config/docker-compose.model-node.yml');
const service = (name) => compose.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  \\w|\\n\\w|$)`))[1];
const gate = read('config/model-node.Caddyfile');
const nodes = JSON.parse(read('config/device-profiles.json')).model_nodes;

describe('model node', () => {
  it('publishes the gate only, on loopback unless told otherwise', () => {
    assert.doesNotMatch(service('ollama'), /\n\s+ports:/);
    assert.match(service('gate'), /- "\$\{MODEL_NODE_BIND:-127\.0\.0\.1\}:/);
  });

  it('refuses to start without a token', () => {
    assert.match(service('gate'), /MODEL_NODE_TOKEN=\$\{MODEL_NODE_TOKEN:\?/);
  });

  it('passes chat, messages and the model list with the token, and nothing else', () => {
    assert.match(gate, /header Authorization "Bearer \{\$MODEL_NODE_TOKEN\}"\n\t\tpath \/v1\/chat\/completions \/v1\/messages \/v1\/v1\/messages \/v1\/models\n/);
    assert.match(gate, /header X-Api-Key "\{\$MODEL_NODE_TOKEN\}"\n\t\tpath \/v1\/messages \/v1\/v1\/messages \/v1\/models\n/);
    assert.equal(gate.match(/reverse_proxy/g).length, 1);
    assert.equal(gate.match(/import model/g).length, 2, 'only the two token checks lead to the model');
    assert.match(gate, /handle \{\n\t\trespond "unauthorized" 401/);
  });

  it('keeps the token file out of git', () => {
    assert.match(read('.gitignore'), /^\.env\.model-node$/m);
  });

  it('offers models that fit their card, with room for the context', () => {
    assert.ok(nodes.length >= 3);
    for (const node of nodes) {
      assert.ok(node.download_gb * 1000 < node.vram_mb_min, `${node.model} is bigger than ${node.vram_mb_min} MB`);
      assert.ok(node.context >= 32768, `${node.model} needs a context a code review fits in`);
    }
  });
});
