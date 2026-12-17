import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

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
  const VIRTUAL_ID = '\0easyplay-tv-lazy-i18n';
  return {
    name: 'easyplay-tv-lazy-i18n',
    enforce: 'pre',
    resolveId(source) {
      if (source === './i18n-locales' || source.endsWith('/i18n-locales') || source.endsWith('/i18n-locales.ts')) {
        return VIRTUAL_ID;
      }
      return null;
    },
    load(id) {
      if (id !== VIRTUAL_ID) return null;
      return [
        'export const TV_LAZY_I18N = true;',
        'export function buildExtraLocales() { return { dicts: {}, text: {}, textKeys: [] }; }'
      ].join('\n');
    }
  };
}

export default defineConfig({
  plugins: [react(), ...(isTvClassic ? [tvLazyI18nPlugin(), tvClassicHtmlPlugin()] : isByoSources ? [byoHtmlPlugin()] : [])],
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
