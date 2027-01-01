import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.cwd(), '../..');
const coreFeeds = readFileSync(resolve(root, 'packages/core/src/fallback-feeds.ts'), 'utf8');
const vite = readFileSync(resolve(root, 'packages/ui/vite.config.ts'), 'utf8');
const tvCommon = readFileSync(resolve(root, 'scripts/tv-common.mjs'), 'utf8');

function expectedExports(): string[] {
  const names: string[] = [];
  const re = /^export const ([A-Z0-9_]+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(coreFeeds)) !== null) names.push(m[1]);
  return names;
}

function shimExports(src: string): Map<string, string> {
  const found = new Map<string, string>();
  const re = /['"`]export var ([A-Z0-9_]+) = ([^;]+);['"`]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) found.set(m[1], m[2].trim());
  return found;
}

test('strict BYO feed shims export every fallback-feed symbol with empty literals', () => {
  const names = expectedExports();
  assert.ok(names.length >= 16, 'fallback-feeds exports were not found');
  for (const [label, src] of [['vite', vite], ['tv-common', tvCommon]] as const) {
    const shim = shimExports(src);
    for (const name of names) {
      assert.ok(shim.has(name), `${label} BYO shim is missing ${name}`);
      const value = shim.get(name) || '';
      assert.equal(/https?:\/\//i.test(value), false, `${label} BYO shim must not contain a feed URL`);
      assert.match(value, /^(""|\[\]|\{\s*name:\s*"",\s*sources:\s*\[\]\s*\}|\{\})$/, `${label} shim value for ${name} must be empty`);
    }
  }
});
