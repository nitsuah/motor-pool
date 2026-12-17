import assert from 'node:assert/strict';
import * as viaTools from '../modules/agent-tools.js';
import * as viaDefs from '../modules/agent-tool-definitions.js';

const names = ['DEVELOPER_TOOLS', 'RESEARCH_TOOLS', 'WEBSITE_AGENT_TOOLS'];
let total = 0;
for (const name of names) {
  assert.equal(viaTools[name], viaDefs[name], `${name} re-export must be the same reference`);
  assert.ok(Array.isArray(viaDefs[name]) && viaDefs[name].length > 0, `${name} must be a non-empty array`);
  for (const tool of viaDefs[name]) {
    assert.equal(tool.type, 'function');
    assert.equal(typeof tool.function.name, 'string');
  }
  total += viaDefs[name].length;
}
assert.equal(total, 9, 'tool definition count unchanged by the move');

console.log('Agent tool definitions tests passed.');
