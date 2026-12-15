/** Shared safe localStorage wrappers (gracefully no-op in private/restricted TV WebViews). */

const getStorage = (): Storage | null => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* storage unavailable */
  }
  return null;
};

export const lsGet = (k: string): string => {
  try {
    return getStorage()?.getItem(k) ?? '';
  } catch {
    return '';
  }
};

export const lsSet = (k: string, v: string): void => {
  try {
    getStorage()?.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
};

export const lsDel = (k: string): void => {
  try {
    getStorage()?.removeItem(k);
  } catch {
    /* storage unavailable */
  }
};

export const readJsonLs = <T>(k: string, fb: T): T => {
  try {
    const r = getStorage()?.getItem(k);
    return r ? (JSON.parse(r) as T) : fb;
  } catch {
    return fb;
  }
};

export const writeJsonLs = (k: string, v: unknown): void => {
  try {
    getStorage()?.setItem(k, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
};
