import React, { useState } from 'react';

// Part-to-whole ring for a handful of parts (payment methods: three). The
// legend beside it carries every name, amount and share, so nothing is
// colour-only or hover-only; hovering / focusing a legend row or a segment
// highlights it and shows its figure in the centre. 2px surface gap
// between segments (angular padding), never a stroke.
//
// parts: [{ key, label, color, value, valueText, sub }]
export default function DonutChart({ parts, total, totalText, caption, ariaLabel, size = 148, thickness = 20 }) {
  const [active, setActive] = useState(null);
  const r = size / 2;
  const r0 = r - thickness;
  const nonZero = parts.filter((p) => p.value > 0);
  const pad = nonZero.length > 1 ? 2 / r : 0; // ~2px gap at the outer edge
  const arcs = [];
  for (let i = 0, a = -Math.PI / 2; i < nonZero.length; i++) {
    const p = nonZero[i];
    const sweep = (p.value / total) * Math.PI * 2;
    const start = a + pad / 2;
    const end = a + sweep - pad / 2;
    a += sweep;
    arcs.push({ ...p, start, end: Math.max(start + 0.001, end) });
  }
  const pt = (rad, ang) => [r + rad * Math.cos(ang), r + rad * Math.sin(ang)];
  const arcPath = (s, e) => {
    if (e - s >= Math.PI * 2 - 0.002) {
      // a single part: full ring as two half arcs
      return `M${r},0A${r},${r} 0 1 1 ${r - 0.01},0Z M${r},${thickness}A${r0},${r0} 0 1 0 ${r - 0.01},${thickness}Z`;
    }
    const large = e - s > Math.PI ? 1 : 0;
    const [x1, y1] = pt(r, s); const [x2, y2] = pt(r, e);
    const [x3, y3] = pt(r0, e); const [x4, y4] = pt(r0, s);
    return `M${x1},${y1}A${r},${r} 0 ${large} 1 ${x2},${y2}L${x3},${y3}A${r0},${r0} 0 ${large} 0 ${x4},${y4}Z`;
  };
  const act = parts.find((p) => p.key === active);
  return (
    <div className="ch-donut">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={ariaLabel}>
        <circle cx={r} cy={r} r={r - thickness / 2} fill="none" stroke="var(--chart-grid)" strokeWidth={thickness} />
        {arcs.map((p) => (
          <path
            key={p.key} d={arcPath(p.start, p.end)} fill={p.color} fillRule="evenodd"
            opacity={active && active !== p.key ? 0.4 : 1}
            onPointerEnter={() => setActive(p.key)} onPointerLeave={() => setActive(null)} onPointerDown={() => setActive(p.key)}
          />
        ))}
        <text className="ch-donut-total" x={r} y={r - 2} textAnchor="middle">{act ? act.valueText : totalText}</text>
        <text className="ch-donut-cap" x={r} y={r + 14} textAnchor="middle">{act ? act.label : caption}</text>
      </svg>
      <div className="ch-donut-legend">
        {parts.map((p) => (
          <button
            type="button" key={p.key} className={`ch-donut-item${active === p.key ? ' is-active' : ''}`}
            onPointerEnter={() => setActive(p.key)} onPointerLeave={() => setActive(null)}
            onFocus={() => setActive(p.key)} onBlur={() => setActive(null)}
            aria-label={`${p.label}: ${p.valueText}${p.sub ? `, ${p.sub}` : ''}`}
          >
            <i style={{ background: p.color }} />
            <span className="n">{p.label}</span>
            <span className="v">{p.valueText}</span>
            {p.sub && <span className="s">{p.sub}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
