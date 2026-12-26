import React from 'react';

function ToolsRegistryPanel({ mcpRegistry }) {
  return (
    <div className="tools-registry">
      <div className="tools-registry-header">
        <h3>Tools</h3>
      </div>
      {mcpRegistry?.tools?.map((tool, index) => (
        <div key={index} className="tools-registry-row">
          <div className="tools-registry-col">
            <span className="tools-registry-name">{tool.name}</span>
          </div>
          <div className="tools-registry-col">
            <span className={`tools-registry-badge ${tool.status === 'available' ? 'badge-available' : 'badge-offline'}`}>
              {tool.status}
            </span>
          </div>
          <div className="tools-registry-col">
            <small className="tools-registry-timestamp">
              {tool.lastRun ? new Date(tool.lastRun).toLocaleString() : 'never'}
            </small>
          </div>
        </div>
      ))}
    </div>
  );
}

export default ToolsRegistryPanel;