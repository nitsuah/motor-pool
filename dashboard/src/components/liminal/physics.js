import * as THREE from 'three';

// ── Orbital physics ───────────────────────────────────────────────────────────
// Each node orbits its parent (orbitParent) at orbitRadius, not the origin.
// Active nodes float near y=0; inactive nodes sink below.
const _tmp  = new THREE.Vector3();
const _tmpB = new THREE.Vector3();
export function physicsStep(nodes, links, linkMap, dt = 0.016) {
  const K_ORBIT      = 0.12;
  const K_GRAV_ACT   = 0.35;
  const K_GRAV_INACT = 0.20;
  const K_REP        = 4.0;
  const DAMP         = 0.82;

  for (const n of nodes) {
    if (n.fixed) continue;

    let px = 0, pz = 0;
    if (n.radialParent !== undefined) {
      // Hierarchy nodes ride their parent's bearing on their own ring around the hub.
      const rp = n.radialParent ? linkMap.get(n.radialParent) : null;
      if (rp && !rp.fixed) n.orbitAngle = (rp.orbitAngle ?? 0) + (n.radialOffset ?? 0);
    } else {
      // Advance orbital angle (very slow)
      n.orbitAngle = (n.orbitAngle ?? 0) + (n.orbitSpeed ?? 0);
      // Find parent position — orbit around parent, not origin
      const parent = n.orbitParent ? linkMap.get(n.orbitParent) : null;
      px = parent ? parent.pos.x : 0;
      pz = parent ? parent.pos.z : 0;
    }

    // Target XZ position = parent position + orbital offset
    const tx = px + Math.cos(n.orbitAngle) * (n.orbitRadius ?? 0);
    const tz = pz + Math.sin(n.orbitAngle) * (n.orbitRadius ?? 0);
    n.vel.x += (tx - n.pos.x) * K_ORBIT;
    n.vel.z += (tz - n.pos.z) * K_ORBIT;

    // Y gravity
    const ty = n.targetY ?? 0;
    const K_G = ty < 0 ? K_GRAV_INACT : K_GRAV_ACT;
    n.vel.y += (ty - n.pos.y) * K_G;
  }

  // Short-range XZ repulsion between nearby nodes
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    if (a.fixed) continue;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      _tmpB.set(a.pos.x - b.pos.x, 0, a.pos.z - b.pos.z);
      const d = Math.max(_tmpB.length(), 0.4);
      if (d > 3.5) continue;
      const f = K_REP / (d * d);
      _tmpB.normalize().multiplyScalar(f);
      a.vel.x += _tmpB.x; a.vel.z += _tmpB.z;
      if (!b.fixed) { b.vel.x -= _tmpB.x; b.vel.z -= _tmpB.z; }
    }
  }

  for (const n of nodes) {
    if (n.fixed) continue;
    n.vel.multiplyScalar(DAMP);
    n.pos.addScaledVector(n.vel, dt);
    if ((n.targetY ?? 0) < 0) n.pos.y = Math.max(n.pos.y, (n.targetY ?? 0) - 3);
  }
}
