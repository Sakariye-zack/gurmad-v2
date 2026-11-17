import React, { useRef, useState } from 'react';
import { niceTicks, useElementWidth, columnPath } from './chartUtils.js';
import { ChartTooltip } from './ChartTooltip.jsx';

// Vertical columns, optionally stacked (one segment per series). One plot
// axis only. Each column's whole band is its hit target (hover / tap);
// the plot is focusable and Left/Right/Home/End step through columns with
// the same tooltip, mirrored to a polite live region for screen readers.
//
// rows:   [{ key, label, title, values: { [seriesKey]: number }, extra?: [{ label, value }] }]
// series: [{ key, label, color }]
export default function ColumnChart({ rows, series, fmt, fmtAxis, height = 200, ariaLabel, showTotal = true, totalLabel = 'Total' }) {
  const wrap = useRef(null);
  const width = useElementWidth(wrap);
  const [active, setActive] = useState(null);

  const totals = rows.map((r) => series.reduce((s, x) => s + Math.max(0, Number(r.values[x.key] || 0)), 0));
  const ticks = niceTicks(Math.max(0, ...totals));
  const top = ticks[ticks.length - 1];
  const tickText = ticks.map((t) => fmtAxis(t));
  const left = Math.min(72, 10 + Math.max(...tickText.map((s) => s.length)) * 6.4);
  const m = { top: 8, right: 4, bottom: 22, left };
  const iw = Math.max(10, width - m.left - m.right);
  const ih = height - m.top - m.bottom;
  const n = rows.length || 1;
  const band = iw / n;
  const barW = Math.max(1, Math.min(24, band * 0.72, band - 2));
  const y = (v) => m.top + ih - (v / top) * ih;
  // x labels: as many as fit (~46px each), always including the last.
  const every = Math.max(1, Math.ceil(46 / band));

  const clamp = (i) => Math.max(0, Math.min(rows.length - 1, i));
  const onKey = (e) => {
    const map = { ArrowRight: 1, ArrowLeft: -1 };
    if (map[e.key] !== undefined) { e.preventDefault(); setActive((a) => clamp((a ?? (map[e.key] > 0 ? -1 : rows.length)) + map[e.key])); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(rows.length - 1); }
    else if (e.key === 'Escape') setActive(null);
  };

  const tipRow = active !== null ? rows[active] : null;
  const tipLines = tipRow ? [
    ...series.map((s) => ({ key: s.key, color: s.color, label: s.label, value: fmt(tipRow.values[s.key] || 0) })),
    ...(showTotal && series.length > 1 ? [{ key: '_t', label: totalLabel, value: fmt(totals[active]) }] : []),
    ...(tipRow.extra || []).map((x, i) => ({ key: `_x${i}`, label: x.label, value: x.value })),
  ] : [];

  return (
    <div
      ref={wrap}
      className="ch-plot"
      tabIndex={0}
      role="group"
      aria-label={ariaLabel}
      aria-roledescription="chart"
      onKeyDown={onKey}
      onBlur={() => setActive(null)}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') setActive(null); }}
    >
      <svg width={width} height={height} aria-hidden="true">
        {ticks.map((t, i) => (
          <g key={t}>
            <line className={i === 0 ? 'ch-base-line' : 'ch-grid-line'} x1={m.left} x2={width - m.right} y1={Math.round(y(t)) + 0.5} y2={Math.round(y(t)) + 0.5} />
            <text className="ch-axis-text" x={m.left - 6} y={y(t)} dy="0.32em" textAnchor="end">{tickText[i]}</text>
          </g>
        ))}
        {rows.map((r, i) => {
          const cx = m.left + band * i + band / 2;
          const x0 = cx - barW / 2;
          let acc = 0;
          const segs = [];
          const visible = series.filter((s) => Number(r.values[s.key] || 0) > 0);
          visible.forEach((s, si) => {
            const v = Number(r.values[s.key] || 0);
            const yTop = y(acc + v);
            const yBot = y(acc);
            acc += v;
            const gap = si > 0 && yBot - yTop > 3 ? 2 : 0; // 2px surface gap between stacked segments
            const h = yBot - yTop - gap;
            const isTop = si === visible.length - 1;
            segs.push(isTop
              ? <path key={s.key} d={columnPath(x0, yTop, barW, h, barW >= 6 ? 4 : 1)} fill={s.color} />
              : <rect key={s.key} x={x0} y={yTop} width={barW} height={Math.max(0, h)} fill={s.color} />);
          });
          return (
            <g key={r.key} className={`ch-col${active !== null && active !== i ? ' is-dim' : ''}`}>
              {active === i && <rect className="ch-cursor" x={m.left + band * i} y={m.top} width={band} height={ih} />}
              {segs}
              {(i % every === 0 || i === rows.length - 1) && (rows.length - 1 - i >= every || i === rows.length - 1) && (
                <text className="ch-axis-text" x={cx} y={height - 6} textAnchor="middle">{r.label}</text>
              )}
              <rect
                x={m.left + band * i} y={m.top} width={band} height={ih + m.bottom} fill="transparent"
                onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)} onPointerMove={() => setActive(i)}
              />
            </g>
          );
        })}
      </svg>
      {tipRow && (
        <ChartTooltip
          x={m.left + band * active + band / 2} width={width}
          title={tipRow.title || tipRow.label} lines={tipLines}
        />
      )}
      <div className="ch-sr" aria-live="polite">
        {tipRow ? `${tipRow.title || tipRow.label}: ${tipLines.map((l) => `${l.label} ${l.value}`).join(', ')}` : ''}
      </div>
    </div>
  );
}
