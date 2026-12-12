// Collector money (phase 1) — pure client helpers: formatting, client-side
// pre-validation (the server re-validates everything; this only gives the
// collector an immediate answer), error-code -> message-key mapping and the
// shareable receipt text. No server error text is ever rendered raw.

export const CURRENCIES = ['USD', 'SLSH'];
const EPS = 0.005;

export function fmtAmount(n, cur) {
  const v = Number(n) || 0;
  if (cur === 'SLSH') return `${Math.round(v).toLocaleString('en-US')} SLSH`;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// "USD 12.00 + 50,000 SLSH" — only the currencies that are non-zero.
export function fmtPair(pair, zeroText) {
  const parts = CURRENCIES.filter((c) => Math.abs(Number(pair?.[c] || 0)) > EPS).map((c) => fmtAmount(pair[c], c));
  return parts.length ? parts.join(' + ') : zeroText;
}

export const METHOD_KEYS = {
  cash: 'cm.method.cash',
  edahab: 'cm.method.edahab',
  zaad: 'cm.method.zaadManual',
  zaad_push: 'cm.method.zaadPush',
};

// Recorded payments (receipts, lists): a ZAAD payment is just "ZAAD",
// whether pushed through the API or recorded with its transaction code.
export const DISPLAY_METHOD_KEYS = { ...METHOD_KEYS, zaad: 'cm.method.zaadAll' };

// The largest amount that closes the target in its own currency: SLSH is
// whole shillings, USD whole cents (never above what is owed).
export function fullAmount(outstanding, cur) {
  const v = Number(outstanding) || 0;
  if (cur === 'SLSH') return Math.floor(v + EPS);
  return Math.floor((v + EPS) * 100) / 100;
}

const REF_RE = /^[A-Za-z0-9._\-/#: ]{1,50}$/;

// Returns a message key or null. `target` = { currency, outstanding }.
export function validateAmount(raw, cur, target) {
  const s = String(raw ?? '').trim();
  if (!s) return 'cm.v.amountRequired';
  if (!/^\d+(\.\d+)?$/.test(s)) return 'cm.v.amountNumber';
  const n = Number(s);
  if (!(n > 0)) return 'cm.v.amountNumber';
  if (cur === 'SLSH' && !Number.isInteger(n)) return 'cm.v.slshWhole';
  if (cur === 'USD' && Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return 'cm.v.usdCents';
  if (target && cur === target.currency && n > Number(target.outstanding) + EPS) return 'cm.v.overOwed';
  return null;
}

export function validateReference(raw, method) {
  const s = String(raw ?? '').trim();
  if (method !== 'edahab' && method !== 'zaad') return null;
  if (!s) return method === 'edahab' ? 'cm.v.refEdahab' : 'cm.v.refZaad';
  if (!REF_RE.test(s)) return 'cm.v.refFormat';
  return null;
}

// Error / rejection code from the server -> message key (never raw text).
const CODE_KEYS = {
  NOT_YOUR_CUSTOMER: 'cm.err.notYours',
  OVERPAYMENT: 'cm.err.overpayment',
  ALREADY_PAID: 'cm.err.alreadyPaid',
  VALIDATION: 'cm.err.validation',
  NO_EXCHANGE_RATE: 'cm.err.noRate',
  DUPLICATE_REFERENCE: 'cm.err.duplicateRef',
  INVOICE_VOIDED: 'cm.err.voided',
  WRITTEN_OFF: 'cm.err.writtenOff',
  MANUAL_INVOICE_DEBT: 'cm.err.manualDebt',
  NOT_FOUND: 'cm.err.notFound',
  RATE_LIMITED: 'cm.err.rateLimited',
  IDEMPOTENCY_MISMATCH: 'cm.err.validation',
  CONFLICT: 'cm.err.conflict',
  ZAAD_IN_PROGRESS: 'cm.zaad.inProgress',
  PAYMENT_UNCONFIRMED: 'cm.zaad.unconfirmed',
  ZAAD_UNKNOWN: 'cm.zaad.unknown',
  GATEWAY_ERROR: 'cm.zaad.unknown',
  RECONCILIATION_REQUIRED: 'cm.zaad.reconciliation',
  ZAAD_DECLINED: 'cm.zaad.declined',
  NOT_CONFIGURED: 'cm.zaad.notConfigured',
  ZAAD_NOT_AVAILABLE: 'cm.zaad.notAvailable',
  PHONE_NOT_REGISTERED: 'cm.zaad.phoneNotRegistered',
};
export function errorKey(code) {
  return CODE_KEYS[code] || 'cm.err.generic';
}

// After any of these a ZAAD push must NEVER be offered again for that
// target in this session: the money may already have moved.
export const ZAAD_NO_RESEND = new Set(['ZAAD_UNKNOWN', 'GATEWAY_ERROR', 'PAYMENT_UNCONFIRMED', 'RECONCILIATION_REQUIRED', 'NETWORK_UNKNOWN']);

export function targetLabel(target, t) {
  if (!target) return '';
  if (target.invoice_number) return target.type === 'debt' ? t('cm.debtOnInvoice', undefined, { n: target.invoice_number }) : t('cm.invoiceN', undefined, { n: target.invoice_number });
  if (target.debt_id) return t('cm.debtN', undefined, { n: target.debt_id });
  return '';
}

// Plain-text receipt for Web Share / WhatsApp / copy.
// Only for a server receipt (R-number present) — returns '' otherwise.
export function receiptText(r, t) {
  if (!r || !r.receipt_number) return '';
  const lines = [];
  if (r.company_name) lines.push(r.company_name);
  lines.push(`${t('cm.receipt.title')}: ${r.receipt_number}`);
  lines.push(`${t('cm.receipt.customer')}: ${r.customer?.name || ''}${r.customer?.customer_number ? ` (${r.customer.customer_number})` : ''}`);
  const tl = targetLabel(r.target, t);
  if (tl) lines.push(`${t('cm.receipt.for')}: ${tl}`);
  lines.push(`${t('cm.receipt.amount')}: ${fmtAmount(r.amount, r.currency)} — ${t(DISPLAY_METHOD_KEYS[r.method] || 'cm.method.cash')}`);
  if (r.reference_code) lines.push(`${t('cm.receipt.reference')}: ${r.reference_code}`);
  if (r.local_time) lines.push(`${t('cm.receipt.date')}: ${r.local_time}`);
  if (r.collector_name) lines.push(`${t('cm.receipt.collector')}: ${r.collector_name}`);
  if (r.remaining) lines.push(`${t('cm.receipt.remaining')}: ${fmtAmount(r.remaining.amount, r.remaining.currency)}`);
  if (r.status === 'reversed') lines.push(t('cm.receipt.reversed'));
  return lines.join('\n');
}

export function localDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
