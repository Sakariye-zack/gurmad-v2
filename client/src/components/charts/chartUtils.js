import { useEffect, useState } from 'react';
import { appLocale } from '../../lib/dateLocale.js';

// Clean axis ticks from 0 to >= max: 0 / step / 2*step ... with step 1, 2,
// 2.5 or 5 x 10^n. Always at least [0, 1] so an all-zero chart still draws.
export function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) || 10 * pow;
  const ticks = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  if (ticks.length < 2) ticks.push(step);
  return ticks;
}

// Width of a container element, kept in sync with ResizeObserver, so SVG
// charts render at real pixels (text never scales with the viewport).
export function useElementWidth(ref, fallback = 320) {
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => setW(Math.max(160, Math.floor(el.getBoundingClientRect().width)));
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

// "2026-11-17" -> "17 Nov" (company calendar day; formatted as UTC so the
// viewer's own timezone never shifts it).
export function shortDate(day, opts = { day: 'numeric', month: 'short' }) {
  try {
    return new Intl.DateTimeFormat(appLocale(), { ...opts, timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
  } catch {
    return day;
  }
}
export function longDate(day) {
  return shortDate(day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}
// "2026-06" -> "Jun 2026"
export function monthLabel(ym) {
  return shortDate(`${ym}-01`, { month: 'short', year: 'numeric' });
}

export const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);

// Path for a column with a 4px rounded data end and a square baseline.
export function columnPath(x, y, w, h, r = 4) {
  if (h <= 0 || w <= 0) return '';
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}
