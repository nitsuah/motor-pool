// Input limits and the slash commands answered without calling a model.
import axios from 'axios';
import { normalizePromptText } from '../../safety.js';
import { BB_MCP_ENABLED, BB_MCP_URL, NEMOCLAW_URL } from '../llm-config.js';
import { MAX_INPUT_CHARS } from './config.js';

export async function runPromptHandlers(rawMessage, session, safetyMode) {
  const normalized = normalizePromptText(rawMessage);
  if (!normalized) {
    return { handled: true, blocked: true, classification: { category: 'blocked', reason: 'empty_message' }, response: 'Please enter a message before sending.' };
  }
  if (normalized.length > MAX_INPUT_CHARS) {
    return { handled: true, blocked: true, classification: { category: 'blocked', reason: 'message_too_long' }, response: `Your message is too long (${normalized.length} chars). Please keep it under ${MAX_INPUT_CHARS} characters.` };
  }
  if (normalized === '/safety') {
    return { handled: true, blocked: false, classification: { category: 'safe', reason: 'handler_safety' }, response: `Safety mode: ${safetyMode}. Endpoint: ${session.endpoint}. Model: ${session.model}` };
  }
  if (normalized === '/bb-health') {
    if (!BB_MCP_ENABLED) {
      return { handled: true, blocked: false, classification: { category: 'safe', reason: 'handler_bb_health_disabled' }, response: 'Blackboard MCP is disabled. Set BB_MCP_ENABLED=true to enable bb-mcp checks and proxy routes.' };
    }
    try {
      const resp = await axios.get(`${BB_MCP_URL}/health`, { timeout: 4000 });
      const status = resp.data?.status || 'unknown';
      const name = resp.data?.name || 'bb-mcp';
      return { handled: true, blocked: false, classification: { category: 'safe', reason: 'handler_bb_health' }, response: `Blackboard MCP is reachable. Service: ${name}. Status: ${status}.` };
    } catch (error) {
      return { handled: true, blocked: false, classification: { category: 'safe', reason: 'handler_bb_health' }, response: `Blackboard MCP check failed: ${error.message}` };
    }
  }
  if (normalized === '/nemoclaw-health') {
    try {
      await axios.get(`${NEMOCLAW_URL}/`, { timeout: 4000 });
      return { handled: true, blocked: false, classification: { category: 'safe', reason: 'handler_nemoclaw_health' }, response: 'NemoClaw gateway is reachable.' };
    } catch (error) {
      return { handled: true, blocked: false, classification: { category: 'safe', reason: 'handler_nemoclaw_health' }, response: `NemoClaw check failed: ${error.message}` };
    }
  }
  return { handled: false, blocked: false, message: normalized };
}
