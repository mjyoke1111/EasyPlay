import * as dgram from 'node:dgram';
import * as os from 'node:os';
import { APP_NAME, APP_VERSION } from '@easyplay/core';
import { selectLanAddresses, type Logger } from './util';

export const MDNS_MULTICAST_ADDR = '224.0.0.251';
export const MDNS_PORT = 5353;
export const SERVICE_TYPE = '_easyplay._tcp.local';
export const META_SERVICE_TYPE = '_services._dns-sd._udp.local';
export const DEFAULT_MDNS_HOSTNAME = 'easyplay.local';

export const DNS_TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33, ANY: 255 } as const;

const DNS_CLASS_IN = 0x0001;
const DNS_CLASS_IN_FLUSH = 0x8001;
const DNS_FLAG_RESPONSE_AA = 0x8400;

export interface MdnsResponseOptions {
  ip: string;
  port: number;
  instanceName?: string;
  hostname?: string;
  serviceType?: string;
  version?: string;
  pinRequired?: boolean;
  ttl?: number;
  txt?: string[];
  includeMetaPtr?: boolean;
}

export interface ParsedDnsQuestion {
  name: string;
  type: number;
  qclass: number;
  unicastResponse: boolean;
}

export interface ParsedDnsRecord {
  name: string;
  type: number;
  rclass: number;
  cacheFlush: boolean;
  ttl: number;
  rdata: Buffer;
  address?: string;
  target?: string;
  priority?: number;
  weight?: number;
  port?: number;
  txt?: string[];
}

export interface ParsedDnsPacket {
  id: number;
  flags: number;
  isResponse: boolean;
  questions: ParsedDnsQuestion[];
  answers: ParsedDnsRecord[];
  authorities: ParsedDnsRecord[];
  additionals: ParsedDnsRecord[];
}

export interface MdnsAdvertiserOptions {
  host: string;
  port: number;
  log?: Logger;
  instanceName?: string;
  hostname?: string;
  version?: string;
  getPinRequired?: () => boolean;
  getLanIp?: () => string | undefined;
  env?: NodeJS.ProcessEnv;
}

export interface MdnsHandle {
  active: boolean;
  close: () => Promise<void>;
}

/** Sanitize a DNS-SD instance label to remove dots and stay within RFC 1035's 63-byte limit. */
export function sanitizeInstanceName(raw: string): string {
  const base = raw.replace(/[\r\n\t.]+/g, ' ').replace(/\s+/g, ' ').trim() || APP_NAME;
  if (Buffer.byteLength(base, 'utf8') <= 63) return base;
  let out = '';
  let bytes = 0;
  for (const ch of base) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > 63) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trim() || APP_NAME;
}

export function encodeDnsName(name: string): Buffer {
  const trimmed = name.replace(/\.+$/, '');
  if (!trimmed) return Buffer.from([0]);
  const chunks: Buffer[] = [];
  for (const label of trimmed.split('.').filter(Boolean)) {
    const raw = Buffer.from(label, 'utf8');
    const b = raw.length > 63 ? raw.subarray(0, 63) : raw;
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

export function readDnsName(buf: Buffer, offset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  const visited = new Set<number>();
  let pos = offset;
  let nextOffset = -1;
  let jumps = 0;

  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (nextOffset === -1) nextOffset = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new RangeError('truncated DNS name pointer');
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (ptr >= buf.length || visited.has(ptr) || ++jumps > 16) throw new RangeError('invalid or cyclic DNS name pointer');
      if (nextOffset === -1) nextOffset = pos + 2;
      visited.add(ptr);
      pos = ptr;
      continue;
    }
    if ((len & 0xc0) !== 0) throw new RangeError(`unsupported DNS label flags: 0x${len.toString(16)}`);
    const end = pos + 1 + len;
    if (end > buf.length) throw new RangeError('truncated DNS label');
    labels.push(buf.subarray(pos + 1, end).toString('utf8'));
    pos = end;
  }

  return { name: labels.join('.'), nextOffset: nextOffset === -1 ? pos : nextOffset };
}

export function encodeTxtRecords(entries: string[]): Buffer {
  if (!entries.length) return Buffer.from([0]);
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const raw = Buffer.from(entry, 'utf8');
    const b = raw.length > 255 ? raw.subarray(0, 255) : raw;
    chunks.push(Buffer.from([b.length]), b);
  }
  return Buffer.concat(chunks);
}

export function decodeTxtRecords(rdata: Buffer): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < rdata.length) {
    const len = rdata[pos++];
    if (pos + len > rdata.length) break;
    if (len > 0) out.push(rdata.subarray(pos, pos + len).toString('utf8'));
    pos += len;
  }
  return out;
}

export function encodeIpv4(ip: string): Buffer {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) throw new Error(`Invalid IPv4 address: ${ip}`);
  const out = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!/^\d+$/.test(parts[i]) || !Number.isInteger(n) || n < 0 || n > 255) {
      throw new Error(`Invalid IPv4 address: ${ip}`);
    }
    out[i] = n;
  }
  return out;
}

function buildResourceRecord(name: string, type: number, rclass: number, ttl: number, rdata: Buffer): Buffer {
  const meta = Buffer.alloc(10);
  meta.writeUInt16BE(type, 0);
  meta.writeUInt16BE(rclass, 2);
  meta.writeUInt32BE(Math.max(0, Math.floor(ttl)), 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeDnsName(name), meta, rdata]);
}

/** Build an mDNS / DNS-SD response packet advertising `_easyplay._tcp.local` and `easyplay.local`. */
export function buildMdnsResponse(opts: MdnsResponseOptions): Buffer {
  const serviceType = (opts.serviceType ?? SERVICE_TYPE).replace(/\.+$/, '');
  const hostname = (opts.hostname ?? DEFAULT_MDNS_HOSTNAME).replace(/\.+$/, '');
  const instanceFullName = `${sanitizeInstanceName(opts.instanceName ?? APP_NAME)}.${serviceType}`;
  const ttl = opts.ttl ?? 120;
  const port = Math.max(1, Math.min(65535, Math.floor(opts.port)));
  const txtEntries = opts.txt ?? [
    `app=${APP_NAME}`,
    `version=${opts.version ?? APP_VERSION}`,
    'path=/',
    'discover=/api/discover',
    'stremio=/stremio/manifest.json',
    `pin=${opts.pinRequired ? '1' : '0'}`
  ];

  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(port, 4);
  const records: Buffer[] = [
    ...(opts.includeMetaPtr !== false
      ? [buildResourceRecord(META_SERVICE_TYPE, DNS_TYPE.PTR, DNS_CLASS_IN, ttl, encodeDnsName(serviceType))]
      : []),
    buildResourceRecord(serviceType, DNS_TYPE.PTR, DNS_CLASS_IN, ttl, encodeDnsName(instanceFullName)),
    buildResourceRecord(instanceFullName, DNS_TYPE.SRV, DNS_CLASS_IN_FLUSH, ttl, Buffer.concat([srvHead, encodeDnsName(hostname)])),
    buildResourceRecord(instanceFullName, DNS_TYPE.TXT, DNS_CLASS_IN_FLUSH, ttl, encodeTxtRecords(txtEntries)),
    buildResourceRecord(hostname, DNS_TYPE.A, DNS_CLASS_IN_FLUSH, ttl, encodeIpv4(opts.ip))
  ];

  const header = Buffer.alloc(12);
  header.writeUInt16BE(DNS_FLAG_RESPONSE_AA, 2);
  header.writeUInt16BE(records.length, 6);
  return Buffer.concat([header, ...records]);
}

export function buildMdnsQuery(name: string, qtype: number = DNS_TYPE.PTR, unicastResponse = false): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(unicastResponse ? 0x8001 : 0x0001, 2);
  return Buffer.concat([header, encodeDnsName(name), tail]);
}

function parseRecordSection(buf: Buffer, startOffset: number, count: number): { records: ParsedDnsRecord[]; offset: number } {
  const records: ParsedDnsRecord[] = [];
  let offset = startOffset;
  for (let i = 0; i < count && offset < buf.length; i++) {
    const { name, nextOffset } = readDnsName(buf, offset);
    offset = nextOffset;
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    const rawClass = buf.readUInt16BE(offset + 2);
    const ttl = buf.readUInt32BE(offset + 4);
    const rdlength = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdlength > buf.length) break;
    const rdataOffset = offset;
    const rdata = buf.subarray(rdataOffset, rdataOffset + rdlength);
    offset += rdlength;

    const rec: ParsedDnsRecord = {
      name, type, rclass: rawClass & 0x7fff, cacheFlush: (rawClass & 0x8000) !== 0, ttl, rdata: Buffer.from(rdata)
    };
    if (type === DNS_TYPE.A && rdlength === 4) {
      rec.address = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
    } else if (type === DNS_TYPE.PTR && rdlength > 0) {
      try { rec.target = readDnsName(buf, rdataOffset).name; } catch { /* ignore malformed PTR */ }
    } else if (type === DNS_TYPE.SRV && rdlength >= 7) {
      rec.priority = rdata.readUInt16BE(0);
      rec.weight = rdata.readUInt16BE(2);
      rec.port = rdata.readUInt16BE(4);
      try { rec.target = readDnsName(buf, rdataOffset + 6).name; } catch { /* ignore malformed SRV */ }
    } else if (type === DNS_TYPE.TXT) {
      rec.txt = decodeTxtRecords(rdata);
    }
    records.push(rec);
  }
  return { records, offset };
}

export function parseDnsPacket(buf: Buffer): ParsedDnsPacket {
  if (buf.length < 12) {
    return { id: 0, flags: 0, isResponse: false, questions: [], answers: [], authorities: [], additionals: [] };
  }
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const [qd, an, ns, ar] = [buf.readUInt16BE(4), buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)];

  let offset = 12;
  const questions: ParsedDnsQuestion[] = [];
  for (let i = 0; i < qd && offset < buf.length; i++) {
    try {
      const { name, nextOffset } = readDnsName(buf, offset);
      offset = nextOffset;
      if (offset + 4 > buf.length) break;
      const type = buf.readUInt16BE(offset);
      const rawClass = buf.readUInt16BE(offset + 2);
      offset += 4;
      questions.push({ name, type, qclass: rawClass & 0x7fff, unicastResponse: (rawClass & 0x8000) !== 0 });
    } catch {
      break;
    }
  }

  const ans = parseRecordSection(buf, offset, an);
  const auth = parseRecordSection(buf, ans.offset, ns);
  const add = parseRecordSection(buf, auth.offset, ar);
  return {
    id, flags, isResponse: (flags & 0x8000) !== 0,
    questions, answers: ans.records, authorities: auth.records, additionals: add.records
  };
}

export function shouldRespondToQuery(
  packet: ParsedDnsPacket,
  target: { serviceType?: string; instanceFullName: string; hostname: string }
): { match: boolean; unicast: boolean } {
  if (packet.isResponse || !packet.questions.length) return { match: false, unicast: false };
  const svc = (target.serviceType ?? SERVICE_TYPE).toLowerCase();
  const inst = target.instanceFullName.toLowerCase();
  const host = target.hostname.toLowerCase();
  let match = false;
  let unicast = false;
  for (const q of packet.questions) {
    const qname = q.name.toLowerCase();
    const isAny = q.type === DNS_TYPE.ANY;
    const hit =
      (qname === svc && (q.type === DNS_TYPE.PTR || isAny)) ||
      (qname === META_SERVICE_TYPE && (q.type === DNS_TYPE.PTR || isAny)) ||
      (qname === inst && (q.type === DNS_TYPE.SRV || q.type === DNS_TYPE.TXT || isAny)) ||
      (qname === host && (q.type === DNS_TYPE.A || isAny));
    if (hit) {
      match = true;
      if (q.unicastResponse) unicast = true;
    }
  }
  return { match, unicast };
}

/** Zero-dependency UDP multicast mDNS/DNS-SD advertiser (non-fatal on restricted environments). */
export function startMdnsAdvertiser(opts: MdnsAdvertiserOptions): MdnsHandle {
  const env = opts.env ?? process.env;
  const noop: MdnsHandle = { active: false, close: async () => undefined };
  const bindHost = opts.host.trim().toLowerCase();
  if (bindHost === '127.0.0.1' || bindHost === '::1' || bindHost === 'localhost' || env.EASYPLAY_NO_MDNS === '1') {
    opts.log?.debug({ host: opts.host }, 'mdns advertiser disabled');
    return noop;
  }

  const resolveIp = (): string | undefined =>
    opts.getLanIp ? opts.getLanIp() : selectLanAddresses(os.networkInterfaces(), env.EASYPLAY_LAN_IP ?? '')[0];
  const initialIp = resolveIp();
  if (!initialIp) {
    opts.log?.debug('mdns advertiser skipped (no LAN IPv4 address available)');
    return noop;
  }

  const hostname = (opts.hostname ?? DEFAULT_MDNS_HOSTNAME).replace(/\.+$/, '');
  const shortHost = os.hostname().replace(/\.local$/i, '').trim();
  const instanceLabel = sanitizeInstanceName(opts.instanceName ?? (shortHost ? `${APP_NAME} (${shortHost})` : APP_NAME));
  const instanceFullName = `${instanceLabel}.${SERVICE_TYPE}`;

  let socket: dgram.Socket | null = null;
  let closed = false;
  let ready = false;
  let followUpTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  const clearTimers = (): void => {
    if (followUpTimer) { clearTimeout(followUpTimer); followUpTimer = null; }
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  };

  const sendPacket = (ttl: number, destAddr = MDNS_MULTICAST_ADDR, destPort = MDNS_PORT): void => {
    if (closed || !socket || !ready) return;
    const ip = resolveIp() ?? initialIp;
    if (!ip) return;
    try {
      const payload = buildMdnsResponse({
        ip, port: opts.port, instanceName: instanceLabel, hostname,
        version: opts.version ?? APP_VERSION, pinRequired: opts.getPinRequired?.() ?? false, ttl
      });
      socket.send(payload, 0, payload.length, destPort, destAddr, (err) => {
        if (err && !closed) opts.log?.debug({ err }, 'mdns send failed (non-fatal)');
      });
    } catch (err) {
      opts.log?.debug({ err }, 'mdns encode/send failed (non-fatal)');
    }
  };

  const teardownOnError = (err: unknown): void => {
    opts.log?.debug({ err }, 'mdns advertiser unavailable (non-fatal)');
    clearTimers();
    ready = false;
    handle.active = false;
    const s = socket;
    socket = null;
    try { s?.close(); } catch { /* ignore */ }
  };

  const handle: MdnsHandle = {
    active: false,
    close: async () => {
      if (closed) return;
      clearTimers();
      if (socket && ready) sendPacket(0);
      closed = true;
      ready = false;
      handle.active = false;
      const s = socket;
      socket = null;
      if (!s) return;
      await Promise.race([
        new Promise<void>((resolve) => { try { s.close(() => resolve()); } catch { resolve(); } }),
        new Promise<void>((resolve) => { const t = setTimeout(resolve, 250); t.unref?.(); })
      ]);
    }
  };

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', teardownOnError);
    socket.on('message', (msg, rinfo) => {
      if (closed || !ready) return;
      try {
        const decision = shouldRespondToQuery(parseDnsPacket(msg), { serviceType: SERVICE_TYPE, instanceFullName, hostname });
        if (!decision.match) return;
        if (decision.unicast && rinfo.address && rinfo.port) sendPacket(120, rinfo.address, rinfo.port);
        else sendPacket(120);
      } catch (err) {
        opts.log?.debug({ err }, 'mdns message parse ignored');
      }
    });
    socket.on('listening', () => {
      if (closed || !socket) return;
      try { socket.addMembership(MDNS_MULTICAST_ADDR); } catch (err) { opts.log?.debug({ err }, 'mdns addMembership failed'); }
      try { socket.setMulticastTTL(255); socket.setMulticastLoopback(true); } catch { /* non-fatal */ }
      ready = true;
      handle.active = true;
      opts.log?.debug({ ip: initialIp, port: opts.port, service: instanceFullName, hostname }, 'mdns advertiser active');
      sendPacket(120);
      followUpTimer = setTimeout(() => sendPacket(120), 1000);
      followUpTimer.unref?.();
      refreshTimer = setInterval(() => sendPacket(120), 60_000);
      refreshTimer.unref?.();
    });
    socket.bind(MDNS_PORT);
    socket.unref();
  } catch (err) {
    teardownOnError(err);
  }

  return handle;
}
