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

export function readDismissedUpdateVersion(): string {
  return stripVersionPrefix(lsGet(DISMISSED_UPDATE_KEY));
}

export function dismissUpdateVersion(version: string): void {
  const clean = stripVersionPrefix(version);
  if (clean) lsSet(DISMISSED_UPDATE_KEY, clean);
}

export function clearDismissedUpdate(): void {
  lsDel(DISMISSED_UPDATE_KEY);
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
