import assert from 'node:assert/strict';
import { getAvailabilityFallbackEndpoint } from '../modules/server/llm-resolution.js';
import { LLM_CONFIG } from '../modules/llm-config.js';
import { isEndpointAllowed } from '../safety.js';

process.env.AGENT_DASHBOARD_DISABLE_LISTEN = '1';

const probeKey = 'zz_fallback_probe';

try {
  // Add a test-only openai endpoint
  LLM_CONFIG[probeKey] = {
    url: 'http://127.0.0.1:9',
    apiStyle: 'openai',
    defaultModel: 'x',
    name: 'probe',
    type: 'custom',
    backendType: 'custom',
    apiKey: '',
  };

  // For each experience in ['safechat', 'developer']: test getAvailabilityFallbackEndpoint
  for (const experience of ['safechat', 'developer']) {
    const r = getAvailabilityFallbackEndpoint({ experience });
    assert.ok(r === null || isEndpointAllowed(experience, r), `experience ${experience}: fallback ${r} not allowed`);
    // Probe endpoint is unrestricted; should be selectable for both experiences
    assert.ok(r !== null, `experience ${experience}: expected non-null fallback when probe endpoint exists`);
    assert.ok(r in LLM_CONFIG, `experience ${experience}: fallback ${r} not in LLM_CONFIG`);
    assert.ok(isEndpointAllowed(experience, r), `experience ${experience}: fallback ${r} not allowed`);
  }

  // Assert that getAvailabilityFallbackEndpoint({ experience: 'safechat' }) is not 'docker_runner'
  const safechatFallback = getAvailabilityFallbackEndpoint({ experience: 'safechat' });
  assert.notEqual(safechatFallback, 'docker_runner', 'safechat fallback must not be docker_runner');

  console.log('ok: fallback endpoint policy tests passed');
} finally {
  // Clean up test endpoint
  delete LLM_CONFIG[probeKey];
  console.log('ok: cleanup complete');
}
