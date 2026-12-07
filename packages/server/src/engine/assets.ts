import * as fs from 'node:fs';
import * as path from 'node:path';

/** Shared in-page engine scripts (`@easyplay/server/assets/site`). */
export interface SiteAssets {
  roles: string;
  spatnav: string;
  frame: string;
  autosearch: string;
}

const electronResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
const RELATIVE = [
  path.resolve(__dirname, '../../../assets/site'),
  path.resolve(__dirname, '../../../../desktop/assets'),
  electronResourcesPath ? path.join(electronResourcesPath, 'server', 'assets', 'site') : ''
];

let cached: SiteAssets | null = null;

export function siteAssetsDir(explicit?: string): string {
  for (const dir of [explicit ?? '', process.env.EASYPLAY_SITE_ASSETS ?? '', ...RELATIVE]) {
    if (!dir) continue;
    try {
      if (fs.existsSync(path.join(dir, 'frame.js'))) return dir;
    } catch {
      /* unreadable candidate */
    }
  }
  throw new Error('easyPLAY site engine assets were not found (frame.js). Expected packages/server/assets/site.');
}

function read(dir: string, name: string): string {
  const file = path.join(dir, name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`easyPLAY site engine asset missing: ${file}`);
  }
}

export function loadSiteAssets(explicitDir?: string): SiteAssets {
  if (cached && !explicitDir) return cached;
  const dir = siteAssetsDir(explicitDir);
  const assets: SiteAssets = {
    roles: read(dir, 'roles.js'),
    spatnav: read(dir, 'spatnav.js'),
    frame: read(dir, 'frame.js'),
    autosearch: read(dir, 'autosearch.js')
  };
  if (!explicitDir) cached = assets;
  return assets;
}
