/**
 * Vite builds with emptyOutDir: false (a sync client holds files on Windows), so old
 * hashed bundles pile up in dist/assets. This removes the ones nothing loads.
 *
 * "Nothing loads" means not referenced by index.html **and not imported by any kept
 * chunk**: dashjs and mpegts.js are lazy `import()` chunks that only the main bundle
 * names, so a check that looked at index.html alone deleted them — and DASH and raw
 * MPEG-TS playback broke in every packaged artifact until a live test caught it.
 */
import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const dist = 'dist';
const assets = readdirSync(join(dist, 'assets'));
const html = readFileSync(join(dist, 'index.html'), 'utf8');

const keep = new Set([...html.matchAll(/assets\/([\w.-]+)/g)].map((m) => m[1]));

// follow the graph: a kept file may name other chunks (static or lazy imports)
let grew = true;
while (grew) {
  grew = false;
  for (const name of [...keep]) {
    if (!assets.includes(name)) continue;
    let text;
    try {
      text = readFileSync(join(dist, 'assets', name), 'utf8');
    } catch {
      continue;
    }
    for (const other of assets) {
      if (keep.has(other)) continue;
      // chunk names appear quoted in import()/from statements, or as bare filenames
      if (text.includes(other)) {
        keep.add(other);
        grew = true;
      }
    }
  }
}

let removed = 0;
let bytes = 0;
for (const name of assets) {
  if (keep.has(name)) continue;
  const path = join(dist, 'assets', name);
  try {
    const size = statSync(path).size;
    unlinkSync(path);
    removed += 1;
    bytes += size;
  } catch {
    /* a sync client is holding it; the next build will try again */
  }
}
if (removed) console.log(`pruned ${removed} stale asset(s), ${(bytes / 1024 / 1024).toFixed(1)} MB`);
