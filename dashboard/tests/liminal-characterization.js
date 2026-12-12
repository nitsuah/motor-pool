/**
 * Characterization of LiminalDashboard: hook order and dependency lists, the
 * rendered element tree, the three.js scene it builds and animates, pointer
 * handling, in-place status restyle, and cleanup.
 *
 * React, the WebGL renderer, OrbitControls and the DOM are stand-ins; three.js
 * maths and scene objects are real. Expected values in
 * fixtures/liminal-characterization.json were recorded before the component was
 * split into components/liminal/. Re-record only for an intended change:
 *   CHAR_RECORD=1 node tests/liminal-characterization.js
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/utils';

process.env.TZ = 'UTC';
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'liminal-characterization.json');
const REAL_THREE = import.meta.resolve('three');

const STUBS = {
  'stub:react': `
    const h = (name) => (...args) => globalThis.__react[name](...args);
    export const useState = h('useState');
    export const useRef = h('useRef');
    export const useMemo = h('useMemo');
    export const useCallback = h('useCallback');
    export const useEffect = h('useEffect');
    export default { useState, useRef, useMemo, useCallback, useEffect };
  `,
  'stub:jsx': `
    export const Fragment = 'Fragment';
    export const jsx = (type, props, key) => ({ type: typeof type === 'function' ? type.name : type, key, props });
    export const jsxs = jsx;
  `,
  'stub:three': `
    export * from ${JSON.stringify(REAL_THREE)};
    export const WebGLRenderer = globalThis.__FakeRenderer;
  `,
  'stub:orbit': 'export const OrbitControls = globalThis.__FakeControls;',
  'stub:service-detail': 'export default function ServiceDetail() { return null; }',
};

registerHooks({
  resolve(specifier, context, next) {
    let stub = null;
    if (specifier === 'react') stub = 'stub:react';
    else if (specifier === 'react/jsx-runtime') stub = 'stub:jsx';
    else if (specifier === 'three') stub = 'stub:three';
    else if (specifier.endsWith('OrbitControls.js')) stub = 'stub:orbit';
    else if (specifier.endsWith('ServiceDetail.jsx')) stub = 'stub:service-detail';
    return stub ? { url: stub, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (STUBS[url]) return { format: 'module', source: STUBS[url], shortCircuit: true };
    if (url.endsWith('.jsx')) {
      const path = fileURLToPath(url);
      const out = transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic', development: false } });
      return { format: 'module', source: out.code, shortCircuit: true };
    }
    return next(url, context);
  },
});

// ---- DOM / WebGL stand-ins --------------------------------------------------------
const log = [];
const r3 = (n) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 + 0 : n);
let canvases = [];
function fakeCanvas() {
  const calls = [];
  const ctx = new Proxy({}, {
    get: (_t, name) => (...args) => {
      calls.push([name, ...args.map(r3)]);
      return name === 'createRadialGradient' ? { addColorStop: (...a) => calls.push(['addColorStop', ...a]) } : undefined;
    },
    set: (_t, name, value) => {
      calls.push([`=${String(name)}`, typeof value === 'object' ? 'gradient' : value]);
      return true;
    },
  });
  const canvas = { style: {}, width: 0, height: 0, calls, getContext: () => ctx };
  canvases.push(canvas);
  return canvas;
}
globalThis.window = { devicePixelRatio: 3 };
globalThis.document = { createElement: (tag) => { assert.equal(tag, 'canvas'); return fakeCanvas(); } };

let frames = [];
let frameId = 0;
globalThis.requestAnimationFrame = (fn) => { fn.id = ++frameId; frames.push(fn); return fn.id; };
globalThis.cancelAnimationFrame = (id) => {
  log.push(['cancelAnimationFrame', id]);
  frames = frames.filter(fn => fn.id !== id);
};
let resize;
globalThis.ResizeObserver = class {
  constructor(fn) { resize = fn; }
  observe() { log.push(['observe']); }
  disconnect() { log.push(['disconnect']); }
};

let renderer;
let rendered;
globalThis.__FakeRenderer = class {
  constructor(options) {
    renderer = this;
    this.listeners = {};
    log.push(['renderer', options]);
    this.domElement = {
      style: {},
      addEventListener: (type, fn) => { this.listeners[type] = fn; log.push(['listen', type]); },
      removeEventListener: (type, fn) => log.push(['unlisten', type, this.listeners[type] === fn]),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
  }
  setPixelRatio(v) { log.push(['pixelRatio', v]); }
  setSize(w, h) { log.push(['size', w, h]); }
  setClearColor(...a) { log.push(['clearColor', ...a]); }
  render(scene, camera) {
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    rendered = { scene, camera };
  }
  dispose() { log.push(['renderer.dispose']); }
};
let controls;
globalThis.__FakeControls = class {
  constructor(camera) { controls = this; this.camera = camera; }
  update() { this.camera.lookAt(0, 0, 0); }
  dispose() { log.push(['controls.dispose']); }
};

const children = [];
const mount = {
  clientWidth: 800,
  clientHeight: 600,
  appendChild: (c) => children.push(c),
  removeChild: (c) => { children.splice(children.indexOf(c), 1); log.push(['removeChild']); },
  contains: (c) => children.includes(c),
};

// ---- a minimal hooks runtime ------------------------------------------------------------
let slots = [];
let cursor = 0;
let hookTrace = [];
let pending = [];
const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
function memo(kind, fn, deps) {
  const i = cursor++;
  hookTrace.push({ kind, deps });
  if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { deps, value: fn() };
  return slots[i].value;
}
globalThis.__react = {
  useState(initial) {
    const i = cursor++;
    hookTrace.push({ kind: 'useState' });
    slots[i] ??= { value: initial };
    return [slots[i].value, (v) => { slots[i].value = v; }];
  },
  useRef(initial) {
    const i = cursor++;
    hookTrace.push({ kind: 'useRef' });
    slots[i] ??= { value: { current: initial } };
    return slots[i].value;
  },
  useMemo: (fn, deps) => memo('useMemo', fn, deps),
  useCallback: (fn, deps) => memo('useCallback', () => fn, deps),
  useEffect(fn, deps) {
    const i = cursor++;
    hookTrace.push({ kind: 'useEffect', deps });
    if (!slots[i] || changed(slots[i].deps, deps)) pending.push({ i, fn, deps });
  },
};

const { default: LiminalDashboard } = await import('../src/components/LiminalDashboard.jsx');

const calls = [];
const spy = (name) => (...args) => calls.push([name, ...args]);
const sessions = Array.from({ length: 12 }, (_, i) => ({
  id: `s${i + 1}`,
  name: i === 4 ? '' : `Session ${i + 1}`,
  endpoint: ['primary', '9router', 'multi', 'docker_runner', 'missing'][i % 5],
  experience: ['safechat', 'research', 'code', 'creative', 'unknown'][i % 5],
  messageCount: i,
  updatedAt: i % 4 === 0 ? null : '2026-01-15T12:00:00Z',
}));
const props = {
  systemServices: { services: {
    ollama: { label: 'Ollama', running: true, backendType: 'ollama-container', ports: '8081:8080', resolvedUrl: 'http://ollama', stats: { cpu: '1%', memPerc: '2%' } },
    nemoclaw: { label: 'NemoClaw', running: false, backendType: 'sandbox' },
    bb_mcp: { running: true },
  } },
  dockerStatus: { endpoints: {
    primary: { backendType: 'ollama-container', model: 'llama3.2:3b', resolvedUrl: 'http://ollama', live: true },
    docker_runner: { backendType: 'docker-runner', model: 'ai/qwen:latest', live: false },
    '9router': { type: 'custom', defaultModel: 'MAX', live: true },
    box_local_20128: { backendType: 'custom' },
    multi: { backendType: 'openai', models: ['org/alpha:1', 'beta'], model: 'beta' },
    myollama: { backendType: 'ollama', model: 'tiny' },
    spare: { backendType: 'ollama-container', live: false },
  } },
  sessions,
  allEndpointMeta: { primary: { label: 'Primary' }, '9router': { label: '9router', backendBadge: 'router' }, multi: { backendType: 'openai' } },
  selectableEndpointKeys: ['primary', 'docker_runner', '9router', 'box_local_20128', 'multi', 'myollama', 'spare'],
  knownModels: [{ epKey: '9router', id: 'MAX' }, { endpoint: '9router', name: 'FAST' }, { epKey: 'other', id: 'x' }],
  runningServices: 2,
  totalServices: 3,
  wsConnected: true,
  onSelectSession: spy('selectSession'),
  onCreateSession: spy('createSession'),
  selectedExperience: 'research',
  EXPERIENCE_META: { research: { icon: 'R', name: 'Research', description: 'd1' }, code: { icon: 'C', name: 'Code', description: 'd2' } },
  onRunServiceAction: spy('serviceAction'),
  serviceActionsInFlight: {},
  modelPulls: {},
  onPullModel: spy('pull'),
  activeSessionId: 's1',
  loading: true,
  sessionPendingReply: new Set(['s2']),
  sessionErrors: new Set(['s3']),
};

function describe(value, seen = props) {
  if (typeof value === 'function') return 'fn';
  if (value === null || typeof value !== 'object') return r3(value);
  const prop = Object.keys(seen).find(k => seen[k] === value);
  if (prop) return `<prop ${prop}>`;
  if (value instanceof Set) return `<set ${[...value]}>`;
  if (Array.isArray(value)) return value.map(v => describe(v, seen));
  if (value.pos && value.id) return `<node ${value.id} ${value.type}>`;
  if (value.nodes && value.links) return '<graph>';
  if ('current' in value) return '<ref>';
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, describe(v, seen)]));
}

let tree;
let trace;
function render(p) {
  cursor = 0;
  hookTrace = [];
  tree = LiminalDashboard(p);
  trace = hookTrace.map(({ kind, deps }) => (deps ? { kind, deps: deps.map(d => describe(d, p)) } : { kind }));
  (function attach(el) {
    if (Array.isArray(el)) return el.forEach(attach);
    if (!el || typeof el !== 'object') return;
    if (el.props?.ref) el.props.ref.current = mount;
    attach(el.props?.children);
  })(tree);
}
const cleanups = new Map();
function flushEffects() {
  const ran = [];
  for (const { i, fn, deps } of pending.splice(0)) {
    cleanups.get(i)?.();
    cleanups.set(i, fn());
    slots[i] = { deps };
    ran.push(i);
  }
  return ran;
}

let seed = 42;
Math.random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };

const vec = (v) => [r3(v.x), r3(v.y), r3(v.z)];
function object(o) {
  const m = o.material;
  const positions = o.geometry?.getAttribute?.('position');
  return {
    type: o.type,
    id: o.userData.nodeId,
    pos: vec(o.position),
    scale: vec(o.scale),
    ...(o.isLight ? { color: o.color.getHex(), intensity: r3(o.intensity) } : {}),
    ...(m ? { mat: [m.type, m.color?.getHex(), m.emissive?.getHex(), r3(m.opacity), r3(m.emissiveIntensity)] } : {}),
    ...(o.type === 'Mesh' ? { radius: o.geometry.parameters.radius } : {}),
    ...(o.type === 'Line' ? { line: Array.from(positions.array, r3) } : {}),
    ...(o.type === 'Points' ? { count: positions.count, sample: Array.from(positions.array.slice(0, 12), r3) } : {}),
  };
}
const sceneSummary = () => ({
  fog: [rendered.scene.fog.color.getHex(), rendered.scene.fog.density],
  camera: [rendered.camera.fov, rendered.camera.aspect, ...vec(rendered.camera.position)],
  controls: Object.fromEntries(Object.entries(controls).filter(([k]) => k !== 'camera')),
  objects: rendered.scene.children.map(object),
});
const step = (n) => { for (let i = 0; i < n; i++) frames.shift()(); };
const labelCanvas = () => children.find(c => c.calls);
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

const record = {};

// first mount
render(props);
record.hooks = trace;
record.initialTree = describe(tree);
record.effectsOnMount = flushEffects();
step(1);
record.sceneEarly = sceneSummary();
record.glowTextures = canvases.filter(c => c.calls.some(x => x[0] === 'createRadialGradient')).map(c => sha(c.calls));
step(59);
labelCanvas().calls.length = 0;
step(1);
record.sceneLater = sceneSummary();
record.labels = [...labelCanvas().calls];

// resize
mount.clientWidth = 640;
mount.clientHeight = 400; // a different aspect ratio, so a missing camera update shows
log.length = 0;
resize();
record.resize = {
  overlay: [labelCanvas().width, labelCanvas().height],
  aspect: r3(rendered.camera.aspect),
  projection: rendered.camera.projectionMatrix.elements.map(r3),
  renderer: [...log],
};
mount.clientWidth = 800;
mount.clientHeight = 600;
resize();

// pointer: hover then click selected nodes, re-rendering the panel each time
function screenPos(id) {
  const mesh = rendered.scene.children.find(o => o.userData.nodeId === id);
  const v = mesh.position.clone().project(rendered.camera);
  return { clientX: (v.x * 0.5 + 0.5) * 800, clientY: (-v.y * 0.5 + 0.5) * 600 };
}
record.selections = {};
const ids = rendered.scene.children.map(o => o.userData.nodeId).filter(Boolean);
const wanted = ['hub', 'svc_ollama', 'svc_nemoclaw', 'ep_9router', ids.find(i => i.startsWith('model_')), 'sess_s1'];
for (const id of wanted) {
  step(1);
  renderer.listeners.mousemove(screenPos(id));
  labelCanvas().calls.length = 0;
  step(1);
  const hoverLabels = sha(labelCanvas().calls);
  renderer.listeners.click(screenPos(id));
  render(props);
  const rerun = flushEffects();
  record.selections[id] = { hoverLabels, cursor: renderer.domElement.style.cursor, autoRotate: controls.autoRotate, rerun, hooks: trace.map(t => t.kind), tree: describe(tree) };
}

// panel buttons
function find(el, className) {
  if (Array.isArray(el)) return el.map(c => find(c, className)).find(Boolean);
  if (!el || typeof el !== 'object') return undefined;
  return el.props?.className === className ? el : find(el.props?.children, className);
}
find(tree, 'liminal-panel-action').props.onClick();
render(props);
record.openSession = { calls: calls.splice(0), panelClosed: !find(tree, 'liminal-panel') };
renderer.listeners.click(screenPos('hub'));
render(props);
controls.autoRotate = false;
find(tree, 'liminal-panel-close').props.onClick();
render(props);
record.closePanel = { panelClosed: !find(tree, 'liminal-panel'), autoRotate: controls.autoRotate };
renderer.listeners.click(screenPos('hub'));
render(props);
assert.ok(find(tree, 'liminal-panel'), 'a node must be selected before clicking empty space');
controls.autoRotate = false;
renderer.listeners.click({ clientX: 1, clientY: 1 });
render(props);
record.clickEmpty = { panelClosed: !find(tree, 'liminal-panel'), autoRotate: controls.autoRotate };

// status-only change: restyle in place, no scene rebuild
const scene = rendered.scene;
const restarted = {
  ...props,
  systemServices: { services: { ...props.systemServices.services, nemoclaw: { ...props.systemServices.services.nemoclaw, running: true } } },
  loading: false,
};
log.length = 0;
render(restarted);
const restyleEffects = flushEffects();
step(5);
record.restyle = { effects: restyleEffects, sameScene: rendered.scene === scene, log: [...log], scene: sha(sceneSummary()), nemoclaw: object(scene.children.find(o => o.userData.nodeId === 'svc_nemoclaw')) };

// topology change: cleanup then rebuild
log.length = 0;
const oldFrames = [...frames];
assert.ok(oldFrames.length, 'the running scene should have a frame queued');
render({ ...restarted, sessions: sessions.slice(1) });
const rebuildEffects = flushEffects();
assert.ok(oldFrames.every(fn => !frames.includes(fn)), 'cleanup left an old animation frame queued');
step(3);
record.rebuild = { effects: rebuildEffects, log: [...log], scene: sha(sceneSummary()), objects: rendered.scene.children.length };

// unmount
log.length = 0;
for (const cleanup of cleanups.values()) cleanup?.();
record.unmount = { log: [...log], leftInMount: children.length };

// empty inputs
slots = [];
cleanups.clear();
canvases = [];
frames = [];
pending = [];
render({});
flushEffects();
step(2);
record.empty = { tree: describe(tree, {}), scene: sha(sceneSummary()), objects: rendered.scene.children.length };

const actual = JSON.parse(JSON.stringify(record));
if (process.env.CHAR_RECORD === '1') {
  mkdirSync(dirname(FIXTURE), { recursive: true });
  writeFileSync(FIXTURE, `${JSON.stringify(actual)}\n`);
  console.log(`recorded ${FIXTURE}`);
} else {
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  for (const key of Object.keys(expected)) assert.deepEqual(actual[key], expected[key], `characterization mismatch: ${key}`);
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
  console.log('liminal-characterization: ok');
}
