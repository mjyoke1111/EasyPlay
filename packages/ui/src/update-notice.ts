import { APP_VERSION, compareSemver } from '@easyplay/core';
import { lsDel, lsGet, lsSet } from './storage';
import type { UpdateCheckResult } from './api-types';

export const DISMISSED_UPDATE_KEY = 'easyplay.update.dismissed';

export const UPDATE_RELEASE_URL = import.meta.env.VITE_BYO_SOURCES === '1'
  ? 'https://github.com/mjyoke1111/EasyPlay-Tizen/releases/latest'
  : 'https://github.com/mjyoke1111/EasyPlay/releases/latest';

export function stripVersionPrefix(v?: string | null): string {
  return String(v ?? '').trim().replace(/^v/i, '');
}

export function normalizeUpdateNotice(
  raw: Partial<UpdateCheckResult> | null | undefined,
  clientVersion = APP_VERSION
): UpdateCheckResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const fallbackClient = stripVersionPrefix(clientVersion) || APP_VERSION;
  const serverCurrent = stripVersionPrefix(raw.current) || fallbackClient;
  const latest = stripVersionPrefix(raw.latest);
  const downloadedVersion = stripVersionPrefix(raw.downloadedVersion);
  const clientOlder = Boolean(latest && compareSemver(latest, fallbackClient) > 0);
  const serverOlder = Boolean(raw.available && latest && compareSemver(latest, serverCurrent) > 0);
  const available = Boolean(latest) && (clientOlder || serverOlder);
  const current = clientOlder ? fallbackClient : serverCurrent;
  const url = typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url.trim()) ? raw.url.trim() : UPDATE_RELEASE_URL;
  const pct = typeof raw.downloadPercent === 'number' && isFinite(raw.downloadPercent)
    ? Math.max(0, Math.min(100, Math.round(raw.downloadPercent)))
    : undefined;
  return {
    current,
    latest: latest || undefined,
    url,
    available,
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : undefined,
    error: typeof raw.error === 'string' && raw.error ? raw.error : undefined,
    downloaded: Boolean(raw.downloaded),
    downloadedVersion: downloadedVersion || undefined,
    ...(pct !== undefined ? { downloadPercent: pct } : {})
  };
}

export function mergeUpdateNotices(
  prev: UpdateCheckResult | null | undefined,
  incoming: Partial<UpdateCheckResult> | null | undefined,
  clientVersion = APP_VERSION
): UpdateCheckResult | null {
  const norm = normalizeUpdateNotice(incoming, clientVersion);
  if (!norm) return prev ?? null;
  if (!prev || !norm.latest || prev.latest !== norm.latest) return norm;
  const downloaded = Boolean(norm.downloaded || prev.downloaded);
  const downloadedVersion = norm.downloadedVersion || prev.downloadedVersion || (downloaded ? norm.latest : undefined);
  const pct = downloaded
    ? 100
    : typeof prev.downloadPercent === 'number' && typeof norm.downloadPercent === 'number'
      ? Math.max(prev.downloadPercent, norm.downloadPercent)
      : (norm.downloadPercent ?? prev.downloadPercent);
  return {
    ...norm,
    available: Boolean(norm.available || prev.available),
    downloaded,
    downloadedVersion,
    ...(pct !== undefined ? { downloadPercent: pct } : {})
  };
}

export function readDismissedUpdateVersion(): string {
  return stripVersionPrefix(lsGet(DISMISSED_UPDATE_KEY));
}

function emitUpdateDismissSync(): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('easyplay:update-dismiss-sync'));
    }
  } catch { /* ignore */ }
}

export function dismissUpdateVersion(version: string): void {
  const clean = stripVersionPrefix(version);
  if (!clean) return;
  lsSet(DISMISSED_UPDATE_KEY, clean);
  emitUpdateDismissSync();
}

export function clearDismissedUpdate(): void {
  lsDel(DISMISSED_UPDATE_KEY);
  emitUpdateDismissSync();
}

/** Subscribe to same-tab and cross-tab dismissal changes for the Home update banner. */
export function subscribeDismissedUpdate(onChange: (version: string) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => undefined;
  const sync = (): void => onChange(readDismissedUpdateVersion());
  const onStorage = (ev: StorageEvent): void => {
    if (!ev.key || ev.key === DISMISSED_UPDATE_KEY) sync();
  };
  window.addEventListener('easyplay:update-dismiss-sync', sync);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('easyplay:update-dismiss-sync', sync);
    window.removeEventListener('storage', onStorage);
  };
}

export function shouldShowHomeUpdateBanner(
  info: UpdateCheckResult | null | undefined,
  dismissedVersion?: string | null
): boolean {
  if (!info || !info.available) return false;
  const latest = stripVersionPrefix(info.latest);
  if (!latest) return false;
  const dismissed = stripVersionPrefix(dismissedVersion);
  return !dismissed || dismissed !== latest;
}
