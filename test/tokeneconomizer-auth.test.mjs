const { describe, it } = require('vitest');
const { spawnSync } = require('child_process');
const { fileURLToPath } = require('url');
const { createApp } = require('../tools/tokeneconomizer/server.js');
const path = require('path');
const assert = require('node:assert');

function run(mw, authorization) {
  const out = { status: null, nexted: false };
  const res = { set() {}, status(c) { out.status = c; return this; } };
  mw({ headers: authorization ? { authorization } : {} }, res, () => { out.nexted = true; });
  return out;
}

for (const [name, factory] of [['content-gen', contentGenAuth], ['website', websiteAuth]]) {
  describe(`${name} mcp auth`, () => {
    it('refuses missing and wrong tokens when a token is configured', () => {
      const mw = factory({ MCP_AUTH_TOKEN: 'tok-123' });
      const result = run(mw);
      assert.deepEqual(result, { status: 401, nexted: false });
      const bad = run(mw, 'Bearer nope');
      assert.deepEqual(bad, { status: 401, nexted: false });
      const basic = run(mw, 'Basic tok-123');
      assert.deepEqual(basic, { status: 401, nexted: false });
    });
    it('accepts the configured token', () => {
      const result = run(factory({ MCP_AUTH_TOKEN: 'tok-123' }), 'Bearer tok-123');
      assert.equal(result.nexted, true);
    });
    it('accepts any scheme case and extra spaces; refuses an empty credential', () => {
      const mw = factory({ MCP_AUTH_TOKEN: 'tok-123' });
      const result = run(mw, 'bearer   tok-123 ');
      assert.equal(result.nexted, true);
      const empty = run(mw, 'Bearer ');
      assert.deepEqual(empty, { status: 401, nexted: false });
      const empty2 = run(mw, 'Bearer');
      assert.deepEqual(empty2, { status: 401, nexted: false });
    });
    it('handles a long run of spaces in linear time', () => {
      const mw = factory({ MCP_AUTH_TOKEN: 'tok-123' });
      const t0 = Date.now();
      const result = run(mw, 'bearer ' + ' '.repeat(200_000) + 'x');
      assert.deepEqual(result, { status: 401, nexted: false });
      assert.ok(Date.now() - t0 < 500);
    });
    it('passes through when no token is configured', () => {
      assert.equal(run(factory({}), undefined).nexted, true);
    });
  });
}

const { assertAuthConfigured: contentAssert } = require('../tools/content-gen/mcp-auth.js');
const mcpAuth = require('../tools/website/mcp-auth.js');
const websiteAssert = mcpAuth.assertAuthConfigured;
const { readFileSync } = require('node:fs');

for (const [name, assertFn] of [['content-gen', contentAssert], ['website', websiteAssert]]) {
  describe(`${name} fail-closed bind`, () => {
    it('refuses a non-loopback bind without a token', () => {
      assert.throws(() => assertFn('0.0.0.0', {}), /MCP_AUTH_TOKEN/);
      assert.throws(() => assertFn('192.168.1.5', { MCP_AUTH_TOKEN: '' }), /MCP_AUTH_TOKEN/);
    });
    it('allows a non-loopback bind with a token and a loopback bind without one', () => {
      assert.doesNotThrow(() => assertFn('0.0.0.0', { MCP_AUTH_TOKEN: 'tok' }));
      assert.doesNotThrow(() => assertFn('127.0.0.1', {}));
      assert.doesNotThrow(() => assertFn('::1', {}));
    };
  };
}