import React from 'react';

// One tooltip, every series: values lead (strong), names follow, each row
// keyed by a short stroke of the series colour. Placed beside the active
// mark, flipping to the left in the right half of the plot. Text only
// (React escapes it), never innerHTML.
export function ChartTooltip({ x, width, title, lines, top = 0 }) {
  const style = x > width / 2 ? { right: Math.max(0, width - x + 10), top } : { left: Math.max(0, x + 10), top };
  return (
    <div className="ch-tip" style={style} role="presentation">
      {title && <div className="ch-tip-title">{title}</div>}
      {lines.map((l) => (
        <div className="ch-tip-row" key={l.key}>
          <span className="ch-tip-key">{l.color ? <i style={{ background: l.color }} /> : <i style={{ background: 'transparent' }} />}{l.label}</span>
          <span className="ch-tip-val">{l.value}</span>
        </div>
      ))}
    </div>
  );
}

export function Legend({ series }) {
  return (
    <div className="ch-legend">
      {series.map((s) => (
        <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>
      ))}
    </div>
  );
}
