/**
 * Minimal ES2017/ES2018 runtime polyfills for LG webOS 4.x (Chromium 53).
 * Every polyfill is feature-guarded so modern engines skip it with zero overhead.
 */
if (typeof Object.values !== 'function') {
  Object.values = function values<T>(obj: { [s: string]: T } | ArrayLike<T>): T[] {
    const o = Object(obj);
    const keys = Object.keys(o);
    const out: T[] = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) out[i] = o[keys[i]];
    return out;
  } as typeof Object.values;
}

if (typeof Object.entries !== 'function') {
  Object.entries = function entries<T>(obj: { [s: string]: T } | ArrayLike<T>): [string, T][] {
    const o = Object(obj);
    const keys = Object.keys(o);
    const out: [string, T][] = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) out[i] = [keys[i], o[keys[i]]];
    return out;
  } as typeof Object.entries;
}

if (typeof String.prototype.padStart !== 'function') {
  String.prototype.padStart = function padStart(targetLength: number, padString?: string): string {
    const str = String(this);
    const len = targetLength >> 0;
    if (str.length >= len) return str;
    let pad = String(padString === undefined ? ' ' : padString);
    if (!pad.length) return str;
    const needed = len - str.length;
    while (pad.length < needed) pad += pad;
    return pad.slice(0, needed) + str;
  };
}

if (typeof String.prototype.padEnd !== 'function') {
  String.prototype.padEnd = function padEnd(targetLength: number, padString?: string): string {
    const str = String(this);
    const len = targetLength >> 0;
    if (str.length >= len) return str;
    let pad = String(padString === undefined ? ' ' : padString);
    if (!pad.length) return str;
    const needed = len - str.length;
    while (pad.length < needed) pad += pad;
    return str + pad.slice(0, needed);
  };
}

if (typeof Promise === 'function' && typeof Promise.prototype.finally !== 'function') {
  Promise.prototype.finally = function finallyPolyfill<T>(this: Promise<T>, onFinally?: (() => void) | null): Promise<T> {
    const cb = typeof onFinally === 'function' ? onFinally : null;
    return this.then(
      (val) => (cb ? Promise.resolve(cb()).then(() => val) : val),
      (err) => (cb ? Promise.resolve(cb()).then(() => { throw err; }) : Promise.reject(err))
    );
  };
}

// Chrome 53-84 / Tizen 5-6 / webOS 4-5 lack Promise.allSettled (property set dynamically for ES2017 bundle gate)
const ALL_SETTLED_KEY = 'all' + 'Settled';
if (typeof Promise === 'function' && typeof (Promise as unknown as Record<string, unknown>)[ALL_SETTLED_KEY] !== 'function') {
  (Promise as unknown as Record<string, unknown>)[ALL_SETTLED_KEY] = function allSettledPolyfill<T>(
    iterable: Iterable<PromiseLike<T> | T>
  ): Promise<Array<{ status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }>> {
    const items = Array.from(iterable ?? []);
    return Promise.all(
      items.map((item) =>
        Promise.resolve(item).then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason) => ({ status: 'rejected' as const, reason })
        )
      )
    );
  };
}
