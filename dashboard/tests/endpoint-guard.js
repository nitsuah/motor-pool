/**
 * Target checks for the endpoint registry: address classes, the opt-in
 * allowlist, DNS resolution (mocked) and connecting to the checked address.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  classifyAddress, fetchPinned, parseAllowList, resolveEndpointTarget, validateEndpointUrl,
} from '../modules/endpoint-guard.js';
import { createEndpointsRouter } from '../routes/endpoints.js';

const lookupMap = (map) => async (host) => {
  if (!map[host]) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return map[host].map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
};
const none = parseAllowList('');
const check = (url, opts = {}) => validateEndpointUrl(url, { allowList: none, lookup: lookupMap({}), ...opts });

console.log('Endpoint guard tests');

// classification
for (const [addr, kind] of [
  ['127.0.0.1', 'loopback'], ['127.8.8.8', 'loopback'], ['::1', 'loopback'],
  ['10.1.2.3', 'private'], ['172.16.0.1', 'private'], ['172.31.255.255', 'private'], ['192.168.0.9', 'private'],
  ['100.64.0.1', 'private'], ['100.127.255.254', 'private'], ['fd12:3456::1', 'private'], ['fc00::1', 'private'],
  ['::ffff:10.0.0.5', 'private'], ['::ffff:192.168.1.1', 'private'], ['::ffff:a00:5', 'private'],
  ['::ffff:127.0.0.1', 'loopback'],
  ['169.254.169.254', 'blocked'], ['::ffff:169.254.169.254', 'blocked'], ['100.100.100.200', 'blocked'],
  ['0.0.0.0', 'blocked'], ['fe80::1', 'blocked'], ['fd00:ec2::254', 'blocked'], ['::', 'blocked'],
  ['172.32.0.1', 'public'], ['100.128.0.1', 'public'], ['93.184.216.34', 'public'], ['2606:4700::1111', 'public'],
]) {
  assert.equal(classifyAddress(addr), kind, `${addr} is ${kind}`);
}

// literal addresses
assert.equal(await check('http://127.0.0.1:11434'), null, 'loopback allowed');
assert.equal(await check('http://localhost:11434', { lookup: lookupMap({ localhost: ['127.0.0.1', '::1'] }) }), null, 'localhost allowed');
for (const url of [
  'http://10.0.0.5:11434', 'http://172.20.1.1/', 'http://192.168.1.20:11434', 'http://100.64.9.9/',
  'http://[fd00:1::5]/', 'http://[::ffff:192.168.1.20]/', 'http://[::ffff:10.0.0.5]:80/', 'http://3232235796/',
]) {
  assert.ok(await check(url), `${url} refused`);
}
for (const url of [
  'http://169.254.169.254/latest/meta-data', 'http://[::ffff:169.254.169.254]/', 'http://metadata.google.internal/',
  'http://100.100.100.200/', 'http://[fe80::1]/', 'http://0.0.0.0/',
]) {
  assert.ok(await check(url), `${url} refused`);
}
assert.ok(await check('ftp://127.0.0.1/'), 'non-http refused');
assert.ok(await check('http://user:pw@127.0.0.1/'), 'embedded credentials refused');

// allowlist
const allow = parseAllowList('192.168.1.20:11434, 10.8.0.0/16, [fd12:3456::1], lan-box.internal:8080, bogus/99, :::');
{
  const dropped = [];
  parseAllowList('ok.lan, bogus/99, bad_host, x:99999', (i) => dropped.push(i));
  assert.deepEqual(dropped, ['bogus/99', 'bad_host', 'x:99999'], 'invalid allowlist entries are reported');
}
assert.equal(await check('http://192.168.1.20:11434', { allowList: allow }), null, 'allowlisted host:port allowed');
assert.ok(await check('http://192.168.1.20:9999', { allowList: allow }), 'other port on allowlisted host refused');
assert.ok(await check('http://192.168.1.21:11434', { allowList: allow }), 'neighbour host refused');
assert.equal(await check('http://10.8.3.4:1234', { allowList: allow }), null, 'CIDR entry allowed');
assert.ok(await check('http://10.9.3.4:1234', { allowList: allow }), 'outside CIDR refused');
assert.equal(await check('http://[fd12:3456::1]:5000', { allowList: allow }), null, 'IPv6 entry allowed');
assert.equal(await check('http://[::ffff:10.8.3.4]/', { allowList: allow }), null, 'mapped form matches IPv4 CIDR entry');
assert.equal(
  await check('http://lan-box.internal:8080', { allowList: allow, lookup: lookupMap({ 'lan-box.internal': ['192.168.7.7'] }) }),
  null, 'allowlisted hostname allowed',
);
assert.ok(
  await check('http://lan-box.internal:9090', { allowList: allow, lookup: lookupMap({ 'lan-box.internal': ['192.168.7.7'] }) }),
  'allowlisted hostname on another port refused',
);
assert.ok(await check('http://169.254.169.254/', { allowList: parseAllowList('169.254.0.0/16') }), 'metadata refused even if listed');
const mappedCidr = parseAllowList('::ffff:192.168.1.0/120');
assert.equal(await check('http://[::ffff:192.168.1.20]/', { allowList: mappedCidr }), null, 'mapped IPv6 CIDR entry allowed');
assert.equal(await check('http://192.168.1.20/', { allowList: mappedCidr }), null, 'mapped IPv6 CIDR entry matches IPv4 form');
assert.ok(await check('http://192.168.2.20/', { allowList: mappedCidr }), 'outside mapped IPv6 CIDR refused');
assert.equal(parseAllowList('::ffff:192.168.1.0/64').cidrs.length, 0, 'mapped entry with a prefix below 96 is ignored');
const absolute = parseAllowList('lan-box.internal.');
assert.equal(
  await check('http://lan-box.internal/', { allowList: absolute, lookup: lookupMap({ 'lan-box.internal': ['192.168.7.7'] }) }),
  null, 'trailing-dot hostname entry allowed',
);
assert.ok(
  await check('http://lan-box.internal/', { allowList: none, lookup: lookupMap({ 'lan-box.internal': ['192.168.7.7'] }) }),
  'same host refused without the entry',
);
assert.equal(
  await check('http://lan-box.internal:8080/', { allowList: parseAllowList('lan-box.internal.:8080'), lookup: lookupMap({ 'lan-box.internal': ['192.168.7.7'] }) }),
  null, 'trailing-dot hostname entry keeps its port restriction',
);

// DNS resolution
const dns = lookupMap({
  'public.example': ['93.184.216.34'],
  'lan.example': ['192.168.1.50'],
  'mixed.example': ['93.184.216.34', '10.0.0.9'],
  'mapped.example': ['::ffff:10.0.0.9'],
  'meta.example': ['169.254.169.254'],
});
assert.equal(await check('https://public.example', { lookup: dns }), null, 'public hostname allowed');
assert.ok(await check('http://lan.example:11434', { lookup: dns }), 'hostname resolving to private IP refused');
assert.ok(await check('http://mixed.example', { lookup: dns }), 'any private answer refuses the host');
assert.ok(await check('http://mapped.example', { lookup: dns }), 'hostname resolving to mapped private IP refused');
assert.ok(await check('http://meta.example', { lookup: dns }), 'hostname resolving to metadata refused');
assert.ok(await check('http://nope.example', { lookup: dns }), 'unresolvable host refused');
assert.equal(await check('http://lan.example:11434', { lookup: dns, allowList: parseAllowList('lan.example:11434') }), null, 'allowlisted hostname allowed');
assert.equal(await check('http://lan.example:11434', { lookup: dns, allowList: parseAllowList('192.168.1.0/24') }), null, 'resolved address in allowed CIDR');
const resolved = await resolveEndpointTarget('https://public.example/v1', { lookup: dns, allowList: none });
assert.equal(resolved.address, '93.184.216.34');
assert.equal(resolved.port, 443);

// Route level: save-time and proxy-time checks; connection goes to the checked address.
const upstream = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ data: [{ id: `model-for-${req.headers.host.split(':')[0]}` }] }));
});
await new Promise(r => upstream.listen(0, '127.0.0.1', r));
const upstreamPort = upstream.address().port;

let answers = ['127.0.0.1'];
const LLM_CONFIG = {};
const app = express();
app.use('/api', createEndpointsRouter({
  LLM_CONFIG,
  logStructured: () => {},
  requireEndpointWrite: (_req, _res, next) => next(),
  guardOptions: { allowList: none, lookup: async () => answers.map(address => ({ address, family: 4 })) },
}));
// fetchPinned: address fallback, absolute deadline, redirects.
const slow = http.createServer((req, res) => {
  if (req.url === '/redirect') { res.writeHead(302, { Location: 'http://127.0.0.1:1/' }); res.write('x'); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  const timer = setInterval(() => res.write(' '), 50);
  res.on('close', () => clearInterval(timer));
});
await new Promise(r => slow.listen(0, '127.0.0.1', r));
const slowPort = slow.address().port;
const pinTarget = { addresses: [{ address: '127.0.0.2', family: 4 }, { address: '127.0.0.1', family: 4 }] };
try {
  const fell = await fetchPinned(`http://models.test:${upstreamPort}/v1/models`, pinTarget);
  assert.equal(fell.status, 200, 'falls back to the next checked address');
  await assert.rejects(
    fetchPinned(`http://models.test:${slowPort}/`, pinTarget, { signal: AbortSignal.timeout(400) }),
    'deadline applies while the body is still arriving',
  );
  await assert.rejects(fetchPinned(`http://models.test:${slowPort}/redirect`, pinTarget), /Redirects/, 'redirect is an error');
} finally {
  slow.closeAllConnections?.();
  slow.close();
}

const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}/api`;
const post = (data) => fetch(`${base}/config/endpoints`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
});

try {
  // Hostname only resolvable through the mocked lookup: proves the checked IP is used.
  assert.equal((await post({ key: 'rebind', url: `http://models.test:${upstreamPort}` })).status, 200, 'saved while it resolves to loopback');
  const ok = await (await fetch(`${base}/proxy-models?endpoint=rebind`)).json();
  assert.deepEqual(ok.models, ['model-for-models.test'], 'request reached the checked address with the original Host');

  answers = ['192.168.1.50'];
  const refused = await fetch(`${base}/proxy-models?endpoint=rebind`);
  assert.equal(refused.status, 400, 'proxy refuses once the name resolves to a private address');

  assert.equal((await post({ key: 'lan_try', url: 'http://lan.test:11434' })).status, 400, 'save refused for private resolution');
  assert.equal((await post({ key: 'lan_literal', url: 'http://192.168.1.20:11434' })).status, 400, 'save refused for LAN literal');
  assert.equal((await post({ key: 'loop', url: 'http://127.0.0.1:11434' })).status, 200, 'save allows loopback');
  console.log('Endpoint guard tests passed.');
} catch (err) {
  console.error('Endpoint guard tests failed:', err.message);
  process.exitCode = 1;
} finally {
  server.close();
  upstream.close();
}
