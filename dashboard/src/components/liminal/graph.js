// Turns live system state into the mind map's nodes, links and initial layout.
import * as THREE from 'three';
import { EXPERIENCE_NODE_COLOR } from './theme.js';

// Golden-ratio sphere distribution for initial node placement
const PHI = Math.PI * (3 - Math.sqrt(5));
function goldenPos(i, total, radius) {
  if (total <= 1) return new THREE.Vector3(radius, 0, 0);
  const y = 1 - (i / (total - 1)) * 2;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  return new THREE.Vector3(
    Math.cos(PHI * i) * r * radius,
    y * radius,
    Math.sin(PHI * i) * r * radius,
  );
}

// Orbital ring radii
const R_SVC      = 3.5;   // services orbit hub
const R_ENDPOINT = 5.5;   // external endpoints (9router, BYOK) — same provider tier as services
const R_MODEL    = 8.5;   // models sit outward from the provider that serves them
const R_SESSION  = 12.0;  // sessions sit outward from the model they talk to (outermost ring)

// Y positions: active nodes cluster near y=0, inactive drain below (black-hole gravity).
const Y_ACTIVE       =  0;
const Y_OFFLINE_EP   = -8;
const Y_OFFLINE_SVC  = -6;
const Y_OFFLINE_MOD  = -5;

function isOllamaKey(key, ep) {
  return ep.backendType === 'ollama-container' || ep.backendType === 'ollama' || key.includes('ollama');
}
function is9RouterKey(key) {
  return key.includes('9router') || key.includes('local_20128');
}

// Modular model list resolver — extend this as new endpoint types are added.
// Returns [{name, isDefault}] for a given endpoint.
function getEndpointModels(key, ep, knownModels) {
  // Backend-reported model array (highest priority)
  if (Array.isArray(ep.models) && ep.models.length) {
    return ep.models.map(m => ({ name: String(m), isDefault: m === ep.model || m === ep.defaultModel }));
  }
  // 9router: use known combos from knownModels prop, default to ['MAX']
  if (is9RouterKey(key)) {
    const routerModels = (Array.isArray(knownModels) ? knownModels : [])
      .filter(m => m.epKey === key || m.endpoint === key)
      .map(m => m.id || m.name || String(m));
    const combos = routerModels.length ? routerModels : ['MAX'];
    return combos.map(name => ({ name, isDefault: name === (ep.defaultModel || ep.model || 'MAX') }));
  }
  // Ollama / other single-model endpoints
  if (ep.model) return [{ name: ep.model, isDefault: true }];
  return [];
}

// The service node that actually serves an endpoint: matched on resolved URL
// first, then backend type. Running or not — a stopped Ollama still owns its
// models. null when no service provides it.
function findProviderServiceNode(nodes, ep) {
  const svcNodes = nodes.filter(n => n.svcKey);
  return (ep.resolvedUrl && svcNodes.find(n => n.resolvedUrl === ep.resolvedUrl))
    || (ep.backendType && svcNodes.find(n => n.backendType === ep.backendType))
    || null;
}

// Hierarchy layout: a child sits on its own ring, on the same bearing as its
// parent (plus a small fan-out offset), so hub → provider → model → session
// reads as a straight chain radiating outward and rotates with its parent.
function radialPlacement(parentNode, offset, radius, y) {
  const angle = (parentNode?.orbitAngle ?? 0) + offset;
  return {
    pos: new THREE.Vector3(Math.cos(angle) * radius, y, Math.sin(angle) * radius),
    vel: new THREE.Vector3(),
    orbitRadius: radius, orbitAngle: angle, orbitSpeed: 0, targetY: y,
    radialParent: parentNode?.id ?? null, radialOffset: offset,
  };
}
const fanOffset = (i, n, step) => (i - (n - 1) / 2) * step;

export function buildGraph({ systemServices, dockerStatus, sessions, allEndpointMeta, selectableEndpointKeys, knownModels }) {
  const nodes = [];
  const links = [];

  nodes.push({
    id: 'hub', label: 'motor-pool', type: 'hub', fixed: true, internal: true,
    pos: new THREE.Vector3(0, 0, 0), vel: new THREE.Vector3(),
    orbitRadius: 0, orbitAngle: 0, orbitSpeed: 0, targetY: 0,
    meta: { desc: 'Central AI orchestration hub', detail: 'All agents, models and sessions radiate from here.' },
  });

  // ── Services (Ring 0 — innermost, r=3.5) ──────────────────────────────────
  const svcs = Object.entries(systemServices?.services || {});
  svcs.forEach(([key, svc], i) => {
    const angle = (i / Math.max(svcs.length, 1)) * Math.PI * 2;
    const isRunning = svc.running;
    const svcYOffset = isRunning ? (i % 2 === 0 ? 0.8 : -0.8) : 0;
    const targetY = isRunning ? svcYOffset : Y_OFFLINE_SVC;
    nodes.push({
      id: `svc_${key}`, label: svc.label || key,
      type: isRunning ? 'service' : 'offline',
      pos: new THREE.Vector3(Math.cos(angle) * R_SVC, targetY, Math.sin(angle) * R_SVC),
      vel: new THREE.Vector3(),
      orbitRadius: R_SVC, orbitAngle: angle, orbitSpeed: 0.002, targetY,
      orbitParent: 'hub',
      internal: true, svcKey: key,
      resolvedUrl: svc.resolvedUrl || null, backendType: svc.backendType || null,
      meta: {
        desc: isRunning ? '● running' : '○ stopped',
        backend: svc.backendType || '',
        ports: svc.ports || '',
        stats: svc.stats ? `CPU ${svc.stats.cpu}  MEM ${svc.stats.memPerc}` : '',
      },
    });
    links.push({ from: 'hub', to: `svc_${key}` });
  });

  // ── Endpoints (Ring 1 — r=7) ───────────────────────────────────────────────
  // Ollama pinned at angle=0, 9router pinned at angle=π, others fill between.
  const eps = (selectableEndpointKeys || []);
  const ollamaKeys  = eps.filter(k => isOllamaKey(k, (dockerStatus?.endpoints || {})[k] || {}));
  const routerKeys  = eps.filter(k => is9RouterKey(k));
  const otherEpKeys = eps.filter(k => !ollamaKeys.includes(k) && !routerKeys.includes(k));

  const epAngles = {};
  ollamaKeys.forEach((k, i) => {
    epAngles[k] = (i / Math.max(ollamaKeys.length, 1)) * 0.6 - 0.3;  // cluster near 0
  });
  routerKeys.forEach((k, i) => {
    epAngles[k] = Math.PI + (i / Math.max(routerKeys.length, 1)) * 0.6 - 0.3;  // cluster near π
  });
  // Other endpoints fill the top/bottom quadrants
  otherEpKeys.forEach((k, i) => {
    epAngles[k] = (Math.PI / 2) + (i / Math.max(otherEpKeys.length, 1)) * Math.PI;
  });

  // Separate ollama-container endpoints (these ARE the model, not a separate endpoint)
  // from real endpoints like Ollama service and 9router. ollama-container models
  // should only appear as model nodes, not as duplicate green endpoint nodes.
  const realEps = eps.filter(key => {
    const ep = (dockerStatus?.endpoints || {})[key] || {};
    return ep.backendType !== 'ollama-container';
  });
  const ollamaContainerEps = eps.filter(key => {
    const ep = (dockerStatus?.endpoints || {})[key] || {};
    return ep.backendType === 'ollama-container';
  });

  realEps.forEach((key) => {
    const ep = (dockerStatus?.endpoints || {})[key] || {};
    const meta = allEndpointMeta?.[key] || {};
    const isLive = ep.live !== false;
    const angle = epAngles[key] ?? 0;
    const isExternal = ep.backendType === 'custom' || ep.type === 'custom' || is9RouterKey(key);
    const parentId = 'hub';
    const targetY = isLive ? Y_ACTIVE : Y_OFFLINE_EP;

    nodes.push({
      id: `ep_${key}`, label: meta.label || key,
      type: isLive ? 'endpoint' : 'offline',
      pos: new THREE.Vector3(Math.cos(angle) * R_ENDPOINT, targetY, Math.sin(angle) * R_ENDPOINT),
      vel: new THREE.Vector3(),
      orbitRadius: R_ENDPOINT, orbitAngle: angle, orbitSpeed: 0.0008, targetY,
      orbitParent: parentId,
      internal: !isExternal, epKey: key,
      meta: {
        desc: isLive ? '● live' : '○ offline',
        model: ep.model || '',
        type: meta.backendBadge || meta.backendType || 'custom',
        url: ep.resolvedUrl || '',
      },
    });
    links.push({ from: parentId, to: `ep_${key}` });

    // ── Model nodes — outward from the endpoint that serves them ────────────
    const modelList = getEndpointModels(key, ep, knownModels);
    const epNode = nodes[nodes.length - 1];
    const spread = Math.min(0.35, 1.2 / Math.max(modelList.length, 1));

    modelList.forEach(({ name, isDefault }, mi) => {
      const mTargetY = isDefault ? Y_ACTIVE : Y_OFFLINE_MOD;
      const shortLabel = name.split(':')[0].split('/').pop();
      const modelId = `model_${key}_${mi}`;
      nodes.push({
        id: modelId, label: shortLabel,
        type: isDefault ? 'model' : 'offline',
        ...radialPlacement(epNode, fanOffset(mi, modelList.length, spread), R_MODEL, mTargetY),
        modelName: name, isDefaultModel: isDefault,
        meta: { desc: isDefault ? '● active model' : '○ available', model: name },
      });
      links.push({ from: `ep_${key}`, to: modelId });
    });
  });

  // Ollama-container endpoints → model nodes only (no duplicate green endpoint)
  ollamaContainerEps.forEach((key, i) => {
    const ep = (dockerStatus?.endpoints || {})[key] || {};
    const meta = allEndpointMeta?.[key] || {};
    // Hang the model off whatever serves it (the Ollama service node), not the hub.
    const parentNode = findProviderServiceNode(nodes, ep)
      ?? nodes.find(n => n.id.startsWith('ep_') && isOllamaKey(n.epKey || '', {}));
    const parentId = parentNode?.id ?? 'hub';
    const isLive = ep.live !== false;
    const modelName = ep.model || meta.label || key;
    const shortLabel = modelName.split(':')[0].split('/').pop();
    const siblings = ollamaContainerEps.length;
    nodes.push({
      id: `model_${key}_0`, label: shortLabel,
      type: isLive ? 'model' : 'offline',
      ...radialPlacement(
        parentNode ?? { id: 'hub', orbitAngle: (i / Math.max(siblings, 1)) * Math.PI * 2 },
        parentNode ? fanOffset(i, siblings, 0.3) : 0,
        R_MODEL, isLive ? Y_ACTIVE : Y_OFFLINE_MOD,
      ),
      modelName, isDefaultModel: true,
      meta: { desc: isLive ? '● active model' : '○ available', model: modelName },
    });
    links.push({ from: parentId, to: `model_${key}_0` });
  });

  // ── Sessions (outermost ring) — outward from the model they talk to ──────
  const recent = (sessions || []).slice(0, 10);
  const parentOf = (sess) => {
    const defaultModelNode = nodes.find(n => n.id.startsWith(`model_${sess.endpoint}_`) && n.isDefaultModel);
    return defaultModelNode ?? nodes.find(n => n.id === `ep_${sess.endpoint}`) ?? nodes[0];
  };
  const sessionParents = recent.map(parentOf);
  recent.forEach((s, i) => {
    const parentNode = sessionParents[i];
    const siblingCount = sessionParents.filter(p => p === parentNode).length;
    const k = sessionParents.slice(0, i).filter(p => p === parentNode).length;
    const expColor = EXPERIENCE_NODE_COLOR[s.experience] ?? EXPERIENCE_NODE_COLOR.default;
    const sessionY = (i % 3 - 1) * 1.2;
    nodes.push({
      id: `sess_${s.id}`, label: s.name || `Session ${i + 1}`,
      type: 'session', sessionId: s.id,
      ...radialPlacement(parentNode, fanOffset(k, siblingCount, 0.22), R_SESSION, sessionY),
      customHex: expColor.hex, customGlow: expColor.glow, customEmissive: expColor.emissive,
      meta: {
        desc: `${s.messageCount || 0} messages`,
        experience: s.experience || '',
        date: s.updatedAt ? new Date(s.updatedAt).toLocaleDateString() : '',
      },
    });
    links.push({ from: parentNode.id, to: `sess_${s.id}` });
  });

  return { nodes, links };
}
