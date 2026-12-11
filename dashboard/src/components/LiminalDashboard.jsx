/**
 * LiminalDashboard — 3D force-directed mind map of motor-pool's live system state.
 * Nodes = hub, services, endpoints, sessions. Links = spring-physics edges.
 * Built with Three.js: starfield, glow sprites, OrbitControls, raycasting.
 *
 * Graph layout, physics, theme and the three.js scene live in ./liminal/.
 */
import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import ServiceDetail from './ServiceDetail.jsx';
import { buildGraph } from './liminal/graph.js';
import { mountScene } from './liminal/scene.js';
import { TYPE_CFG } from './liminal/theme.js';

// ── Main component ────────────────────────────────────────────────────────────
export default function LiminalDashboard({
  systemServices, dockerStatus, sessions, allEndpointMeta, selectableEndpointKeys,
  runningServices, totalServices, wsConnected,
  onSelectSession, onCreateSession, selectedExperience, EXPERIENCE_META,
  onRunServiceAction, serviceActionsInFlight, modelPulls, onPullModel, knownModels,
  activeSessionId, loading, sessionPendingReply, sessionErrors,
}) {
  const mountRef      = useRef(null);
  const sceneRef      = useRef(null);
  const graphDataRef  = useRef(null);
  const liveStateRef  = useRef({ activeSessionId: null, loading: false, pendingReply: new Set(), errors: new Set() });
  const [selected, setSelected] = useState(null);
  const [hovered,  setHovered]  = useState(null);

  // Keep live state ref current without triggering scene rebuild
  liveStateRef.current = {
    activeSessionId: activeSessionId,
    loading: loading,
    pendingReply: sessionPendingReply ?? new Set(),
    errors: sessionErrors ?? new Set(),
  };

  const graphData = useMemo(
    () => buildGraph({ systemServices, dockerStatus, sessions, allEndpointMeta, selectableEndpointKeys, knownModels }),
    [systemServices, dockerStatus, sessions, allEndpointMeta, selectableEndpointKeys, knownModels],
  );

  // Topology key = the parent→child link set. Every non-hub node has exactly one
  // incoming link, so this changes whenever a node is added/removed OR re-parented
  // (e.g. a model moving from the hub to the Ollama service once it is detected),
  // and the scene is rebuilt. Status-only changes keep the key and just restyle.
  const topologyKey = useMemo(
    () => graphData.links.map(l => `${l.from}>${l.to}`).sort().join('|'),
    [graphData],
  );

  graphDataRef.current = graphData;

  // Update node materials in-place when only live status changes (no full scene rebuild)
  useEffect(() => {
    const sRef = sceneRef.current;
    if (!sRef?._nodeMap) return;
    const latest = graphDataRef.current;
    if (!latest) return;
    const latestById = new Map(latest.nodes.map(n => [n.id, n]));
    for (const [id, node] of sRef._nodeMap) {
      const updated = latestById.get(id);
      if (!updated || !node._mat) continue;
      if (node.type !== updated.type) {
        node.type = updated.type;
        const cfg = TYPE_CFG[updated.type] ?? TYPE_CFG.offline;
        node._mat.color.setHex(updated.customHex ?? cfg.hex);
        node._mat.emissive.setHex(updated.customEmissive ?? cfg.emissive);
        node._mat.opacity = updated.type === 'offline' ? 0.38 : 0.95;
      }
    }
  }, [graphData]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    return mountScene(mount, { graphData, liveStateRef, sceneRef, setSelected, setHovered });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topologyKey]);

  const handleOpenSession = useCallback(() => {
    if (selected?.sessionId) onSelectSession?.(selected.sessionId);
    setSelected(null);
  }, [selected, onSelectSession]);

  const exp = EXPERIENCE_META ?? {};

  return (
    <div className="liminal-root">
      {/* Three.js mount */}
      <div ref={mountRef} className="liminal-canvas-mount" />

      {/* ── Legend + hint — upper right ── */}
      <div className="liminal-legend">
        {Object.entries(TYPE_CFG).filter(([k]) => k !== 'offline').map(([type, cfg]) => (
          <div key={type} className="liminal-legend-row">
            <span className="liminal-legend-dot" style={{ background: `#${cfg.hex.toString(16).padStart(6,'0')}` }} />
            <span>{cfg.label}</span>
          </div>
        ))}
        <div className="liminal-hint liminal-hint--inline">drag · scroll · click</div>
      </div>

      {/* ── Floating CTA — only when nothing selected ── */}
      {!selected && (
        <div className="liminal-hero">
          <div className="liminal-hero-title">motor-pool</div>
          <div className="liminal-hero-sub">Your AI ops cockpit · click any node to explore</div>
          <button className="liminal-hero-btn" onClick={onCreateSession}>
            ＋ New Session
          </button>
        </div>
      )}

      {/* ── Experience quick-pick — desktop strip / mobile dropdown ── */}
      {!selected && Object.keys(exp).length > 0 && (
        <>
          {/* Desktop: pill strip */}
          <div className="liminal-exp-strip">
            {Object.entries(exp).map(([key, e]) => (
              <button
                key={key}
                className={`liminal-exp-chip ${selectedExperience === key ? 'liminal-exp-chip-active' : ''}`}
                onClick={() => onCreateSession?.(key)}
                title={e.description}
              >
                {e.icon} {e.name}
              </button>
            ))}
          </div>
          {/* Mobile: dropdown */}
          <div className="liminal-exp-select-wrap">
            <select
              className="liminal-exp-select"
              value={selectedExperience || ''}
              onChange={e => onCreateSession?.(e.target.value)}
            >
              {Object.entries(exp).map(([key, e]) => (
                <option key={key} value={key}>{e.icon} {e.name}</option>
              ))}
            </select>
          </div>
        </>
      )}

      {/* ── Node detail panel ── */}
      {selected && (
        <div className="liminal-panel" onClick={e => e.stopPropagation()}>
          <div className="liminal-panel-top">
            <span className="liminal-panel-badge">{TYPE_CFG[selected.type]?.label ?? selected.type}</span>
            <button className="liminal-panel-close" onClick={() => { setSelected(null); sceneRef.current?.controls && (sceneRef.current.controls.autoRotate = true); }}>✕</button>
          </div>
          <div className="liminal-panel-name">{selected.label}</div>

          {/* Service node: show controls */}
          {(selected.type === 'service' || (selected.type === 'offline' && selected.svcKey)) && (
            <ServiceDetail
              node={selected}
              systemServices={systemServices}
              dockerStatus={dockerStatus}
              modelPulls={modelPulls}
              serviceActionsInFlight={serviceActionsInFlight}
              onRunServiceAction={onRunServiceAction}
              onPullModel={onPullModel}
              knownModels={knownModels}
            />
          )}

          {/* Endpoint / session: show meta rows */}
          {(selected.type !== 'service' && !(selected.type === 'offline' && selected.svcKey)) && (
            <div className="liminal-panel-meta">
              {Object.entries(selected.meta ?? {}).map(([k, v]) =>
                v ? (
                  <div key={k} className="liminal-panel-row">
                    <span className="liminal-panel-key">{k}</span>
                    <span className="liminal-panel-val">{String(v)}</span>
                  </div>
                ) : null
              )}
            </div>
          )}

          {selected.type === 'session' && (
            <button className="liminal-panel-action" onClick={handleOpenSession}>Open Session →</button>
          )}
          {selected.type === 'hub' && (
            <button className="liminal-panel-action" onClick={onCreateSession}>＋ New Session</button>
          )}
        </div>
      )}

      {/* Hint now lives inside the legend block above */}
    </div>
  );
}
