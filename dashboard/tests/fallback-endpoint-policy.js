import assert from 'node:assert/strict';
import { getAvailabilityFallbackEndpoint } from '../modules/server/llm-resolution.js';
import { LLM_CONFIG } from '../modules/llm-config.js';
import { isEndpointAllowed, EXPERIENCE_CONFIGS } from '../safety.js';

process.env.AGENT_DASHBOARD_DISABLE_LISTEN = '1';

const probeKey = 'zz_fallback_probe';
const originalSafechatEndpoints = EXPERIENCE_CONFIGS.safechat.availableEndpoints;
const originalDeveloperEndpoints = EXPERIENCE_CONFIGS.developer.availableEndpoints;

// Precondition: safechat has no allowed openai endpoint before the probe is added,
// so the probe is guaranteed to be the only candidate below.
assert.equal(
  getAvailabilityFallbackEndpoint({ experience: 'safechat' }),
  null,
  'precondition: safechat must have no openai fallback before the probe is added',
);

// Test runs in its own process via Docker (see package.json test script), so global
// module state mutations are isolated. No vitest parallelism concerns.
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

  // Temporarily allow the probe endpoint for both experiences
  EXPERIENCE_CONFIGS.safechat.availableEndpoints = [...originalSafechatEndpoints, probeKey];
  EXPERIENCE_CONFIGS.developer.availableEndpoints = [...originalDeveloperEndpoints, probeKey];

  // Test safechat: should return the probe endpoint (only allowed openai endpoint for safechat)
  const safechatFallback = getAvailabilityFallbackEndpoint({ experience: 'safechat' });
  assert.equal(safechatFallback, probeKey, 'safechat fallback should be the probe endpoint');
  assert.ok(isEndpointAllowed('safechat', safechatFallback), 'safechat fallback must be allowed');
  assert.notEqual(safechatFallback, 'docker_runner', 'safechat fallback must not be docker_runner');

  // Test developer: should return an allowed openai endpoint (probe or another)
  const developerFallback = getAvailabilityFallbackEndpoint({ experience: 'developer' });
  assert.ok(developerFallback !== null, 'developer fallback should be non-null');
  assert.ok(isEndpointAllowed('developer', developerFallback), 'developer fallback must be allowed');
  assert.ok(developerFallback in LLM_CONFIG, 'developer fallback must be in LLM_CONFIG');
  assert.ok(LLM_CONFIG[developerFallback].apiStyle === 'openai', 'developer fallback must be openai style');

  // Restore original endpoints
  EXPERIENCE_CONFIGS.safechat.availableEndpoints = originalSafechatEndpoints;
  EXPERIENCE_CONFIGS.developer.availableEndpoints = originalDeveloperEndpoints;

  // After restore, safechat should have no openai fallback (returns null)
  const safechatAfterRestore = getAvailabilityFallbackEndpoint({ experience: 'safechat' });
  assert.equal(safechatAfterRestore, null, 'safechat fallback should be null after probe removed from allowed');

  console.log('ok: fallback endpoint policy tests passed');
} finally {
  // Always restore allowed endpoints and remove the test endpoint, even if an assertion failed
  EXPERIENCE_CONFIGS.safechat.availableEndpoints = originalSafechatEndpoints;
  EXPERIENCE_CONFIGS.developer.availableEndpoints = originalDeveloperEndpoints;
  // Clean up test endpoint
  delete LLM_CONFIG[probeKey];
  console.log('ok: cleanup complete');
}
