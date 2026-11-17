// User-requested ('mida kale iigu soo dar systemka meeshii aan
// colorska ka badalayey ee mode ka' — add a way to switch color/mode):
// tokens.css defines the light brand palette on :root and an explicit
// dark override via [data-theme='dark']. This is the one place that
// reads/writes the attribute.
const KEY = 'gurmad_v2_theme'; // 'light' | 'dark' | absent (= brand default)

// GURMAD WASTE brand (2026-11): the brand is a light palette, so a visitor
// with no saved choice gets the light theme regardless of the OS setting.
// A saved 'dark' (or 'light') choice from the toggle still wins.
const DEFAULT_THEME = 'light';

export function getStoredTheme() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null; // private browsing / storage blocked — falls back to the default
  }
}

// Call once, as early as possible (before React mounts) — sets the
// attribute synchronously so there is no flash of the wrong theme on load.
export function applyStoredTheme() {
  const t = getStoredTheme();
  document.documentElement.setAttribute('data-theme', t === 'light' || t === 'dark' ? t : DEFAULT_THEME);
}

export function setTheme(theme) {
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    /* per-viewer convenience only — a failed write just means the
       choice won't survive a reload, not a broken toggle this session */
  }
  document.documentElement.setAttribute('data-theme', theme);
}

// What's actually showing right now — the explicit choice if one was
// made, otherwise the brand default (light).
export function getEffectiveTheme() {
  const stored = getStoredTheme();
  if (stored === 'light' || stored === 'dark') return stored;
  return DEFAULT_THEME;
}
