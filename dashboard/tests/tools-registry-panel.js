import assert from 'node:assert/strict';
import { getProviders } from '../src/utils/mcpRegistryApi.js';

const reply = (status, body) => async (url) => {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
};

let sent;
const ok = await getProviders(async (url) => {
  sent = { url };
  return reply(200, {
    success: true,
    providers: [
      { key: 'mcp-1', name: 'MCP Provider 1', running: true, status: 'healthy' },
      { key: 'mcp-2', name: 'MCP Provider 2', running: false, status: 'offline' },
    ],
  })();
});

assert.equal(sent.url, '/api/mcp-registry');
assert.deepEqual(ok, { ok: true, providers: [
  { key: 'mcp-1', name: 'MCP Provider 1', running: true, status: 'healthy' },
  { key: 'mcp-2', name: 'MCP Provider 2', running: false, status: 'offline' },
]});

assert.deepEqual(await getProviders(reply(404, {})), { ok: false });

const errorReply = (status) => async (url) => {
  sent = { url };
  return reply(status, { success: false })();
};

assert.deepEqual(await getProviders(errorReply(500), '/api/mcp-registry'), { ok: false });

console.log('tools-registry-panel: ok');
