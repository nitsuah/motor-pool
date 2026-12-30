// Which endpoint URL and model a session actually talks to.
import axios from 'axios';
import { isEndpointAllowed, resolveSessionEndpoint } from '../../safety.js';
import { eventBus } from '../event-bus.js';
import { LLM_CONFIG } from '../llm-config.js';
import { DEMO_EXPERIENCE, PRIMARY_LLM_URL_CANDIDATES, PUBLIC_DEMO_MODE, resolveRequestedExperience } from './config.js';
import { checkHttpService } from './services.js';

export async function resolvePrimaryLlmUrl(timeoutMs = 1200) {
  for (const baseUrl of PRIMARY_LLM_URL_CANDIDATES) {
    try {
      await checkHttpService(`${baseUrl}/api/tags`, timeoutMs);
      return { url: baseUrl, discovered: true };
    } catch { /* try next */ }
  }
  return { url: LLM_CONFIG.primary.url, discovered: false };
}

export async function resolveEndpointUrl(endpoint) {
  if (endpoint === 'primary') {
    const resolved = await resolvePrimaryLlmUrl();
    return resolved.url;
  }
  const config = LLM_CONFIG[endpoint];
  // A turned-off endpoint must not fall through to the primary URL below.
  if (config?.disabled) throw new Error(`Endpoint "${config.name}" is unavailable: its URL was refused`);
  const url = (config?.url || LLM_CONFIG.primary.url).replace(/\/$/, '');
  // openai-style agents call ${llmUrl}/chat/completions; ensure /v1 is in path
  if (config?.apiStyle === 'openai' && !url.includes('/v1')) {
    return url + '/v1';
  }
  return url;
}

export function normalizeOllamaModelName(modelName = '') {
  return String(modelName).trim().replace(/:latest$/i, '');
}

export function chooseRunnableOllamaModel(requestedModel, availableModels = [], defaultModel = '') {
  if (!Array.isArray(availableModels) || availableModels.length === 0) return null;
  const normalizedRequested = normalizeOllamaModelName(requestedModel);
  const normalizedDefault = normalizeOllamaModelName(defaultModel);
  const requestedMatch = availableModels.find(a => normalizeOllamaModelName(a) === normalizedRequested);
  if (requestedMatch) return requestedMatch;
  const defaultMatch = availableModels.find(a => normalizeOllamaModelName(a) === normalizedDefault);
  return defaultMatch || availableModels[0];
}

async function getOllamaModelNames(baseUrl) {
  const response = await axios.get(`${baseUrl}/api/tags`, { timeout: 5000 });
  return response.data.models?.map(m => m.name).filter(Boolean) || [];
}

export async function ensureRunnableModelForSession(session) {
  const endpointConfig = LLM_CONFIG[session.endpoint] || LLM_CONFIG.primary;
  if (endpointConfig.apiStyle !== 'ollama') return { adjusted: false, reason: 'non_ollama_endpoint' };
  let availableModels;
  try { availableModels = await getOllamaModelNames(session.llmUrl); }
  catch { return { adjusted: false, reason: 'no_models' }; }
  const resolvedModel = chooseRunnableOllamaModel(session.model, availableModels, endpointConfig.defaultModel);
  if (!resolvedModel) return { adjusted: false, reason: 'no_models' };
  if (session.model !== resolvedModel) {
    const previousModel = session.model;
    session.model = resolvedModel;
    return {
      adjusted: true,
      reason: normalizeOllamaModelName(previousModel) === normalizeOllamaModelName(resolvedModel) ? 'normalized_match' : 'fallback_available',
      model: resolvedModel,
    };
  }
  return { adjusted: false, model: resolvedModel };
}

export async function prepareSessionForLlmCall(session) {
  // The API key is read from the current endpoint config at call time, so the
  // URL must come from the same config rather than a value cached on the session
  // (for example one restored from a snapshot).
  if (session.endpoint !== 'primary' && LLM_CONFIG[session.endpoint]) {
    session.llmUrl = await resolveEndpointUrl(session.endpoint);
  }
  let llmUrl = session.llmUrl;
  let apiStyle = LLM_CONFIG[session.endpoint]?.apiStyle || 'ollama';
  const modelResolution = await ensureRunnableModelForSession(session);
  if (modelResolution.reason === 'no_models') {
    const fallbackEndpoint = getAvailabilityFallbackEndpoint(session);
    if (fallbackEndpoint && fallbackEndpoint !== session.endpoint) {
      const previousEndpoint = session.endpoint;
      session.endpoint = fallbackEndpoint;
      session.llmUrl = await resolveEndpointUrl(fallbackEndpoint);
      session.model = LLM_CONFIG[fallbackEndpoint].defaultModel;
      session.updatedAt = new Date();
      llmUrl = session.llmUrl;
      apiStyle = LLM_CONFIG[fallbackEndpoint].apiStyle;
      eventBus.emit('endpoint_auto_fallback', {
        session_id: session.id, user_id: session.userId,
        model: session.model, endpoint: session.endpoint, experience: session.experience,
        metadata: { from: previousEndpoint, to: fallbackEndpoint, reason: 'ollama_no_models' },
      });
    }
  } else if (modelResolution.adjusted) {
    session.updatedAt = new Date();
    eventBus.emit('model_auto_corrected', {
      session_id: session.id, user_id: session.userId,
      model: session.model, endpoint: session.endpoint, experience: session.experience,
      metadata: { reason: modelResolution.reason, resolvedModel: modelResolution.model },
    });
  }
  return { llmUrl, apiStyle, modelResolution };
}

export function coerceModelForEndpoint(endpoint, requestedModel) {
  const endpointConfig = LLM_CONFIG[endpoint] || LLM_CONFIG.primary;
  if (!requestedModel) return endpointConfig.defaultModel;
  if (endpointConfig.apiStyle === 'ollama' &&
      (requestedModel.startsWith('docker.io/') || requestedModel.startsWith('ai/'))) {
    return endpointConfig.defaultModel;
  }
  return requestedModel;
}

// Only endpoints the session is allowed to use (its experience policy, and the public-demo
// policy when enabled) are candidates; with none, the session keeps its endpoint.
export function getAvailabilityFallbackEndpoint(session) {
  const experience = resolveRequestedExperience(session?.experience);
  const permitted = (key) => isEndpointAllowed(experience, key)
    && (!PUBLIC_DEMO_MODE || isEndpointAllowed(DEMO_EXPERIENCE, key));
  const candidate = Object.entries(LLM_CONFIG).find(([key, config]) => config.apiStyle === 'openai' && permitted(key));
  return candidate?.[0] || null;
}

export function checkModelInRunnerList(modelsList, modelId) {
  if (!Array.isArray(modelsList) || !modelId) return false;
  const normalise = (s) => String(s).replace(/^docker\.io\//i, '').replace(/:latest$/i, '').toLowerCase();
  const target = normalise(modelId);
  return modelsList.some(m => normalise(m.id ?? m.name ?? '') === target);
}

export async function fetchDockerRunnerModels(baseUrl, timeoutMs = 4000) {
  const response = await axios.get(`${baseUrl}/models`, { timeout: timeoutMs });
  return response.data?.data || [];
}

export async function fetchOllamaModels(baseUrl, timeoutMs = 4000) {
  const response = await axios.get(`${baseUrl}/api/tags`, { timeout: timeoutMs });
  return (response.data?.models || []).map(m => m.name).filter(Boolean);
}

// Allow BYOK/custom endpoints (backendType === 'custom') in any non-safechat experience.
// Safety.js only knows about builtin endpoint keys; custom keys are registered at runtime.
export function resolveSessionEndpointWithCustom(experience, requestedEndpoint) {
  if (LLM_CONFIG[requestedEndpoint]?.backendType === 'custom' && experience !== 'safechat') {
    return requestedEndpoint;
  }
  return resolveSessionEndpoint(experience, requestedEndpoint);
}
export function isEndpointAllowedWithCustom(experience, endpoint) {
  if (LLM_CONFIG[endpoint]?.backendType === 'custom' && experience !== 'safechat') {
    return true;
  }
  return isEndpointAllowed(experience, endpoint);
}
