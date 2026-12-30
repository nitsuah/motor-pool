// Backing services: the registry, HTTP/TCP probes, and docker compose control.
import axios from 'axios';
import { existsSync } from 'fs';
import net from 'net';
import { LLM_CONFIG, NEMOCLAW_URL, BB_MCP_URL, BB_MCP_ENABLED, OPENLLM_ENABLED, TOOL_SERVERS } from '../llm-config.js';
import {
  DOCKER_COMPOSE_FILE, DOCKER_ENV_FILE, DOCKER_PROJECT_DIR, PRIMARY_LLM_URL_CANDIDATES, execFileAsync,
} from './config.js';

export async function checkHttpService(url, timeoutMs = 3000) {
  await axios.get(url, { timeout: timeoutMs });
}

export function getServiceRegistry() {
  return {
    ollama: {
      key: 'ollama', label: 'Ollama', backendType: 'ollama-container',
      composeService: 'ollama', ports: '8081:8080', controllable: true,
      checkType: 'http', probePath: '/api/tags', candidates: PRIMARY_LLM_URL_CANDIDATES,
    },
    nemoclaw: {
      key: 'nemoclaw', label: 'NemoClaw', backendType: 'sandbox',
      composeService: 'nemoclaw', composeProfile: 'sandbox', ports: '9000:8080',
      controllable: true, checkType: 'tcp', probePath: null, candidates: [NEMOCLAW_URL],
    },
    bb_mcp: {
      key: 'bb_mcp', label: 'Blackboard MCP', backendType: 'mcp',
      composeService: 'bb-mcp', ports: '3100:3100', controllable: BB_MCP_ENABLED,
      checkType: 'http', probePath: '/health', candidates: [BB_MCP_URL],
      disabledReason: BB_MCP_ENABLED ? null : 'BB_MCP_ENABLED=false',
    },
    llm_openllm: {
      key: 'llm_openllm', label: 'llama.cpp', backendType: 'openllm-container',
      composeService: 'llm_openllm', composeProfile: 'openllm', ports: '8082:3000',
      controllable: OPENLLM_ENABLED, checkType: 'http', probePath: '/v1/models',
      candidates: [LLM_CONFIG.openllm.url],
      disabledReason: OPENLLM_ENABLED ? null : 'OPENLLM_ENABLED=false',
    },
    tool_content_gen: {
      key: 'tool_content_gen', label: 'Content Gen', backendType: 'mcp',
      composeService: TOOL_SERVERS.content_gen.composeService, composeProfile: 'tools',
      ports: TOOL_SERVERS.content_gen.ports, controllable: true,
      checkType: 'http', probePath: '/health', candidates: [TOOL_SERVERS.content_gen.url],
    },
    tool_website: {
      key: 'tool_website', label: 'Website Agent', backendType: 'mcp',
      composeService: TOOL_SERVERS.website.composeService, composeProfile: 'tools',
      ports: TOOL_SERVERS.website.ports, controllable: true,
      checkType: 'http', probePath: '/health', candidates: [TOOL_SERVERS.website.url],
    },
  };
}

export async function runComposeAction(action, serviceName, composeProfile = null) {
  const profileFlag = composeProfile ? ['--profile', composeProfile] : [];
  const envFileFlag = existsSync(DOCKER_ENV_FILE) ? ['--env-file', DOCKER_ENV_FILE] : [];
  const base = ['-f', DOCKER_COMPOSE_FILE, '--project-directory', DOCKER_PROJECT_DIR, ...envFileFlag];
  const actionArgs = {
    start:   [...base, ...profileFlag, 'up', '-d', serviceName],
    stop:    [...base, 'stop', serviceName],
    restart: [...base, ...profileFlag, 'restart', serviceName],
  };
  const args = actionArgs[action];
  if (!args) throw new Error(`Unsupported action: ${action}`);
  let lastError = null;
  for (const [cmd, ...prefix] of [['docker', 'compose'], ['docker-compose']]) {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, [...prefix, ...args], { timeout: 60_000, maxBuffer: 1024 * 1024 });
      return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
    } catch (error) {
      lastError = error;
      const details = `${error.message || ''}\n${error.stderr || ''}`;
      const binaryMissing = error.code === 'ENOENT' || /(not found|is not recognized|docker-compose: not found|docker: not found|is not a docker command|unknown shorthand flag:\s*'f'\s*in -f)/i.test(details);
      if (!binaryMissing) throw error;
    }
  }
  throw lastError || new Error('Docker Compose CLI is not available in the dashboard container.');
}

export async function checkTcpService(url, timeoutMs = 3000) {
  const parsed = new URL(url);
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish());
    socket.on('timeout', () => finish(new Error('timeout')));
    socket.on('error', (error) => finish(error));
  });
}
