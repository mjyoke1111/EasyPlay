import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { dirname, resolve as resolvePath } from 'node:path';

const isTvClassic = process.env.EASYPLAY_TV_BUNDLE === '1';
const isByoSources = process.env.EASYPLAY_TV_BYO === '1' || process.env.VITE_BYO_SOURCES === '1';

/**
 * Samsung Tizen (.wgt) and LG webOS (.ipk) load the app from file:// (origin "null").
 * `<script type="module" crossorigin>` and `<link rel="modulepreload" crossorigin>`
 * trigger CORS failures on Tizen WRT / older Chromium WebViews -> blank black screen.
 * In TV bundle mode, rewrite index.html to load the single-file IIFE bundle as a classic
 * `<script defer>` tag with no crossorigin attributes, no modulepreload, and no PWA manifest.
 */
function tvClassicHtmlPlugin(): Plugin {
  return {
    name: 'easyplay-tv-classic-html',
    enforce: 'post',
    transformIndexHtml(html) {
      let out = html
        .replace(/<link\b[^>]*\brel=["'](?:modulepreload|manifest|icon|apple-touch-icon)["'][^>]*>\s*/gi, '')
        .replace(/<script\b([^>]*)>/gi, (tag, attrs: string) => {
          if (!/\bsrc\s*=/i.test(attrs)) return tag;
          let clean = attrs
            .replace(/\s+type\s*=\s*(?:"module"|'module'|module\b)/gi, '')
            .replace(/\s+crossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
          if (!/\bdefer\b/i.test(clean)) clean = ` defer${clean}`;
          return `<script${clean}>`;
        })
        .replace(/<link\b([^>]*)>/gi, (_tag, attrs: string) => {
          const clean = attrs.replace(/\s+crossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
          return `<link${clean}>`;
        });
      if (isByoSources) {
        out = out.replace(/<link\b[^>]*href=["']https?:\/\/(?:raw\.githubusercontent\.com|[^"']*baby-beamup\.club)[^"']*["'][^>]*>\s*/gi, '');
      }
      return out;
    }
  };
}

function byoHtmlPlugin(): Plugin {
  return {
    name: 'easyplay-byo-html',
    enforce: 'post',
    transformIndexHtml(html) {
      return html.replace(/<link\b[^>]*href=["']https?:\/\/(?:raw\.githubusercontent\.com|[^"']*baby-beamup\.club)[^"']*["'][^>]*>\s*/gi, '');
    }
  };
}

function tvLazyI18nPlugin(): Plugin {
  const V_I18N = '\0easyplay-tv-lazy-i18n';
  const V_PLAYER = '\0easyplay-tv-stub-player';
  const V_NATIVE = '\0easyplay-tv-stub-native';
  const V_PARTY_CALL = '\0easyplay-tv-stub-party-call';
  const V_DOWNLOADS = '\0easyplay-tv-stub-downloads';
  const V_BROWSE = '\0easyplay-tv-stub-browse';
  const V_BRANDS = '\0easyplay-tv-stub-brands';
  const V_BYO_FEEDS = '\0easyplay-byo-empty-feeds';

  const normalizeRelTarget = (source: string, importer?: string): string => {
    const cleanSrc = source.split('?')[0];
    if (importer && cleanSrc.startsWith('.')) {
      return resolvePath(dirname(importer.split('?')[0]), cleanSrc).replace(/\\/g, '/').replace(/\.(?:tsx?|jsx?)$/, '');
    }
    return cleanSrc.replace(/\\/g, '/').replace(/\.(?:tsx?|jsx?)$/, '');
  };

  return {
    name: 'easyplay-tv-lazy-i18n',
    enforce: 'pre',
    resolveId(source, importer) {
      const target = normalizeRelTarget(source, importer);
      const normImp = importer ? importer.split('?')[0].replace(/\\/g, '/') : '';
      if (target === './i18n-locales' || target.endsWith('/i18n-locales')) {
        if (isTvClassic || normImp.endsWith('/src/i18n.ts')) return V_I18N;
        return null;
      }
      if (isByoSources && target.endsWith('/fallback-feeds')) {
        return V_BYO_FEEDS;
      }
      if (!isTvClassic) return null;
      if (target.endsWith('/src/player')) return V_PLAYER;
      if (target === './player/native' || target.endsWith('/src/player/native')) return V_NATIVE;
      if (target === '../components/PartyCall' || target.endsWith('/src/components/PartyCall')) return V_PARTY_CALL;
      if (target === './screens/downloads' || target.endsWith('/src/screens/downloads')) return V_DOWNLOADS;
      if (isByoSources) {
        if (target === './screens/browse' || target.endsWith('/src/screens/browse')) return V_BROWSE;
        if (target === '../components/brand-logos' || target.endsWith('/src/brand-logos')) return V_BRANDS;
      }
      return null;
    },
    load(id) {
      if (id === V_I18N) {
        return [
          'export const TV_LAZY_I18N = true;',
          'export function buildExtraLocales() { return { dicts: {}, text: {}, textKeys: [] }; }'
        ].join('\n');
      }
      if (id === V_PLAYER) {
        return 'export function Player() { return null; }';
      }
      if (id === V_NATIVE) {
        return [
          'export function nativeZoomMode(z) { return z; }',
          'export function attachNativePlayback() { return { started: null, handled: false }; }',
          'export function stopNativeSession() {}',
          'export function dispatchNativePlay() { return false; }',
          'export function dispatchNativePause() { return false; }',
          'export function dispatchNativeVolume() { return false; }',
          'export function dispatchNativeSeek() { return false; }',
          'export function dispatchNativeSpeed() { return false; }',
          'export function dispatchNativeBrightness() {}',
          'export function dispatchNativeZoom() {}',
          'export function dispatchNativeQuality() { return false; }',
          'export function createNativeEventHandler() { return function () {}; }'
        ].join('\n');
      }
      if (id === V_PARTY_CALL) {
        return [
          'export function readPartyCamPrefs() { return { shape: "circle", size: "md", mode: "float", corner: "tl" }; }',
          'export function writePartyCamPrefs(p) { return { shape: "circle", size: "md", mode: "float", corner: "tl", ...(p || {}) }; }',
          'export function usePartyCamPrefs() { return [readPartyCamPrefs(), function () {}]; }',
          'export function usePartyCall() { return null; }',
          'export function PartyCallGrid() { return null; }',
          'export function PartyCallTiles() { return null; }',
          'export function PartyCallDock() { return null; }',
          'export function PartyCallControls() { return null; }'
        ].join('\n');
      }
      if (id === V_DOWNLOADS) {
        return 'export function Downloads() { return null; }';
      }
      if (id === V_BROWSE) {
        return 'export function Browse() { return null; }';
      }
      if (id === V_BRANDS) {
        return [
          'import { createElement } from "react";',
          'export function brandHubStyle() { return {}; }',
          'export function BrandLogo(p) { return createElement("span", { className: (p && p.className) || "brand-hub-svg", "aria-hidden": true }, (p && p.name) || ""); }'
        ].join('\n');
      }
      if (id === V_BYO_FEEDS) {
        // BYO builds get an empty feed module instead of the bundled mirrors. Every export of
        // packages/core/src/fallback-feeds.ts has to be listed here: rollup fails the whole build when an
        // importer asks for a name the stub does not provide, which is how v3.12.0 broke the BYO TV bundle.
        return [
          'export var EASYPLAY_INDEX_URL = "";',
          'export var EASYPLAY_SITES_URL = "";',
          'export var EASYPLAY_EVENTS_URL = "";',
          'export var EASYPLAY_DEEPLINKS_URL = "";',
          'export var EASYPLAY_COLLECTIONS_URL = "";',
          'export var EASYPLAY_FILM_SERIES_URL = "";',
          'export var EASYPLAY_LANGUAGES_BASE = "";',
          'export var EASYPLAY_BRANDS_BASE = "";',
          'export var INDEX_MIRRORS = [];',
          'export var DEEPLINK_MIRRORS = [];',
          'export var COLLECTION_MIRRORS = [];',
          'export var FILM_SERIES_MIRRORS = [];',
          'export var LANGUAGE_BASE_MIRRORS = [];',
          'export var BRAND_BASE_MIRRORS = [];',
          'export var BUNDLED_FALLBACK_INDEX = { name: "", sources: [] };',
          'export var BUNDLED_FALLBACK_DEEPLINKS = {};'
        ].join('\n');
      }
      return null;
    }
  };
}

export default defineConfig({
  plugins: [react(), tvLazyI18nPlugin(), ...(isTvClassic ? [tvClassicHtmlPlugin()] : isByoSources ? [byoHtmlPlugin()] : [])],
  define: {
    __TV_CLASSIC__: JSON.stringify(isTvClassic),
    'import.meta.env.VITE_BYO_SOURCES': JSON.stringify(isByoSources ? '1' : '0')
  },
  // Relative base so the same build runs on file:// (Electron), TV packages and the server
  base: './',
  esbuild: {
    legalComments: 'none',
    drop: isTvClassic ? ['debugger', 'console'] : ['debugger']
  },
  build: {
    // TV classic builds target chrome53 (transpiling async/await to ES6 generators for
    // LG webOS 4.x / Chromium 53 & Tizen 5.0+); web/desktop builds target es2017.
    // cssTarget chrome53/safari13 stops esbuild from folding top/right/bottom/left into
    // `inset:` and rgba() into `#rrggbbaa`.
    target: isTvClassic ? 'chrome53' : 'es2017',
    cssTarget: ['chrome53', 'safari13'],
    outDir: isTvClassic ? (isByoSources ? 'dist-tv-byo' : 'dist-tv') : 'dist',
    chunkSizeWarningLimit: isTvClassic ? 900 : 1600,
    ...(isTvClassic ? { modulePreload: false, cssCodeSplit: false } : {}),
    // Do not wipe dist/ first: cloud-sync clients (TeraBox, OneDrive) hold handles on
    // freshly written files on Windows, so emptying the folder fails the whole build.
    // Bundles are hashed, so a stale file is never referenced by the new index.html.
    // TV builds write to an isolated dist-tv/ folder which is cleaned on each build.
    emptyOutDir: isTvClassic,
    rollupOptions: {
      output: isTvClassic
        ? {
            format: 'iife',
            name: 'EasyPlayTV',
            inlineDynamicImports: true,
            entryFileNames: 'assets/index-tv-[hash].js',
            assetFileNames: 'assets/[name]-[hash][extname]'
          }
        : {
            manualChunks(id) {
              const norm = id.replace(/\\/g, '/');
              if (norm.includes('node_modules/hls.js')) return 'hls';
              if (norm.includes('node_modules/dashjs')) return 'dash';
              if (norm.includes('node_modules/mpegts.js')) return 'mpegts';
              if (norm.includes('packages/core/') || norm.includes('node_modules/@easyplay/core')) return 'core';
              if (
                norm.includes('node_modules/react/') ||
                norm.includes('node_modules/react-dom/') ||
                norm.includes('node_modules/scheduler/')
              ) {
                return 'react';
              }
              return undefined;
            }
          }
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8085',
      '/ws': { target: 'ws://localhost:8085', ws: true }
    }
  }
});
