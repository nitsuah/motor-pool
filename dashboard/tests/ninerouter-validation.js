/**
 * NINEROUTER_URL validation: off without a key, the endpoint guard decides
 * which URLs may be used, and a refused one turns the endpoint off.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseAllowList, validateNineRouter } from '../modules/endpoint-guard.js';
import { configureNineRouter } from '../modules/llm-config.js';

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

  const config = { url, apiKey: 'k', defaultModel: 'other' };
  const events = [];
  await configureNineRouter({ config, allowList: none, log: (_l, event) => events.push(event) });
  assert.deepEqual(events, ['ninerouter_model_missing']);
  assert.deepEqual([config.url, config.apiKey], [url, 'k'], 'a usable endpoint is left alone');

  console.log('✅ 9router validation tests passed');
} finally {
  router.close();
}
