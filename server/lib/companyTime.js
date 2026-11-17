// Company-timezone calendar helpers (risk fix 9). Pure — no DB access, no
// dependence on the Node process timezone.
//
// zonedMidnight('2026-11-14', 'Africa/Mogadishu') is the absolute instant
// (a JS Date) of local midnight that day in that timezone. With every DB
// session in UTC and Date parameters serialized as UTC (db.js), such a Date
// compares correctly against naive UTC TIMESTAMP columns.

function partsOf(instant, tz) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const g = (t) => Number(p.find((x) => x.type === t).value);
  return { year: g('year'), month: g('month'), day: g('day'), hour: g('hour'), minute: g('minute'), second: g('second') };
}

// Offset (ms) of tz at an instant: local wall time - UTC.
function offsetMs(instant, tz) {
  const q = partsOf(instant, tz);
  return Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute, q.second) - Math.floor(instant.getTime() / 1000) * 1000;
}

function zonedMidnight(dateStr, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(new Date(guess), tz);
  // Re-check once (an offset change between the guess and the answer, DST).
  t = guess - offsetMs(new Date(t), tz);
  return new Date(t);
}

const pad = (n) => String(n).padStart(2, '0');
function localDate(instant, tz) {
  const q = partsOf(instant, tz);
  return `${q.year}-${pad(q.month)}-${pad(q.day)}`;
}
function addDays(dateStr, n) {
  const x = new Date(dateStr + 'T00:00:00Z');
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
const weekday = (dateStr) => new Date(dateStr + 'T00:00:00Z').getUTCDay(); // 0 = Sunday

module.exports = { zonedMidnight, localDate, addDays, weekday };
