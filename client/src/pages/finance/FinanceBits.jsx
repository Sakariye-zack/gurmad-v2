import React, { useMemo } from 'react';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';

export const STATUS_TONE = { recorded: 'success', pending_second: 'warning', confirmed: 'success', voided: 'info' };

export function StatusChip({ status }) {
  const { t } = useI18n();
  return <span className={`co-chip ${STATUS_TONE[status] || 'info'}`}>{t(`fin3.status.${status}`, status)}</span>;
}

// Signed money: ledger amounts are negative for money going out.
export function Signed({ value, currency }) {
  const v = Number(value || 0);
  const cls = v < 0 ? 'f3-sign-neg' : v > 0 ? 'f3-sign-pos' : '';
  const text = fmtMoney(Math.abs(v), currency);
  return <span className={`co-money ${cls}`}>{v < 0 ? '−' : v > 0 ? '+' : ''}{text}</span>;
}

export const todayIso = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
export const firstOfMonthIso = (offset = 0) => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const x = new Date(d.getFullYear(), d.getMonth() + offset, 1);
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-01`;
};
export const lastOfMonthIso = (offset = 0) => {
  const d = new Date();
  const x = new Date(d.getFullYear(), d.getMonth() + offset + 1, 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
};

export function fmtDay(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
export function fmtStamp(v) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  // dd/mm/yyyy hh:mm, the same day order as fmtDay (toLocaleString followed the browser locale: 12/14/2026 next to 14/12/2026).
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function Skeleton({ h = 16, w = '100%', style }) {
  return <div className="f3-skel" aria-hidden="true" style={{ height: h, width: w, ...style }} />;
}

// Hand-written SVG balance line (no chart library). points: [{label, value}].
export function Sparkline({ points, label, accent }) {
  const geo = useMemo(() => {
    const vals = points.map((p) => p.value);
    if (vals.length < 2) return null;
    const min = Math.min(0, ...vals); const max = Math.max(0, ...vals);
    const span = max - min || 1;
    const W = 300; const H = 64; const pad = 4;
    const x = (i) => pad + (i * (W - pad * 2)) / (vals.length - 1);
    const y = (v) => H - pad - ((v - min) / span) * (H - pad * 2);
    const line = vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    return { line, area: `${line} L${x(vals.length - 1).toFixed(1)},${H} L${x(0).toFixed(1)},${H} Z`, zeroY: y(0), lastX: x(vals.length - 1), lastY: y(vals[vals.length - 1]), W, H };
  }, [points]);
  if (!geo) return null;
  return (
    <svg className="f3-spark" viewBox={`0 0 ${geo.W} ${geo.H}`} preserveAspectRatio="none" role="img" aria-label={label} style={accent ? { '--accent-c': accent } : undefined}>
      <line className="zero" x1="0" x2={geo.W} y1={geo.zeroY} y2={geo.zeroY} />
      <path className="area" d={geo.area} />
      <path className="line" d={geo.line} vectorEffect="non-scaling-stroke" />
      <circle className="dot" cx={geo.lastX} cy={geo.lastY} r="3" />
    </svg>
  );
}

export function timelineLabel(t, action) {
  return t(`fin3.tl.${action}`, action.replace(/^finance\./, '').replace(/_/g, ' '));
}

export const ACCEPT = '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png';
export const MAX_BYTES = 10 * 1024 * 1024;
export function receiptProblem(file, t) {
  if (!file) return t('fin3.form.receiptRequired');
  if (file.size > MAX_BYTES) return t('fin3.form.receiptBig');
  if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.type)) return t('fin3.form.receiptType');
  return null;
}
