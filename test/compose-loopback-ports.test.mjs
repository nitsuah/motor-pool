import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(__dirname, '..', 'config', 'docker-compose.yml'), 'utf8');
const lines = raw.split(/\r?\n/);
const code = (l) => !l.trim().startsWith('#');

describe('compose loopback ports', () => {
  const portLines = lines.filter((l) => code(l) && /^\s+-\s+"?([0-9.]+:)?\d+:\d+/.test(l));

  it('has 127.0.0.1 binding for all published ports except ollama', () => {
    const allowed = new Set(['8081:8080']);
    for (const line of portLines) {
      const match = line.match(/^\s+-\s+"?(([0-9.]+:)?\d+:\d+)/);
      if (!match) continue;
      const mapping = match[1];
      if (allowed.has(mapping)) continue;
      assert.match(line, /^\s+-\s+"?127\.0\.0\.1:\d+:\d+/, `Port ${mapping} must be bound to 127.0.0.1`);
    }
  });

  it('ollama port 8081:8080 is present and not loopback-bound', () => {
    const ollamaLine = portLines.find((l) => l.includes('8081:8080'));
    assert.ok(ollamaLine, 'ollama 8081:8080 mapping must exist');
    assert.doesNotMatch(ollamaLine, /127\.0\.0\.1:8081:8080/, 'ollama must not be loopback-bound');
  });

  it('each required port is bound to 127.0.0.1', () => {
    const required = ['8082', '9000', '3100', '16686', '4318'];
    for (const port of required) {
      const line = portLines.find((l) => l.includes(`${port}:`));
      assert.ok(line, `Port ${port} mapping must exist`);
      assert.match(line, new RegExp(`127\\.0\\.0\\.1:${port}:`), `Port ${port} must be bound to 127.0.0.1`);
    }
  });
});
