import dotenv from 'dotenv';
import { loadEndpoints } from './endpoint-store.js';
import { validateNineRouter } from './endpoint-guard.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
dotenv.config();

export function isTruthyEnv(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

export const DOCKER_RUNNER_URL = process.env.DOCKER_RUNNER_URL || 'http://model-runner.docker.internal/engines/llama.cpp/v1';

// Track which Docker Runner model was most recently used so the UI can show it
export const activeDockerRunnerModelRef = { current: null };

// ── Device profile system ─────────────────────────────────────────────────────
export const DEVICE_PROFILES = {
  minimal: { gpu: false, models: { general: 'llama3.2:1b',  coding: 'llama3.2:1b',         fast: 'llama3.2:1b' } },
  laptop:  { gpu: true,  models: { general: 'llama3.2:3b',  coding: 'qwen2.5-coder:7b',    fast: 'llama3.2:1b' } },
  desktop: { gpu: true,  models: { general: 'llama3.1:8b',  coding: 'qwen2.5-coder:14b',   fast: 'llama3.2:3b' } },
};
export const DEVICE_PROFILE = (process.env.DEVICE_PROFILE || 'minimal').toLowerCase();
export const activeProfile = DEVICE_PROFILES[DEVICE_PROFILE] || DEVICE_PROFILES.minimal;

const BUILTIN_ENDPOINT_KEYS = new Set([
  'primary',
  'docker_runner',
  'glm_flash',
  'openllm',
  'ninerouter',
]);
const RESERVED_ENDPOINT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isBuiltinEndpointKey(key) {
  return BUILTIN_ENDPOINT_KEYS.has(key);
}

export const LLM_CONFIG = {
  primary: {
    url: process.env.PRIMARY_LLM_URL || 'http://ollama:8080',
    name: 'Ollama (local)',
    backendType: 'ollama-container',
    type: 'general',
    apiStyle: 'ollama',
    defaultModel: process.env.PRIMARY_LLM_MODEL || activeProfile.models.general,
  },
  docker_runner: {
    url: DOCKER_RUNNER_URL,
    name: 'Qwen3-Coder (Docker Runner)',
    backendType: 'docker-runner',
    type: 'coding',
    apiStyle: 'openai',
    defaultModel: process.env.DOCKER_RUNNER_MODEL || 'ai/qwen3-coder:latest',
  },
  glm_flash: {
    url: DOCKER_RUNNER_URL,
    name: 'GLM-4.7-Flash (Docker Runner)',
    backendType: 'docker-runner',
    type: 'fast',
    apiStyle: 'openai',
    defaultModel: process.env.GLM_FLASH_MODEL || 'ai/glm-4.7-flash:latest',
  },
  openllm: {
    url: process.env.OPENLLM_URL || 'http://llm_openllm:3000',
    name: 'llama.cpp (custom models)',
    backendType: 'openllm-container',
    type: 'custom',
    apiStyle: 'openai',
    defaultModel: process.env.OPENLLM_MODEL || '',
  },
  // 9router - OpenAI-compatible router for Anthropic/Claude models
  // Connects to 9router running on host (port 20128) via host.docker.internal
  ninerouter: {
    url: process.env.NINEROUTER_URL || 'http://host.docker.internal:20128',
    name: '9router (host)',
    backendType: 'ninerouter',
    type: 'cloud',
    requiresKey: true,
    apiStyle: 'openai',
    defaultModel: process.env.NINEROUTER_MODEL || 'MAX',
    apiKey: process.env.NINEROUTER_API_KEY || '',
  },
};

/**
 * Validate the built-in 9router entry and update it from the result. A refused
 * URL turns the endpoint off so neither chat nor the API key can reach it.
 * A private address that is not allowlisted is reported only: the URL is the
 * operator's own setting and chat through it keeps working.
 */
export async function configureNineRouter({ config = LLM_CONFIG.ninerouter, log = () => {}, ...guardOptions } = {}) {
  const result = await validateNineRouter(
    { url: config.url, apiKey: config.apiKey, model: config.defaultModel },
    { signal: AbortSignal.timeout(5000), ...guardOptions },
  );
  if (result.status === 'off') return result;
  if (result.status === 'refused') {
    config.disabled = true;
    config.url = '';
    config.apiKey = '';
    log('error', 'ninerouter_disabled', { error: result.error, hint: 'Fix NINEROUTER_URL.' });
  } else if (result.status === 'not_allowlisted') {
    log('warn', 'ninerouter_not_allowlisted', {
      hint: `Add ${result.allowEntry} to DASHBOARD_ENDPOINT_ALLOW_HOSTS to validate it and list its models.`,
    });
  } else if (result.status === 'insecure') {
    log('warn', 'ninerouter_insecure_url', {
      hint: 'NINEROUTER_URL is plain http to a public host, so the check did not send the API key. Use https.',
    });
  } else if (result.status === 'ok' && result.modelAvailable) {
    log('info', 'ninerouter_ready', { model: config.defaultModel });
  } else if (result.status === 'ok') {
    log('warn', 'ninerouter_model_missing', {
      model: config.defaultModel, available: result.models.slice(0, 20), hint: 'Set NINEROUTER_MODEL to one of these.',
    });
  } else {
    log('warn', 'ninerouter_unreachable', { error: result.error });
  }
  return result;
}

// ── Custom endpoint registry ──────────────────────────────────────────────────
function applyCustomEndpoint(ep) {
  if (typeof ep?.key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(ep.key)) {
    console.warn('[config] Skipping custom endpoint with an invalid key:', ep?.key);
    return;
  }
  if (BUILTIN_ENDPOINT_KEYS.has(ep.key) || RESERVED_ENDPOINT_KEYS.has(ep.key)) {
    console.warn('[config] Skipping custom endpoint that would override a protected key:', ep.key);
    return;
  }
  if (!ep.key || !ep.url) {
    console.warn('[config] Skipping custom endpoint missing key or url:', ep);
    return;
  }
  LLM_CONFIG[ep.key] = {
    url: ep.url,
    name: ep.name || ep.key,
    backendType: 'custom',
    type: ep.type || 'custom',
    apiStyle: ep.apiStyle || 'openai',
    defaultModel: ep.defaultModel || '',
    apiKey: ep.apiKey || '',
  };
}

(function loadCustomEndpoints() {
  // 1. Load from persisted store (survives restarts, API keys encrypted on disk)
  try {
    for (const ep of loadEndpoints()) applyCustomEndpoint(ep);
  } catch (e) { console.warn('[config] Could not load persisted endpoints:', e.message); }

  // 2. Load from CUSTOM_LLM_ENDPOINTS env (static config, lower precedence)
  const raw = process.env.CUSTOM_LLM_ENDPOINTS;
  if (!raw) return;
  let entries;
  try {
    entries = JSON.parse(raw);
  } catch (e) {
    console.error('[config] CUSTOM_LLM_ENDPOINTS is not valid JSON:', e.message);
    return;
  }
  if (!Array.isArray(entries)) {
    console.error('[config] CUSTOM_LLM_ENDPOINTS must be a JSON array');
    return;
  }
  for (const ep of entries) applyCustomEndpoint(ep);
})();

export const NEMOCLAW_URL = process.env.NEMOCLAW_URL || 'http://localhost:9000';
export const BB_MCP_URL = process.env.BB_MCP_URL || 'http://localhost:3100';
export const BB_MCP_ENABLED = isTruthyEnv(process.env.BB_MCP_ENABLED);
export const OPENLLM_ENABLED = isTruthyEnv(process.env.OPENLLM_ENABLED);

export const TOOL_CONTENT_GEN_URL = process.env.TOOL_CONTENT_GEN_URL || 'http://tool-content-gen:3200';
export const TOOL_WEBSITE_URL = process.env.TOOL_WEBSITE_URL || 'http://tool-website:3201';

export const TOOL_SERVERS = {
  content_gen: {
    key: 'content_gen',
    name: 'Content Gen (AI video)',
    description: 'Wraps MoneyPrinterTurbo — generate AI short videos from a topic.',
    url: TOOL_CONTENT_GEN_URL,
    serviceKey: 'tool_content_gen',
    composeService: 'tool-content-gen',
    ports: '3200:3200',
  },
  website: {
    key: 'website',
    name: 'Website Agent (B2B sites)',
    description: 'Lead discovery, client site generation, Netlify deploys, invoicing.',
    url: TOOL_WEBSITE_URL,
    serviceKey: 'tool_website',
    composeService: 'tool-website',
    ports: '3201:3201',
  },
};

// The dashboard image has /app/config (dashboard/config); Compose mounts the repo's
// config/model-manifest.json there. A plain checkout reads the repo-root copy.
const MODEL_MANIFEST_CANDIDATES = [
  new URL('../config/model-manifest.json', import.meta.url),
  new URL('../../config/model-manifest.json', import.meta.url),
];

// An explicit path is tried alone (deterministic fixtures). Otherwise MODEL_MANIFEST_PATH
// is tried first, then the default locations, so a bad override doesn't disable filtering.
export function loadModelManifest(path) {
  const envPath = process.env.MODEL_MANIFEST_PATH;
  const candidates = path ? [path] : [...(envPath ? [envPath] : []), ...MODEL_MANIFEST_CANDIDATES];
  for (const candidate of candidates) {
    try {
      const filePath = candidate instanceof URL ? fileURLToPath(candidate) : candidate;
      return JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch {
      // try the next location
    }
  }
  return null;
}

// No manifest (or no enabled array) means no filter. A valid enabled list is
// authoritative: an empty list or one with no matching models returns [].
export function filterModelsByManifest(models, manifest) {
  if (!manifest || !Array.isArray(manifest.enabled)) {
    return models;
  }
  const enabled = new Set(manifest.enabled);
  return models.filter(m => enabled.has(m.name) || enabled.has(m.model));
}
