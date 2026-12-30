/**
 * NINEROUTER_URL validation: off without a key, the endpoint guard decides
 * which URLs may be used, and a refused one turns the endpoint off.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAllowList, validateNineRouter } from '../modules/endpoint-guard.js';
import { configureNineRouter, LLM_CONFIG } from '../modules/llm-config.js';
import { resolveEndpointUrl } from '../modules/server/llm-resolution.js';

const seen = [];
const router = http.createServer((req, res) => {
  seen.push({ path: req.url, auth: req.headers.authorization });
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ data: [{ id: 'MAX' }] }));
});
await new Promise(resolve => router.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${router.address().port}`;

const none = parseAllowList('');
const privateHost = async () => [{ address: '172.17.0.1', family: 4 }];
const metadata = async () => [{ address: '169.254.169.254', family: 4 }];

try {
  console.log('9router validation tests');

  assert.deepEqual(await validateNineRouter({ url, apiKey: '', model: 'MAX' }), { status: 'off' });
  assert.equal(seen.length, 0, 'nothing is contacted without a key');

  for (const base of [url, `${url}/v1/`]) {
    const ok = await validateNineRouter({ url: base, apiKey: 'k', model: 'MAX' }, { allowList: none });
    assert.equal(ok.status, 'ok');
    assert.equal(ok.modelAvailable, true);
    assert.deepEqual(seen.at(-1), { path: '/v1/models', auth: 'Bearer k' });
  }

  const before = seen.length;
  const hostUrl = 'http://host.docker.internal:20128';
  const unlisted = await validateNineRouter({ url: hostUrl, apiKey: 'k' }, { allowList: none, lookup: privateHost });
  assert.equal(unlisted.status, 'not_allowlisted');
  assert.equal(unlisted.allowEntry, 'host.docker.internal:20128');
  const listed = await validateNineRouter({ url: hostUrl, apiKey: 'k' },
    { allowList: parseAllowList(unlisted.allowEntry), lookup: privateHost, signal: AbortSignal.timeout(500) });
  assert.equal(listed.status, 'unreachable', 'allowlisted: the guard passes and the address is tried');

  for (const [bad, lookup] of [
    [hostUrl, metadata],
    ['http://169.254.169.254', undefined],
    ['ftp://127.0.0.1', undefined],
    ['http://user:pw@127.0.0.1', undefined],
    ['not a url', undefined],
  ]) {
    const config = { url: bad, apiKey: 'k', defaultModel: 'MAX' };
    const events = [];
    const result = await configureNineRouter({ config, lookup, allowList: parseAllowList(bad.startsWith('http://169') ? '169.254.169.254' : ''), log: (_l, event) => events.push(event) });
    assert.equal(result.status, 'refused', bad);
    assert.deepEqual([config.url, config.apiKey], ['', ''], `${bad} is turned off`);
    assert.deepEqual(events, ['ninerouter_disabled']);
  }
  assert.equal(seen.length, before, 'refused URLs never reach the test router');

  // The refused entry reports itself unavailable instead of using the primary URL.
  LLM_CONFIG.ninerouter.url = 'http://169.254.169.254';
  LLM_CONFIG.ninerouter.apiKey = 'k';
  await configureNineRouter({ allowList: none });
  await assert.rejects(resolveEndpointUrl('ninerouter'), /unavailable/);

  let lookups = 0;
  const flaky = async () => {
    if (lookups++) throw new Error('EAI_AGAIN');
    return [{ address: '172.17.0.1', family: 4 }];
  };
  assert.equal((await validateNineRouter({ url: hostUrl, apiKey: 'k' }, { allowList: none, lookup: flaky })).status, 'unresolved');

  const publicHost = async () => [{ address: '93.184.216.34', family: 4 }];
  const insecure = await validateNineRouter({ url: 'http://router.example.com', apiKey: 'k' }, { allowList: none, lookup: publicHost });
  assert.deepEqual(insecure, { status: 'insecure' });

  // An allowlist that only exists in .env still applies when the guard is
  // imported before dotenv has run (llm-config imports it that way).
  const dir = mkdtempSync(join(tmpdir(), 'allow-env-'));
  writeFileSync(join(dir, '.env'), 'DASHBOARD_ENDPOINT_ALLOW_HOSTS=10.1.2.3:11434\n');
  const modules = new URL('../modules/', import.meta.url);
  const script = `
    await import(${JSON.stringify(new URL('llm-config.js', modules).href)});
    const { validateEndpointUrl } = await import(${JSON.stringify(new URL('endpoint-guard.js', modules).href)});
    process.stdout.write('\\nresult=' + await validateEndpointUrl('http://10.1.2.3:11434'));`;
  const env = { ...process.env };
  delete env.DASHBOARD_ENDPOINT_ALLOW_HOSTS;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, env, encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  assert.match(out, /result=null/);

  const config = { url, apiKey: 'k', defaultModel: 'other' };
  const events = [];
  await configureNineRouter({ config, allowList: none, log: (_l, event) => events.push(event) });
  assert.deepEqual(events, ['ninerouter_model_missing']);
  assert.deepEqual([config.url, config.apiKey], [url, 'k'], 'a usable endpoint is left alone');

  console.log('✅ 9router validation tests passed');
} finally {
  router.close();
}
