/**
 * The agent loop lives in its own module; createAgentHelpers must still expose
 * the same public helpers.
 */
import assert from 'node:assert/strict';
import { createAgentLoop } from '../modules/agent-loop.js';
import { createAgentHelpers } from '../modules/agent-tools.js';

assert.equal(typeof createAgentLoop, 'function', 'createAgentLoop is exported');

const loop = createAgentLoop({ callAgentTool: async () => '{}' });
assert.equal(typeof loop.runAgentLoop, 'function', 'createAgentLoop returns runAgentLoop');

const helpers = createAgentHelpers({
  WORKSPACE_ROOT: '/tmp/test-workspace',
  execAsync: async () => ({ stdout: '', stderr: '' }),
  TOOL_SERVERS: {},
  TOOL_CALL_TIMEOUT_MS: 5000,
});
assert.equal(typeof helpers.getExperienceTools, 'function');
assert.equal(typeof helpers.runAgentLoop, 'function');

console.log('Agent loop module tests passed.');
