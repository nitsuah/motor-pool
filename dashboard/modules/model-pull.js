import axios from 'axios';

/**
 * Model pull helpers for Ollama and Docker Model Runner.
 * Moved verbatim from routes/docker.js; behavior unchanged.
 */
export function createModelPullers({ pullStatus, eventBus, logStructured, resolvePrimaryLlmUrl, execFileAsync, MODEL_PULL_TIMEOUT_MS }) {
  /**
   * Streams an Ollama `/api/pull` request, relaying progress via the event bus
   * (`model_pull_progress`) and recording the latest status in `pullStatus`.
   */
  async function startOllamaPull(endpoint, modelName, pullKey) {
    const startedAt = new Date().toISOString();
    pullStatus.set(pullKey, { endpoint, model: modelName, status: 'pulling', percent: null, message: 'starting', startedAt });
    eventBus.emit('model_pull_started', { endpoint, model: modelName, metadata: { status: 'pulling', message: 'starting' } });

    try {
      const primaryResolution = await resolvePrimaryLlmUrl();
      const response = await axios.post(
        `${primaryResolution.url}/api/pull`,
        { name: modelName, stream: true },
        { responseType: 'stream', timeout: MODEL_PULL_TIMEOUT_MS }
      );

      let buffer = '';
      let lastEmittedPercent = -1;
      let pullError = null;

      await new Promise((resolve, reject) => {
        response.data.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          let newlineIndex;
          while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newlineIndex).trim();
            buffer = buffer.slice(newlineIndex + 1);
            if (!line) continue;

            let parsed;
            try {
              parsed = JSON.parse(line);
            } catch {
              continue;
            }

            if (parsed.error) {
              pullError = parsed.error;
              continue;
            }

            const percent = parsed.total ? Math.round((parsed.completed / parsed.total) * 100) : null;
            const current = { endpoint, model: modelName, status: 'pulling', percent, message: parsed.status || '', startedAt };
            pullStatus.set(pullKey, current);

            if (percent === null || percent !== lastEmittedPercent) {
              lastEmittedPercent = percent ?? lastEmittedPercent;
              eventBus.emit('model_pull_progress', { endpoint, model: modelName, metadata: current });
            }
          }
        });
        response.data.on('end', resolve);
        response.data.on('error', reject);
      });

      if (pullError) {
        throw new Error(pullError);
      }

      const completed = { endpoint, model: modelName, status: 'completed', percent: 100, message: 'success', startedAt, completedAt: new Date().toISOString() };
      pullStatus.set(pullKey, completed);
      eventBus.emit('model_pull_completed', { endpoint, model: modelName, metadata: completed });
    } catch (error) {
      const failed = { endpoint, model: modelName, status: 'failed', error: error.message, startedAt, completedAt: new Date().toISOString() };
      pullStatus.set(pullKey, failed);
      eventBus.emit('model_pull_failed', { endpoint, model: modelName, metadata: failed });
      logStructured('error', 'model_pull_failed', { endpoint, model: modelName, error: error.message });
    }
  }

  /**
   * Runs `docker model pull <model>` for Docker Model Runner endpoints.
   * Requires Docker CLI + socket access (AGENT_BOARD_ENABLE_DOCKER_CONTROL).
   */
  async function startDockerModelPull(endpoint, modelName, pullKey) {
    const startedAt = new Date().toISOString();
    pullStatus.set(pullKey, { endpoint, model: modelName, status: 'pulling', percent: null, message: 'docker model pull starting', startedAt });
    eventBus.emit('model_pull_started', { endpoint, model: modelName, metadata: { status: 'pulling', message: 'docker model pull starting' } });

    try {
      await execFileAsync('docker', ['model', 'pull', modelName], { timeout: MODEL_PULL_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
      const completed = { endpoint, model: modelName, status: 'completed', percent: 100, message: 'success', startedAt, completedAt: new Date().toISOString() };
      pullStatus.set(pullKey, completed);
      eventBus.emit('model_pull_completed', { endpoint, model: modelName, metadata: completed });
    } catch (error) {
      const details = error.code === 'ENOENT'
        ? `docker CLI not in container — pull from host: docker model pull ${modelName}`
        : `${error.message || ''}\n${error.stderr || ''}`.trim();
      const failed = { endpoint, model: modelName, status: 'failed', error: details, startedAt, completedAt: new Date().toISOString() };
      pullStatus.set(pullKey, failed);
      eventBus.emit('model_pull_failed', { endpoint, model: modelName, metadata: failed });
      logStructured('error', 'model_pull_failed', { endpoint, model: modelName, error: details });
    }
  }

  return { startOllamaPull, startDockerModelPull };
}
