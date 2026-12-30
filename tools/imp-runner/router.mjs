// The same rule as the dashboard's 9router check: the API key never goes over
// plain http to a public host.
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList } from 'node:net';

const local = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]]) {
  local.addSubnet(net, bits, 'ipv4');
}
local.addAddress('::1', 'ipv6');
local.addSubnet('fc00::', 7, 'ipv6');

export async function plaintextToPublic(url, lookup = (host) => dnsLookup(host, { all: true })) {
  if (!url?.startsWith('http:')) return false;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(host);
  return addresses.some(({ address, family }) => !local.check(address, family === 6 ? 'ipv6' : 'ipv4'));
}
