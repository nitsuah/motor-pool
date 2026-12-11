// Colours and sizes per node type / experience, and the cached glow textures.
import * as THREE from 'three';

// ── Experience → session color map ───────────────────────────────────────────
export const EXPERIENCE_NODE_COLOR = {
  safechat:   { hex: 0x00e5ff, glow: '#00e5ff', emissive: 0x003344 },
  nemoclaw:   { hex: 0xff4d6d, glow: '#ff4d6d', emissive: 0x440011 },
  creative:   { hex: 0xf472b6, glow: '#f472b6', emissive: 0x440030 },
  research:   { hex: 0x60a5fa, glow: '#60a5fa', emissive: 0x001144 },
  assistant:  { hex: 0xa78bfa, glow: '#a78bfa', emissive: 0x1a0044 },
  code:       { hex: 0x34d399, glow: '#34d399', emissive: 0x003322 },
  default:    { hex: 0xe0a073, glow: '#e0a073', emissive: 0x3d1a00 },
};

// ── Node type config ──────────────────────────────────────────────────────────
// endpoint = green (live connected router/container); model = purple (AI models)
export const TYPE_CFG = {
  hub:      { radius: 1.35, hex: 0x5b8cff, glowHex: '#5b8cff', emissive: 0x0c1a60, label: 'Hub' },
  service:  { radius: 0.55, hex: 0x89c97f, glowHex: '#89c97f', emissive: 0x0d2d15, label: 'Service' },
  endpoint: { radius: 0.52, hex: 0x6dcc82, glowHex: '#6dcc82', emissive: 0x0a2e14, label: 'Endpoint' },
  model:    { radius: 0.42, hex: 0xc298e0, glowHex: '#c298e0', emissive: 0x2a0d44, label: 'Model' },
  session:  { radius: 0.38, hex: 0xe0a073, glowHex: '#e0a073', emissive: 0x3d1a00, label: 'Session' },
  offline:  { radius: 0.42, hex: 0x2e2e42, glowHex: '#2e2e42', emissive: 0x080810, label: 'Offline' },
};

export function hexNumToRgbStr(hex) {
  return `rgb(${(hex >> 16) & 0xff},${(hex >> 8) & 0xff},${hex & 0xff})`;
}

// Glow texture cache (radial gradient canvas → Three texture)
const _glowCache = new Map();
export function getGlowTex(hexStr) {
  if (_glowCache.has(hexStr)) return _glowCache.get(hexStr);
  const sz = 128, half = sz / 2;
  const cv = document.createElement('canvas');
  cv.width = cv.height = sz;
  const c = cv.getContext('2d');
  const g = c.createRadialGradient(half, half, 0, half, half, half);
  g.addColorStop(0,    hexStr + 'dd');
  g.addColorStop(0.2,  hexStr + '88');
  g.addColorStop(0.6,  hexStr + '22');
  g.addColorStop(1,    hexStr + '00');
  c.fillStyle = g;
  c.fillRect(0, 0, sz, sz);
  const tex = new THREE.CanvasTexture(cv);
  _glowCache.set(hexStr, tex);
  return tex;
}
