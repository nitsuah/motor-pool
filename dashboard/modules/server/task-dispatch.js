// dispatchMessage for the task auto-runner: creates a session for the task,
// then runs the agent loop non-streaming.
import { randomBytes } from 'crypto';
import { LLM_CONFIG } from '../llm-config.js';
import { logStructured } from '../logger.js';
import { resolveTaskExperience } from './config.js';
import { prepareSessionForLlmCall, resolveEndpointUrl } from './llm-resolution.js';
import { upsertSessionContextWithSnapshot } from './session-persistence.js';
import { sessions } from './state.js';

export function createTaskDispatcher({ getExperienceTools, runAgentLoop }) {
  // dispatchMessage: creates or reuses a session, then runs the agent loop non-streaming
  return async (task) => {
    const sessionId = `sess_task_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const endpoint = 'primary';
    const resolvedLlmUrl = await resolveEndpointUrl(endpoint);
    const experience = resolveTaskExperience(task);
    const session = {
      id: sessionId,
      name: `[task] ${task.title.slice(0, 40)}`,
      model: LLM_CONFIG[endpoint]?.defaultModel || 'llama3',
      endpoint,
      llmUrl: resolvedLlmUrl,
      messages: [],
      createdAt: new Date(), updatedAt: new Date(),
      userId: task.assignedUserId || 'task-runner',
      userRole: null, experience, safetyMode: null, useSafeModeEnabled: false,
    };
    sessions.set(sessionId, session);
    upsertSessionContextWithSnapshot(session, logStructured);

    session.messages.push({ role: 'user', content: task.title, timestamp: new Date() });
    const prepared = await prepareSessionForLlmCall(session);
    const { llmUrl, apiStyle } = prepared;
    const apiKey = LLM_CONFIG[session.endpoint]?.apiKey || null;
    const streamHeaders = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const { buildSystemMessages } = await import('../../safety.js');
    const systemMessages = buildSystemMessages({ ...session, safetyMode: null });
    const historyMessages = session.messages.map(m => ({ role: m.role, content: m.content }));
    const msgs = [...systemMessages, ...historyMessages];
    const tools = getExperienceTools(experience);
    const result = await runAgentLoop(msgs, apiStyle, llmUrl, streamHeaders, tools, session);
    session.messages.push({ role: 'assistant', content: result.content, timestamp: new Date(), toolLog: result.toolLog?.length ? result.toolLog : undefined });
    session.updatedAt = new Date();
    upsertSessionContextWithSnapshot(session, logStructured);
    task.sessionId = sessionId;
    return result;
  };
}
