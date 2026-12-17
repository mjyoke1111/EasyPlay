import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';
import { normalizeRawHost } from '@easyplay/core';
import { fetchBuffer, lanAddresses, setBoundedMap, type Logger } from './util';
import { assertSafeUrl, isBlockedIp, isBlockedUrlTarget, resolveAndValidateHost } from './ssrf';
import type { StreamType } from '@easyplay/core';

export interface CastDevice {
  id: string;
  kind: 'chromecast' | 'dlna';
  name: string;
  host: string;
  controlUrl?: string;
}

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SEARCH_TARGETS = [
  'urn:dial-multiscreen-org:service:dial:1',
  'urn:schemas-upnp-org:device:MediaRenderer:1',
  'urn:schemas-upnp-org:service:AVTransport:1'
];
const CONTENT_TYPES: Partial<Record<StreamType, string>> = {
  hls: 'application/vnd.apple.mpegurl',
  dash: 'application/dash+xml',
  webm: 'video/webm'
};

const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function parseCastHost(raw: string): string {
  const h = raw.trim();
  if (/^https?:\/\//i.test(h)) return new URL(h).hostname;
  if (h.startsWith('[')) return h.slice(1).split(']')[0];
  return h.includes(':') ? h.split(':')[0] : h;
}

const DISCOVERED_CAST_TTL_MS = 15 * 60_000;
const discoveredCastDevices = new Map<string, { device: CastDevice; at: number }>();

function castDeviceCacheKey(dev: CastDevice): string {
  const kind = dev.kind === 'chromecast' ? 'chromecast' : 'dlna';
  const host = parseCastHost(dev.host).toLowerCase();
  const ctrl = dev.controlUrl ? dev.controlUrl.trim() : '';
  return `${kind}\0${host}\0${ctrl}`;
}

function rememberDiscoveredCastDevice(dev: CastDevice): void {
  setBoundedMap(discoveredCastDevices, castDeviceCacheKey(dev), { device: dev, at: Date.now() }, 128);
}

/** Verify whether a CastDevice matches a recently discovered validated SSDP device on this LAN. */
export function isDiscoveredCastDevice(dev: CastDevice): boolean {
  if (!dev || typeof dev !== 'object') return false;
  const entry = discoveredCastDevices.get(castDeviceCacheKey(dev));
  if (!entry) return false;
  if (Date.now() - entry.at > DISCOVERED_CAST_TTL_MS) {
    discoveredCastDevices.delete(castDeviceCacheKey(dev));
    return false;
  }
  return true;
}

/** Discover Chromecast (DIAL) and DLNA/UPnP MediaRenderers on the LAN via SSDP. */
export function discoverCastDevices(timeoutMs = 3000): Promise<CastDevice[]> {
  return new Promise((resolve) => {
    const devices = new Map<string, CastDevice>();
    const pendingDescribes: Array<Promise<void>> = [];
    const sock = createSocket('udp4');
    let done = false;
    let finishing = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let finishTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      if (done || finishing) return;
      finishing = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
      try { sock.close(); } catch { /* already closed */ }
      const settle = (): void => {
        if (done) return;
        done = true;
        const verified = [...devices.values()];
        for (const d of verified) rememberDiscoveredCastDevice(d);
        resolve(verified);
      };
      if (pendingDescribes.length === 0) {
        settle();
        return;
      }
      Promise.race([
        Promise.allSettled(pendingDescribes),
        new Promise<void>((r) => { const t = setTimeout(r, 1500); t.unref?.(); })
      ]).finally(settle);
    };

    const sendSearches = (): void => {
      if (done || finishing) return;
      for (const st of SEARCH_TARGETS) {
        const msg = Buffer.from(
          `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`
        );
        try { sock.send(msg, SSDP_PORT, SSDP_ADDR, () => undefined); } catch { /* closed */ }
      }
    };

    sock.on('message', (msg: Buffer, rinfo) => {
      if (done || finishing) return;
      const srcIp = (rinfo?.address ?? '').trim().toLowerCase();
      if (!srcIp || isBlockedIp(srcIp, { allowPrivate: true, allowLoopback: false, allowEnvOverride: false })) return;

      const text = msg.toString();
      const location = /LOCATION:\s*(\S+)/i.exec(text)?.[1];
      if (!location || !/^https?:\/\//i.test(location) || devices.has(location)) return;
      if (isBlockedUrlTarget(location, { allowPrivate: true, allowLoopback: false, allowEnvOverride: false })) return;
      let parsedLoc: URL;
      try { parsedLoc = new URL(location); } catch { return; }
      const locHostname = normalizeRawHost(parsedLoc.hostname);
      if (isIP(locHostname) && locHostname !== srcIp) return;

      const parsedHost = parsedLoc.host;
      const isChromecast = /8008/.test(location) && /dial/i.test(text + location);
      const dev: CastDevice = {
        id: location,
        kind: isChromecast ? 'chromecast' : 'dlna',
        name: isChromecast ? 'Chromecast' : 'DLNA device',
        host: parsedHost
      };
      const task = describeDevice(dev, location, isChromecast).then((usable) => {
        if (usable) devices.set(location, dev);
      });
      pendingDescribes.push(task);
    });
    sock.on('error', finish);
    sock.bind(() => {
      if (done) return;
      try { sock.setBroadcast(true); } catch { /* ignore */ }
      sendSearches();
      if (timeoutMs > 1000) { retryTimer = setTimeout(sendSearches, 1000); retryTimer.unref?.(); }
      finishTimer = setTimeout(finish, timeoutMs);
      finishTimer.unref?.();
    });
  });
}

async function describeDevice(device: CastDevice, location: string, isChromecast: boolean): Promise<boolean> {
  try {
    if (isBlockedUrlTarget(location, { allowPrivate: true, allowLoopback: false, allowEnvOverride: false })) return false;
    const locHost = normalizeRawHost(new URL(location).hostname);
    const xml = (await fetchBuffer(location, { timeoutMs: 4000, allowPrivate: true, allowLoopback: false }, 512 * 1024)).body.toString('utf8');
    const friendly = /<friendlyName>([^<]+)<\/friendlyName>/i.exec(xml)?.[1];
    if (friendly) device.name = friendly;
    // Only Google Cast devices speak Cast v2; other DIAL devices (many smart TVs) are DLNA.
    if (isChromecast && /google|chromecast/i.test(xml)) {
      device.kind = 'chromecast';
      device.id = device.host;
      return true;
    }
    for (const svc of xml.split(/<service>/i).slice(1)) {
      if (!/AVTransport/i.test(svc)) continue;
      const ctrl = /<controlURL>([^<]+)<\/controlURL>/i.exec(svc)?.[1];
      if (ctrl) {
        const ctrlUrl = new URL(ctrl, location).toString();
        if (isBlockedUrlTarget(ctrlUrl, { allowPrivate: true, allowLoopback: false, allowEnvOverride: false })) return false;
        const ctrlHost = normalizeRawHost(new URL(ctrlUrl).hostname);
        if (ctrlHost !== locHost) return false;
        device.kind = 'dlna';
        device.controlUrl = ctrlUrl;
        device.id = device.controlUrl;
        return true;
      }
    }
    return isChromecast;
  } catch {
    return false;
  }
}

/** Cast a stream URL to a Chromecast or DLNA MediaRenderer. */
export async function castToDevice(
  device: CastDevice,
  rawUrl: string,
  title: string,
  type: StreamType,
  log: Logger
): Promise<{ ok: boolean; error?: string }> {
  const url = rewriteLoopbackCastUrl(rawUrl);
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'only http(s) stream URLs can be cast' };
  const blockedMedia = isBlockedUrlTarget(url, { allowLoopback: true, allowPrivate: true, allowEnvOverride: false });
  if (blockedMedia) return { ok: false, error: blockedMedia };
  const ct = CONTENT_TYPES[type] ?? 'video/mp4';
  if (device.kind === 'chromecast') {
    const castv2 = await import('castv2-client');
    const client = new castv2.Client();
    try {
      const host = parseCastHost(device.host);
      const addrs = await resolveAndValidateHost(host, {
        allowPrivate: true,
        allowLoopback: false,
        allowEnvOverride: false
      });
      const pinned = addrs[0];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('chromecast connect timeout')), 10_000);
        const onErr = (err: Error): void => { clearTimeout(timer); reject(err); };
        client.once('error', onErr);
        client.connect(
          { host: pinned.address, port: 8009, servername: host } as unknown as Parameters<typeof client.connect>[0],
          () => { clearTimeout(timer); client.off?.('error', onErr); resolve(); }
        );
      });
      client.on('error', () => undefined);
      const player = await new Promise<InstanceType<typeof castv2.DefaultMediaReceiver>>((resolve, reject) => {
        client.launch(castv2.DefaultMediaReceiver, (err?: Error, p?: InstanceType<typeof castv2.DefaultMediaReceiver>) =>
          err || !p ? reject(err ?? new Error('failed to launch media receiver')) : resolve(p)
        );
      });
      await new Promise<void>((resolve, reject) => {
        player.load(
          { contentId: url, contentType: ct, streamType: 'BUFFERED', metadata: { metadataType: 0, title } },
          { autoplay: true },
          (err?: Error) => (err ? reject(err) : resolve())
        );
      });
      log.info({ device: device.name }, 'casting to chromecast');
      return { ok: true };
    } catch (err) {
      log.warn({ err }, 'chromecast failed');
      return { ok: false, error: (err as Error).message };
    } finally {
      try { client.close(); } catch { /* ignore */ }
    }
  }

  if (!device.controlUrl) return { ok: false, error: 'no AVTransport control URL' };
  const itemXml = `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="easyplay"><dc:title>${xmlEscape(title)}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:${ct}:*">${xmlEscape(url)}</res></item></DIDL-Lite>`;
  const soap = (body: string) =>
    `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>${body}</s:Body></s:Envelope>`;
  const setBody = `<u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><CurrentURI>${xmlEscape(url)}</CurrentURI><CurrentURIMetaData>${xmlEscape(itemXml)}</CurrentURIMetaData></u:SetAVTransportURI>`;
  const playBody = `<u:Play xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play>`;
  try {
    await soapPost(device.controlUrl, 'SetAVTransportURI', soap(setBody));
    await soapPost(device.controlUrl, 'Play', soap(playBody));
    log.info({ device: device.name }, 'casting to dlna');
    return { ok: true };
  } catch (err) {
    log.warn({ err }, 'dlna cast failed');
    return { ok: false, error: (err as Error).message };
  }
}

/** Loopback proxy URLs (127.0.0.1/localhost) are unreachable from a TV/Chromecast; swap in the LAN IP. */
export function rewriteLoopbackCastUrl(url: string, lanIp = lanAddresses()[0] ?? ''): string {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') return url;
    if (!lanIp) return url;
    u.hostname = lanIp;
    return u.toString();
  } catch {
    return url;
  }
}

async function soapPost(controlUrl: string, action: string, body: string): Promise<void> {
  assertSafeUrl(controlUrl, { allowPrivate: true, allowLoopback: false });
  const res = await fetchBuffer(
    controlUrl,
    {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset="utf-8"',
        soapaction: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"`
      },
      body,
      timeoutMs: 10_000,
      allowPrivate: true,
      allowLoopback: false
    },
    256 * 1024
  );
  if (res.status >= 400) throw new Error(`${action} HTTP ${res.status}`);
}
