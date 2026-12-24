import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

// Conservative subset of globally routed space. Reject special-use networks,
// including mapped addresses, translation/tunnel prefixes and documentation.
// See IANA's IPv4 and IPv6 Special-Purpose Address Registries.
const special = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24',
  '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20',
]) {
  const [network, bits] = range.split('/');
  special.addSubnet(network, Number(bits), isIP(network) === 6 ? 'ipv6' : 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicAddress(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return false;
  if (isIP(ip) === 4) return !special.check(ip, 'ipv4');
  return isIP(ip) === 6 && globalV6.check(ip, 'ipv6') && !special.check(ip, 'ipv6');
}

function hostFor(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) return publicAddress(host) ? host : null;
  if (!host.includes('.') || /(^|\.)(localhost|local|internal|lan|home|arpa|onion|invalid|test)$/.test(host)) return null;
  if (!host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return host;
}

// No proxy, fetch, DNS override, browser permission change or persistent DNS
// cache. Check all answers, including redirects. Chrome independently resolves
// hosts and enforces its own TLS, local-network and document security policy.
export class PublicDestinations {
  #pending = new Map();
  constructor(resolve = lookup, interfaces = networkInterfaces) {
    this.resolve = resolve;
    this.interfaces = interfaces;
  }
  async allows(raw) {
    try {
      const host = hostFor(raw);
      if (!host) return false;
      if (isIP(host)) return this.external([host]);
      if (!this.#pending.has(host)) {
        const query = this.check(host).finally(() => this.#pending.delete(host));
        this.#pending.set(host, query);
      }
      return await this.#pending.get(host);
    } catch { return false; }
  }
  async check(host) {
    let timer;
    try {
      // A system resolver retry can take just over five seconds. Leave room for
      // its normal bounded fallback while staying within navigation's budget.
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve([]), 15_000); });
      const answers = await Promise.race([this.resolve(host, { all: true, verbatim: true }), timeout]);
      return this.external(answers.map(row => row.address));
    } finally { clearTimeout(timer); }
  }
  external(ips) {
    if (!ips.length || !ips.every(publicAddress)) return false;
    const local = new BlockList();
    for (const { address } of Object.values(this.interfaces()).flat()) {
      if (isIP(address)) local.addAddress(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
    }
    return ips.every(ip => !local.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4'));
  }
}
