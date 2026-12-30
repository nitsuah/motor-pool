// GET /api/health: process, session and task counters plus a probe of every LLM endpoint.
import axios from 'axios';
import { eventBus } from '../event-bus.js';
import { LLM_CONFIG } from '../llm-config.js';
import { checkModelInRunnerList } from './llm-resolution.js';
import { sessionCounterRef, sessions, tasks } from './state.js';

export async function apiHealthHandler(req, res) {
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const recentEvents = eventBus.getSince(fiveMinAgo);
  const recentErrors = recentEvents.filter(e => e.event_type === 'error');
  const recentMessages = recentEvents.filter(e => e.event_type === 'message_sent');
  const health = {
    status: 'ok',
    timestamp: new Date(),
    server: { uptime: process.uptime(), memory: process.memoryUsage(), platform: process.platform },
    endpoints: {},
    sessions: { active: sessions.size, totalCreated: sessionCounterRef.current },
    tasks: { total: tasks.size, pending: Array.from(tasks.values()).filter(t => t.status === 'pending').length, inProgress: Array.from(tasks.values()).filter(t => t.status === 'in_progress').length },
    observability: {
      totalEvents: eventBus.getAll().length,
      recentErrors: recentErrors.length,
      recentMessages: recentMessages.length,
      errorRateLast5Min: recentMessages.length > 0
        ? Number(((recentErrors.length / recentMessages.length) * 100).toFixed(1)) : 0,
    },
  };
  const modelCatalogRequests = new Map();
  const probeEndpoint = async ([key, config]) => {
    // Optional cloud providers should not degrade the dashboard health while
    // they are not configured. They become probeable once an API key is set.
    if (config.disabled) return [key, 'unavailable'];
    if (config.requiresKey && !config.apiKey) return [key, 'unconfigured'];
    try {
      if (config.apiStyle === 'openai') {
        // Docker Runner endpoints share one model catalog. Reuse the same
        // in-flight request while allowing unrelated provider probes to run
        // concurrently instead of stacking their individual timeouts.
        const modelsPath = config.backendType === 'docker-runner' ? '/models' : '/v1/models';
        const catalogUrl = `${config.url}${modelsPath}`;
        if (!modelCatalogRequests.has(catalogUrl)) {
          modelCatalogRequests.set(catalogUrl, axios.get(catalogUrl, { timeout: 3000 })
            .then(r => r.data?.data || []));
        }
        const models = await modelCatalogRequests.get(catalogUrl);
        const modelLoaded = checkModelInRunnerList(models, config.defaultModel);
        return [key, modelLoaded ? 'healthy' : 'runner_up_model_not_loaded'];
      }
      await axios.get(`${config.url}/api/tags`, { timeout: 3000 });
      return [key, 'healthy'];
    } catch {
      return [key, 'unavailable'];
    }
  };
  const endpointStatuses = await Promise.all(Object.entries(LLM_CONFIG).map(probeEndpoint));
  for (const [key, status] of endpointStatuses) {
    health.endpoints[key] = status;
    if (status !== 'healthy' && status !== 'unconfigured') {
      if (key === 'primary') health.status = 'critical';
      else if (health.status === 'ok') health.status = 'degraded';
    }
  }
  res.json(health);
}
