import React, { useState } from 'react';
import '../design-system/auth.css';

// Shared visual kit for the login/sign-up screens (staff Login.jsx,
// Customer Portal PortalLogin.jsx / PortalSignup.jsx, Collector
// LoginScreen.jsx) — defined once so every auth surface reads as one
// GURMAD WASTE identity: a clean light hero, a subtle brand gradient,
// the unmodified logo on a white badge, Poppins titles and Inter UI text.
// Built entirely from design-system/tokens.css (both themes); fonts are
// bundled locally via @fontsource (main.jsx) — no Google Fonts requests.
// The export names are kept from the earlier "dispatch manifest" kit so
// the screens' wiring is untouched.
export const DISPLAY_FONT = 'var(--font-display)';
export const MONO_FONT = 'var(--font-body)';

// Thin brand strip across the top of each auth screen.
export const hazardTape = 'linear-gradient(90deg, var(--brand-dark) 0%, var(--brand) 55%, var(--accent) 100%)';

export const dispatchFieldLabelStyle = {
  display: 'block',
  fontFamily: MONO_FONT,
  fontSize: '13px',
  fontWeight: 600,
  color: 'var(--text)',
  marginBottom: '6px',
};

export const dispatchInputStyle = {
  width: '100%',
  padding: '12px 14px',
  borderRadius: '10px',
  // Longhand, not shorthand `border` — a focus-state override that only
  // touches borderColor mixed with shorthand `border` is a real React
  // style-diffing warning, not just noise.
  borderWidth: '1.5px',
  borderStyle: 'solid',
  borderColor: 'var(--input-border)',
  background: 'var(--surface)',
  color: 'var(--text)',
  boxSizing: 'border-box',
  fontFamily: MONO_FONT,
  fontSize: '15px',
  transition: 'border-color 0.15s var(--ease), box-shadow 0.15s var(--ease)',
};

export function dispatchFocusRing(active) {
  return active ? { borderColor: 'var(--focus-ring)', boxShadow: '0 0 0 4px color-mix(in srgb, var(--brand) 22%, transparent)' } : {};
}

// The white auth card every login/sign-up form sits on.
export const authCardStyle = {
  background: 'var(--surface)',
  border: '1px solid var(--border)',
  borderRadius: '20px',
  boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04), 0 24px 48px -20px rgba(15, 23, 42, 0.18)',
  padding: '32px 30px 28px',
};

// Small eyebrow line above the title (icon + muted label).
export const authEyebrowStyle = {
  fontFamily: MONO_FONT, fontSize: '12px', fontWeight: 600, letterSpacing: '0.02em', color: 'var(--text-muted)',
};

// Poppins card title.
export const authTitleStyle = {
  fontFamily: DISPLAY_FONT, fontSize: '24px', fontWeight: 600, letterSpacing: '-0.01em', lineHeight: 1.15, color: 'var(--text)',
};

export const authSubtitleStyle = {
  fontFamily: MONO_FONT, fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px',
};

// Primary submit — Primary Green fill carrying --on-brand text (#0F172A,
// 6.27:1). White on #3EAF2C would be only 2.85:1, so it is never used.
export function authPrimaryButtonStyle(disabled) {
  return {
    marginTop: '6px', width: '100%', minHeight: '48px', padding: '13px 16px', border: 'none', borderRadius: '12px',
    background: 'var(--brand)', color: 'var(--on-brand)',
    boxShadow: '0 1px 2px rgba(15, 23, 42, 0.08), 0 8px 18px -8px color-mix(in srgb, var(--brand) 70%, transparent)',
    fontFamily: DISPLAY_FONT, fontSize: '15px', fontWeight: 600, letterSpacing: '0.01em',
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
    cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.6 : 1,
    transition: 'filter 0.15s var(--ease), box-shadow 0.15s var(--ease)',
  };
}

export const authFooterStyle = {
  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
  fontFamily: MONO_FONT, fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '16px', textAlign: 'center',
};

// Owner-supplied brand images (client/public/brand/, 1672x941, shown
// unmodified — they already carry the logo and company name, so no
// duplicate headline is drawn over them).
export const HERO_IMAGES = {
  staff: '/brand/gurmad-hero-1.webp',
  portal: '/brand/gurmad-hero-2.webp',
  collector: '/brand/gurmad-hero-1.webp',
};
export const HERO_ALT = 'GURMAD WASTE collection truck';

// <img> for a brand hero; if the file is missing it falls back to the
// brand illustration (`fallback`) instead of a broken-image icon.
export function BrandHeroImage({ src, className, style, fallback = null }) {
  const [failed, setFailed] = useState(false);
  if (failed) return fallback;
  return (
    <img
      src={src}
      alt={HERO_ALT}
      width={1672}
      height={941}
      loading="eager"
      decoding="async"
      className={className}
      style={style}
      onError={() => setFailed(true)}
    />
  );
}

// The illustration shown when a hero image file is missing.
export function HeroIllustration() {
  return (
    <>
      <RouteMotif style={{ position: 'absolute', top: '8%', right: '4%', opacity: 0.6 }} />
      <IsoTruck style={{ position: 'absolute', bottom: '0', left: '4%', width: '72%', height: '86%', filter: 'drop-shadow(0 18px 18px rgba(15,23,42,0.18))' }} />
      <DustbinIcon style={{ position: 'absolute', bottom: '2%', right: '6%', width: '18%', height: '40%', filter: 'drop-shadow(0 10px 12px rgba(15,23,42,0.16))' }} />
    </>
  );
}

// Brand hero: full-width top banner on phones, left panel from 940px
// (design-system/auth.css). `children` (optional) render under the image
// on desktop only.
export function AuthHero({ src, children }) {
  return (
    <div className="gv-auth-hero">
      <div className="gv-auth-hero__media">
        <BrandHeroImage
          src={src}
          className="gv-auth-hero__img"
          fallback={<div className="gv-auth-hero__art" role="img" aria-label={HERO_ALT}><HeroIllustration /></div>}
        />
      </div>
      {children && <div className="gv-auth-hero__content">{children}</div>}
    </div>
  );
}

// Collector app: compact crop of a hero image that keeps the truck in frame.
export function AuthBanner({ src }) {
  return (
    <BrandHeroImage
      src={src}
      className="gv-auth-banner"
      fallback={<div className="gv-auth-banner gv-auth-banner--art" role="img" aria-label={HERO_ALT}><HeroIllustration /></div>}
    />
  );
}

// Isometric collection truck — per-facet gradients/shading fake real
// depth without a 3D engine. Corrugated hopper ribs, a riveted manifest
// plate, a hazard-stripe corner, a cab with door seam/mirror/headlamp/
// grille, an exhaust stack, mudflaps, and trig-computed 5-spoke wheel
// hubs. Not a stock icon.
export function IsoTruck({ style }) {
  return (
    <svg viewBox="0 0 340 220" width="100%" height="100%" style={style} aria-hidden="true">
      <defs>
        <linearGradient id="hopperTop" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--brand)" />
          <stop offset="1" stopColor="var(--brand-dark)" />
        </linearGradient>
        <linearGradient id="hopperSide" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="var(--brand-dark)" />
          <stop offset="1" stopColor="#000" stopOpacity="0.18" />
        </linearGradient>
        <radialGradient id="headlamp" cx="0.5" cy="0.5" r="0.6">
          <stop offset="0" stopColor="#fff6d8" />
          <stop offset="1" stopColor="#e8c96a" />
        </radialGradient>
        <linearGradient id="windshield" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#bcd8de" />
          <stop offset="1" stopColor="#5c7d84" />
        </linearGradient>
      </defs>

      <ellipse cx="175" cy="206" rx="150" ry="11" fill="#000" opacity="0.3" />

      <path d="M56 66 L182 34 L182 152 L56 184 Z" fill="url(#hopperTop)" />
      <path d="M182 34 L252 60 L252 176 L182 152 Z" fill="url(#hopperSide)" />
      <path d="M56 66 L182 34 L252 60 L126 92 Z" fill="var(--brand)" />
      {[0, 1, 2, 3, 4].map((i) => (
        <path key={i} d={`M${66 + i * 24} ${182 - i * 0.3} L${66 + i * 24 + 4} ${68 + i * 6}`} stroke="#000" strokeOpacity="0.14" strokeWidth="2" />
      ))}
      <path d="M66 91 L174 60" stroke="#000" strokeOpacity="0.22" strokeWidth="2.5" />

      {/* Amber warning-light row along the cab-facing edge of the hopper
          roof — the single most recognizable rear-loader detail in the
          reference photo, easy to read even at small size. */}
      {[0, 1, 2, 3].map((i) => (
        <circle key={i} cx={140 + i * 16} cy={50 - i * 1.5} r="3" fill="#ffb020" opacity="0.95" />
      ))}

      <rect x="90" y="112" width="46" height="20" rx="2" fill="var(--bg)" opacity="0.85" />
      <text x="113" y="126" textAnchor="middle" fontFamily="Inter, ui-sans-serif, sans-serif" fontSize="10" fontWeight="700" fill="var(--brand-dark)">G-07</text>
      <circle cx="76" cy="150" r="2.6" fill="#000" opacity="0.22" />
      <circle cx="76" cy="110" r="2.6" fill="#000" opacity="0.22" />

      {/* Rear hopper mechanism — user-requested full truck redo ("gaadhiga
          gabigiisaba iga badal"): the loose-trash approach (twice) read
          badly at this size, so the "this is a rear-loading garbage
          truck" cue now comes from the vehicle's own hardware instead —
          a tilted loading hopper mouth + hydraulic lift arm at the back
          end, the actual identifying feature of a real collection truck,
          plus a hazard-stripe rear bumper. */}
      <path d="M28 96 L56 66 L56 184 L28 172 Z" fill="var(--brand-dark)" />
      <path d="M28 96 L56 66 L64 70 L36 100 Z" fill="var(--brand)" opacity="0.85" />
      <path d="M28 150 L58 150 L58 160 L28 160 Z" fill="var(--accent)" />
      {[0, 1, 2, 3].map((i) => (
        <path key={i} d={`M${30 + i * 8} 150 L${34 + i * 8} 160`} stroke="#000" strokeOpacity="0.5" strokeWidth="3" />
      ))}
      <path d="M38 96 L20 80 L24 74 L44 90 Z" fill="var(--text-muted)" />
      <path d="M20 80 L12 70 L18 66 L26 76 Z" fill="var(--text-muted)" />
      <circle cx="20" cy="80" r="4" fill="var(--border)" />

      <path d="M182 138 L200 130 L200 152 L182 160 Z" fill="var(--accent)" opacity="0.9" />

      <path d="M252 96 L300 114 L300 174 L252 174 Z" fill="var(--accent)" />
      <path d="M252 96 L300 114 L264 126 L228 108 Z" fill="var(--accent-dark)" />
      <path d="M228 108 L264 126 L264 182 L228 182 Z" fill="var(--accent-dark)" opacity="0.94" />
      {/* Windshield — enlarged + glass-tinted (was a thin pale sliver),
          user-requested higher-fidelity pass after the reference photo. */}
      <path d="M233 113 L260 122 L260 140 L233 133 Z" fill="url(#windshield)" />
      <path d="M236 115 L244 118 L241 130 L233 127 Z" fill="#fff" opacity="0.35" />
      <path d="M233 113 L260 122 L260 140 L233 133 Z" fill="none" stroke="#0f1a10" strokeOpacity="0.35" strokeWidth="1.5" />
      <path d="M228 150 L264 164" stroke="#000" strokeOpacity="0.2" strokeWidth="1.5" />
      <rect x="246" y="152" width="10" height="3" rx="1.5" fill="var(--bg)" opacity="0.6" />
      {/* Chrome side step, below the door. */}
      <rect x="232" y="158" width="18" height="3.5" rx="1.5" fill="#c9cdc9" opacity="0.8" />
      <path d="M228 118 L219 116 L219 126 L228 128 Z" fill="var(--accent-dark)" />

      {/* Front-engine hood + grille — user shared a real rear-loader
          reference photo (chrome grille, round headlamps, low hood
          under a taller cab) and asked for that read, not a cab-forward
          van front. */}
      <rect x="266" y="140" width="30" height="26" rx="2" fill="#1a1a1a" />
      {[0, 1, 2, 3].map((i) => (
        <line key={i} x1="269" y1={145 + i * 5.5} x2="293" y2={145 + i * 5.5} stroke="#8a8f8a" strokeWidth="1.6" />
      ))}
      <rect x="264" y="168" width="34" height="6" rx="1.5" fill="#c9cdc9" />
      <circle cx="292" cy="150" r="7" fill="url(#headlamp)" />
      <circle cx="270" cy="150" r="5.5" fill="url(#headlamp)" />
      <path d="M270 168 L296 172 L296 178 L270 176 Z" fill="#1a1a1a" opacity="0.55" />
      <rect x="222" y="66" width="7" height="46" rx="2" fill="var(--text-muted)" />
      <ellipse cx="225.5" cy="66" rx="4.5" ry="2.2" fill="var(--border)" />

      <rect x="56" y="182" width="244" height="9" fill="#000" opacity="0.38" />
      <rect x="94" y="190" width="14" height="16" rx="1.5" fill="#1a1a1a" opacity="0.6" />
      <rect x="264" y="190" width="14" height="16" rx="1.5" fill="#1a1a1a" opacity="0.6" />

      {[102, 204, 276].map((cx) => (
        <g key={cx}>
          <circle cx={cx} cy="200" r="19.5" fill="#141414" />
          <circle cx={cx} cy="200" r="19.5" fill="none" stroke="#000" strokeOpacity="0.4" strokeWidth="2" />
          <path d={`M${cx - 13} 190 A 19.5 19.5 0 0 1 ${cx + 4} 182`} fill="none" stroke="#3a3a3a" strokeOpacity="0.6" strokeWidth="2.5" strokeLinecap="round" />
          <circle cx={cx} cy="200" r="10" fill="var(--text-muted)" />
          <circle cx={cx} cy="200" r="10" fill="none" stroke="#000" strokeOpacity="0.25" strokeWidth="1" />
          {[0, 72, 144, 216, 288].map((deg) => {
            const r1 = 2.2, r2 = 8.6;
            const rad = (deg * Math.PI) / 180;
            return (
              <line key={deg} x1={cx + r1 * Math.cos(rad)} y1={200 + r1 * Math.sin(rad)} x2={cx + r2 * Math.cos(rad)} y2={200 + r2 * Math.sin(rad)} stroke="#141414" strokeWidth="2" />
            );
          })}
        </g>
      ))}
    </svg>
  );
}

// A standalone wheelie-bin illustration — user-requested, a second waste
// motif alongside IsoTruck for wherever the hero panel needs a smaller
// accent graphic. Same isometric/gradient treatment (brand/accent tokens,
// per-facet shading) so it reads as part of the same illustration family,
// not a mismatched stock icon. A tilted, slightly-open lid + a couple of
// loose scraps at the rim mirror the truck's own "overflowing" cue.
export function DustbinIcon({ style }) {
  return (
    <svg viewBox="0 0 140 160" width="100%" height="100%" style={style} aria-hidden="true">
      <defs>
        <linearGradient id="binFront" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="var(--accent)" />
          <stop offset="1" stopColor="var(--accent-dark)" />
        </linearGradient>
        <linearGradient id="binSide" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="var(--accent-dark)" />
          <stop offset="1" stopColor="#000" stopOpacity="0.3" />
        </linearGradient>
      </defs>

      <ellipse cx="70" cy="148" rx="46" ry="8" fill="#000" opacity="0.28" />

      {/* Body — tapered wheelie-bin silhouette (narrower base than rim). */}
      <path d="M34 66 L94 66 L88 138 L40 138 Z" fill="url(#binFront)" />
      <path d="M94 66 L112 74 L104 142 L88 138 Z" fill="url(#binSide)" />
      <path d="M34 66 L94 66 L112 74 L52 74 Z" fill="var(--accent)" />

      {/* Rim ribs. */}
      {[0, 1, 2].map((i) => (
        <line key={i} x1={40 + i * 16} y1="80" x2={38 + i * 15} y2="132" stroke="#000" strokeOpacity="0.14" strokeWidth="2" />
      ))}

      {/* Recycling arrows plate. */}
      <rect x="50" y="96" width="30" height="22" rx="2" fill="var(--bg)" opacity="0.85" />
      <path d="M65 100 l6 5 -3 1 1 4 -8 -2 1 -4 -3 1 Z" fill="var(--accent-dark)" transform="rotate(120 65 107)" />
      <path d="M65 100 l6 5 -3 1 1 4 -8 -2 1 -4 -3 1 Z" fill="var(--accent-dark)" />
      <path d="M65 100 l6 5 -3 1 1 4 -8 -2 1 -4 -3 1 Z" fill="var(--accent-dark)" transform="rotate(240 65 107)" />

      {/* Ajar lid + a couple of loose scraps, echoing IsoTruck's own
          overflowing-hopper detail. */}
      <path d="M28 58 L100 58 L112 66 L40 66 Z" fill="var(--brand)" />
      <path d="M28 58 L100 58 L100 50 L28 50 Z" fill="var(--brand-dark)" transform="translate(0 -4) skewX(-6)" />
      <path d="M46 44 L56 40 L58 47 L48 50 Z" fill="var(--text-muted)" opacity="0.85" />
      <circle cx="70" cy="42" r="4" fill="var(--bg)" opacity="0.8" />

      {/* Wheels. */}
      <circle cx="50" cy="146" r="8" fill="#141414" />
      <circle cx="86" cy="146" r="8" fill="#141414" />
    </svg>
  );
}

// A stop-and-go collection route: a dashed line threading between a few
// waypoint dots, ending at a filled pin.
export function RouteMotif({ style }) {
  return (
    <svg viewBox="0 0 260 200" width="260" height="200" style={style} aria-hidden="true">
      <path d="M8 170 C 60 170, 60 110, 110 110 S 160 40, 210 40" fill="none" stroke="var(--brand)" strokeWidth="2.5" strokeDasharray="1 9" strokeLinecap="round" opacity="0.55" />
      <circle cx="8" cy="170" r="4" fill="var(--brand)" opacity="0.6" />
      <circle cx="110" cy="110" r="4" fill="var(--accent)" opacity="0.6" />
      <circle cx="210" cy="40" r="5.5" fill="var(--accent)" opacity="0.75" />
    </svg>
  );
}

export function DispatchStatChip({ label, value }) {
  return (
    <div style={{ padding: '12px 16px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '14px', minWidth: '96px', boxShadow: 'var(--shadow-sm)' }}>
      <div style={{ fontFamily: DISPLAY_FONT, fontSize: '20px', fontWeight: 600, color: 'var(--brand-ink)', lineHeight: 1 }}>{value}</div>
      <div style={{ fontFamily: MONO_FONT, fontSize: '11px', fontWeight: 600, color: 'var(--text-muted)', marginTop: '6px' }}>{label}</div>
    </div>
  );
}

// The logo badge — the official logo, unmodified, on a white disc inside a
// thin brand-gradient ring (white in both themes so the logo's own colours
// and proportions always show exactly as supplied).
export function DispatchMedallion({ size = 62, logoHeight = 32, fallback }) {
  return (
    <div
      style={{
        width: `${size}px`, height: `${size}px`, flexShrink: 0, borderRadius: '50%', padding: '3px',
        background: 'linear-gradient(140deg, var(--brand), var(--accent))',
        boxShadow: '0 6px 16px -6px color-mix(in srgb, var(--brand) 60%, transparent)',
      }}
    >
      <div
        style={{
          width: '100%', height: '100%', borderRadius: '50%', background: '#ffffff',
          display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
        }}
      >
        <CompanyLogoSlot height={logoHeight} fallback={fallback} size={size} />
      </div>
    </div>
  );
}

// Deferred import to avoid a circular concern — CompanyLogo itself has no
// dependency on this file, this is just kept local to the medallion.
import CompanyLogo from './CompanyLogo.jsx';
// The trimmed company logo is a wide wordmark: bound its width to the circle's inner area (height follows the aspect ratio).
function CompanyLogoSlot({ height, fallback, size = 62 }) {
  // The medallion shows the original (square-canvas) logo filling the circle, as before.
  const d = size - 6;
  return <CompanyLogo full height={d} fallback={fallback} style={{ width: `${d}px`, height: `${d}px`, maxWidth: 'none', borderRadius: '50%', objectFit: 'cover' }} />;
}
