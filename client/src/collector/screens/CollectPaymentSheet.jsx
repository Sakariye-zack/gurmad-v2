import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, ChevronLeft, AlertTriangle, WifiOff, Smartphone } from 'lucide-react';
import { Button } from '../../components/ui/index.js';
import { apiClient } from '../../lib/apiClient.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useSyncQueueContext } from '../SyncQueueContext.jsx';
import { refreshAssignmentsCache } from '../hooks/useAssignments.js';
import {
  fmtAmount, fullAmount, validateAmount, validateReference, errorKey, ZAAD_NO_RESEND, METHOD_KEYS,
} from '../lib/money.js';
import '../collectorMoney.css';

const EPS = 0.005;
const BLOCK_KEY = 'gurmad.cm.zaadBlocked';

// Targets whose ZAAD push ended unknown / unconfirmed this session: never
// offered again (the server also blocks them for 15 minutes). Only ids are
// kept, in sessionStorage — no customer or money data.
function readBlocked() {
  try { return new Set(JSON.parse(sessionStorage.getItem(BLOCK_KEY) || '[]')); } catch { return new Set(); }
}
function addBlocked(key) {
  const s = readBlocked();
  s.add(key);
  try { sessionStorage.setItem(BLOCK_KEY, JSON.stringify([...s])); } catch { /* storage full/blocked: server-side block still applies */ }
}

function buildTargets(money, t) {
  const out = [];
  for (const inv of money?.invoices || []) {
    out.push({ key: `i:${inv.id}`, type: 'invoice', id: inv.id, currency: inv.currency, outstanding: Number(inv.outstanding), standalone: false,
      label: t('cm.invoiceN', undefined, { n: inv.invoice_number }) });
  }
  for (const d of money?.debts || []) {
    out.push({ key: `d:${d.id}`, type: 'debt', id: d.id, currency: d.currency, outstanding: Number(d.remaining), standalone: d.invoice_id === null,
      label: d.invoice_number ? t('cm.debtOnInvoice', undefined, { n: d.invoice_number }) : t('cm.debtN', undefined, { n: d.id }) });
  }
  return out;
}

// Amount needed in `cur` to close `target` (cross-currency at the current
// rate, the same direction rules as Billing's server-side sizing).
function fullIn(target, cur, rate) {
  if (!target) return null;
  if (cur === target.currency) return fullAmount(target.outstanding, cur);
  if (!rate) return null;
  if (cur === 'SLSH') return Math.round(target.outstanding * rate);
  return Math.round((target.outstanding / rate) * 100) / 100;
}
function exceedsOwed(n, cur, target, rate) {
  if (!target || !rate || cur === target.currency) return false;
  if (cur === 'SLSH') return n / rate > target.outstanding + EPS;
  return n * rate > target.outstanding + rate * EPS;
}

export default function CollectPaymentSheet({ open, onClose, customer, money, exchangeRate, onDone }) {
  const { t } = useI18n();
  const { queuePayment } = useSyncQueueContext();
  const targets = useMemo(() => buildTargets(money, t), [money, t]);
  const rate = exchangeRate?.rate ? Number(exchangeRate.rate) : null;

  const [targetKey, setTargetKey] = useState(targets[0]?.key || null);
  const target = targets.find((x) => x.key === targetKey) || null;
  const [currency, setCurrency] = useState(target?.currency || 'USD');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('cash');
  const [reference, setReference] = useState('');
  // P2-1: the push may only go to one of the customer's registered numbers.
  const zaadPhones = customer?.zaad_phones || [];
  const [phone, setPhone] = useState(zaadPhones[0] || '');
  const [step, setStep] = useState('form'); // form | confirm | zaad_wait
  const [submitting, setSubmitting] = useState(false);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState(null); // { key, code }
  const [online, setOnline] = useState(navigator.onLine);
  const [blocked, setBlocked] = useState(readBlocked);
  const uuidRef = useRef(null);
  const sheetRef = useRef(null);
  const inFlight = useRef(false);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  // Focus the sheet when it opens / changes step; Escape closes (not mid-submit).
  useEffect(() => {
    if (!open) return undefined;
    const el = sheetRef.current?.querySelector('[data-autofocus]') || sheetRef.current;
    el?.focus();
    const onKey = (e) => { if (e.key === 'Escape' && !inFlight.current) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, step, onClose]);

  if (!open) return null;

  const pushAllowed = online && target && !target.standalone && !blocked.has(target.key) && zaadPhones.length > 0;
  // ZAAD push chosen but no longer possible (went offline, target blocked):
  // never silently switch to another method — the collector re-picks.
  const effectiveMethod = method === 'zaad_push' && !pushAllowed ? null : method;
  const methodErrKey = effectiveMethod ? null : 'cm.v.pickMethod';
  const amountErrKey = (() => {
    const base = validateAmount(amount, currency, target);
    if (base) return base;
    if (exceedsOwed(Number(amount), currency, target, rate)) return 'cm.v.overOwed';
    return null;
  })();
  const refErrKey = !effectiveMethod || effectiveMethod === 'zaad_push' ? null : validateReference(reference, effectiveMethod);
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  const phoneErrKey = effectiveMethod === 'zaad_push' && (phoneDigits.length < 7 || phoneDigits.length > 15) ? 'cm.v.phone' : null;
  const formValid = target && !amountErrKey && !methodErrKey && !refErrKey && !phoneErrKey;
  const viewStep = step === 'confirm' && !formValid ? 'form' : step;

  const selectTarget = (key) => {
    const next = targets.find((x) => x.key === key);
    setTargetKey(key);
    setCurrency(next?.currency || 'USD');
    setAmount('');
    setServerError(null);
  };

  const toConfirm = () => {
    setTouched(true);
    if (!formValid) return;
    uuidRef.current = crypto.randomUUID();
    setServerError(null);
    setStep('confirm');
  };

  const payload = () => ({
    action_uuid: uuidRef.current,
    captured_at: new Date().toISOString(),
    invoice_id: target.type === 'invoice' ? target.id : null,
    debt_id: target.type === 'debt' ? target.id : null,
    amount: Number(amount),
    currency,
    method: effectiveMethod,
    reference_code: effectiveMethod === 'cash' ? null : reference.trim(),
  });

  const queueIt = async (p) => {
    await queuePayment({
      ...p,
      customer_id: customer.customer_id,
      customer_name: customer.business_name || customer.name,
      target_label: target.label,
    });
    onDone({ kind: 'queued', uuid: p.action_uuid });
  };

  const submitManual = async () => {
    if (inFlight.current || !formValid || effectiveMethod === 'zaad_push') return; // double-submit guard
    inFlight.current = true;
    setSubmitting(true);
    const p = payload();
    try {
      if (!navigator.onLine) { await queueIt(p); return; }
      try {
        const res = await apiClient.post('/v2/collection-sync/payments', p);
        refreshAssignmentsCache();
        onDone({ kind: 'server', receipt: res.data });
      } catch (err) {
        // No HTTP answer, a 5xx, a 401 (session) or the rate limit: nothing is
        // known to be recorded — queue the SAME action; its replay is
        // idempotent, so a request that did reach the server is never doubled.
        if (!err.status || err.status >= 500 || err.status === 401 || err.status === 429) {
          await queueIt(p);
          return;
        }
        // A business rejection: nothing recorded; show why, let the collector fix it.
        setServerError({ key: errorKey(err.code), code: err.code });
        setStep('form');
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const submitZaadPush = async () => {
    if (inFlight.current || !formValid || effectiveMethod !== 'zaad_push') return;
    inFlight.current = true;
    setSubmitting(true);
    setStep('zaad_wait');
    const p = payload();
    const body = { invoice_id: p.invoice_id, debt_id: p.debt_id, amount: p.amount, currency: p.currency, phone: phoneDigits };
    try {
      const res = await apiClient.post('/v2/collection-sync/payments/zaad-request', body);
      refreshAssignmentsCache();
      let receipt = null;
      try { receipt = (await apiClient.get(`/v2/collection-sync/payments/${res.data.id}/receipt`)).data; } catch { receipt = null; }
      onDone({ kind: 'server', receipt, paymentId: res.data.id });
    } catch (err) {
      const code = err.status ? err.code : 'NETWORK_UNKNOWN';
      if (ZAAD_NO_RESEND.has(code)) {
        addBlocked(target.key);
        setBlocked(readBlocked());
      }
      setServerError({ key: code === 'NETWORK_UNKNOWN' ? 'cm.zaad.networkUnknown' : errorKey(code), code });
      setStep(ZAAD_NO_RESEND.has(code) ? 'zaad_wait' : 'form');
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const close = () => { if (!inFlight.current) onClose(); };
  const noResend = serverError && ZAAD_NO_RESEND.has(serverError.code);

  return (
    <div className="cm-sheet-backdrop" onClick={close}>
      <div
        ref={sheetRef}
        className="cm-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cm-sheet-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cm-sheet-grip" aria-hidden="true" />
        <div className="cm-sheet-head">
          {viewStep === 'confirm' ? (
            <button type="button" className="cm-icon-btn" onClick={() => setStep('form')} disabled={submitting} aria-label={t('cm.back')}><ChevronLeft size={18} /></button>
          ) : <span style={{ width: 44 }} />}
          <h3 id="cm-sheet-title">{viewStep === 'confirm' ? t('cm.confirm.title') : viewStep === 'zaad_wait' ? t('cm.method.zaadPush') : t('cm.collect')}</h3>
          <button type="button" className="cm-icon-btn" onClick={close} disabled={submitting} aria-label={t('common.close')}><X size={18} /></button>
        </div>

        {viewStep === 'form' && (
          <>
            <div className="cm-sheet-body">
              {!online && (
                <div className="cm-banner cm-banner--info" role="status"><WifiOff size={16} aria-hidden="true" /> {t('cm.offlineQueued')}</div>
              )}
              {serverError && (
                <div className="cm-banner cm-banner--danger" role="alert"><AlertTriangle size={16} aria-hidden="true" /> {t(serverError.key)}</div>
              )}

              <div className="cm-field" role="radiogroup" aria-label={t('cm.pickTarget')}>
                <span className="cm-field-label">{t('cm.pickTarget')}</span>
                <div className="cm-options">
                  {targets.map((x, i) => (
                    <button
                      key={x.key}
                      type="button"
                      role="radio"
                      aria-checked={x.key === targetKey}
                      className="cm-option"
                      onClick={() => selectTarget(x.key)}
                      data-autofocus={i === 0 ? true : undefined}
                    >
                      <span>{x.label}</span>
                      <span>{fmtAmount(x.outstanding, x.currency)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="cm-field">
                <span className="cm-field-label">{t('cm.currency')}</span>
                <div className="cm-options cm-options--2" role="radiogroup" aria-label={t('cm.currency')}>
                  {['USD', 'SLSH'].map((c) => (
                    <button
                      key={c}
                      type="button"
                      role="radio"
                      aria-checked={currency === c}
                      className="cm-option"
                      disabled={!target || (c !== target.currency && !rate)}
                      onClick={() => { setCurrency(c); setAmount(''); }}
                    >
                      {c}
                    </button>
                  ))}
                </div>
                {target && currency !== target.currency && rate && (
                  <span className="cm-field-hint">{t('cm.crossHint', undefined, { rate: rate.toLocaleString('en-US') })}</span>
                )}
              </div>

              <div className="cm-field">
                <label htmlFor="cm-amount">{t('cm.amount')} ({currency})</label>
                <div className="cm-amount-row">
                  <input
                    id="cm-amount"
                    className="cm-input"
                    inputMode={currency === 'SLSH' ? 'numeric' : 'decimal'}
                    autoComplete="off"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
                    onBlur={() => setTouched(true)}
                    aria-invalid={touched && !!amountErrKey}
                    aria-describedby="cm-amount-msg"
                    placeholder={currency === 'SLSH' ? '0' : '0.00'}
                  />
                  <Button
                    variant="secondary"
                    disabled={!target || fullIn(target, currency, rate) === null}
                    onClick={() => { const f = fullIn(target, currency, rate); if (f !== null) setAmount(String(f)); }}
                    style={{ minHeight: '48px', minWidth: '72px' }}
                  >
                    {t('cm.full')}
                  </Button>
                </div>
                <span id="cm-amount-msg" className={touched && amountErrKey ? 'cm-field-error' : 'cm-field-hint'}>
                  {touched && amountErrKey ? t(amountErrKey) : (target ? t('cm.owed', undefined, { amt: fmtAmount(target.outstanding, target.currency) }) : '')}
                </span>
              </div>

              <div className="cm-field">
                <span className="cm-field-label">{t('cm.method')}</span>
                <div className="cm-options cm-options--2" role="radiogroup" aria-label={t('cm.method')}>
                  {['cash', 'edahab', 'zaad', 'zaad_push'].map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={effectiveMethod === m}
                      className="cm-option"
                      disabled={m === 'zaad_push' && !pushAllowed}
                      onClick={() => { setMethod(m); setServerError(null); }}
                    >
                      <span>
                        {t(METHOD_KEYS[m])}
                        {m === 'zaad_push' && !pushAllowed && (
                          <span className="cm-sub" style={{ display: 'block' }}>
                            {!online ? t('cm.onlineOnly') : target?.standalone ? t('cm.zaad.notAvailableShort') : zaadPhones.length === 0 ? t('cm.zaad.noPhone') : t('cm.zaad.blockedShort')}
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
                {touched && methodErrKey && <span className="cm-field-error">{t(methodErrKey)}</span>}
              </div>

              {(effectiveMethod === 'edahab' || effectiveMethod === 'zaad') && (
                <div className="cm-field">
                  <label htmlFor="cm-ref">{effectiveMethod === 'edahab' ? t('cm.refEdahab') : t('cm.refZaad')}</label>
                  <input
                    id="cm-ref"
                    className="cm-input"
                    autoComplete="off"
                    autoCapitalize="characters"
                    maxLength={50}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    aria-invalid={touched && !!refErrKey}
                    aria-describedby="cm-ref-msg"
                  />
                  <span id="cm-ref-msg" className={touched && refErrKey ? 'cm-field-error' : 'cm-field-hint'}>
                    {touched && refErrKey ? t(refErrKey) : t('cm.refHint')}
                  </span>
                </div>
              )}

              {effectiveMethod === 'zaad_push' && (
                <div className="cm-field">
                  <label htmlFor="cm-phone">{t('cm.zaad.phone')}</label>
                  <select
                    id="cm-phone"
                    className="cm-input"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    aria-invalid={touched && !!phoneErrKey}
                    aria-describedby="cm-phone-msg"
                  >
                    {zaadPhones.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                  <span id="cm-phone-msg" className={touched && phoneErrKey ? 'cm-field-error' : 'cm-field-hint'}>
                    {touched && phoneErrKey ? t(phoneErrKey) : t('cm.zaad.phoneHint')}
                  </span>
                </div>
              )}
            </div>
            <div className="cm-sheet-foot">
              <Button variant="secondary" onClick={close}>{t('common.cancel')}</Button>
              <Button onClick={toConfirm} disabled={!target}>{t('cm.next')}</Button>
            </div>
          </>
        )}

        {viewStep === 'confirm' && target && (
          <>
            <div className="cm-sheet-body">
              <dl className="cm-confirm">
                <dt>{t('cm.receipt.customer')}</dt>
                <dd>{customer.business_name || customer.name}{customer.customer_number ? ` · ${customer.customer_number}` : ''}</dd>
                <dt>{t('cm.receipt.for')}</dt>
                <dd>{target.label}</dd>
                <dt>{t('cm.amount')}</dt>
                <dd className="cm-big">{fmtAmount(Number(amount), currency)}</dd>
                <dt>{t('cm.method')}</dt>
                <dd>{t(METHOD_KEYS[effectiveMethod])}</dd>
                {effectiveMethod !== 'cash' && effectiveMethod !== 'zaad_push' && (<><dt>{t('cm.receipt.reference')}</dt><dd>{reference.trim()}</dd></>)}
                {effectiveMethod === 'zaad_push' && (<><dt>{t('cm.zaad.phone')}</dt><dd>{phoneDigits}</dd></>)}
              </dl>
              {effectiveMethod === 'zaad_push'
                ? <div className="cm-banner cm-banner--info"><Smartphone size={16} aria-hidden="true" /> {t('cm.zaad.confirmHint')}</div>
                : !online && <div className="cm-banner cm-banner--info"><WifiOff size={16} aria-hidden="true" /> {t('cm.offlineQueued')}</div>}
            </div>
            <div className="cm-sheet-foot">
              <Button variant="secondary" onClick={() => setStep('form')} disabled={submitting}>{t('cm.back')}</Button>
              <Button
                data-autofocus
                onClick={effectiveMethod === 'zaad_push' ? submitZaadPush : submitManual}
                disabled={submitting}
                aria-busy={submitting}
              >
                {submitting ? t('cm.saving') : effectiveMethod === 'zaad_push' ? t('cm.zaad.send') : t('cm.confirm.record')}
              </Button>
            </div>
          </>
        )}

        {viewStep === 'zaad_wait' && (
          <>
            <div className="cm-sheet-body">
              {submitting ? (
                <div className="cm-wait" role="status" aria-live="polite">
                  <div className="cm-spinner" aria-hidden="true" />
                  <strong>{t('cm.zaad.waiting')}</strong>
                  <span className="cm-muted">{t('cm.zaad.waitingHint')}</span>
                </div>
              ) : serverError && (
                <div className={`cm-banner ${noResend ? 'cm-banner--warning' : 'cm-banner--danger'}`} role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>{t(serverError.key)}{noResend && <><br />{t('cm.zaad.doNotResend')}</>}</span>
                </div>
              )}
            </div>
            {!submitting && (
              <div className="cm-sheet-foot">
                <Button variant="secondary" onClick={close}>{t('common.close')}</Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
