// The imperative three.js side of LiminalDashboard: builds the scene into `mount`,
// runs the animation loop and pointer handling, and returns the cleanup function.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { physicsStep } from './physics.js';
import { TYPE_CFG, getGlowTex, hexNumToRgbStr } from './theme.js';

export function mountScene(mount, { graphData, liveStateRef, sceneRef, setSelected, setHovered }) {
  let W = mount.clientWidth;
  let H = mount.clientHeight;

  // ── Renderer ──────────────────────────────────────────────────
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(W, H);
  renderer.setClearColor(0x08090f, 1);
  mount.appendChild(renderer.domElement);

  // ── Scene ─────────────────────────────────────────────────────
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x08090f, 0.016);

  // ── Camera ────────────────────────────────────────────────────
  const camera = new THREE.PerspectiveCamera(52, W / H, 0.1, 400);
  camera.position.set(0, 28, 22);  // ~52° elevation — horizontal disk reads clearly

  // ── Controls ──────────────────────────────────────────────────
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping  = true;
  controls.dampingFactor  = 0.055;
  controls.minDistance    = 4;
  controls.maxDistance    = 100;
  controls.autoRotate     = true;
  controls.autoRotateSpeed = 0.35;

  // ── Lights ────────────────────────────────────────────────────
  scene.add(new THREE.AmbientLight(0x111828, 3));
  const keyL = new THREE.PointLight(0x5b8cff, 4, 60);
  keyL.position.set(0, 10, 4);
  scene.add(keyL);
  const fillL = new THREE.PointLight(0xc298e0, 2, 25);
  fillL.position.set(-10, -4, 6);
  scene.add(fillL);
  const rimL = new THREE.PointLight(0x89c97f, 1.5, 20);
  rimL.position.set(8, 2, -8);
  scene.add(rimL);

  // ── Starfield ─────────────────────────────────────────────────
  {
    const N = 3500;
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
    const starColors = [
      [0.6, 0.7, 1.0], [0.8, 0.6, 1.0], [0.5, 0.8, 0.9], [1.0, 1.0, 1.0],
    ];
    for (let i = 0; i < N; i++) {
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      const r  = 85 + Math.random() * 55;
      pos[i*3]   = r * Math.sin(ph) * Math.cos(th);
      pos[i*3+1] = r * Math.sin(ph) * Math.sin(th);
      pos[i*3+2] = r * Math.cos(ph);
      const c = starColors[Math.floor(Math.random() * starColors.length)];
      col[i*3] = c[0]; col[i*3+1] = c[1]; col[i*3+2] = c[2];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color',    new THREE.BufferAttribute(col, 3));
    const mat = new THREE.PointsMaterial({
      size: 0.22, sizeAttenuation: true, vertexColors: true,
      transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false,
    });
    scene.add(new THREE.Points(geo, mat));
  }

  // No flat planes — nodes exist as a volumetric 3D network in deep space.

  // ── Nodes + Sprites ───────────────────────────────────────────
  const { nodes, links } = graphData;
  const nodeMap  = new Map(nodes.map(n => [n.id, n]));
  const allMeshes = [];
  const spriteList = [];
  const sphereGeos = new Map();

  function getGeo(r) {
    const k = r.toFixed(2);
    if (!sphereGeos.has(k)) sphereGeos.set(k, new THREE.SphereGeometry(r, 32, 24));
    return sphereGeos.get(k);
  }

  for (const node of nodes) {
    const cfg = TYPE_CFG[node.type] ?? TYPE_CFG.offline;
    // Session nodes use their experience color if available
    const nodeHex      = node.customHex      ?? cfg.hex;
    const nodeEmissive = node.customEmissive ?? cfg.emissive;
    const nodeGlow     = node.customGlow     ?? cfg.glowHex;

    const mat = new THREE.MeshPhongMaterial({
      color: nodeHex,
      emissive: nodeEmissive,
      emissiveIntensity: node.type === 'hub' ? 1.2 : 0.65,
      shininess: 120,
      transparent: true,
      opacity: node.type === 'offline' ? 0.38 : 0.95,
    });
    const mesh = new THREE.Mesh(getGeo(cfg.radius), mat);
    mesh.position.copy(node.pos);
    mesh.userData.nodeId = node.id;
    scene.add(mesh);
    allMeshes.push(mesh);
    node._mesh = mesh;
    node._mat  = mat;


    const spMat = new THREE.SpriteMaterial({
      map: getGlowTex(nodeGlow),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      opacity: node.type === 'hub' ? 0.7 : 0.45,
    });
    const sprite = new THREE.Sprite(spMat);
    const sz = cfg.radius * (node.type === 'hub' ? 6.5 : 5.0);
    sprite.scale.set(sz, sz, 1);
    sprite.position.copy(node.pos);
    scene.add(sprite);
    spriteList.push({ sprite, node, spMat });
  }

  // ── Link lines ────────────────────────────────────────────────
  const linkObjects = [];
  for (const link of links) {
    const src = nodeMap.get(link.from);
    const tgt = nodeMap.get(link.to);
    if (!src || !tgt) continue;
    const srcCfg = TYPE_CFG[src.type] ?? TYPE_CFG.offline;
    const pts = [src.pos.clone(), tgt.pos.clone()];
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({
      color: srcCfg.hex,
      transparent: true,
      opacity: 0.2,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    scene.add(line);
    linkObjects.push({ line, geo, mat, src, tgt });
  }

  // ── Label canvas overlay ──────────────────────────────────────
  const labelCv = document.createElement('canvas');
  Object.assign(labelCv.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
  labelCv.width  = W;
  labelCv.height = H;
  mount.appendChild(labelCv);
  const lctx = labelCv.getContext('2d');

  // ── Raycaster ─────────────────────────────────────────────────
  const raycaster = new THREE.Raycaster();
  const pointer   = new THREE.Vector2();
  let _hovId = null;

  function nodeAtEvent(e) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x =  ((e.clientX - rect.left) / rect.width)  * 2 - 1;
    pointer.y = -((e.clientY - rect.top)  / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(allMeshes);
    return hits.length ? nodeMap.get(hits[0].object.userData.nodeId) ?? null : null;
  }

  function handleClick(e) {
    const n = nodeAtEvent(e);
    setSelected(n ?? null);
    controls.autoRotate = !n;
  }

  function handleMouseMove(e) {
    const n = nodeAtEvent(e);
    const id = n?.id ?? null;
    if (id !== _hovId) {
      _hovId = id;
      setHovered(n ?? null);
      renderer.domElement.style.cursor = n ? 'pointer' : 'default';
    }
  }

  renderer.domElement.addEventListener('click', handleClick);
  renderer.domElement.addEventListener('mousemove', handleMouseMove);

  // ── Resize ────────────────────────────────────────────────────
  const ro = new ResizeObserver(() => {
    W = mount.clientWidth;
    H = mount.clientHeight;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    renderer.setSize(W, H);
    labelCv.width  = W;
    labelCv.height = H;
  });
  ro.observe(mount);

  // ── Animation ─────────────────────────────────────────────────
  const projVec = new THREE.Vector3();
  let frame = 0, rafId;

  function animate() {
    rafId = requestAnimationFrame(animate);
    frame++;

    physicsStep(nodes, links, nodeMap);

    const t = frame * 0.016;

    // Read live state (no re-render needed — just ref reads)
    const live = liveStateRef.current;

    // Build a set of "active" node IDs — session nodes that are streaming,
    // pending reply, or have errors. Their ancestor chain also glows.
    const activeNodeIds = new Set();
    for (const n of nodes) {
      if (!n.sessionId) continue;
      const isStreaming = live.activeSessionId === n.sessionId && live.loading;
      const isPending  = live.pendingReply.has(n.sessionId);
      const isError    = live.errors.has(n.sessionId);
      if (isStreaming || isPending || isError) {
        activeNodeIds.add(n.id);
        // Walk the link chain upward to mark ancestors as active too
        let current = n.id;
        for (const link of links) {
          if (link.to === current) { activeNodeIds.add(link.from); current = link.from; }
        }
      }
    }

    for (const n of nodes) {
      n._mesh.position.copy(n.pos);
      const isHov = n.id === _hovId;
      const isLive = activeNodeIds.has(n.id);
      const isStreaming = n.sessionId && live.activeSessionId === n.sessionId && live.loading;
      const isError = n.sessionId && live.errors.has(n.sessionId);

      // Scale: hover=1.3, streaming=1.15 pulse, normal=1.0
      let targetScale = 1.0;
      if (isHov) targetScale = 1.3;
      else if (isStreaming) targetScale = 1.05 + 0.1 * Math.sin(t * 4);
      else if (isLive) targetScale = 1.08;
      n._mesh.scale.lerp(new THREE.Vector3(targetScale, targetScale, targetScale), 0.12);

      // Emissive boost for active nodes
      if (n._mat && isLive && !isError) {
        n._mat.emissiveIntensity = 0.8 + 0.3 * Math.sin(t * 3);
      } else if (n._mat && isError) {
        n._mat.emissiveIntensity = 0.5 + 0.5 * Math.sin(t * 6);
      } else if (n._mat) {
        n._mat.emissiveIntensity = n.type === 'hub' ? 1.2 : 0.65;
      }
    }

    for (const { sprite, node, spMat } of spriteList) {
      sprite.position.copy(node.pos);
      const isLive = activeNodeIds.has(node.id);
      const pulse = 0.88 + 0.12 * Math.sin(t * 1.8 + node.pos.x * 0.4);
      const baseOp = node.type === 'hub' ? 0.72 : (node.type === 'offline' ? 0.12 : 0.42);
      const hovBoost = node.id === _hovId ? 0.3 : 0;
      const liveBoost = isLive ? 0.25 : 0;
      spMat.opacity = (baseOp + hovBoost + liveBoost) * pulse;
    }

    keyL.intensity = 3.5 + 0.8 * Math.sin(t * 0.6);

    // Link lines: glow bright when data is flowing between the connected nodes
    for (const { geo, mat: linkMat, src, tgt } of linkObjects) {
      const pos = geo.getAttribute('position');
      pos.setXYZ(0, src.pos.x, src.pos.y, src.pos.z);
      pos.setXYZ(1, tgt.pos.x, tgt.pos.y, tgt.pos.z);
      pos.needsUpdate = true;

      const srcActive = activeNodeIds.has(src.id);
      const tgtActive = activeNodeIds.has(tgt.id);
      if (srcActive && tgtActive) {
        // Data flowing — bright pulsing glow
        linkMat.opacity = 0.5 + 0.3 * Math.sin(t * 4 + src.pos.x);
        linkMat.color.setHex(0x00ffaa);
      } else if (srcActive || tgtActive) {
        linkMat.opacity = 0.3;
        linkMat.color.setHex(0x5b8cff);
      } else {
        linkMat.opacity = 0.12;
        const srcCfg = TYPE_CFG[src.type] ?? TYPE_CFG.offline;
        linkMat.color.setHex(srcCfg.hex);
      }
    }

    controls.update();
    renderer.render(scene, camera);

    // ── Label pass ──────────────────────────────────────────────
    lctx.clearRect(0, 0, W, H);
    for (const n of nodes) {
      projVec.copy(n.pos).project(camera);
      if (projVec.z > 1) continue;
      const px = ( projVec.x * 0.5 + 0.5) * W;
      const py = (-projVec.y * 0.5 + 0.5) * H;
      const cfg = TYPE_CFG[n.type] ?? TYPE_CFG.offline;
      const isHov = n.id === _hovId;
      const off = (cfg.radius + 0.25) * (H / (2 * Math.tan((Math.PI * 58) / 360) * (n.pos.distanceTo(camera.position))));
      const labelY = py + off + 4;

      lctx.font = isHov || n.type === 'hub'
        ? '700 12px "Inter", system-ui, sans-serif'
        : '400 10px "Inter", system-ui, sans-serif';
      lctx.textAlign = 'center';
      lctx.textBaseline = 'top';

      const color = hexNumToRgbStr(cfg.hex);
      lctx.fillStyle = 'rgba(0,0,0,0.65)';
      lctx.fillText(n.label, px + 1, labelY + 1);
      lctx.fillStyle = isHov ? '#fff' : color;
      lctx.fillText(n.label, px, labelY);

      if (isHov && n.meta?.desc) {
        lctx.font = '400 9px "Inter", system-ui, sans-serif';
        lctx.fillStyle = 'rgba(200,210,230,0.75)';
        lctx.fillText(n.meta.desc, px, labelY + 14);
      }
    }
  }

  animate();
  sceneRef.current = { renderer, scene, camera, controls, _nodeMap: nodeMap };

  return () => {
    cancelAnimationFrame(rafId);
    ro.disconnect();
    renderer.domElement.removeEventListener('click', handleClick);
    renderer.domElement.removeEventListener('mousemove', handleMouseMove);
    controls.dispose();
    for (const [, geo] of sphereGeos) geo.dispose();
    renderer.dispose();
    if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement);
    if (mount.contains(labelCv)) mount.removeChild(labelCv);
  };
}
