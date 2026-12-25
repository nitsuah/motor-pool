import axios from 'axios';
import { lstatSync, realpathSync, constants as fsConstants } from 'fs';
import { resolve as resolvePath, dirname, sep } from 'path';
import { mcpRequest } from './mcp-helpers.js';
import { shellExecEnabled, execViaWorker, inProcessExecAllowed, IN_PROCESS_EXEC_REFUSED } from './exec-flag.js';
import { runInExecWorker, execMaxOutputBytes, execTimeoutMs, inProcessExecResult } from './exec-worker-client.js';
import { openInside, mkdirInside, readdirInside, warnIfPinningOptOut } from './workspace-fs.js';
import { DEVELOPER_TOOLS, RESEARCH_TOOLS, WEBSITE_AGENT_TOOLS } from './agent-tool-definitions.js';
import { createAgentLoop } from './agent-loop.js';

export { DEVELOPER_TOOLS, RESEARCH_TOOLS, WEBSITE_AGENT_TOOLS };

const BASH_BLOCKLIST = ['rm -rf /', 'dd if=', ':(){ :|:& };:', '> /dev/sd', 'mkfs'];

// Model-supplied shell commands must not inherit the dashboard's environment,
// which carries every secret from .env (API keys, POSTGRES_PASSWORD, DB URL…) —
// `env` or `echo $X` would otherwise read them (CWE-200). Pass only what a
// shell, git and node need.
const AGENT_SHELL_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TZ',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
export function agentShellEnv(source = process.env) {
  const env = {};
  for (const key of AGENT_SHELL_ENV_KEYS) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

// Plugin tools are exposed to the model as `<plugin>__<tool>` (double underscore)
// since OpenAI/Ollama function-call names reject the `.` used in the qualifiedName
// shown over the /api/plugins HTTP API. [a-zA-Z0-9_-] alone would let a name legally
// contain "__", making the join non-injective (plugin "a__b" + tool "c" and plugin
// "a" + tool "b__c" both encode to "a__b__c"); plugin-loader.js's manifest
// validation additionally rejects "__" inside either half specifically to keep this
// encoding collision-free, so resolvePluginTool's equality lookup below is safe.
const PLUGIN_TOOL_SEPARATOR = '__';
const PLUGIN_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
// Mirrors dashboard/routes/plugins.js's MAX_INVOKE_BODY_BYTES — the HTTP
// /plugins/:name/tools/:tool/invoke route rejects arguments over 256 KB, but
// this agent-loop dispatch path forwards a model-supplied `args` object
// straight to axios (8 MB body limit) with no such check, so a model could
// send an oversized payload this path was never meant to allow (CWE-400).
const PLUGIN_ARGS_MAX_BYTES = 256 * 1024;

export function createAgentHelpers({ WORKSPACE_ROOT, execAsync, TOOL_SERVERS, TOOL_CALL_TIMEOUT_MS, pluginRegistry = null }) {
  if (WORKSPACE_ROOT) warnIfPinningOptOut();
  function resolveWorkspacePath(reqPath, workspaceRoot = WORKSPACE_ROOT) {
    if (!workspaceRoot) return null;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- workspaceRoot is the configured root or a path resolveWorkspaceRoot accepted
    const root = resolvePath(workspaceRoot);
    const rootPrefix = root.endsWith(sep) ? root : root + sep;
    const safe = reqPath ? reqPath.replace(/\\/g, '/').replace(/^\/+/, '') : '';
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the next line refuses any result outside root, and isInsideWorkspaceReal repeats the check on the real path
    const abs = resolvePath(root, safe);
    if (abs !== root && !abs.startsWith(rootPrefix)) return null;
    return isInsideWorkspaceReal(abs, root) ? abs : null;
  }

  /**
   * The string check above cannot see symbolic links. Resolve the real location of the deepest existing
   * path component (a dangling link counts as escaping) and require it to stay under the real workspace root.
   */
  function isInsideWorkspaceReal(abs, workspaceRoot = WORKSPACE_ROOT) {
    try {
      const rootReal = realpathSync(workspaceRoot);
      let probe = abs;
      for (;;) {
        try {
          lstatSync(probe);
          break;
        } catch (err) {
          if (err.code !== 'ENOENT') return false;
          const parent = dirname(probe);
          if (parent === probe) return false;
          probe = parent;
        }
      }
      const real = realpathSync(probe); // throws for a dangling symlink
      return real === rootReal || real.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep);
    } catch {
      return false;
    }
  }

  function resolveWorkspaceRoot(repoRoot) {
    if (!WORKSPACE_ROOT) return null;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- WORKSPACE_ROOT is operator configuration
    const root = resolvePath(WORKSPACE_ROOT);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the next lines refuse any result outside the root, then check its real path
    const requested = repoRoot ? resolvePath(repoRoot) : root;
    const rootPrefix = root.endsWith(sep) ? root : root + sep;
    if (requested !== root && !requested.startsWith(rootPrefix)) return null;
    return isInsideWorkspaceReal(requested, root) ? requested : null;
  }

  /** Enabled plugin tools, shaped as OpenAI/Ollama function-call definitions. */
  function pluginToolDefinitions() {
    if (!pluginRegistry) return [];
    return pluginRegistry.listTools().map(t => ({
      type: 'function',
      function: {
        name: `${t.plugin}${PLUGIN_TOOL_SEPARATOR}${t.name}`,
        description: `[Plugin: ${t.plugin}] ${t.description || ''}`.slice(0, 1024),
        parameters: (t.parameters && typeof t.parameters === 'object' && Object.keys(t.parameters).length)
          ? t.parameters
          : { type: 'object', properties: {} },
      },
    }));
  }

  /** Resolve a `<plugin>__<tool>` function-call name back to its registry entry. */
  function resolvePluginTool(toolName) {
    if (!pluginRegistry || !toolName.includes(PLUGIN_TOOL_SEPARATOR)) return null;
    return pluginRegistry.listTools().find(t => `${t.plugin}${PLUGIN_TOOL_SEPARATOR}${t.name}` === toolName) || null;
  }

  async function callPluginTool(pluginName, toolName, args) {
    const plugin = pluginRegistry?.get(pluginName);
    if (!plugin || !plugin.enabled) return JSON.stringify({ error: `Plugin unavailable: ${pluginName}` });
    const tool = pluginRegistry.getTool(pluginName, toolName);
    if (!tool) return JSON.stringify({ error: `Unknown tool "${toolName}" on plugin "${pluginName}"` });
    const serializedArgs = JSON.stringify(args ?? {});
    if (Buffer.byteLength(serializedArgs, 'utf8') > PLUGIN_ARGS_MAX_BYTES) {
      return JSON.stringify({ error: 'Tool arguments exceed 256 KB' });
    }
    try {
      const isBodyless = tool.method === 'GET' || tool.method === 'DELETE';
      const response = await axios({
        method: tool.method,
        url: tool.endpoint,
        timeout: tool.timeoutMs,
        maxRedirects: 0,
        maxContentLength: PLUGIN_RESPONSE_MAX_BYTES,
        maxBodyLength: PLUGIN_RESPONSE_MAX_BYTES,
        validateStatus: () => true,
        ...(isBodyless ? { params: args } : { data: args }),
      });
      const ok = response.status >= 200 && response.status < 300;
      return JSON.stringify({
        success: ok,
        status: response.status,
        result: response.data,
        error: ok ? undefined : `Plugin backend returned ${response.status}`,
      });
    } catch (err) {
      return JSON.stringify({ error: `Plugin backend unreachable: ${err.message}` });
    }
  }

  // Plugin tools layer onto every tool-using experience (developer/research/website).
  // 'default' (plain chat / Safe Chat) intentionally gets no tools at all, plugin or
  // otherwise, so enabling a plugin never changes chat/safety behavior there.
  function getExperienceTools(experience) {
    const TOOL_USING_EXPERIENCES = new Set(['developer', 'research', 'website']);
    const base = (() => {
      switch (experience) {
        case 'developer':
          if (!WORKSPACE_ROOT) return [];
          return shellExecEnabled() ? DEVELOPER_TOOLS : DEVELOPER_TOOLS.filter(t => t.function?.name !== 'bash');
        case 'research': return RESEARCH_TOOLS;
        case 'website': return WEBSITE_AGENT_TOOLS;
        default: return [];
      }
    })();
    if (!TOOL_USING_EXPERIENCES.has(experience)) return base;
    const plugins = pluginToolDefinitions();
    return plugins.length ? [...base, ...plugins] : base;
  }

  async function callAgentTool(toolName, toolArgs, session) {
    const workspaceRoot = resolveWorkspaceRoot(session?.repoRoot);
    const rootPrefix = workspaceRoot ? (workspaceRoot.endsWith(sep) ? workspaceRoot : workspaceRoot + sep) : null;
    try {
      if (toolName === 'bash') {
        if (!shellExecEnabled()) return JSON.stringify({ error: 'Shell execution is disabled (WORKSPACE_EXEC is not enabled)' });
        if (!WORKSPACE_ROOT) return JSON.stringify({ error: 'Workspace not mounted (WORKSPACE_ROOT not set)' });
        const { command } = toolArgs;
        if (BASH_BLOCKLIST.some(p => String(command).includes(p))) {
          return JSON.stringify({ error: 'Command blocked by safety policy' });
        }
        if (execViaWorker()) {
          // Runs in the exec-worker container; never falls back to this process.
          try {
            const r = await runInExecWorker(command);
            return JSON.stringify({ stdout: r.stdout.trim(), stderr: r.stderr.trim(), exitCode: r.exitCode, timedOut: r.timedOut, truncated: r.truncated });
          } catch (err) {
            return JSON.stringify({ error: err.message });
          }
        }
        if (!inProcessExecAllowed()) return JSON.stringify({ error: IN_PROCESS_EXEC_REFUSED });
        try {
          const out = await execAsync(String(command), { cwd: WORKSPACE_ROOT, timeout: execTimeoutMs(), shell: true, env: agentShellEnv(), maxBuffer: execMaxOutputBytes() });
          return JSON.stringify(inProcessExecResult(out));
        } catch (err) {
          return JSON.stringify(inProcessExecResult(err, true));
        }
      }

      if (toolName === 'read_file') {
        if (!workspaceRoot) return JSON.stringify({ error: 'Workspace not mounted' });
        const abs = resolveWorkspacePath(toolArgs.path, workspaceRoot);
        if (!abs) return JSON.stringify({ error: 'Invalid path (path traversal detected)' });
        if (abs === workspaceRoot || !abs.startsWith(rootPrefix)) return JSON.stringify({ error: 'Invalid path' });
        let fh;
        try {
          // Read through a descriptor that was verified to be inside the workspace.
          fh = await openInside(workspaceRoot, abs, fsConstants.O_RDONLY);
          const s = await fh.stat();
          if (s.size > 512 * 1024) return JSON.stringify({ error: 'File too large (> 512 KB)' });
          const content = await fh.readFile('utf8');
          return JSON.stringify({ content, path: toolArgs.path });
        } catch (err) {
          return JSON.stringify({ error: err.message });
        } finally {
          await fh?.close().catch(() => {});
        }
      }

      if (toolName === 'write_file') {
        if (!workspaceRoot) return JSON.stringify({ error: 'Workspace not mounted' });
        const abs = resolveWorkspacePath(toolArgs.path, workspaceRoot);
        if (!abs) return JSON.stringify({ error: 'Invalid path' });
        if (abs === workspaceRoot || !abs.startsWith(rootPrefix)) return JSON.stringify({ error: 'Invalid path' });
        let fh;
        try {
          // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- abs was accepted by resolveWorkspacePath, and the parent is checked against the root below
          const parentAbs = resolvePath(abs, '..');
          if (parentAbs !== workspaceRoot) {
            if (!parentAbs.startsWith(rootPrefix)) return JSON.stringify({ error: 'Invalid path' });
            await mkdirInside(workspaceRoot, parentAbs);
          }
          // Open without truncating, verify the descriptor, then truncate and write.
          fh = await openInside(workspaceRoot, abs, fsConstants.O_WRONLY | fsConstants.O_CREAT);
          await fh.truncate(0);
          await fh.writeFile(String(toolArgs.content), 'utf8');
          return JSON.stringify({ success: true, path: toolArgs.path, bytes: Buffer.byteLength(String(toolArgs.content), 'utf8') });
        } catch (err) {
          return JSON.stringify({ error: err.message });
        } finally {
          await fh?.close().catch(() => {});
        }
      }

      if (toolName === 'list_files') {
        if (!workspaceRoot) return JSON.stringify({ error: 'Workspace not mounted' });
        const abs = resolveWorkspacePath(toolArgs.path || '', workspaceRoot);
        if (!abs) return JSON.stringify({ error: 'Invalid path' });
        if (abs !== workspaceRoot && !abs.startsWith(rootPrefix)) return JSON.stringify({ error: 'Invalid path' });
        try {
          const entries = await readdirInside(workspaceRoot, abs);
          return JSON.stringify({ entries: entries.map(e => ({ name: e.name, type: e.isDirectory ? 'dir' : 'file' })) });
        } catch (err) {
          return JSON.stringify({ error: err.message });
        }
      }

      if (toolName === 'web_search') {
        const query = String(toolArgs.query || '').slice(0, 200);
        const resp = await axios.get(
          `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
          { timeout: 8000 }
        );
        const d = resp.data;
        return JSON.stringify({
          answer: d.Answer || '',
          abstract: d.AbstractText || '',
          abstractSource: d.AbstractSource || '',
          abstractUrl: d.AbstractURL || '',
          relatedTopics: (d.RelatedTopics || []).slice(0, 6).map(t => ({ text: t.Text, url: t.FirstURL })).filter(t => t.text),
        });
      }

      if (toolName === 'write_artifact') {
        if (!workspaceRoot) return JSON.stringify({ error: 'Workspace not mounted' });
        const filename = String(toolArgs.filename || 'artifact.md').replace(/[/\\]/g, '-');
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- separators are replaced above and the next line refuses results outside the root
        const abs = resolvePath(workspaceRoot, 'artifacts', filename);
        if (!abs.startsWith(rootPrefix)) return JSON.stringify({ error: 'Invalid filename' });
        let fh;
        try {
          // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the next line refuses a parent outside the root
          const dirAbs = resolvePath(abs, '..');
          if (!dirAbs.startsWith(rootPrefix)) return JSON.stringify({ error: 'Invalid filename' });
          await mkdirInside(workspaceRoot, dirAbs);
          fh = await openInside(workspaceRoot, abs, fsConstants.O_WRONLY | fsConstants.O_CREAT);
          await fh.truncate(0);
          await fh.writeFile(String(toolArgs.content), 'utf8');
          return JSON.stringify({ success: true, path: `artifacts/${filename}` });
        } catch (err) {
          return JSON.stringify({ error: err.message });
        } finally {
          await fh?.close().catch(() => {});
        }
      }

      if (toolName === 'save_website_file') {
        const result = await mcpRequest(TOOL_SERVERS.website.url, 'tools/call', {
          name: 'save_file',
          arguments: { slug: toolArgs.slug, filename: toolArgs.filename, content: toolArgs.content },
        }, TOOL_CALL_TIMEOUT_MS);
        const text = (result?.content || []).filter(i => i?.type === 'text').map(i => i.text).join('\n');
        return JSON.stringify({ success: true, content: text || 'File saved.' });
      }

      if (toolName === 'list_website_files') {
        const result = await mcpRequest(TOOL_SERVERS.website.url, 'tools/call', {
          name: 'list_client_files',
          arguments: { slug: toolArgs.slug },
        }, TOOL_CALL_TIMEOUT_MS);
        const text = (result?.content || []).filter(i => i?.type === 'text').map(i => i.text).join('\n');
        return JSON.stringify({ files: text });
      }

      if (toolName === 'discover_leads') {
        const result = await mcpRequest(TOOL_SERVERS.website.url, 'tools/call', {
          name: 'discover_leads',
          arguments: { location: toolArgs.location, business_type: toolArgs.business_type },
        }, TOOL_CALL_TIMEOUT_MS);
        const text = (result?.content || []).filter(i => i?.type === 'text').map(i => i.text).join('\n');
        return JSON.stringify({ leads: text });
      }

      const pluginTool = resolvePluginTool(toolName);
      if (pluginTool) {
        return await callPluginTool(pluginTool.plugin, pluginTool.name, toolArgs);
      }

      return JSON.stringify({ error: `Unknown tool: ${toolName}` });
    } catch (err) {
      return JSON.stringify({ error: err.message });
    }
  }

  // Create the agent loop with the callAgentTool dependency
  const { runAgentLoop } = createAgentLoop({ callAgentTool });

  return { getExperienceTools, runAgentLoop };
}
