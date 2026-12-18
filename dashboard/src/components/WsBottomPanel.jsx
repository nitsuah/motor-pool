import React from 'react';
import { EXPERIENCE_TOOLS } from '../constants/app-config.js';
import GitLogTab from './GitLogTab.jsx';
import TasksPanel from './TasksPanel.jsx';

export default function WsBottomPanel({
   dockerStatus, wsBottomTab, setWsBottomTab, termHistory, setTermHistory, termInput, setTermInput,
   termBusy, termEndRef, wsBottomHeight, fetchArtifacts, handleTermKeyDown, artifactFiles, tasks,
   taskTitle, setTaskTitle, taskDescription, setTaskDescription, taskPriority, setTaskPriority,
   taskExperience, setTaskExperience, createTask, updateTask, updateTaskStatus, dispatchTask,
   deleteTask, clearCompletedTasks, activeSession, setActiveSession, fetchSessionDetails,
   setActiveTab, selectedExperience, contentClients, contentFiles, contentExpanded,
   setContentExpanded, fetchContentClients, fetchContentFiles, downloadContentFile, sessionOutputs,
   setSessionOutputs,
}) {
  return (
    <div className="ws-bottom-panel-outer" style={{ height: wsBottomHeight }}>
      <div className="ws-bottom-tabs-bar">
        {[
          { key: 'terminal', label: 'TERMINAL' },
          { key: 'tasks', label: 'TASKS' },
          { key: 'git-log', label: 'GIT LOG' },
          { key: 'artifacts', label: 'ARTIFACTS' },
          { key: 'output', label: 'OUTPUT' },
        ].map(({ key, label }) => (
          <button key={key} className={`ws-bottom-tab-btn ${wsBottomTab === key ? 'active' : ''}`} onClick={() => setWsBottomTab(key)}>
            {label}
            {key === 'tasks' && tasks.filter(t => t.status !== 'completed').length > 0 && (
              <span className="ws-tab-badge">{tasks.filter(t => t.status !== 'completed').length}</span>
            )}
          </button>
        ))}
        <div className="ws-bottom-tabs-spacer" />
        {wsBottomTab === 'terminal' && (
          <button className="ws-bottom-tab-action" onClick={() => setTermHistory([])} title="Clear terminal">⌫ Clear</button>
        )}
      </div>
      <div className="ws-bottom-tab-content">

        {wsBottomTab === 'terminal' && (
          <div className="ws-terminal">
            <div className="ws-term-history">
              {termHistory.length === 0 && (
                <div className="ws-term-welcome">Connected to workspace shell. Type a command to begin.</div>
              )}
              {termHistory.map((entry, i) => (
                <div key={i} className="ws-term-entry">
                  <div className="ws-term-cmd"><span className="ws-term-prompt">$</span> {entry.cmd}</div>
                  {entry.stdout && <pre className="ws-term-stdout">{entry.stdout}</pre>}
                  {entry.stderr && <pre className="ws-term-stderr">{entry.stderr}</pre>}
                  {entry.exitCode != null && entry.exitCode !== 0 && (
                    <div className="ws-term-exit">exit {entry.exitCode}</div>
                  )}
                </div>
              ))}
              <div ref={termEndRef} />
            </div>
            <div className="ws-term-input-row">
              <span className="ws-term-prompt">$</span>
              <input
                ref={termEndRef}
                className="ws-term-input"
                type="text"
                value={termInput}
                onChange={e => setTermInput(e.target.value)}
                onKeyDown={e => {
                  handleTermKeyDown(e, termInput);
                  if (e.key === 'Enter') setTimeout(() => termEndRef.current?.focus(), 100);
                }}
                placeholder={termBusy ? 'Running…' : 'Enter command…'}
                disabled={termBusy}
                spellCheck={false}
                autoComplete="off"
              />
              {termBusy && <span className="ws-term-busy">⟳</span>}
            </div>
          </div>
        )}

        {wsBottomTab === 'tasks' && (
          <TasksPanel
            tasks={tasks} taskTitle={taskTitle} setTaskTitle={setTaskTitle}
            taskDescription={taskDescription} setTaskDescription={setTaskDescription}
            taskPriority={taskPriority} setTaskPriority={setTaskPriority}
            taskExperience={taskExperience} setTaskExperience={setTaskExperience}
            createTask={createTask} updateTask={updateTask} updateTaskStatus={updateTaskStatus}
            deleteTask={deleteTask} dispatchTask={dispatchTask}
            clearCompletedTasks={clearCompletedTasks}
            setActiveSession={setActiveSession} fetchSessionDetails={fetchSessionDetails}
            setActiveTab={setActiveTab}
          />
        )}

        {wsBottomTab === 'git-log' && (
          <GitLogTab workspaceConfigured={!!dockerStatus?.workspace?.configured} />
        )}

        {wsBottomTab === 'artifacts' && (
          <div className="ws-artifacts-tab">
            <div className="ws-tab-header">
              <span>ARTIFACTS</span>
              <button className="icon-btn" onClick={fetchArtifacts} title="Refresh">↻</button>
            </div>
            {!dockerStatus?.workspace?.configured ? (
              <div className="ws-files-empty">Workspace not configured.</div>
            ) : artifactFiles.length === 0 ? (
              <div className="ws-files-empty">Research Mode saves files here.</div>
            ) : artifactFiles.map(f => (
              <div key={f.name} className="ws-file-row">
                <span>{f.name}</span>
                <a href={`/api/artifacts/${encodeURIComponent(f.name)}/download`} download className="ws-file-link">↓ download</a>
                <a href={`/api/workspace/read?path=${encodeURIComponent('artifacts/' + f.name)}`} target="_blank" rel="noreferrer" className="ws-file-link">↗ view</a>
              </div>
            ))}
          </div>
        )}

        {wsBottomTab === 'output' && (
          <div className="ws-output-tab">
            {/* Session-level outputs */}
            {activeSession && sessionOutputs.length > 0 && (
              <>
                <div className="ws-tab-header">
                  <span>SESSION OUTPUTS</span>
                  <button className="icon-btn" onClick={() => fetch(`/api/sessions/${activeSession}/outputs`).then(r => r.json()).then(d => setSessionOutputs(Array.isArray(d) ? d : []))} title="Refresh">↻</button>
                </div>
                {sessionOutputs.map(f => (
                  <div key={f.filename} className="ws-file-row">
                    <span>{f.filename}</span>
                    <a href={`/api/sessions/${activeSession}/outputs/${encodeURIComponent(f.filename)}`} download className="ws-file-link">↓</a>
                  </div>
                ))}
              </>
            )}
            {/* Tool-backed content client outputs */}
            {EXPERIENCE_TOOLS[selectedExperience] ? (
              <>
                <div className="ws-tab-header">
                  <span>OUTPUT FILES</span>
                  <button className="icon-btn" onClick={fetchContentClients} title="Refresh">↻</button>
                </div>
                {contentClients.length === 0 ? (
                  <div className="ws-files-empty">No output yet.</div>
                ) : contentClients.map(slug => (
                  <div key={slug} style={{ fontSize: '0.82rem', marginBottom: '0.3rem' }}>
                    <div className="ws-file-group-header" onClick={() => { const next = !contentExpanded[slug]; setContentExpanded(prev => ({ ...prev, [slug]: next })); if (next && !contentFiles[slug]) fetchContentFiles(slug); }}>
                      {contentExpanded[slug] ? '▼' : '▶'} {slug}
                    </div>
                    {contentExpanded[slug] && (
                      <div style={{ paddingLeft: '0.7rem' }}>
                        {!contentFiles[slug] && <div style={{ opacity: 0.5 }}>Loading…</div>}
                        {contentFiles[slug]?.map(f => (
                          <div key={f.path} className="ws-file-row">
                            <span>{f.path}</span>
                            <button className="btn-docker-action" style={{ fontSize: '0.65rem', padding: '0.08rem 0.3rem' }} onClick={() => downloadContentFile(slug, f.path)}>↓</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </>
            ) : (!activeSession || sessionOutputs.length === 0) && (
              <div className="ws-files-empty">No output files available.</div>
            )}
          </div>
        )}

      </div>
    </div>
  );
}
