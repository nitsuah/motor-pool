import assert from 'node:assert/strict';
import { createModelPullers } from '../modules/model-pull.js';

function make(execFileAsync) {
  const pullStatus = new Map();
  const events = [];
  const pullers = createModelPullers({
    pullStatus,
    eventBus: { emit: (name, payload) => events.push([name, payload]) },
    logStructured: () => {},
    resolvePrimaryLlmUrl: async () => ({ url: 'http://127.0.0.1:1' }),
    execFileAsync,
    MODEL_PULL_TIMEOUT_MS: 1000,
  });
  return { pullStatus, events, ...pullers };
}

const ok = make(async () => ({}));
await ok.startDockerModelPull('docker_runner', 'm', 'k');
assert.equal(ok.pullStatus.get('k').status, 'completed');
assert.deepEqual(ok.events.map(e => e[0]), ['model_pull_started', 'model_pull_completed']);

const missing = make(async () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); });
await missing.startDockerModelPull('docker_runner', 'm', 'k');
assert.equal(missing.pullStatus.get('k').status, 'failed');
assert.match(missing.pullStatus.get('k').error, /docker CLI not in container/);
assert.deepEqual(missing.events.map(e => e[0]), ['model_pull_started', 'model_pull_failed']);

console.log('Model pull helper tests passed.');
