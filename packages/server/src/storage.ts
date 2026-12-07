import * as fs from 'node:fs';
import * as path from 'node:path';

let tmpSeq = 0;
const activeStores = new Set<{ flushIfDirtySync(): void }>();
let exitHookBound = false;

export function flushAllStoresSync(): void {
  for (const s of activeStores) {
    try { s.flushIfDirtySync(); } catch { /* ignore on shutdown */ }
  }
}

function bindExitHook(): void {
  if (exitHookBound) return;
  exitHookBound = true;
  process.once('beforeExit', flushAllStoresSync);
}

/** Atomic JSON file store with serialized non-blocking async writes & synchronous shutdown flush. */
export class JsonStore<T> {
  private readonly file: string;
  private data: T;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> | null = null;
  private compact: boolean;
  public version = 0;

  constructor(dataDir: string, name: string, initial: T) {
    this.file = path.join(dataDir, `${name}.json`);
    this.compact = name === 'iptv-state' || name === 'profiles-vault';
    bindExitHook();
    activeStores.add(this);
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        try {
          if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
        } catch { /* best-effort backup before re-init */ }
      }
      this.data = structuredClone(initial);
      this.flush();
    }
  }

  get(): T {
    return this.data;
  }

  set(value: T): void {
    this.data = value;
    this.version += 1;
    this.scheduleFlush();
  }

  update(fn: (data: T) => void): T {
    fn(this.data);
    this.version += 1;
    this.scheduleFlush();
    return this.data;
  }

  private serialize(): string {
    return this.compact ? JSON.stringify(this.data) : JSON.stringify(this.data, null, 2);
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushAsync();
    }, 20);
    this.timer.unref?.();
  }

  async flushAsync(): Promise<void> {
    if (this.writing) return this.writing;
    this.writing = (async () => {
      while (this.dirty) {
        this.dirty = false;
        const payload = this.serialize();
        if (payload.length > 65536) this.compact = true;
        const tmp = `${this.file}.${process.pid}.${++tmpSeq}.tmp`;
        try {
          await fs.promises.writeFile(tmp, payload);
          await fs.promises.rename(tmp, this.file);
        } catch (err) {
          await fs.promises.unlink(tmp).catch(() => undefined);
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            process.stderr.write(`[easyplay] store async flush failed: ${(err as Error).message}\n`);
          }
        }
      }
    })().finally(() => {
      this.writing = null;
    });
    return this.writing;
  }

  flushIfDirtySync(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.dirty) this.flush();
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.dirty = false;
    const tmp = `${this.file}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      const payload = this.serialize();
      if (payload.length > 65536) this.compact = true;
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch { /* ignore temp cleanup errors */ }
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        process.stderr.write(`[easyplay] store flush failed: ${(err as Error).message}\n`);
      }
    }
  }
}
