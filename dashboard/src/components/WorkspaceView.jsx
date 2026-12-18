import React, { useRef, useEffect, useState, useCallback } from 'react';
import WsToolbar from './WsToolbar.jsx';
import WsBottomPanel from './WsBottomPanel.jsx';

export default function WorkspaceView({
   dockerStatus, workspacePath, workspaceLs, openFiles, setOpenFiles, activeFilePath,
   setActiveFilePath, workspaceGitStatus, workspaceBranches, wsNewBranch, setWsNewBranch, wsGitBusy,
   wsGitMsg, wsGitPopover, setWsGitPopover, wsGitPopoverRef, workspaceCommitMsg,
   setWorkspaceCommitMsg, workspaceActions, wsShowExplorer, setWsShowExplorer, wsSearch,
   setWsSearch, wsSearchResults, setWsSearchResults, wsSearchBusy, wsNewName, setWsNewName,
   wsCreateMode, setWsCreateMode, wsRenaming, setWsRenaming, wsBottomTab, setWsBottomTab,
   termHistory, setTermHistory, termInput, setTermInput, termBusy, termEndRef, wsExplorerWidth,
   wsBottomHeight, browseWorkspace, openWorkspaceFile, closeFile, refreshWorkspaceGit,
   fetchArtifacts, fetchBranches, commitWorkspace, pushWorkspace, saveWorkspaceFile,
   handleTermKeyDown, startExplorerResize, startBottomResize, deleteWorkspaceEntry,
   createWorkspaceEntry, moveWorkspaceEntry, renameWorkspaceEntry, searchWorkspace, checkoutBranch,
   pullBranch, discardFile, artifactFiles, tasks, taskTitle, setTaskTitle, taskDescription,
   setTaskDescription, taskPriority, setTaskPriority, taskExperience, setTaskExperience, createTask,
   updateTask, updateTaskStatus, dispatchTask, deleteTask, clearCompletedTasks, activeSession,
   setActiveSession, fetchSessionDetails, setActiveTab, selectedExperience, contentClients,
   contentFiles, contentExpanded, setContentExpanded, fetchContentClients, fetchContentFiles,
   downloadContentFile,
}) {
  const termInputRef = useRef(null);
  const [sessionOutputs, setSessionOutputs] = useState([]);
  const [ctxMenu, setCtxMenu] = useState(null); // { x, y, entry, fullPath }
  const [showDiff, setShowDiff] = useState(false);
  const [dragOver, setDragOver] = useState(null); // fullPath being dragged over

  const computeDiff = (original, modified) => {
    const a = (original || '').split('\n');
    const b = (modified || '').split('\n');
    const result = [];
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i++) {
      if (a[i] === b[i]) { result.push({ type: 'same', text: a[i] ?? '' }); }
      else {
        if (i < a.length) result.push({ type: 'del', text: a[i] });
        if (i < b.length) result.push({ type: 'add', text: b[i] });
      }
    }
    return result;
  };

  // Close context menu on outside click
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    return () => { window.removeEventListener('click', close); window.removeEventListener('contextmenu', close); };
  }, [ctxMenu]);

  const openCtxMenu = useCallback((e, entry, fullPath) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY, entry, fullPath });
  }, []);

  // Ctrl+S / Cmd+S — save the active file
  useEffect(() => {
    const handleSave = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's' && activeFilePath) {
        e.preventDefault();
        const file = openFiles?.find(f => f.path === activeFilePath);
        if (file && !file.saving) saveWorkspaceFile(activeFilePath, file.content);
      }
    };
    window.addEventListener('keydown', handleSave);
    return () => window.removeEventListener('keydown', handleSave);
  }, [activeFilePath, openFiles, saveWorkspaceFile]);

  // Re-focus terminal input after command finishes or tab switches to terminal
  useEffect(() => {
    if (!termBusy && wsBottomTab === 'terminal') {
      termInputRef.current?.focus();
    }
  }, [termBusy, wsBottomTab]);

  // Fetch session outputs when tab is active and session changes
  useEffect(() => {
    if (wsBottomTab !== 'output' || !activeSession) { setSessionOutputs([]); return; }
    fetch(`/api/sessions/${activeSession}/outputs`)
      .then(r => r.json())
      .then(data => setSessionOutputs(Array.isArray(data) ? data : []))
      .catch(() => setSessionOutputs([]));
  }, [wsBottomTab, activeSession]);

  const toolbarProps = {
    dockerStatus, workspaceBranches, workspaceGitStatus, wsNewBranch, setWsNewBranch, wsGitBusy,
    wsGitMsg, wsGitPopover, setWsGitPopover, wsGitPopoverRef, workspaceCommitMsg,
    setWorkspaceCommitMsg, workspaceActions, wsShowExplorer, setWsShowExplorer, browseWorkspace,
    openWorkspaceFile, refreshWorkspaceGit, fetchBranches, commitWorkspace, pushWorkspace,
    checkoutBranch, pullBranch, discardFile, workspacePath,
  };

  const bottomPanelProps = {
    dockerStatus, wsBottomTab, setWsBottomTab, termHistory, setTermHistory, termInput, setTermInput,
    termBusy, termEndRef, wsBottomHeight, fetchArtifacts, handleTermKeyDown, artifactFiles, tasks,
    taskTitle, setTaskTitle, taskDescription, setTaskDescription, taskPriority, setTaskPriority,
    taskExperience, setTaskExperience, createTask, updateTask, updateTaskStatus, dispatchTask,
    deleteTask, clearCompletedTasks, activeSession, setActiveSession, fetchSessionDetails,
    setActiveTab, selectedExperience, contentClients, contentFiles, contentExpanded,
    setContentExpanded, fetchContentClients, fetchContentFiles, downloadContentFile, sessionOutputs,
    setSessionOutputs,
  };

  return (
    <div className="workspace-view">

      {/* ── Workspace toolbar with compact git ─────────────────────── */}
      <WsToolbar {...toolbarProps} />

      {/* ── IDE 2-panel area ──────────────────────────────────────── */}
      {!dockerStatus?.workspace?.configured ? (
        <div className="ws-not-configured">
          <div style={{ opacity: 0.55, fontWeight: 600 }}>Optional — not configured</div>
          <div style={{ fontSize: '0.78rem', lineHeight: 1.6, marginTop: '0.4rem', opacity: 0.7 }}>
            Mount a local project folder so the AI can read, write, and git-commit files.<br />
            Set <code>WORKSPACE_PATH=C:/path/to/project</code> in <code>config/.env</code> then apply
            <code> docker-compose.workspace.yml</code> overlay.
          </div>
        </div>
      ) : (
        <div className={`ws-ide ${wsShowExplorer ? 'show-explorer' : ''}`}>

          {/* ── Explorer panel ─────────────────────────────────── */}
          {wsShowExplorer && (
            <div className="ws-panel ws-explorer-panel" style={{ width: wsExplorerWidth, minWidth: wsExplorerWidth, maxWidth: wsExplorerWidth }}>
              {/* EXPLORER title removed — use right-click context menu instead */}

              <div className="ws-search-row">
                <input
                  className="ws-search-input"
                  type="text"
                  placeholder="Search files…"
                  value={wsSearch}
                  onChange={e => { setWsSearch(e.target.value); if (!e.target.value) setWsSearchResults(null); }}
                  onKeyDown={e => e.key === 'Enter' && searchWorkspace()}
                />
                {wsSearch && (
                  <button className="icon-btn" style={{ fontSize: '0.7rem' }} onClick={searchWorkspace} disabled={wsSearchBusy}>
                    {wsSearchBusy ? '…' : '⌕'}
                  </button>
                )}
                {wsSearchResults !== null && (
                  <button className="icon-btn" style={{ fontSize: '0.65rem' }} onClick={() => { setWsSearchResults(null); setWsSearch(''); }}>✕</button>
                )}
              </div>

              {wsCreateMode && (
                <div className="ws-create-row">
                  <input
                    className="ws-create-input"
                    autoFocus
                    type="text"
                    placeholder={wsCreateMode === 'dir' ? 'folder name…' : 'filename…'}
                    value={wsNewName}
                    onChange={e => setWsNewName(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') createWorkspaceEntry(wsCreateMode);
                      if (e.key === 'Escape') setWsCreateMode('');
                    }}
                  />
                  <button className="ws-create-confirm" onClick={() => createWorkspaceEntry(wsCreateMode)}>✓</button>
                  <button className="ws-create-cancel" onClick={() => setWsCreateMode('')}>✕</button>
                </div>
              )}

              <div className="workspace-breadcrumb">
                <span className="workspace-path-seg" onClick={() => browseWorkspace('')}>root</span>
                {workspacePath.split('/').filter(Boolean).map((seg, i, arr) => (
                  <span key={i}>
                    {' / '}
                    <span className="workspace-path-seg" onClick={() => browseWorkspace(arr.slice(0, i + 1).join('/'))}>
                      {seg}
                    </span>
                  </span>
                ))}
              </div>

              <div className="workspace-entries" onContextMenu={e => openCtxMenu(e, null, null)}>
                {wsSearchResults !== null ? (
                  wsSearchResults.length === 0
                    ? <div style={{ opacity: 0.4, fontSize: '0.78rem', padding: '0.3rem 0.5rem' }}>No matches</div>
                    : wsSearchResults.map(f => (
                      <div
                        key={f}
                        className={`workspace-entry ${activeFilePath === f ? 'selected' : ''}`}
                        onClick={() => openWorkspaceFile(f)}
                      >
                        📄 {f}
                      </div>
                    ))
                ) : (
                  workspaceLs?.entries?.map(e => {
                    const fullPath = workspacePath ? `${workspacePath}/${e.name}` : e.name;
                    const isRenaming = wsRenaming?.name === e.name;
                    return (
                      <div
                        key={e.name}
                        className={`workspace-entry ${activeFilePath === fullPath ? 'selected' : ''} ${dragOver === fullPath && e.type === 'dir' ? 'drag-over' : ''}`}
                        onContextMenu={ev => openCtxMenu(ev, e, fullPath)}
                        draggable={!isRenaming}
                        onDragStart={ev => { ev.dataTransfer.setData('text/plain', fullPath); ev.dataTransfer.effectAllowed = 'move'; }}
                        onDragOver={ev => { if (e.type === 'dir') { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; setDragOver(fullPath); } }}
                        onDragLeave={() => setDragOver(null)}
                        onDrop={ev => {
                          ev.preventDefault();
                          setDragOver(null);
                          if (e.type !== 'dir') return;
                          const src = ev.dataTransfer.getData('text/plain');
                          if (!src || src === fullPath) return;
                          const srcName = src.split('/').pop();
                          moveWorkspaceEntry(src, `${fullPath}/${srcName}`);
                        }}
                      >
                        {isRenaming ? (
                          <input
                            className="ws-rename-input"
                            autoFocus
                            value={wsRenaming.newName}
                            onChange={ev => setWsRenaming(r => ({ ...r, newName: ev.target.value }))}
                            onKeyDown={ev => {
                              if (ev.key === 'Enter') renameWorkspaceEntry(e.name, wsRenaming.newName);
                              if (ev.key === 'Escape') setWsRenaming(null);
                            }}
                            onBlur={() => renameWorkspaceEntry(e.name, wsRenaming.newName)}
                          />
                        ) : (
                          <span
                            className="ws-entry-name"
                            onClick={() => { if (e.type === 'dir') browseWorkspace(fullPath); else openWorkspaceFile(fullPath); }}
                          >
                            {e.type === 'dir' ? '📁' : '📄'} {e.name}
                            {e.size != null && <span className="ws-file-size"> {(e.size / 1024).toFixed(1)}k</span>}
                          </span>
                        )}
                      </div>
                    );
                  })
                )}
                {!wsSearchResults && workspaceLs?.entries?.length === 0 && (
                  <div style={{ opacity: 0.4, fontSize: '0.78rem', padding: '0.3rem 0.5rem' }}>(empty)</div>
                )}
              </div>
            </div>
          )}

          {/* ── Right-click context menu ────────────────────────── */}
          {ctxMenu && (
            <div
              className="ws-ctx-menu"
              style={{ position: 'fixed', top: ctxMenu.y, left: ctxMenu.x, zIndex: 1000 }}
              onClick={e => e.stopPropagation()}
            >
              <div className="ws-ctx-item" onClick={() => { setWsCreateMode('file'); setWsNewName(''); setCtxMenu(null); }}>
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="1" width="10" height="14" rx="1"/><line x1="6" y1="5" x2="10" y2="5"/><line x1="6" y1="8" x2="10" y2="8"/></svg>
                New File
              </div>
              <div className="ws-ctx-item" onClick={() => { setWsCreateMode('dir'); setWsNewName(''); setCtxMenu(null); }}>
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1 4h5l2 2h7v8H1z"/></svg>
                New Folder
              </div>
              {ctxMenu.entry && (
                <>
                  <div className="ws-ctx-divider" />
                  <div className="ws-ctx-item" onClick={() => { setWsRenaming({ name: ctxMenu.entry.name, newName: ctxMenu.entry.name }); setCtxMenu(null); }}>
                    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M11 2l3 3-9 9H2v-3z"/></svg>
                    Rename
                  </div>
                  {ctxMenu.entry.type === 'file' && (
                    <div className="ws-ctx-item" onClick={() => { openWorkspaceFile(ctxMenu.fullPath); setCtxMenu(null); }}>
                      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="1" width="10" height="14" rx="1"/><line x1="6" y1="5" x2="10" y2="5"/></svg>
                      Open
                    </div>
                  )}
                  <div className="ws-ctx-divider" />
                  <div className="ws-ctx-item ws-ctx-item-danger" onClick={() => { deleteWorkspaceEntry(ctxMenu.fullPath); setCtxMenu(null); }}>
                    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5"><polyline points="3,4 13,4"/><path d="M5 4V2h6v2"/><path d="M6 7v5M10 7v5"/><path d="M4 4l1 10h6l1-10"/></svg>
                    Delete
                  </div>
                </>
              )}
            </div>
          )}

          {/* ── Drag resize handle ─────────────────────────────── */}
          {wsShowExplorer && (
            <div className="ws-resize-handle" onMouseDown={startExplorerResize} />
          )}

          {/* ── Editor panel with file tabs ─────────────────────── */}
          <div className="ws-panel ws-editor-panel">
            {openFiles.length > 0 && (
              <div className="ws-file-tabs">
                {openFiles.map(f => (
                  <div
                    key={f.path}
                    className={`ws-file-tab ${f.path === activeFilePath ? 'active' : ''}`}
                    onClick={() => setActiveFilePath(f.path)}
                    title={f.path}
                  >
                    <span className="ws-tab-name">{f.path.split('/').pop()}</span>
                    {f.editContent !== null && <span className="ws-unsaved-dot" title="Unsaved" />}
                    <button className="ws-tab-close" onClick={e => { e.stopPropagation(); closeFile(f.path); }}>✕</button>
                  </div>
                ))}
              </div>
            )}
            {(() => {
              const af = openFiles.find(f => f.path === activeFilePath);
              if (!af) return (
                <div className="ws-editor-empty">
                  <div style={{ opacity: 0.3, fontSize: '0.85rem' }}>Select a file to view or edit</div>
                </div>
              );
              return (
                <>
                  <div className="ws-editor-tab-actions">
                    {af.editing ? (
                      <>
                        <button className="ws-btn-save" disabled={workspaceActions.saving} onClick={() => saveWorkspaceFile()}>
                          {workspaceActions.saving ? 'Saving…' : '✓ Save'}
                        </button>
                        <button className="ws-btn-discard" onClick={() => { setOpenFiles(prev => prev.map(f => f.path === activeFilePath ? { ...f, editing: false, editContent: null } : f)); setShowDiff(false); }}>
                          ✕ Discard
                        </button>
                        {af.editContent !== null && af.editContent !== af.content && (
                          <button className={`ws-btn-diff ${showDiff ? 'active' : ''}`} onClick={() => setShowDiff(p => !p)} title="Toggle diff view">
                            ⊞ Diff
                          </button>
                        )}
                      </>
                    ) : (
                      <button className="ws-btn-edit" onClick={() => setOpenFiles(prev => prev.map(f => f.path === activeFilePath ? { ...f, editing: true, editContent: f.content } : f))}>
                        ✎ Edit
                      </button>
                    )}
                  </div>
                  {workspaceActions.error && <div className="ws-editor-error">{workspaceActions.error}</div>}
                  {af.editing && showDiff && af.editContent !== null && af.editContent !== af.content ? (
                    <div className="ws-diff-view">
                      {computeDiff(af.content, af.editContent).map((line, i) => (
                        <div key={i} className={`ws-diff-line ws-diff-${line.type}`}>
                          <span className="ws-diff-gutter">{line.type === 'del' ? '−' : line.type === 'add' ? '+' : ' '}</span>
                          <span className="ws-diff-text">{line.text}</span>
                        </div>
                      ))}
                    </div>
                  ) : af.editing ? (
                    <textarea
                      className="ws-editor-textarea"
                      value={af.editContent ?? af.content}
                      onChange={e => setOpenFiles(prev => prev.map(f => f.path === activeFilePath ? { ...f, editContent: e.target.value } : f))}
                      spellCheck={false}
                    />
                  ) : (
                    <pre className="workspace-file-content">{af.content}</pre>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* ── Bottom resize handle ─────────────────────────────────── */}
      <div className="ws-bottom-resize-handle" onMouseDown={startBottomResize} />

      {/* ── Bottom tabbed panel ───────────────────────────────────── */}
      <WsBottomPanel {...bottomPanelProps} />
    </div>
  );
}
