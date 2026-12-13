import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(__dirname, '..', 'tools', 'website', 'server.js'), 'utf8');

describe('website exec argv hardening', () => {
  it('does not use exec() or execAsync() or shell: true', () => {
    assert.doesNotMatch(raw, /\bexec\(/);
    // Match standalone execAsync( but not execFileAsync( — negative lookbehind for 'File'
    assert.doesNotMatch(raw, /(?<!File)execAsync\(/);
    assert.doesNotMatch(raw, /shell:\s*true/);
  });

  it('uses execFileAsync with pwsh -File scriptPath ...argv', () => {
    // Quote-agnostic: match execFileAsync('pwsh', ['-File'... or execFileAsync("pwsh", ["-File"...
    // Also require scriptPath and ...argv in order, so dropping the forwarded caller args fails.
    assert.match(raw, /execFileAsync\(\s*["']pwsh["']\s*,\s*\[\s*["']-File["']\s*,\s*scriptPath\s*,\s*\.\.\.argv\s*\]/);
  });
});
