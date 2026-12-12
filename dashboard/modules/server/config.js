// Environment-derived settings for server.js.
// server.js imports this after all of its other dependencies, so .env is loaded at
// the same point as before: after those modules have read their own defaults.
import dotenv from 'dotenv';
import { exec, execFile } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { isTruthyEnv } from '../llm-config.js';
dotenv.config();

export const DASHBOARD_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const PORT = process.env.PORT || 3000;
export const execAsync = promisify(exec);
export const execFileAsync = promisify(execFile);
export const DOCKER_CONTROL_ENABLED = isTruthyEnv(process.env.AGENT_BOARD_ENABLE_DOCKER_CONTROL);
export const DOCKER_COMPOSE_FILE = process.env.DOCKER_COMPOSE_FILE || join(DASHBOARD_DIR, '..', 'config', 'docker-compose.yml');
export const DOCKER_PROJECT_DIR = process.env.DOCKER_PROJECT_DIR || join(DASHBOARD_DIR, '..', 'config');
export const DOCKER_ENV_FILE = process.env.DOCKER_ENV_FILE || join(DASHBOARD_DIR, '..', 'config', '.env');
export const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || null;
export const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || null;
export const TMUX_ENABLED = isTruthyEnv(process.env.AGENT_BOARD_ENABLE_TMUX);
export const TMUX_SESSION = process.env.AGENT_BOARD_TMUX_SESSION || 'agentboard';
export const WORKTREE_ROOT = process.env.AGENT_BOARD_WORKTREE_ROOT || null;
// Fail-closed allowlist of commands the worktree route may execute. Empty = none.
export const TMUX_ALLOWED_COMMANDS = String(process.env.AGENT_BOARD_TMUX_ALLOWED_COMMANDS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
export const WEBSITE_OUTPUT_DIR = process.env.WEBSITE_OUTPUT_DIR || join(DASHBOARD_DIR, '..', 'tools', 'website', 'output');

export function parseUrlListEnv(rawValue, fallback = []) {
  const fromEnv = String(rawValue || '').split(',').map(s => s.trim()).filter(Boolean);
  const merged = [...fromEnv, ...fallback].map(s => String(s || '').trim().replace(/\/+$/, '')).filter(Boolean);
  const seen = new Set();
  const unique = [];
  for (const candidate of merged) {
    try {
      new URL(candidate);
      if (!seen.has(candidate)) { unique.push(candidate); seen.add(candidate); }
    } catch { /* invalid URL, skip */ }
  }
  return unique;
}

export const PUBLIC_DEMO_MODE = isTruthyEnv(process.env.PUBLIC_DEMO_MODE);
export const DEMO_EXPERIENCE = 'safechat';

export function resolveRequestedExperience(requestedExperience) {
  return PUBLIC_DEMO_MODE ? DEMO_EXPERIENCE : requestedExperience;
}

// Background tasks default to developer, but go through the same demo policy as interactive sessions.
export function resolveTaskExperience(task) {
  return resolveRequestedExperience(task?.experience || 'developer');
}

export const IN_DOCKER = existsSync('/.dockerenv');

export const TOOL_CALL_TIMEOUT_MS = Number(process.env.TOOL_CALL_TIMEOUT_MS || 11 * 60_000);
export const PRIMARY_LLM_URL_CANDIDATES = parseUrlListEnv(
  process.env.PRIMARY_LLM_URL_CANDIDATES,
  [
    process.env.PRIMARY_LLM_URL || 'http://ollama:8080',
    'http://localhost:8081',
    'http://localhost:11434',
  ]
);
export const MAX_INPUT_CHARS = Number(process.env.MAX_INPUT_CHARS || 4000);
export const MAX_OUTPUT_CHARS = Number(process.env.MAX_OUTPUT_CHARS || 5000);
export const MODEL_PULL_TIMEOUT_MS = Number(process.env.MODEL_PULL_TIMEOUT_MS || 20 * 60_000);
