import * as fs from 'node:fs';
import * as path from 'node:path';

let tmpSeq = 0;

/** Simple atomic JSON file store backed by one file in the data directory. */
export class JsonStore<T> {
  private readonly file: string;
  private data: T;

  constructor(dataDir: string, name: string, initial: T) {
    this.file = path.join(dataDir, `${name}.json`);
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
    this.flush();
  }

  update(fn: (data: T) => void): T {
    fn(this.data);
    this.flush();
    return this.data;
  }

  flush(): void {
    const tmp = `${this.file}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, JSON.stringify(this.data, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch { /* ignore temp cleanup errors */ }
      process.stderr.write(`[easyplay] store flush failed: ${(err as Error).message}\n`);
    }
  }
}
