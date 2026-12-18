import { useMemo, useCallback } from 'react';
import { ENDPOINT_META, EXPERIENCE_ENDPOINTS } from '../constants/app-config.js';

export function useEndpointSelection({ dockerStatus, demoMode, models, currentModel }) {
  const allEndpointMeta = useMemo(() => {
    const result = { ...ENDPOINT_META };
    if (!dockerStatus?.endpoints) return result;
    for (const [key, ep] of Object.entries(dockerStatus.endpoints)) {
      if (!result[key]) {
        result[key] = {
          model: ep.model || '',
          label: ep.name || key,
          desc: ep.hasApiKey ? `${ep.type || 'custom'} · API key set` : (ep.backendType || 'custom'),
          backendBadge: ep.type === 'cloud' ? 'Cloud API' : 'Custom',
        };
      }
    }
    return result;
  }, [dockerStatus]);

  const getAvailableEndpoints = useCallback((experienceKey) => {
    if (demoMode?.enabled) return ['primary'];
    const base = EXPERIENCE_ENDPOINTS[experienceKey] || EXPERIENCE_ENDPOINTS.developer;
    if (experienceKey === 'safechat') return base;
    const customKeys = Object.entries(dockerStatus?.endpoints || {})
      .filter(([, ep]) => ep.backendType === 'custom' || ep.backendType === 'byok')
      .map(([k]) => k);
    return customKeys.length ? [...new Set([...base, ...customKeys])] : base;
  }, [demoMode?.enabled, dockerStatus]);

  const getPreferredModelForEndpoint = useCallback((endpoint) => {
    const configuredModel = allEndpointMeta[endpoint]?.model || currentModel;
    const endpointModels = models.filter((m) => m.id === endpoint);
    const getId = (m) => m?.name || m?.model;
    if (!endpointModels.length) return configuredModel;
    const exact = endpointModels.find((m) => { const id = getId(m); return id === configuredModel || m?.model === configuredModel; });
    if (exact) return getId(exact);
    const tagged = endpointModels.find((m) => { const id = getId(m); return typeof configuredModel === 'string' && typeof id === 'string' && id.startsWith(`${configuredModel}:`); });
    if (tagged) return getId(tagged);
    const def = endpointModels.find((m) => m?.default || m?.isDefault || m?.is_default);
    if (def) return getId(def);
    return configuredModel || getId(endpointModels[0]);
  }, [models, currentModel, allEndpointMeta]);

  return { allEndpointMeta, getAvailableEndpoints, getPreferredModelForEndpoint };
}
