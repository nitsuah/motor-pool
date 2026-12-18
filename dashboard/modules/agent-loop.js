import axios from 'axios';
import { randomUUID } from 'crypto';

const TOOL_RESULT_MAX_CHARS = 8000;
const MAX_CONSECUTIVE_TOOL_ERRORS = 3;

function capToolResult(result) {
  if (result.length <= TOOL_RESULT_MAX_CHARS) return result;
  const truncated = result.slice(0, TOOL_RESULT_MAX_CHARS);
  try {
    const parsed = JSON.parse(result);
    const capped = { ...parsed, _truncated: true, _originalLength: result.length };
    if (parsed.stdout) capped.stdout = parsed.stdout.slice(0, TOOL_RESULT_MAX_CHARS - 200) + '\n[truncated]';
    if (parsed.content) capped.content = parsed.content.slice(0, TOOL_RESULT_MAX_CHARS - 200) + '\n[truncated]';
    const out = JSON.stringify(capped);
    return out.length <= TOOL_RESULT_MAX_CHARS ? out : out.slice(0, TOOL_RESULT_MAX_CHARS) + '\n[truncated]';
  } catch {
    return truncated + '\n[truncated]';
  }
}

// Small local models (e.g. llama3.2:3b via Ollama) sometimes write a tool
// call as plain JSON text instead of a structured tool_calls entry. Treat
// the reply as a call only when the whole reply is one JSON object naming a
// tool that was actually offered; anything else stays ordinary text.
function parseTextToolCall(content, allowedToolNames) {
  const text = String(content || '').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  const name = obj?.name;
  const args = obj?.parameters ?? obj?.arguments ?? {};
  if (typeof name !== 'string' || !allowedToolNames.has(name)) return null;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  return { id: `call_${randomUUID()}`, type: 'function', function: { name, arguments: args } };
}

// Assistant tool_calls as they must appear in the conversation history:
// OpenAI Chat Completions requires id, type and JSON-string arguments (and the
// tool result's tool_call_id must match that id); Ollama takes object arguments.
function toHistoryToolCall(tc, apiStyle) {
  const name = tc.function?.name || tc.name;
  const args = tc.function?.arguments ?? tc.arguments ?? {};
  if (apiStyle === 'openai') {
    return { id: tc.id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
  }
  return { ...tc, function: { ...(tc.function || {}), name, arguments: args } };
}

async function streamAgentReply(msgs, apiStyle, llmUrl, llmHeaders, session, tools, options) {
  const { signal, onToken, onReset } = options;
  const reqBody = { model: session.model, messages: msgs, stream: true };
  if (tools.length > 0) reqBody.tools = tools;
  const endpoint = apiStyle === 'openai' ? `${llmUrl}/chat/completions` : `${llmUrl}/api/chat`;
  const response = await axios.post(endpoint, reqBody, {
    headers: llmHeaders, responseType: 'stream', timeout: 120000, signal,
  });

  return new Promise((resolve, reject) => {
    const stream = response.data;
    let settled = false;
    let lineBuffer = '';
    let content = '';
    let pendingPrefix = '';
    let shouldStreamContent = false;
    let sawToolCall = false;
    let openAiToolCalls = new Map();
    const ollamaToolCalls = [];

    let stallTimer = null;
    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stream.destroy(new Error('LLM stream stalled — no data for 30s')), 30_000);
    };
    const cleanUp = () => {
      clearTimeout(stallTimer);
      signal?.removeEventListener('abort', abortStream);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanUp();
      error ? reject(error) : resolve({
        message: { content, tool_calls: [...ollamaToolCalls, ...openAiToolCalls.values()] },
      });
    };
    const abortStream = () => stream.destroy(signal.reason || new Error('Agent stream aborted'));
    if (signal?.aborted) abortStream();
    else signal?.addEventListener('abort', abortStream, { once: true });

    const emitContent = (token) => {
      if (!token) return;
      content += token;
      if (sawToolCall || !onToken) return;
      if (shouldStreamContent) {
        onToken(token);
        return;
      }
      // A text-encoded tool call is valid only when the entire response is a
      // JSON object. Hold a leading `{` until we can distinguish it from a
      // normal prose answer, so tool arguments are never shown as chat text.
      pendingPrefix += token;
      const first = pendingPrefix.trimStart()[0];
      if (!first) return;
      if (first === '{') return;
      shouldStreamContent = true;
      onToken(pendingPrefix);
      pendingPrefix = '';
    };

    const markToolCalls = () => {
      if (sawToolCall) return;
      sawToolCall = true;
      pendingPrefix = '';
      if (content && onReset) onReset();
    };

    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const payloadText = trimmed.startsWith('data:') ? trimmed.slice(5).trimStart() : trimmed;
      if (payloadText === '[DONE]') return;
      let payload;
      try { payload = JSON.parse(payloadText); } catch { return; }

      if (apiStyle === 'openai') {
        const choice = payload.choices?.[0];
        const delta = choice?.delta || {};
        emitContent(delta.content || '');
        for (const call of delta.tool_calls || []) {
          markToolCalls();
          const current = openAiToolCalls.get(call.index) || {
            id: call.id || '', type: 'function', function: { name: '', arguments: '' },
          };
          if (call.id) current.id = call.id;
          if (call.function?.name) current.function.name += call.function.name;
          if (typeof call.function?.arguments === 'string') current.function.arguments += call.function.arguments;
          openAiToolCalls.set(call.index, current);
        }
        return;
      }

      const message = payload.message || {};
      emitContent(message.content || '');
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        markToolCalls();
        ollamaToolCalls.push(...message.tool_calls);
      }
    };

    stream.on('data', chunk => {
      resetStallTimer();
      lineBuffer += chunk.toString();
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop();
      lines.forEach(consumeLine);
    });
    stream.on('end', () => {
      if (lineBuffer) consumeLine(lineBuffer);
      if (!sawToolCall && pendingPrefix) onToken?.(pendingPrefix);
      finish();
    });
    stream.on('error', finish);
    stream.on('close', () => {
      if (!stream.readableEnded) finish(new Error('LLM stream closed before completion'));
    });
    resetStallTimer();
  });
}

export function createAgentLoop({ callAgentTool }) {
  async function runAgentLoop(msgs, apiStyle, llmUrl, llmHeaders, tools, session, options = {}) {
    const MAX_ITERATIONS = 5;
    const toolSession = options.repoRoot ? { ...session, repoRoot: options.repoRoot } : session;
    const toolLog = [];
    const localMsgs = [...msgs];
    let consecutiveErrors = 0;
    // The model is only ever offered this experience's active tool set (empty
    // for Safe Chat / plain-chat experiences, which never set reqBody.tools
    // below), but a tool_calls entry it returns anyway must not be dispatched
    // — an upstream/prompt-injected model claiming a tool name outside what
    // was actually offered would otherwise still reach callAgentTool, which
    // has no notion of "active experience" and will happily execute anything
    // it recognizes by name (CWE-862).
    const allowedToolNames = new Set(
      tools.map(t => t.function?.name || t.name).filter(Boolean),
    );

    const requestReply = async (requestMessages, requestTools = tools) => {
      if (options.stream) {
        return streamAgentReply(requestMessages, apiStyle, llmUrl, llmHeaders, session, requestTools, options);
      }
      const reqBody = { model: session.model, messages: requestMessages, stream: false };
      if (requestTools.length > 0) reqBody.tools = requestTools;
      const endpoint = apiStyle === 'openai' ? `${llmUrl}/chat/completions` : `${llmUrl}/api/chat`;
      const response = await axios.post(endpoint, reqBody, { headers: llmHeaders, timeout: 120000 });
      return response.data;
    };

    for (let i = 0; i < MAX_ITERATIONS; i++) {
      if (options.signal?.aborted) throw options.signal.reason || new Error('Agent stream aborted');
      const response = await requestReply(localMsgs);
      const msg = response.message || response.choices?.[0]?.message;
      let toolCalls = msg?.tool_calls || [];
      if (toolCalls.length === 0) {
        const textCall = parseTextToolCall(msg?.content, allowedToolNames);
        if (textCall) {
          toolCalls = [textCall];
          options.onReset?.();
        }
      }

      if (toolCalls.length === 0) {
        return { content: msg?.content || 'No response received', toolLog };
      }

      // Every call gets a stable id up front so the assistant entry and its tool
      // result reference the same one (Ollama calls often arrive without ids).
      toolCalls = toolCalls.map(tc => (tc.id ? tc : { ...tc, id: `call_${randomUUID()}` }));
      localMsgs.push({
        role: 'assistant',
        // A text-encoded call's JSON is the call itself, not prose to echo back.
        content: msg?.tool_calls?.length ? (msg.content || '') : '',
        tool_calls: toolCalls.map(tc => toHistoryToolCall(tc, apiStyle)),
      });

      for (const tc of toolCalls) {
        if (options.signal?.aborted) throw options.signal.reason || new Error('Agent stream aborted');
        const name = tc.function?.name || tc.name;
        const rawArgs = tc.function?.arguments || tc.arguments || '{}';
        const callId = tc.id;
        // A model can emit unparseable arguments; report it back as a tool
        // error (so the model can retry) instead of failing the whole turn.
        let args = rawArgs;
        let argsError = null;
        if (typeof rawArgs === 'string') {
          try { args = JSON.parse(rawArgs); } catch { args = {}; argsError = `Tool "${name}" arguments were not valid JSON`; }
        }

        const rawResult = argsError
          ? JSON.stringify({ error: argsError })
          : allowedToolNames.has(name)
            ? await callAgentTool(name, args, toolSession)
            : JSON.stringify({ error: `Tool "${name}" is not in the active tool list for this experience` });
        const result = capToolResult(rawResult);

        let parsed;
        try { parsed = JSON.parse(result); } catch { parsed = { raw: result }; }

        if (parsed?.error) {
          consecutiveErrors++;
          if (consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) {
            toolLog.push({ name, args, result: parsed, callId, aborted: true });
            return { content: `Tool loop aborted after ${consecutiveErrors} consecutive errors. Last error: ${parsed.error}`, toolLog };
          }
        } else {
          consecutiveErrors = 0;
        }

        toolLog.push({ name, args, result: parsed, callId });
        options.onToolCall?.({ name, args, result: parsed, callId });

        if (apiStyle === 'openai') {
          localMsgs.push({ role: 'tool', tool_call_id: callId, content: result });
        } else {
          localMsgs.push({ role: 'tool', content: result });
        }
      }
    }

    if (options.signal?.aborted) throw options.signal.reason || new Error('Agent stream aborted');
    const response = await requestReply(localMsgs, []);
    const msg = response.message || response.choices?.[0]?.message;
    return { content: msg?.content || 'No response received', toolLog };
  }

  return { runAgentLoop };
}
