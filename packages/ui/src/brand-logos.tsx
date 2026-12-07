import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useTheme } from './theme';

interface BrandAssetSpec {
  rgb: string;
  /** Exact verified official Wikimedia Commons SVG URL used as remote fallback if a local bundled SVG is unavailable. */
  cdn?: string;
  /** Local `./brands/<id>-dark.svg` sibling exists for dark-mode text legibility while preserving brand accent colors. */
  hasDark?: boolean;
  /** Visual styling hook for dark/light contrast or tall/wide logo proportions. */
  cls?: string;
  /** Inline SVG for first-party category hubs (`kids`, `studios`). */
  inline?: () => ReactNode;
}

const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const BRAND_SPECS: Record<string, BrandAssetSpec> = {
  /* ---- Streaming services ---- */
  nfx: {
    rgb: '229, 9, 20',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/0/08/Netflix_2015_logo.svg'
  },
  amp: {
    rgb: '0, 168, 225',
    hasDark: true,
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/1/11/Amazon_Prime_Video_logo.svg'
  },
  dnp: {
    rgb: '40, 130, 255',
    hasDark: true,
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/3/3e/Disney%2B_logo.svg'
  },
  hbm: {
    rgb: '147, 83, 255',
    hasDark: true,
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/1/17/HBO_Max_Logo.svg'
  },
  atp: {
    rgb: '203, 213, 225',
    cls: 'mono',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/2/28/Apple_TV_Plus_Logo.svg'
  },
  pmp: {
    rgb: '36, 128, 255',
    cls: 'boost-dark',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/4/4e/Paramount%2B_logo.svg'
  },
  cru: {
    rgb: '244, 117, 33',
    cls: 'wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/d/d9/Crunchyroll_2024.svg'
  },
  hlu: {
    rgb: '28, 231, 131',
    cls: 'darken-light',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/f/f9/Hulu_logo_%282018%29.svg'
  },
  pcp: {
    rgb: '250, 204, 21',
    hasDark: true,
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/f/fb/NBCUniversal_Peacock_Logo_%282020%E2%80%932026%29.svg'
  },
  jhs: {
    rgb: '40, 130, 255',
    hasDark: true,
    cls: 'wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/1/1e/Disney%2B_Hotstar_logo.svg'
  },
  zee: {
    rgb: '179, 107, 255',
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/6/6e/ZEE5_2025.svg'
  },
  kids: {
    rgb: '255, 176, 32',
    inline: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <path d="M28 39 C28 24, 54 24, 54 39" stroke="#FF5E7E" strokeWidth="3.2" strokeLinecap="round" />
        <path d="M33 39 C33 29.5, 49 29.5, 49 39" stroke="#FFB020" strokeWidth="3.2" strokeLinecap="round" />
        <path d="M38 39 C38 34.5, 44 34.5, 44 39" stroke="#38BDF8" strokeWidth="3.2" strokeLinecap="round" />
        <path d="M50 12 L52 17.2 L57.2 19 L52 20.8 L50 26 L48 20.8 L42.8 19 L48 17.2 Z" fill="var(--hub-amber)" />
        <text x="70" y="37" fill="currentColor" fontFamily={SANS} fontWeight="900" fontSize="26" letterSpacing="-0.4">
          Kids
        </text>
      </svg>
    )
  },
  studios: {
    rgb: '139, 92, 246',
    inline: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <rect x="20" y="22.5" width="30" height="20.5" rx="3.5" fill="#8B5CF6" opacity="0.22" stroke="var(--hub-lavender)" strokeWidth="2.1" />
        <path d="M19 19.5 L48 12.8 L49.6 19.5 L20.6 24.5 Z" fill="var(--hub-lavender)" opacity="0.92" />
        <path d="M25.5 18.2 L29 17.4 L30.2 22.8 L26.7 23.4 Z M34.5 16 L38 15.2 L39.2 21.1 L35.7 21.8 Z M43.2 14 L46.5 13.2 L47.7 19.3 L44.4 20 Z" fill="currentColor" opacity="0.35" />
        <path d="M32 28.5 L40 33 L32 37.5 Z" fill="currentColor" />
        <text x="61" y="36" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="23.5" letterSpacing="-0.3">
          Studios
        </text>
      </svg>
    )
  },

  /* ---- Studios & Collections ---- */
  disney: {
    rgb: '40, 130, 255',
    cls: 'mono',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/2/2d/Walt_Disney_Pictures_text_logo.svg'
  },
  pixar: {
    rgb: '127, 214, 255',
    cls: 'mono wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/4/40/Pixar_logo.svg'
  },
  marvel: {
    rgb: '230, 36, 41',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/b/b9/Marvel_Logo.svg'
  },
  starwars: {
    rgb: '255, 232, 31',
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/6/6c/Star_Wars_Logo.svg'
  },
  natgeo: {
    rgb: '255, 204, 0',
    hasDark: true,
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/f/fc/Natgeologo.svg'
  },
  dreamworks: {
    rgb: '63, 169, 245',
    cls: 'mono wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/c/c7/DreamWorks_Animation_SKG_logo.svg'
  },
  illumination: {
    rgb: '255, 210, 31',
    cls: 'mono wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/e/e3/Illumination_Entertainment_logo.svg'
  },
  paramount: {
    rgb: '61, 139, 255',
    hasDark: true,
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/8/89/Paramount_Pictures_2022_%28Blue%29.svg'
  },
  universal: {
    rgb: '203, 213, 225',
    cls: 'mono tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/b/b6/Universal_Pictures_logo.svg'
  },
  warner: {
    rgb: '78, 141, 255',
    hasDark: true,
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/7/71/Warner_Bros._Pictures_2023_%28Alt%2C_with_wordmark%29.svg'
  },
  sony: {
    rgb: '203, 213, 225',
    cls: 'mono wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/d/d0/Sony_Pictures_Entertainment_logo_1991.svg'
  },
  fox: {
    rgb: '255, 184, 28',
    cls: 'mono tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/2/22/20th_Century_Studios_%282020%29.svg'
  },
  lionsgate: {
    rgb: '255, 122, 0',
    cls: 'mono wide',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/6/65/Lionsgate_Logo.svg'
  },
  a24: {
    rgb: '226, 232, 240',
    cls: 'mono',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/b/b7/A24_logo.svg'
  },
  ghibli: {
    rgb: '127, 214, 255',
    cls: 'mono',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/a/a6/Studio_Ghibli.svg'
  },
  nickelodeon: {
    rgb: '255, 122, 0',
    cls: 'tall shadow-light',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/7/71/Nickelodeon_2023_logo.svg'
  },
  cartoonnetwork: {
    rgb: '226, 232, 240',
    hasDark: true,
    cls: 'tall',
    cdn: 'https://upload.wikimedia.org/wikipedia/commons/8/80/Cartoon_Network_2010_logo.svg'
  }
};

function hexToRgb(hex?: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec((hex ?? '').trim());
  if (!m) return '139, 92, 246';
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

export function brandHubStyle(id: string, fallbackColor?: string): CSSProperties {
  const key = id.toLowerCase();
  const rgb = BRAND_SPECS[key]?.rgb ?? hexToRgb(fallbackColor);
  return { '--hub-rgb': rgb } as CSSProperties;
}

function TextFallbackSvg({ name, color }: { name: string; color?: string }): JSX.Element {
  const rgb = hexToRgb(color);
  return (
    <svg viewBox="0 0 184 56" fill="none" aria-hidden>
      <rect x="18" y="13" width="30" height="30" rx="8" fill={`rgba(${rgb}, 0.24)`} stroke={`rgba(${rgb}, 0.78)`} strokeWidth="2" />
      <text x="33" y="34" textAnchor="middle" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="16">
        {name.slice(0, 1).toUpperCase()}
      </text>
      <text x="58" y="34" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="18" letterSpacing="-0.3">
        {name.length > 13 ? `${name.slice(0, 12)}…` : name}
      </text>
    </svg>
  );
}

/**
 * Hybrid official brand logo renderer:
 * 1) Instant local bundled official SVG (`./brands/<id>[-dark].svg`, offline & file:// TV safe)
 * 2) Live verified Wikimedia Commons CDN URL fallback (`onError` stage 1)
 * 3) Clean inline SVG fallback (`onError` stage 2) so a card is never blank or broken.
 */
export function BrandLogo({
  id,
  name,
  color,
  className = 'brand-hub-svg'
}: {
  id: string;
  name: string;
  color?: string;
  className?: string;
}): JSX.Element {
  const key = id.toLowerCase();
  const spec = BRAND_SPECS[key];
  const isLight = useTheme().theme === 'daylight';
  const [stage, setStage] = useState<0 | 1 | 2>(0);

  useEffect(() => {
    setStage(0);
  }, [key, isLight]);

  if (spec?.inline) {
    return <span className={className} aria-hidden>{spec.inline()}</span>;
  }

  if (spec?.cdn && stage < 2) {
    const localSrc = !isLight && spec.hasDark ? `./brands/${key}-dark.svg` : `./brands/${key}.svg`;
    const src = stage === 0 ? localSrc : spec.cdn;
    const imgCls = `brand-logo-img${spec.cls ? ` ${spec.cls}` : ''}`;
    return (
      <span className={className} aria-hidden>
        <img
          src={src}
          alt=""
          className={imgCls}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setStage((s) => (s === 0 ? 1 : 2))}
        />
      </span>
    );
  }

  return (
    <span className={className} aria-hidden>
      <TextFallbackSvg name={name} color={color} />
    </span>
  );
}
