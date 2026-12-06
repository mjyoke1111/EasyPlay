import type { CSSProperties, ReactNode } from 'react';

export interface BrandMeta {
  rgb: string;
  render: () => ReactNode;
}

const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const SERIF = "Georgia, 'Times New Roman', serif";

/**
 * Self-contained inline SVG brand emblems & wordmarks for streaming hubs and studios.
 * Zero external CDN dependencies, offline/Tizen/webOS safe, and theme-aware via
 * `currentColor` + semantic CSS custom properties (`--hub-gold`, `--hub-sky`, etc.).
 */
const BRAND_LOGOS: Record<string, BrandMeta> = {
  /* ---- Streaming services ---- */
  nfx: {
    rgb: '229, 9, 20',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Folded 3D ribbon N */}
        <path d="M16 11 H23.5 V45 H16 Z" fill="#B20710" />
        <path d="M31.5 11 H39 V45 H31.5 Z" fill="#B20710" />
        <path d="M16 11 H23.5 L39 45 H31.5 Z" fill="#E50914" />
        <path d="M23.5 11 L31.5 28.5 L31.5 34.5 L23.5 17 Z" fill="#000000" opacity="0.22" />
        <text
          x="47"
          y="36.5"
          fill="#E50914"
          fontFamily={SANS}
          fontWeight="900"
          fontSize="22.5"
          letterSpacing="1.3"
        >
          NETFLIX
        </text>
      </svg>
    )
  },

  amp: {
    rgb: '0, 168, 225',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <text
          x="92"
          y="30"
          textAnchor="middle"
          fontFamily={SANS}
          fontSize="21.5"
          letterSpacing="-0.5"
        >
          <tspan fill="currentColor" fontWeight="800">prime </tspan>
          <tspan fill="#00A8E1" fontWeight="700">video</tspan>
        </text>
        {/* Signature curved smile arrow */}
        <path
          d="M36 37.5 Q92 50 145 37.5"
          stroke="#00A8E1"
          strokeWidth="3.1"
          strokeLinecap="round"
        />
        <path
          d="M138.5 34 L147.2 37.1 L142.2 44.8"
          stroke="#00A8E1"
          strokeWidth="2.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  },

  dnp: {
    rgb: '40, 130, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <defs>
          <linearGradient id="ep-bl-dnp-arc" x1="34" y1="22" x2="148" y2="20" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#3B82F6" stopOpacity="0.15" />
            <stop offset="52%" stopColor="#38BDF8" />
            <stop offset="100%" stopColor="#93C5FD" />
          </linearGradient>
        </defs>
        {/* Sweeping magic arc over the wordmark */}
        <path
          d="M34 25 C56 5, 118 4, 144 21.5"
          stroke="url(#ep-bl-dnp-arc)"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        {/* Starburst glint at arc apex-right */}
        <path d="M144 15 L145.6 19.4 L150 21 L145.6 22.6 L144 27 L142.4 22.6 L138 21 L142.4 19.4 Z" fill="#38BDF8" />
        <text
          x="83"
          y="41.5"
          textAnchor="middle"
          fill="currentColor"
          fontFamily={SERIF}
          fontStyle="italic"
          fontWeight="700"
          fontSize="28.5"
          letterSpacing="-0.5"
        >
          Disney
        </text>
        {/* Crisp geometric plus */}
        <path
          d="M141.5 27.5 V43.5 M133.5 35.5 H149.5"
          stroke="#38BDF8"
          strokeWidth="3.3"
          strokeLinecap="round"
        />
      </svg>
    )
  },

  hbm: {
    rgb: '147, 83, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Geometric HBO with classic bull's-eye O */}
        <path d="M17 15 H24.5 V24.8 H34.5 V15 H42 V41 H34.5 V31.2 H24.5 V41 H17 Z" fill="currentColor" />
        <path
          d="M46.5 15 H59.8 C64.8 15 67.8 17.6 67.8 21.6 C67.8 24.4 66.1 26.4 63.6 27.3 C66.8 28.2 68.7 30.5 68.7 33.8 C68.7 38.4 65.4 41 59.8 41 H46.5 Z M54 20.5 V25.2 H58.4 C60 25.2 61 24.2 61 22.8 C61 21.4 60 20.5 58.4 20.5 Z M54 30.3 V35.5 H59 C60.8 35.5 61.8 34.5 61.8 32.9 C61.8 31.3 60.8 30.3 59 30.3 Z"
          fill="currentColor"
          fillRule="evenodd"
        />
        <circle cx="84.5" cy="28" r="10.2" stroke="currentColor" strokeWidth="6.2" />
        <circle cx="84.5" cy="28" r="4.1" fill="currentColor" />
        {/* Electric violet 'max' */}
        <text
          x="105"
          y="37.5"
          fill="var(--hub-lavender)"
          fontFamily={SANS}
          fontWeight="800"
          fontSize="26"
          letterSpacing="-0.8"
        >
          max
        </text>
      </svg>
    )
  },

  atp: {
    rgb: '203, 213, 225',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Clean geometric apple silhouette with tilted leaf */}
        <path
          d="M65.8 15.6 C67.3 13.7 68.3 11.2 68 8.6 C65.7 8.8 63 10.2 61.5 12 C60.1 13.6 59 16.2 59.4 18.7 C61.9 18.9 64.3 17.5 65.8 15.6 Z"
          fill="currentColor"
        />
        <path
          d="M73.2 29.8 C73.2 25.6 76.6 23.4 76.8 23.3 C74.8 20.4 71.7 20 70.6 19.9 C68 19.6 65.4 21.5 64.1 21.5 C62.7 21.5 60.7 19.9 58.4 20 C55.5 20 52.8 21.7 51.3 24.3 C48.2 29.6 50.5 37.5 53.5 41.8 C55 43.9 56.7 46.3 59 46.2 C61.2 46.1 62.1 44.8 64.8 44.8 C67.4 44.8 68.2 46.2 70.5 46.2 C72.9 46.1 74.4 44 75.8 41.9 C77.6 39.4 78.3 37 78.3 36.8 C78.2 36.7 73.2 34.8 73.2 29.8 Z"
          fill="currentColor"
        />
        <text
          x="84"
          y="41.5"
          fill="currentColor"
          fontFamily={SANS}
          fontWeight="700"
          fontSize="33"
          letterSpacing="-1.4"
        >
          tv
        </text>
        <path
          d="M128.5 23.5 V36.5 M122 30 H135"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
          opacity="0.88"
        />
      </svg>
    )
  },

  pmp: {
    rgb: '36, 128, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Star arc crowning the mountain peak */}
        <circle cx="15.5" cy="31" r="1.4" fill="#60A5FA" />
        <circle cx="17.5" cy="23.5" r="1.5" fill="#60A5FA" />
        <circle cx="22.5" cy="17.2" r="1.6" fill="#93C5FD" />
        <circle cx="29.5" cy="13.5" r="1.7" fill="currentColor" />
        <circle cx="37.5" cy="13.5" r="1.7" fill="currentColor" />
        <circle cx="44.5" cy="17.2" r="1.6" fill="#93C5FD" />
        <circle cx="49.5" cy="23.5" r="1.5" fill="#60A5FA" />
        <circle cx="51.5" cy="31" r="1.4" fill="#60A5FA" />
        {/* Faceted snow-capped peak */}
        <path d="M18 42 L33.5 18.5 L49 42 Z" fill="#2563EB" opacity="0.85" />
        <path d="M33.5 18.5 L27.2 28.5 L31.2 27 L33.5 30.2 L36.6 26.8 L39.8 28.6 Z" fill="currentColor" />
        <path d="M24 42 L33.5 27 L43 42 Z" fill="#3B82F6" opacity="0.55" />
        <text
          x="55"
          y="34.5"
          fill="currentColor"
          fontFamily={SERIF}
          fontStyle="italic"
          fontWeight="700"
          fontSize="18.2"
          letterSpacing="-0.3"
        >
          Paramount
          <tspan fill="#3B82F6" fontFamily={SANS} fontStyle="normal" fontWeight="900" fontSize="20" dx="2">
            +
          </tspan>
        </text>
      </svg>
    )
  },

  cru: {
    rgb: '244, 117, 33',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Signature orange eye-crescent mark using transparent evenodd cutouts */}
        <path
          d="M28 12.5 A15.5 15.5 0 1 0 28 43.5 A15.5 15.5 0 1 0 28 12.5 Z M31.2 16 A11.2 11.2 0 1 1 31.2 38.4 A11.2 11.2 0 1 1 31.2 16 Z"
          fill="#F47521"
          fillRule="evenodd"
        />
        <path
          d="M29.6 20.5 A8.1 8.1 0 1 0 29.6 36.7 A8.1 8.1 0 1 0 29.6 20.5 Z M33.6 22.5 A2.7 2.7 0 1 1 33.6 27.9 A2.7 2.7 0 1 1 33.6 22.5 Z"
          fill="#F47521"
          fillRule="evenodd"
        />
        <text
          x="50"
          y="34.5"
          fill="#F47521"
          fontFamily={SANS}
          fontWeight="800"
          fontSize="18.8"
          letterSpacing="-0.4"
        >
          crunchyroll
        </text>
      </svg>
    )
  },

  hlu: {
    rgb: '28, 231, 131',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Bold geometric lowercase hulu wordmark */}
        <text
          x="92"
          y="39"
          textAnchor="middle"
          fill="var(--hub-mint)"
          fontFamily={SANS}
          fontWeight="900"
          fontSize="35"
          letterSpacing="-1.4"
        >
          hulu
        </text>
        <rect x="64" y="45" width="56" height="2.6" rx="1.3" fill="var(--hub-mint)" opacity="0.42" />
      </svg>
    )
  },

  pcp: {
    rgb: '250, 204, 21',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <text
          x="20"
          y="36"
          fill="currentColor"
          fontFamily={SANS}
          fontWeight="800"
          fontSize="25"
          letterSpacing="-0.8"
        >
          peacock
        </text>
        {/* Iconic 6-dot colorful peacock feather fan */}
        <circle cx="139" cy="18.5" r="4.1" fill="#FACC15" />
        <circle cx="151" cy="18.5" r="4.1" fill="#F97316" />
        <circle cx="139" cy="28.5" r="4.1" fill="#A855F7" />
        <circle cx="151" cy="28.5" r="4.1" fill="#EF4444" />
        <circle cx="139" cy="38.5" r="4.1" fill="#3B82F6" />
        <circle cx="151" cy="38.5" r="4.1" fill="#22C55E" />
      </svg>
    )
  },

  jhs: {
    rgb: '230, 57, 155',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <defs>
          <linearGradient id="ep-bl-jhs" x1="14" y1="12" x2="48" y2="44" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#EC4899" />
            <stop offset="55%" stopColor="#A855F7" />
            <stop offset="100%" stopColor="#38BDF8" />
          </linearGradient>
        </defs>
        <path
          d="M31 11 L34.8 22.8 L47 22.8 L37.1 30 L40.8 41.8 L31 34.5 L21.2 41.8 L24.9 30 L15 22.8 L27.2 22.8 Z"
          fill="url(#ep-bl-jhs)"
        />
        <text
          x="54"
          y="35"
          fill="currentColor"
          fontFamily={SANS}
          fontWeight="800"
          fontSize="21.5"
          letterSpacing="-0.5"
        >
          Hotstar
          <tspan fill="#EC4899" fontWeight="900" fontSize="22.5" dx="1">
            +
          </tspan>
        </text>
      </svg>
    )
  },

  zee: {
    rgb: '179, 107, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <defs>
          <linearGradient id="ep-bl-zee" x1="16" y1="12" x2="54" y2="44" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#EC4899" />
            <stop offset="50%" stopColor="#A855F7" />
            <stop offset="100%" stopColor="#38BDF8" />
          </linearGradient>
        </defs>
        <circle cx="38" cy="28" r="16" stroke="url(#ep-bl-zee)" strokeWidth="3.2" strokeDasharray="76 24" />
        <circle cx="38" cy="28" r="10.5" stroke="#A855F7" strokeWidth="2.4" opacity="0.7" />
        <text
          x="65"
          y="37"
          fontFamily={SANS}
          fontWeight="900"
          fontSize="27"
          letterSpacing="0.8"
        >
          <tspan fill="currentColor">ZEE</tspan>
          <tspan fill="var(--hub-lavender)">5</tspan>
        </text>
      </svg>
    )
  },

  kids: {
    rgb: '255, 176, 32',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <path d="M26 39 C26 24, 52 24, 52 39" stroke="#FF5E7E" strokeWidth="3.2" strokeLinecap="round" />
        <path d="M31 39 C31 29.5, 47 29.5, 47 39" stroke="#FFB020" strokeWidth="3.2" strokeLinecap="round" />
        <path d="M36 39 C36 34.5, 42 34.5, 42 39" stroke="#38BDF8" strokeWidth="3.2" strokeLinecap="round" />
        <path
          d="M48 12 L50 17.2 L55.2 19 L50 20.8 L48 26 L46 20.8 L40.8 19 L46 17.2 Z"
          fill="var(--hub-amber)"
        />
        <text
          x="68"
          y="37"
          fill="currentColor"
          fontFamily={SANS}
          fontWeight="900"
          fontSize="26"
          letterSpacing="-0.4"
        >
          Kids
        </text>
      </svg>
    )
  },

  studios: {
    rgb: '139, 92, 246',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Cinema clapperboard emblem */}
        <rect x="20" y="22.5" width="30" height="20.5" rx="3.5" fill="#8B5CF6" opacity="0.22" stroke="var(--hub-lavender)" strokeWidth="2.1" />
        <path d="M19 19.5 L48 12.8 L49.6 19.5 L20.6 24.5 Z" fill="var(--hub-lavender)" opacity="0.92" />
        <path d="M25.5 18.2 L29 17.4 L30.2 22.8 L26.7 23.4 Z M34.5 16 L38 15.2 L39.2 21.1 L35.7 21.8 Z M43.2 14 L46.5 13.2 L47.7 19.3 L44.4 20 Z" fill="currentColor" opacity="0.35" />
        <path d="M32 28.5 L40 33 L32 37.5 Z" fill="currentColor" />
        <text
          x="61"
          y="36"
          fill="currentColor"
          fontFamily={SANS}
          fontWeight="800"
          fontSize="23.5"
          letterSpacing="-0.3"
        >
          Studios
        </text>
      </svg>
    )
  },

  /* ---- Studios & Disney+ / Kids Collections ---- */
  disney: {
    rgb: '40, 130, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <path d="M36 24 C60 5, 124 5, 148 24" stroke="#38BDF8" strokeWidth="2.3" strokeLinecap="round" opacity="0.88" />
        <text x="92" y="42" textAnchor="middle" fill="currentColor" fontFamily={SERIF} fontStyle="italic" fontWeight="700" fontSize="29">
          Disney
        </text>
      </svg>
    )
  },

  pixar: {
    rgb: '127, 214, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Minimalist articulated desk lamp icon */}
        <path d="M26 42 H44" stroke="var(--hub-sky)" strokeWidth="2.6" strokeLinecap="round" />
        <path d="M35 42 L29 31 L39 22" stroke="var(--hub-sky)" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M36 17 L46 21 L41 27 L33 23 Z" fill="var(--hub-sky)" />
        <text x="58" y="36" fill="currentColor" fontFamily={SANS} fontWeight="600" fontSize="21" letterSpacing="6.5">
          PIXAR
        </text>
      </svg>
    )
  },

  marvel: {
    rgb: '230, 36, 41',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <rect x="26" y="12" width="132" height="32" rx="4" fill="#E62429" />
        <text x="92" y="36.5" textAnchor="middle" fill="#FFFFFF" fontFamily={SANS} fontWeight="900" fontSize="25" letterSpacing="1.8">
          MARVEL
        </text>
      </svg>
    )
  },

  starwars: {
    rgb: '255, 232, 31',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <rect x="44" y="10" width="96" height="2.2" rx="1.1" fill="var(--hub-gold)" opacity="0.85" />
        <text x="92" y="27.5" textAnchor="middle" fill="var(--hub-gold)" fontFamily={SANS} fontWeight="900" fontSize="17" letterSpacing="4.5">
          STAR
        </text>
        <text x="92" y="42.5" textAnchor="middle" fill="var(--hub-gold)" fontFamily={SANS} fontWeight="900" fontSize="17" letterSpacing="4.5">
          WARS
        </text>
        <rect x="44" y="45.5" width="96" height="2.2" rx="1.1" fill="var(--hub-gold)" opacity="0.85" />
      </svg>
    )
  },

  natgeo: {
    rgb: '255, 204, 0',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Signature yellow rectangular portal */}
        <rect x="24" y="12" width="22" height="32" stroke="#FFCC00" strokeWidth="4.6" />
        <text x="58" y="25.5" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="14.5" letterSpacing="1.2">
          NATIONAL
        </text>
        <text x="58" y="41.5" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="14.5" letterSpacing="1.2">
          GEOGRAPHIC
        </text>
      </svg>
    )
  },

  dreamworks: {
    rgb: '63, 169, 245',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Luminous crescent moon & stars */}
        <path
          d="M35 12 C22.5 13, 17.5 23, 21.5 33.5 C25.5 42, 36.5 43, 42 36.5 C34 37.5, 29 32.5, 29 25.5 C29 18.5, 32.5 14.2, 35 12 Z"
          fill="var(--hub-sky)"
        />
        <circle cx="39" cy="20" r="1.9" fill="var(--hub-sky)" />
        <circle cx="43.5" cy="26.5" r="1.2" fill="var(--hub-sky)" opacity="0.78" />
        <text x="51" y="33.5" fill="currentColor" fontFamily={SERIF} fontWeight="700" fontSize="14.5" letterSpacing="0.7">
          DREAMWORKS
        </text>
      </svg>
    )
  },

  illumination: {
    rgb: '255, 210, 31',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Playful goggle twin-ring emblem */}
        <circle cx="24" cy="28" r="8.5" stroke="var(--hub-amber)" strokeWidth="2.8" />
        <circle cx="24" cy="28" r="3" fill="currentColor" />
        <circle cx="40" cy="28" r="8.5" stroke="var(--hub-amber)" strokeWidth="2.8" />
        <circle cx="40" cy="28" r="3" fill="currentColor" />
        <text x="54" y="33" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="13.2" letterSpacing="0.8">
          ILLUMINATION
        </text>
      </svg>
    )
  },

  paramount: {
    rgb: '61, 139, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <circle cx="17" cy="27" r="1.4" fill="#60A5FA" />
        <circle cx="21" cy="19" r="1.5" fill="#93C5FD" />
        <circle cx="29" cy="14" r="1.6" fill="currentColor" />
        <circle cx="37" cy="14" r="1.6" fill="currentColor" />
        <circle cx="45" cy="19" r="1.5" fill="#93C5FD" />
        <circle cx="49" cy="27" r="1.4" fill="#60A5FA" />
        <path d="M19 41 L33 19.5 L47 41 Z" fill="#2563EB" opacity="0.85" />
        <path d="M33 19.5 L27.8 28 L31.2 26.8 L33 29.5 L35.8 26.7 L38.5 28.2 Z" fill="currentColor" />
        <text x="56" y="34" fill="currentColor" fontFamily={SERIF} fontStyle="italic" fontWeight="700" fontSize="20">
          Paramount
        </text>
      </svg>
    )
  },

  universal: {
    rgb: '203, 213, 225',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Orbital globe with equatorial ring */}
        <circle cx="31" cy="28" r="13.5" stroke="currentColor" strokeWidth="2.1" opacity="0.88" />
        <ellipse cx="31" cy="28" rx="6.5" ry="13.5" stroke="currentColor" strokeWidth="1.5" opacity="0.55" />
        <ellipse cx="31" cy="28" rx="18" ry="5.2" transform="rotate(-14 31 28)" stroke="#38BDF8" strokeWidth="2.1" />
        <text x="56" y="33.5" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="15.2" letterSpacing="1.2">
          UNIVERSAL
        </text>
      </svg>
    )
  },

  warner: {
    rgb: '78, 141, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Classic faceted shield crest */}
        <path
          d="M21 15 Q32 11 43 15 V29 C43 37.5 32 43.5 32 43.5 C32 43.5 21 37.5 21 29 Z"
          fill="#2563EB"
          stroke="var(--hub-amber)"
          strokeWidth="2.1"
        />
        <text x="32" y="32" textAnchor="middle" fill="#FFFFFF" fontFamily={SERIF} fontWeight="700" fontSize="12.5">
          WB
        </text>
        <text x="53" y="27" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="14.5" letterSpacing="1.3">
          WARNER
        </text>
        <text x="53" y="41.5" fill="var(--hub-sky)" fontFamily={SANS} fontWeight="700" fontSize="12" letterSpacing="2.2">
          BROS.
        </text>
      </svg>
    )
  },

  sony: {
    rgb: '203, 213, 225',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <text x="92" y="29" textAnchor="middle" fill="currentColor" fontFamily={SERIF} fontWeight="700" fontSize="22" letterSpacing="5">
          SONY
        </text>
        <rect x="48" y="34" width="88" height="1.5" rx="0.75" fill="currentColor" opacity="0.35" />
        <text x="92" y="45.5" textAnchor="middle" fill="currentColor" fontFamily={SANS} fontWeight="600" fontSize="10.2" letterSpacing="4.2" opacity="0.78">
          PICTURES
        </text>
      </svg>
    )
  },

  fox: {
    rgb: '255, 184, 28',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Searchlight beams + golden monolith */}
        <path d="M18 42 L29 12 L34 42 Z" fill="var(--hub-amber)" opacity="0.22" />
        <path d="M48 42 L37 12 L32 42 Z" fill="var(--hub-amber)" opacity="0.22" />
        <rect x="24" y="35" width="18" height="7" rx="1.2" fill="var(--hub-amber)" />
        <rect x="27.5" y="26" width="11" height="9" rx="1" fill="var(--hub-amber)" opacity="0.82" />
        <text x="56" y="26.5" fill="var(--hub-amber)" fontFamily={SANS} fontWeight="900" fontSize="15" letterSpacing="1.2">
          20TH
        </text>
        <text x="56" y="41.5" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="14" letterSpacing="1.6">
          CENTURY
        </text>
      </svg>
    )
  },

  lionsgate: {
    rgb: '255, 122, 0',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Celestial arch gate */}
        <path d="M22 41 V27 A11 11 0 0 1 44 27 V41" stroke="#F97316" strokeWidth="2.8" strokeLinecap="round" />
        <path d="M27.5 41 V28 A5.5 5.5 0 0 1 38.5 28 V41" stroke="#F97316" strokeWidth="1.9" opacity="0.65" />
        <path d="M33 12 V16 M22 15 L25 18 M44 15 L41 18" stroke="#F97316" strokeWidth="2" strokeLinecap="round" />
        <text x="52" y="33.5" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="14.6" letterSpacing="1.4">
          LIONSGATE
        </text>
      </svg>
    )
  },

  a24: {
    rgb: '226, 232, 240',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Minimalist brutalist stencil A24 */}
        <rect x="46" y="10" width="92" height="36" rx="4" stroke="currentColor" strokeWidth="1.8" opacity="0.35" />
        <text
          x="92"
          y="38.5"
          textAnchor="middle"
          fill="currentColor"
          fontFamily={SANS}
          fontWeight="900"
          fontSize="30"
          letterSpacing="4.5"
        >
          A24
        </text>
      </svg>
    )
  },

  ghibli: {
    rgb: '127, 214, 255',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        {/* Serene woodland spirit silhouette with transparent eye cutouts */}
        <path
          d="M27 14 L29 21 C24.5 23 22 28 22 34 C22 39 26 42 32 42 C38 42 42 39 42 34 C42 28 39.5 23 35 21 L37 14 L33 19.5 L31 19.5 Z M28.5 25.8 A1.7 1.7 0 1 1 28.5 29.2 A1.7 1.7 0 1 1 28.5 25.8 Z M35.5 25.8 A1.7 1.7 0 1 1 35.5 29.2 A1.7 1.7 0 1 1 35.5 25.8 Z"
          fill="var(--hub-sky)"
          fillRule="evenodd"
          opacity="0.92"
        />
        <text x="52" y="23.5" fill="var(--hub-sky)" fontFamily={SANS} fontWeight="700" fontSize="11" letterSpacing="3.4">
          STUDIO
        </text>
        <text x="52" y="42.5" fill="currentColor" fontFamily={SERIF} fontWeight="700" fontSize="18.5" letterSpacing="1.6">
          GHIBLI
        </text>
      </svg>
    )
  },

  nickelodeon: {
    rgb: '255, 122, 0',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <path
          d="M28 16 C31 12 36 14 35 19 C40 18 44 23 39 27 C44 31 41 37 36 35 C35 41 28 42 26 37 C21 40 16 35 20 30 C15 27 17 20 22 22 C22 17 25 14 28 16 Z"
          fill="#FF7A00"
        />
        <text x="46" y="34" fill="#FF7A00" fontFamily={SANS} fontWeight="900" fontSize="17.5" letterSpacing="-0.4">
          nickelodeon
        </text>
      </svg>
    )
  },

  cartoonnetwork: {
    rgb: '226, 232, 240',
    render: () => (
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <rect x="44" y="11" width="46" height="34" rx="3" fill="#0B0D14" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.45" />
        <rect x="94" y="11" width="46" height="34" rx="3" fill="#FFFFFF" stroke="#0B0D14" strokeWidth="1.5" strokeOpacity="0.25" />
        <text x="67" y="37" textAnchor="middle" fill="#FFFFFF" fontFamily={SANS} fontWeight="900" fontSize="26">
          C
        </text>
        <text x="117" y="37" textAnchor="middle" fill="#0B0D14" fontFamily={SANS} fontWeight="900" fontSize="26">
          N
        </text>
      </svg>
    )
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
  const rgb = BRAND_LOGOS[key]?.rgb ?? hexToRgb(fallbackColor);
  return { '--hub-rgb': rgb } as CSSProperties;
}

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
  const entry = BRAND_LOGOS[id.toLowerCase()];
  if (entry) {
    return <span className={className} aria-hidden>{entry.render()}</span>;
  }
  const rgb = hexToRgb(color);
  return (
    <span className={className} aria-hidden>
      <svg viewBox="0 0 184 56" fill="none" aria-hidden>
        <rect x="18" y="13" width="30" height="30" rx="8" fill={`rgba(${rgb}, 0.24)`} stroke={`rgba(${rgb}, 0.78)`} strokeWidth="2" />
        <text x="33" y="34" textAnchor="middle" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="16">
          {name.slice(0, 1).toUpperCase()}
        </text>
        <text x="58" y="34" fill="currentColor" fontFamily={SANS} fontWeight="800" fontSize="18" letterSpacing="-0.3">
          {name.length > 13 ? `${name.slice(0, 12)}…` : name}
        </text>
      </svg>
    </span>
  );
}
