import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverJs = readFileSync(join(__dirname, '..', 'tools', 'content-gen', 'server.js'), 'utf8');
const setupPs1 = readFileSync(join(__dirname, '..', 'tools', 'content-gen', 'scripts', 'setup.ps1'), 'utf8');

describe('content-gen setup args security', () => {
  it('server.js does not pass API keys as CLI arguments', () => {
    assert.doesNotMatch(serverJs, /-PexelsKey:/);
    assert.doesNotMatch(serverJs, /-GeminiKey:/);
    assert.doesNotMatch(serverJs, /-AnthropicKey:/);
  });

  it('server.js passes API keys through environment', () => {
    assert.match(serverJs, /PEXELS_API_KEY/);
    assert.match(serverJs, /GEMINI_API_KEY/);
    assert.match(serverJs, /ANTHROPIC_API_KEY/);
  });

  it('setup.ps1 reads API keys from process environment', () => {
    assert.match(setupPs1, /GetEnvironmentVariable\('PEXELS_API_KEY'\)/);
    assert.match(setupPs1, /GetEnvironmentVariable\('GEMINI_API_KEY'\)/);
    assert.match(setupPs1, /GetEnvironmentVariable\('ANTHROPIC_API_KEY'\)/);
  });
});
