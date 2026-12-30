// The custom-model endpoint streaming from llama.cpp server. The chunks below are
// the shape a real `llama-server` sends: a null-content role delta first, a final
// empty delta with timings, then [DONE].
import assert from 'node:assert/strict';
import http from 'node:http';

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    requests.push({ path: req.url, body: JSON.parse(body) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, extra = {}) => res.write(`data: ${JSON.stringify({
      choices: [{ finish_reason: null, index: 0, delta }], object: 'chat.completion.chunk', ...extra,
    })}\n\n`);
    chunk({ role: 'assistant', content: null });
    chunk({ content: 'Hello' });
    setTimeout(() => {
      chunk({ content: ' there' });
      chunk({}, { timings: { predicted_n: 2 } });
      res.end('data: [DONE]\n\n');
    }, 20);
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
process.env.OPENLLM_URL = `http://127.0.0.1:${server.address().port}`;
process.env.OPENLLM_MODEL = 'bartowski/SmolLM2-135M-Instruct-GGUF:Q4_K_M';

const { LLM_CONFIG } = await import('../modules/llm-config.js');
const { createAgentLoop } = await import('../modules/agent-loop.js');
const { resolveEndpointUrl } = await import('../modules/server/llm-resolution.js');

console.log('llama.cpp streaming tests');
try {
  const llmUrl = await resolveEndpointUrl('openllm');
  const tokens = [];
  const session = { id: 's1', model: LLM_CONFIG.openllm.defaultModel, endpoint: 'openllm' };
  const { content } = await createAgentLoop({ callAgentTool: async () => ({}) }).runAgentLoop(
    [{ role: 'user', content: 'Say hello' }], LLM_CONFIG.openllm.apiStyle, llmUrl, {}, [], session,
    { stream: true, onToken: token => tokens.push(token) },
  );
  assert.deepEqual(tokens, ['Hello', ' there']);
  assert.equal(content, 'Hello there');
  assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'bartowski/SmolLM2-135M-Instruct-GGUF:Q4_K_M');
  assert.equal(requests[0].body.stream, true);
  console.log('✅ llama.cpp streaming tests passed');
} finally {
  server.close();
}
