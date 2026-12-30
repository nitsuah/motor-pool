// The same rule as the dashboard's 9router check: the API key never goes over
// plain http to a public host.
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const local = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]]) {
  local.addSubnet(net, bits, 'ipv4');
}
local.addAddress('::1', 'ipv6');
local.addSubnet('fc00::', 7, 'ipv6');

/**
 * The base URL to hand the agent, or null when it must not get the key. For
 * plain http the host is replaced by the address that was checked, so a later
 * DNS answer cannot move the connection somewhere else.
 */
export async function safeRouterUrl(url, lookup = (host) => dnsLookup(host, { all: true })) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:') return url;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host);
  if (!addresses.length || !addresses.every(({ address, family }) => local.check(address, family === 6 ? 'ipv6' : 'ipv4'))) return null;
  const [{ address, family }] = addresses;
  parsed.hostname = family === 6 ? `[${address}]` : address;
  return parsed.href.replace(/\/+$/, '');
}
