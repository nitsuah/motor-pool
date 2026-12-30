/**
 * Target checks for the runtime endpoint registry.
 *
 * - Loopback targets are allowed.
 * - Cloud-metadata, link-local and other non-routable addresses are refused.
 * - Private / LAN ranges (RFC1918, CGNAT, ULA) are refused unless the operator
 *   lists them in DASHBOARD_ENDPOINT_ALLOW_HOSTS (comma-separated host[:port]
 *   or CIDR entries). The variable is read once, at first use.
 * - Hostnames are resolved first and every returned address is checked; the
 *   connection is then made to the checked address (see fetchPinned) so a
 *   second DNS answer cannot change the destination.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const BLOCKED_HOSTNAMES = new Set(['metadata.google.internal', 'metadata', 'instance-data']);

// ---- address parsing -------------------------------------------------------

function parseIPv4(text) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some(p => p > 255)) return null;
  return parts;
}

function parseIPv6(text) {
  let t = text.toLowerCase().replace(/%.*$/, '');
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(t);
  if (tail) {
    const v4 = parseIPv4(tail[1]);
    if (!v4) return null;
    t = t.slice(0, -tail[1].length) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = t.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const words = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return words.some(Number.isNaN) ? null : words;
}

/**
 * Normalise an address string to { family, bytes } where IPv4-mapped and
 * NAT64-embedded IPv6 forms are folded back to their IPv4 address.
 */
export function parseAddress(input) {
  const text = String(input).replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(text);
  if (v4) return { family: 4, bytes: v4 };
  const w = net.isIPv6(text) ? parseIPv6(text) : null;
  if (!w) return null;
  const embedded = (hi, lo) => ({ family: 4, bytes: [hi >> 8, hi & 255, lo >> 8, lo & 255] });
  const zeros = (n) => w.slice(0, n).every(x => x === 0);
  if (zeros(5) && w[5] === 0xffff) return embedded(w[6], w[7]); // ::ffff:a.b.c.d
  if (zeros(6) && (w[6] || w[7]) && w[7] !== 1) return embedded(w[6], w[7]); // ::a.b.c.d (deprecated)
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every(x => x === 0)) return embedded(w[6], w[7]); // NAT64
  return { family: 6, words: w };
}

function toBigInt(addr) {
  if (addr.family === 4) return addr.bytes.reduce((acc, b) => (acc << 8n) | BigInt(b), 0n);
  return addr.words.reduce((acc, x) => (acc << 16n) | BigInt(x), 0n);
}

function inCidr(addr, cidr) {
  if (addr.family !== cidr.family) return false;
  const bits = cidr.family === 4 ? 32 : 128;
  const shift = BigInt(bits - cidr.prefix);
  return (toBigInt(addr) >> shift) === (cidr.value >> shift);
}

const cidr4 = (s) => parseCidr(s);

// ---- classification --------------------------------------------------------

const V4_BLOCKED = ['0.0.0.0/8', '169.254.0.0/16', '100.100.100.200/32', '224.0.0.0/4', '240.0.0.0/4'].map(cidr4);
const V4_LOOPBACK = [cidr4('127.0.0.0/8')];
const V4_PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10'].map(cidr4);
const V6_BLOCKED = ['::/128', 'fe80::/10', 'fd00:ec2::/32', 'ff00::/8'].map(cidr4);
const V6_LOOPBACK = [cidr4('::1/128')];
const V6_PRIVATE = [cidr4('fc00::/7')];

/** @returns {'blocked'|'loopback'|'private'|'public'|'invalid'} */
export function classifyAddress(input) {
  const addr = typeof input === 'object' ? input : parseAddress(input);
  if (!addr) return 'invalid';
  const [blocked, loopback, priv] = addr.family === 4
    ? [V4_BLOCKED, V4_LOOPBACK, V4_PRIVATE]
    : [V6_BLOCKED, V6_LOOPBACK, V6_PRIVATE];
  if (blocked.some(c => inCidr(addr, c))) return 'blocked';
  if (loopback.some(c => inCidr(addr, c))) return 'loopback';
  if (priv.some(c => inCidr(addr, c))) return 'private';
  return 'public';
}

// ---- allowlist -------------------------------------------------------------

function parseCidr(text) {
  const [ip, len] = String(text).split('/');
  const addr = parseAddress(ip);
  if (!addr) return null;
  const max = addr.family === 4 ? 32 : 128;
  let prefix = len === undefined ? max : Number(len);
  // IPv6 text that folded to IPv4 (e.g. ::ffff:a.b.c.d/120): the prefix counts IPv6 bits.
  if (addr.family === 4 && String(ip).includes(':') && len !== undefined) {
    if (!Number.isInteger(prefix) || prefix < 96 || prefix > 128) return null;
    prefix -= 96;
  }
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) return null;
  return { family: addr.family, prefix, value: toBigInt(addr) };
}

/**
 * Parse a comma-separated list of host[:port] or CIDR entries. Invalid entries
 * are dropped. Returns { hosts: [{host, port}], cidrs: [{cidr, port}] }.
 */
export function parseAllowList(raw, onDrop = () => {}) {
  const list = { hosts: [], cidrs: [] };
  for (const item of String(raw || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
    let host = item;
    let port = null;
    const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(item);
    if (bracket) {
      host = bracket[1];
      port = bracket[2] ?? null;
    } else if (!item.includes('/') && (item.match(/:/g) || []).length === 1) {
      [host, port] = item.split(':');
    }
    if (port !== null && !(/^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535)) { onDrop(item); continue; }
    port = port === null ? null : Number(port);
    const cidr = parseCidr(host);
    if (cidr) list.cidrs.push({ cidr, port });
    else {
      host = host.replace(/\.$/, ''); // absolute form: match how URL hostnames are normalised
      if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) && !host.includes('/')) list.hosts.push({ host, port });
      else onDrop(item);
    }
  }
  return list;
}

// Read once, at first use: reading at import time would miss values that
// dotenv loads after this module has been imported.
let envList;
function envAllowList() {
  envList ??= parseAllowList(process.env.DASHBOARD_ENDPOINT_ALLOW_HOSTS,
    (item) => console.warn(`[endpoint-guard] ignoring invalid DASHBOARD_ENDPOINT_ALLOW_HOSTS entry: ${item}`));
  return envList;
}

function isAllowlisted(allowList, hostname, port, addr) {
  const portOk = (p) => p === null || p === port;
  if (allowList.hosts.some(e => e.host === hostname && portOk(e.port))) return true;
  return allowList.cidrs.some(e => portOk(e.port) && inCidr(addr, e.cidr));
}

// ---- resolution + validation ----------------------------------------------

function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function raceAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Request timed out'));
    const onAbort = () => reject(new Error('Request timed out'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Validate an endpoint URL and resolve its host.
 * @returns {Promise<{error: string}|{error: null, hostname, port, address, family}>}
 */
export async function resolveEndpointTarget(url, { lookup = defaultLookup, allowList = envAllowList(), signal } = {}) {
  let parsed;
  try { parsed = new URL(url); } catch { return { error: 'Invalid URL' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return { error: 'URL must use http or https' };
  if (parsed.username || parsed.password) return { error: 'URL must not contain embedded credentials' };
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  const notAllowed = { error: 'URL host is not allowed' };
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname)) return notAllowed;

  let addrs;
  if (parseAddress(hostname)) {
    addrs = [{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }];
  } else {
    try {
      addrs = await raceAbort(lookup(hostname), signal);
    } catch {
      return { error: 'URL host could not be resolved' };
    }
    if (!Array.isArray(addrs)) addrs = [addrs];
  }
  if (!addrs.length) return { error: 'URL host could not be resolved' };

  for (const { address } of addrs) {
    const parsedAddr = parseAddress(address);
    const kind = classifyAddress(parsedAddr);
    if (kind === 'blocked' || kind === 'invalid') return notAllowed;
    if (kind === 'private' && !isAllowlisted(allowList, hostname, port, parsedAddr)) return notAllowed;
  }
  // Every address in this list passed the checks; fetchPinned may try them in order.
  const addresses = addrs.map(a => ({ address: a.address, family: a.family || (net.isIPv6(a.address) ? 6 : 4) }));
  return { error: null, hostname, port, address: addresses[0].address, family: addresses[0].family, addresses };
}

/** Error string (or null), for callers that only need a yes/no. */
export async function validateEndpointUrl(url, opts) {
  return (await resolveEndpointTarget(url, opts)).error;
}

// ---- pinned fetch ----------------------------------------------------------

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function requestOnce(url, address, family, headers, signal) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method: 'GET',
      headers,
      signal,
      lookup: (_host, options, cb) => {
        if (options && options.all) cb(null, [{ address, family }]);
        else cb(null, address, family);
      },
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        reject(new Error('Redirects are not followed'));
        req.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) { req.destroy(new Error('Response too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    req.on('error', (err) => reject(Object.assign(err, { beforeResponse: !req.res })));
    req.end();
  });
}

/**
 * GET a URL while connecting only to pre-checked addresses (target.addresses,
 * tried in order if a connection fails). Host header and TLS server name still
 * use the original hostname. Redirects are not followed (a 3xx response is an
 * error). `signal` is an absolute deadline covering connect, headers and body.
 */
export async function fetchPinned(url, target, { headers = {}, signal } = {}) {
  const list = target.addresses?.length ? target.addresses : [{ address: target.address, family: target.family }];
  let lastError;
  for (const { address, family } of list) {
    try {
      return await requestOnce(url, address, family, headers, signal);
    } catch (err) {
      lastError = err;
      if (signal?.aborted || !err.beforeResponse || err.message === 'Redirects are not followed') break;
    }
  }
  throw lastError;
}

// ---- operator-configured 9router -------------------------------------------

/**
 * Check the 9router endpoint set through NINEROUTER_URL. Off when no API key is
 * set. The API key is only sent to an address that passed the guard.
 *
 * status:
 *   off             no API key, nothing checked
 *   ok              URL allowed and the model list answered (see modelAvailable)
 *   unreachable     URL allowed, but no usable model list
 *   unresolved      host does not resolve (yet)
 *   not_allowlisted private address that DASHBOARD_ENDPOINT_ALLOW_HOSTS does not list
 *   refused         invalid URL, or a metadata/link-local/non-routable address
 *   insecure        plain http to a public host; the key is not sent
 */
export async function validateNineRouter({ url, apiKey, model }, { lookup, allowList = envAllowList(), signal } = {}) {
  if (!String(apiKey || '').trim()) return { status: 'off' };
  const opts = { signal, ...(lookup && { lookup }) };
  const target = await resolveEndpointTarget(url, { ...opts, allowList });
  if (target.error === 'URL host could not be resolved') return { status: 'unresolved', error: target.error };
  if (target.error) {
    // Would listing this one host:port be enough? Then only the allowlist is missing.
    let entry = null;
    try {
      const u = new URL(url);
      entry = `${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`;
    } catch { /* invalid URL: refused below */ }
    const listed = entry && await resolveEndpointTarget(url, { ...opts, allowList: parseAllowList(entry) });
    if (listed && !listed.error) return { status: 'not_allowlisted', error: target.error, allowEntry: entry };
    // A failed second lookup says nothing about the URL.
    if (listed?.error === 'URL host could not be resolved') return { status: 'unresolved', error: listed.error };
    return { status: 'refused', error: target.error };
  }
  if (new URL(url).protocol === 'http:' && target.addresses.some(a => classifyAddress(a.address) === 'public')) {
    return { status: 'insecure' };
  }
  const base = url.replace(/\/+$/, '');
  try {
    const res = await fetchPinned(`${base}${base.endsWith('/v1') ? '' : '/v1'}/models`, target,
      { headers: { Authorization: `Bearer ${apiKey}` }, signal });
    if (!res.ok) return { status: 'unreachable', error: `HTTP ${res.status}` };
    const models = ((await res.json())?.data || []).map(m => m?.id).filter(Boolean);
    return { status: 'ok', models, modelAvailable: models.includes(model) };
  } catch (err) {
    return { status: 'unreachable', error: err.message };
  }
}
