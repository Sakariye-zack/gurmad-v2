import React, { useState } from 'react';
import { ChartTooltip } from './ChartTooltip.jsx';

// Ranked horizontal bars (HTML/CSS — wraps and truncates cleanly at phone
// width). Single series, one colour; the value is printed at the bar tip,
// details in a hover / focus tooltip. Every row is keyboard focusable.
//
// rows: [{ key, label, sublabel?, value, valueText, note?, tip?: [{ label, value }] }]
export default function HBarChart({ rows, color = 'var(--chart-1)', ariaLabel, max }) {
  const [active, setActive] = useState(null);
  const top = max ?? Math.max(0, ...rows.map((r) => Number(r.value) || 0));
  return (
    <div className="ch-hbars" role="list" aria-label={ariaLabel}>
      {rows.map((r) => {
        const w = top > 0 ? Math.max(0, (Number(r.value) || 0) / top) : 0;
        const tip = r.tip || [];
        return (
          <div
            key={r.key}
            role="listitem"
            className="ch-hbar"
            tabIndex={0}
            aria-label={[r.label, r.sublabel, r.valueText, r.note, ...tip.map((x) => `${x.label} ${x.value}`)].filter(Boolean).join(', ')}
            onPointerEnter={() => setActive(r.key)}
            onPointerLeave={() => setActive(null)}
            onFocus={() => setActive(r.key)}
            onBlur={() => setActive(null)}
          >
            <div className="ch-hbar-label" title={r.sublabel ? `${r.label} — ${r.sublabel}` : r.label}>
              {r.label}
              {r.sublabel && <small>{r.sublabel}</small>}
            </div>
            <div className="ch-hbar-track">
              {/* the bar takes at most ~70% of the track so the tip label always fits beside it */}
              <div className="ch-hbar-fill" style={{ width: `${(w * 70).toFixed(2)}%`, background: color, opacity: w > 0 ? 1 : 0 }} />
              <span className="ch-hbar-val">{r.valueText}{r.note && <small>{r.note}</small>}</span>
            </div>
            {active === r.key && tip.length > 0 && (
              <ChartTooltip x={0} width={2} top="100%" title={r.label} lines={tip.map((x, i) => ({ key: String(i), label: x.label, value: x.value }))} />
            )}
          </div>
        );
      })}
    </div>
  );
}
