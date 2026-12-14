// Currency-aware money formatting. SLSH: no decimals ("30,000 SLSH"); USD: "$12.00".
export function fmtMoney(n, cur) {
  const v = Number(n || 0);
  if (cur === 'SLSH') return `${Math.round(v).toLocaleString('en-US')} SLSH`;
  const abs = Math.abs(v).toFixed(2);
  // Sign before the symbol ("-$30.00"), never "$-30.00"; no sign on a value that rounds to zero.
  return v < 0 && Number(abs) !== 0 ? `-$${abs}` : `$${abs}`;
}

// Short form for chart axes and bar-end labels: "$1.2K", "$950", "30K SLSH".
// Tooltips and tables keep the full fmtMoney figure.
export function fmtMoneyCompact(n, cur) {
  const v = Number(n || 0);
  const a = Math.abs(v);
  const short = a >= 1e9 ? `${trim(v / 1e9)}B` : a >= 1e6 ? `${trim(v / 1e6)}M` : a >= 1e4 || (a >= 1e3 && cur !== 'SLSH')
    ? `${trim(v / 1e3)}K` : (cur === 'SLSH' ? Math.round(v).toLocaleString('en-US') : trim(v));
  return cur === 'SLSH' ? `${short} SLSH` : `$${short}`;
}
function trim(x) {
  const r = Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
  return String(r);
}

// {USD: x, SLSH: y} -> "$12.00 + 30,000 SLSH" (only non-zero parts; "$0.00" when none).
export function fmtByCurrency(by) {
  const parts = [];
  if (Number(by?.USD) > 0.004) parts.push(fmtMoney(by.USD, 'USD'));
  if (Number(by?.SLSH) > 0.4) parts.push(fmtMoney(by.SLSH, 'SLSH'));
  return parts.length ? parts.join(' + ') : '$0.00';
}
