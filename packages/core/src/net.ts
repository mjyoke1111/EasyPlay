/** Shared SSRF-safe IPv4/IPv6 & hostname classifier for Server, Desktop & Core (ES2017 / Chrome 63 safe). */

export interface IpBlockPolicy {
  allowLoopback?: boolean;
  allowPrivate?: boolean;
  blockAllNat64?: boolean;
  blockMulticast?: boolean;
  blockSiteLocal?: boolean;
  blockEc2Imds?: boolean;
}

const CANONICAL_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const NON_CANONICAL_IPV4_RE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i;
const HEX4_RE = /^[0-9a-f]{1,4}$/i;

const LOOPBACK_HOSTS = new Set<string>(['localhost', 'ip6-localhost', 'ip6-loopback']);
const METADATA_HOSTS = new Set<string>([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal'
]);

/** Normalize a host/IP literal: trim, lowercase, strip IPv6 brackets, %zone ID, and trailing FQDN dots. */
export function normalizeRawHost(raw: string): string {
  let h = String(raw || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const zoneIdx = h.indexOf('%');
  if (zoneIdx >= 0) h = h.slice(0, zoneIdx);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** Parse a canonical decimal IPv4 address (no leading zeros so octal forms always normalize explicitly). */
export function parseCanonicalIpv4(str: string): [number, number, number, number] | null {
  const m = CANONICAL_IPV4_RE.exec(str);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

/** Expand any valid IPv6 literal (including embedded canonical IPv4 dotted suffix) into 8 16-bit words. */
export function expandIpv6(raw: string): number[] | null {
  let addr = normalizeRawHost(raw);
  if (!addr || addr.indexOf(':') === -1) return null;

  const lastColon = addr.lastIndexOf(':');
  if (lastColon >= 0 && addr.indexOf('.') !== -1) {
    const octets = parseCanonicalIpv4(addr.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = left.concat(new Array<string>(missing).fill('0'), right);
  } else {
    groups = addr.split(':');
    if (groups.length !== 8) return null;
  }

  const out: number[] = [];
  for (let i = 0; i < groups.length; i++) {
    if (!HEX4_RE.test(groups[i])) return null;
    out.push(parseInt(groups[i], 16));
  }
  return out;
}

function checkIpv4Octets(octets: number[], policy: IpBlockPolicy): string | null {
  if (octets.length !== 4) return 'invalid IPv4 address';
  const a = octets[0], b = octets[1], c = octets[2], d = octets[3];
  if (
    !Number.isInteger(a) || a < 0 || a > 255 ||
    !Number.isInteger(b) || b < 0 || b > 255 ||
    !Number.isInteger(c) || c < 0 || c > 255 ||
    !Number.isInteger(d) || d < 0 || d > 255
  ) {
    return 'invalid IPv4 address';
  }
  if (a === 0) return 'unspecified address is blocked';
  if (a === 169 && b === 254) return 'link-local/cloud metadata address is blocked';
  if (a >= 224 && policy.blockMulticast !== false) return 'multicast or reserved address is blocked';
  if (a === 127) return policy.allowLoopback ? null : 'loopback address is blocked';
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  ) {
    return policy.allowPrivate ? null : 'private network address is blocked';
  }
  return null;
}

function checkIpv6Words(w: number[], policy: IpBlockPolicy): string | null {
  if (w.every((x) => x === 0)) return 'unspecified address is blocked';
  if ((w[0] & 0xff00) === 0xff00 && policy.blockMulticast !== false) return 'multicast IPv6 address is blocked';
  if ((w[0] & 0xffc0) === 0xfe80) return 'link-local IPv6 address is blocked';
  if ((w[0] & 0xffc0) === 0xfec0 && policy.blockSiteLocal !== false) return 'site-local IPv6 address is blocked';
  if (w[0] === 0xfd00 && w[1] === 0x0ec2 && policy.blockEc2Imds !== false) return 'cloud metadata address is blocked';

  const isNat64 =
    w[0] === 0x0064 &&
    w[1] === 0xff9b &&
    ((w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) || w[2] === 0x0001);
  if (isNat64) {
    if (policy.blockAllNat64 !== false) return 'NAT64 address is blocked';
    return checkIpv4Octets([(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff], policy);
  }

  if ((w[0] & 0xfe00) === 0xfc00) {
    return policy.allowPrivate ? null : 'unique-local IPv6 address is blocked';
  }

  const zeroPrefix5 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
  const embedded = [(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff];

  // IPv4-mapped (::ffff:0:0/96) & IPv4-translated SIIT (::ffff:0:0:0/96)
  if ((zeroPrefix5 && w[5] === 0xffff) || (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0)) {
    return checkIpv4Octets(embedded, policy);
  }
  // IPv6 loopback (::1)
  if (zeroPrefix5 && w[5] === 0 && w[6] === 0 && w[7] === 1) {
    return policy.allowLoopback ? null : 'loopback address is blocked';
  }
  // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
  if (zeroPrefix5 && w[5] === 0 && (w[6] !== 0 || w[7] > 1)) {
    return checkIpv4Octets(embedded, policy);
  }
  // 6to4 (2002::/16)
  if (w[0] === 0x2002) {
    return checkIpv4Octets([(w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff, w[2] & 0xff], policy);
  }
  return null;
}

function normalizeNonCanonicalIpv4(raw: string): [number, number, number, number] | null {
  if (!NON_CANONICAL_IPV4_RE.test(raw)) return null;
  try {
    return parseCanonicalIpv4(new URL(`http://${raw}/`).hostname);
  } catch {
    return null;
  }
}

export function isMetadataHostname(normalizedHost: string): boolean {
  return (
    METADATA_HOSTS.has(normalizedHost) ||
    normalizedHost.endsWith('.metadata.google.internal') ||
    normalizedHost.endsWith('.metadata.goog')
  );
}

export function isLoopbackAliasHostname(normalizedHost: string): boolean {
  return (
    LOOPBACK_HOSTS.has(normalizedHost) ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost === 'localhost.localdomain' ||
    normalizedHost.endsWith('.localhost.localdomain')
  );
}

/** Validate an IP literal (IPv4, IPv6, or non-canonical numeric IPv4) against the policy; returns block reason or null. */
export function classifyIp(ip: string, policy: IpBlockPolicy = {}): string | null {
  const norm = normalizeRawHost(ip);
  if (!norm) return 'invalid IP address';

  const v4 = parseCanonicalIpv4(norm);
  if (v4) return checkIpv4Octets(v4, policy);

  if (norm.indexOf(':') !== -1) {
    const words = expandIpv6(norm);
    return words ? checkIpv6Words(words, policy) : 'invalid IPv6 address';
  }

  const normalizedV4 = normalizeNonCanonicalIpv4(norm);
  if (normalizedV4) return checkIpv4Octets(normalizedV4, policy);

  return 'invalid IP address';
}

/** Validate a hostname or IP literal against metadata, loopback, and IP rules; skips URL parsing for regular domains. */
export function classifyHostname(rawHost: string, policy: IpBlockPolicy = {}): string | null {
  if (typeof rawHost !== 'string') return null;
  const host = normalizeRawHost(rawHost);
  if (!host) return null;

  if (isMetadataHostname(host)) return 'cloud metadata host is blocked';
  if (isLoopbackAliasHostname(host)) return policy.allowLoopback ? null : 'loopback host is blocked';

  if (host.indexOf(':') !== -1) {
    const words = expandIpv6(host);
    return words ? checkIpv6Words(words, policy) : null;
  }

  const v4 = parseCanonicalIpv4(host);
  if (v4) return checkIpv4Octets(v4, policy);

  const normalizedV4 = normalizeNonCanonicalIpv4(host);
  if (normalizedV4) return checkIpv4Octets(normalizedV4, policy);

  return null;
}
