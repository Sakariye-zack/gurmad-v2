import React, { useState } from 'react';
import { Table2, BarChart3 } from 'lucide-react';
import './charts.css';

// A chart card: title + subtitle, optional controls, and a per-chart
// "Table" toggle that swaps the plot for the same numbers as a table (the
// accessible, hover-free way to read every value). `empty` replaces the
// plot with a friendly message; the table stays reachable.
export default function ChartCard({ title, subtitle, actions, legend, empty, emptyText, table, tableLabel = 'Table', chartLabel = 'Chart', foot, children }) {
  const [asTable, setAsTable] = useState(false);
  const showTable = asTable && table;
  return (
    <section className="ch-card" aria-label={title}>
      <div className="ch-card-head">
        <div style={{ minWidth: 0 }}>
          <h3 className="ch-card-title">{title}</h3>
          {subtitle && <div className="ch-card-sub">{subtitle}</div>}
        </div>
        <div className="ch-card-actions">
          {actions}
          {table && (
            <button type="button" className="ch-tablebtn" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
              {asTable ? <BarChart3 size={13} aria-hidden="true" /> : <Table2 size={13} aria-hidden="true" />}
              {asTable ? chartLabel : tableLabel}
            </button>
          )}
        </div>
      </div>
      {showTable ? <ChartTable {...table} /> : empty ? <ChartEmpty text={emptyText} /> : (
        <>
          {legend}
          {children}
        </>
      )}
      {foot && <div className="ch-card-foot">{foot}</div>}
    </section>
  );
}

// columns: [{ key, label, num? }], rows: [{ key, cells: { [colKey]: text } }]
export function ChartTable({ columns, rows, caption }) {
  return (
    <div className="ch-table-wrap">
      <table className="ch-table">
        {caption && <caption className="ch-sr">{caption}</caption>}
        <thead>
          <tr>{columns.map((c) => <th key={c.key} scope="col" className={c.num ? 'num' : undefined}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>{columns.map((c) => <td key={c.key} className={c.num ? 'num' : undefined}>{r.cells[c.key]}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ChartEmpty({ text }) {
  return (
    <div className="ch-empty">
      <BarChart3 size={22} color="var(--border)" aria-hidden="true" />
      <strong>{text}</strong>
    </div>
  );
}

export function ChartSkeleton({ height = 200 }) {
  return (
    <div className="ch-card" aria-hidden="true">
      <div className="ch-skel" style={{ height: 14, width: '45%' }} />
      <div className="ch-skel" style={{ height: 10, width: '30%' }} />
      <div className="ch-skel" style={{ height }} />
    </div>
  );
}

// Segmented toggle (period, currency): one row of aria-pressed buttons.
export function Segmented({ options, value, onChange, label }) {
  return (
    <div className="ch-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button type="button" key={o.value} aria-pressed={value === o.value} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}
