import React, { useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { FileText, Paperclip, ExternalLink } from 'lucide-react';
import { Modal, Button, LoadingState, ErrorState, useToast } from '../../components/ui/index.js';
import { apiClient } from '../../lib/apiClient.js';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useAuth } from '../../auth/AuthContext.jsx';
import { useZonesList } from '../../hooks/useCustomers.js';
import { useFinanceMeta, useCreateMovement, useSecondConfirm, useVoidMovement, useMovement, useAddReceipt } from '../../hooks/useFinanceLedger.js';
import { StatusChip, ACCEPT, receiptProblem, todayIso, fmtDay, fmtStamp, timelineLabel } from './FinanceBits.jsx';
import '../financial/cashout.css';
import './finance3.css';

// getRandomValues also works on plain-http intranets where randomUUID is unavailable.
function newIdempotencyKey() {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const AMOUNT_RE = /^\d{1,12}(\.\d{1,2})?$/;

// ---------------------------------------------------------------- New expense / income
export function NewMovementModal({ kind, open, onClose, onDone }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const isExpense = kind === 'expenses';
  const meta = useFinanceMeta();
  const zones = useZonesList();
  const create = useCreateMovement(isExpense ? 'expenses' : 'other-income');
  const blank = () => ({ category_id: '', amount: '', currency: 'USD', party: '', reason: '', date: todayIso(), zone_id: '', file: null });
  const [f, setF] = useState(blank);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const submitting = useRef(false);
  const fileRef = useRef(null);
  // One key per opened form: a retry or double submit of the same form is replayed by the server.
  const [idemKey] = useState(newIdempotencyKey);

  const m = meta.data?.data;
  const cats = m?.categories || [];
  // Editing a field clears its own validation message (it used to linger until the next Save).
  const set = (patch) => {
    setF((x) => ({ ...x, ...patch }));
    setErrors((e) => {
      const next = { ...e };
      for (const k of Object.keys(patch)) delete next[k];
      if ('currency' in patch) delete next.amount;
      return next;
    });
  };
  const threshold = m?.dual_threshold_usd;

  function validate() {
    const e = {};
    if (isExpense && !f.category_id) e.category_id = t('fin3.form.categoryRequired');
    const amt = f.amount.trim();
    if (!AMOUNT_RE.test(amt) || Number(amt) <= 0) e.amount = t('fin3.form.amountInvalid');
    else if (f.currency === 'SLSH' && amt.includes('.')) e.amount = t('fin3.form.amountSlsh');
    if (f.party.trim().length < 2) e.party = t(isExpense ? 'fin3.form.payeeRequired' : 'fin3.form.payerRequired');
    if (f.reason.trim().length < 5) e.reason = t('fin3.form.reasonHint');
    if (!f.date || f.date > todayIso()) e.date = t('fin3.form.dateInvalid');
    if (isExpense) { const p = receiptProblem(f.file, t); if (p) e.file = p; }
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  async function submit(ev) {
    ev.preventDefault();
    if (submitting.current || create.isPending) return; // double-submit guard
    setServerError('');
    if (!validate()) return;
    submitting.current = true;
    try {
      const body = isExpense
        ? { category_id: f.category_id, amount: f.amount.trim(), currency: f.currency, payee: f.party.trim(), reason: f.reason.trim(), expense_date: f.date, zone_id: f.zone_id, file: f.file }
        : { amount: f.amount.trim(), currency: f.currency, payer: f.party.trim(), reason: f.reason.trim(), income_date: f.date, zone_id: f.zone_id || undefined };
      const r = await create.mutateAsync({ ...body, idempotencyKey: idemKey });
      toast.success(r?.data?.status === 'pending_second' ? t('fin3.form.savedPending') : t('fin3.form.saved'));
      for (const w of r?.warnings || []) if (w.code === 'NEGATIVE_BALANCE') toast.error(t('fin3.warn.negative', undefined, { cur: w.currency, bal: fmtMoney(w.balance_after, w.currency) }));
      onDone?.(r?.data);
      onClose();
    } catch (err) {
      setServerError(err.code === 'DUPLICATE_RECENT' ? t('fin3.err.duplicate') : err.message);
    } finally { submitting.current = false; }
  }

  const label = lang === 'so' ? 'name_so' : 'name_en';
  return (
    <Modal open={open} onClose={onClose} title={isExpense ? t('fin3.form.expenseTitle') : t('fin3.form.incomeTitle')} maxWidth="560px"
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" form="f3-new-form" disabled={create.isPending}>{create.isPending ? t('common.working') : t('fin3.form.save')}</Button>
        </>
      )}>
      {meta.isLoading ? <LoadingState /> : meta.error ? <ErrorState message={meta.error.message} onRetry={meta.refetch} /> : (
        <form id="f3-new-form" className="co-form" onSubmit={submit} noValidate>
          {isExpense && (
            <label className="co-field"><span>{t('fin3.form.category')}</span>
              <select className="co-input" value={f.category_id} onChange={(e) => set({ category_id: e.target.value })} aria-invalid={!!errors.category_id} autoFocus>
                <option value="">—</option>
                {cats.map((c) => <option key={c.id} value={c.id}>{c[label]}</option>)}
              </select>
              {errors.category_id && <span className="co-err" role="alert">{errors.category_id}</span>}
            </label>
          )}
          <div className="co-grid2">
            <label className="co-field"><span>{t('fin3.form.amount')}</span>
              <input className="co-input" inputMode="decimal" value={f.amount} onChange={(e) => set({ amount: e.target.value })} aria-invalid={!!errors.amount} autoComplete="off" />
              {errors.amount && <span className="co-err" role="alert">{errors.amount}</span>}
            </label>
            <label className="co-field"><span>{t('fin3.form.currency')}</span>
              <select className="co-input" value={f.currency} onChange={(e) => set({ currency: e.target.value })}>
                <option value="USD">USD</option><option value="SLSH">SLSH</option>
              </select>
            </label>
          </div>
          {threshold !== undefined && (
            <div className="co-note">{t('fin3.form.threshold', undefined, { amt: Number(threshold).toFixed(2) })}{m?.admin_threshold_usd !== undefined ? ` ${t('fin3.form.adminTier', undefined, { amt: Number(m.admin_threshold_usd).toFixed(2) })}` : ''} {t('fin3.form.backdateNote')}</div>
          )}
          <label className="co-field"><span>{isExpense ? t('fin3.form.payee') : t('fin3.form.payer')}</span>
            <input className="co-input" maxLength={150} value={f.party} onChange={(e) => set({ party: e.target.value })} aria-invalid={!!errors.party} autoComplete="off" />
            {errors.party && <span className="co-err" role="alert">{errors.party}</span>}
          </label>
          <label className="co-field"><span>{t('fin3.form.reason')}</span>
            <textarea className="co-input" rows={3} maxLength={1000} value={f.reason} onChange={(e) => set({ reason: e.target.value })} aria-invalid={!!errors.reason} />
            <span className="hint">{t('fin3.form.reasonHint')}</span>
            {errors.reason && <span className="co-err" role="alert">{errors.reason}</span>}
          </label>
          <div className="co-grid2">
            <label className="co-field"><span>{t('fin3.form.date')}</span>
              <input type="date" className="co-input" max={todayIso()} value={f.date} onChange={(e) => set({ date: e.target.value })} aria-invalid={!!errors.date} />
              {errors.date && <span className="co-err" role="alert">{errors.date}</span>}
            </label>
            <label className="co-field"><span>{t('fin3.form.district')}</span>
              <select className="co-input" value={f.zone_id} onChange={(e) => set({ zone_id: e.target.value })}>
                <option value="">{t('fin3.form.companyWide')}</option>
                {(zones.data?.data || []).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </select>
            </label>
          </div>
          {isExpense && (
            <div className="co-field"><span>{t('fin3.form.receipt')}</span>
              <input ref={fileRef} type="file" className="co-input" accept={ACCEPT} onChange={(e) => set({ file: e.target.files?.[0] || null })} aria-invalid={!!errors.file} />
              {errors.file && <span className="co-err" role="alert">{errors.file}</span>}
            </div>
          )}
          {serverError && <div className="co-danger-box" role="alert">{serverError}</div>}
        </form>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- second confirmation (typed amount)
export function SecondConfirmDialog({ kind, row, onClose }) {
  const { t } = useI18n();
  const toast = useToast();
  const confirm = useSecondConfirm(kind);
  const [typed, setTyped] = useState('');
  const [note, setNote] = useState('');
  const [override, setOverride] = useState('');
  const [err, setErr] = useState('');
  const busy = useRef(false);
  if (!row) return null;
  const own = row.can_override_confirm;
  const shown = row.currency === 'SLSH' ? String(Math.round(Number(row.amount))) : Number(row.amount).toFixed(2);
  const matches = typed.trim() === shown || (Number.isFinite(Number(typed)) && typed.trim() !== '' && Number(typed) === Number(row.amount));
  const ok = matches && (!own || override.trim().length >= 10);

  async function go() {
    if (busy.current || !ok) return;
    busy.current = true; setErr('');
    try {
      const res = await confirm.mutateAsync({ id: row.id, amount: typed.trim(), currency: row.currency, ...(note.trim() ? { note: note.trim() } : {}), ...(own ? { override_reason: override.trim() } : {}) });
      toast.success(t('fin3.confirm.done'));
      for (const w of res?.warnings || []) if (w.code === 'NEGATIVE_BALANCE') toast.error(t('fin3.warn.negative', undefined, { cur: w.currency, bal: fmtMoney(w.balance_after, w.currency) }));
      onClose(true);
    } catch (e) { setErr(e.message); } finally { busy.current = false; }
  }
  return (
    <Modal open onClose={() => onClose(false)} title={t('fin3.confirm.title')} maxWidth="480px"
      footer={(<><Button variant="secondary" onClick={() => onClose(false)}>{t('common.cancel')}</Button><Button onClick={go} disabled={!ok || confirm.isPending}>{confirm.isPending ? t('common.working') : t('fin3.confirm.btn')}</Button></>)}>
      <div className="co-form">
        <p style={{ margin: 0 }}>{t('fin3.confirm.body', undefined, { payee: row.payee || row.payer || '', kind: '', amt: fmtMoney(row.amount, row.currency) })}</p>
        <label className="co-field"><span>{t('fin3.confirm.typed', undefined, { amt: shown })}</span>
          <input className="co-input" inputMode="decimal" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus autoComplete="off" />
        </label>
        <label className="co-field"><span>{t('fin3.confirm.note')}</span>
          <input className="co-input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {own && (
          <>
            <div className="co-warn">{t('fin3.confirm.override')}</div>
            <label className="co-field"><span>{t('fin3.confirm.overrideReason')}</span>
              <textarea className="co-input" rows={2} maxLength={1000} value={override} onChange={(e) => setOverride(e.target.value)} />
            </label>
          </>
        )}
        {err && <div className="co-danger-box" role="alert">{err}</div>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- void
export function VoidDialog({ kind, row, onClose }) {
  const { t } = useI18n();
  const toast = useToast();
  const voidIt = useVoidMovement(kind);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const busy = useRef(false);
  if (!row) return null;
  const ok = reason.trim().length >= 10;
  async function go() {
    if (busy.current || !ok) return;
    busy.current = true; setErr('');
    try { await voidIt.mutateAsync({ id: row.id, reason: reason.trim() }); toast.success(t('fin3.void.done')); onClose(true); } catch (e) { setErr(e.message); } finally { busy.current = false; }
  }
  return (
    <Modal open onClose={() => onClose(false)} title={t('fin3.void.title')} maxWidth="460px"
      footer={(<><Button variant="secondary" onClick={() => onClose(false)}>{t('common.cancel')}</Button><Button variant="danger" onClick={go} disabled={!ok || voidIt.isPending}>{voidIt.isPending ? t('common.working') : t('fin3.void.btn')}</Button></>)}>
      <div className="co-form">
        <p style={{ margin: 0 }}>{t('fin3.void.body')}</p>
        <div><strong>{row.ref_number}</strong> · {fmtMoney(row.amount, row.currency)}</div>
        <label className="co-field"><span>{t('fin3.void.reason')}</span>
          <textarea className="co-input" rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
        </label>
        {err && <div className="co-danger-box" role="alert">{err}</div>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- detail
export function MovementDetailModal({ kind, id, onClose, onConfirm, onVoid }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const { user } = useAuth();
  const q = useMovement(kind, id);
  const addReceipt = useAddReceipt();
  const row = q.data?.data;
  const canWrite = ['admin', 'head_of_cashiers'].includes((user?.role || '').toLowerCase());
  const fileRef = useRef(null);

  async function open(att) {
    try {
      const url = await apiClient.fetchAuthorizedFileUrl(`/v2/finance/expenses/${id}/attachments/${att.id}/file`);
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { toast.error(e.message); }
  }
  async function pick(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const p = receiptProblem(file, t);
    if (p) { toast.error(p); return; }
    try { await addReceipt.mutateAsync({ id, file }); toast.success(t('fin3.form.saved')); } catch (er) { toast.error(er.message); }
  }
  return (
    <Modal open onClose={onClose} title={row ? `${row.ref_number}` : t('fin3.detail.title')} maxWidth="620px"
      footer={row && canWrite && row.status !== 'voided' ? (
        <>
          {row.can_second_confirm || row.can_override_confirm ? <Button onClick={() => onConfirm(row)}>{t('fin3.confirm.btn')}</Button> : null}
          {row.can_void ? <Button variant="danger" onClick={() => onVoid(row)}>{t('fin3.void.btn')}</Button> : null}
        </>
      ) : null}>
      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState message={q.error.message} onRetry={q.refetch} /> : row && (
        <div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
            <StatusChip status={row.status} />
            <strong style={{ fontSize: 20 }}>{fmtMoney(row.amount, row.currency)}</strong>
            {row.currency === 'SLSH' && <span className="co-muted">≈ {fmtMoney(row.amount_usd, 'USD')}</span>}
          </div>
          {row.status === 'pending_second' && !row.can_second_confirm && !row.can_override_confirm && <div className="co-warn" style={{ marginBottom: 12 }}>{row.requires_admin ? t('fin3.waitingAdmin') : t('fin3.waitingOther')}</div>}
          {(row.forced_reason || row.requires_admin || row.backdated) && (
            <div className="f3-banner" role="note" style={{ marginBottom: 12 }}><AlertTriangle size={14} aria-hidden="true" /> {row.requires_admin ? t('fin3.reason.admin') : t(`fin3.reason.${row.forced_reason || 'backdated'}`)}</div>
          )}
          <dl className="f3-dl">
            <dt>{t('fin3.col.date')}</dt><dd>{fmtDay(row.expense_date || row.income_date)}{row.backdated ? <span className="co-chip warn flat" style={{ marginLeft: 8 }}>{t('fin3.backdated')}</span> : null}</dd>
            {row.category_name_en && (<><dt>{t('fin3.col.category')}</dt><dd>{lang === 'so' ? row.category_name_so : row.category_name_en}</dd></>)}
            <dt>{row.payee !== undefined ? t('fin3.col.payee') : t('fin3.col.payer')}</dt><dd>{row.payee ?? row.payer}</dd>
            <dt>{t('fin3.detail.reason')}</dt><dd>{row.reason}</dd>
            <dt>{t('fin3.col.district')}</dt><dd>{row.zone_name || t('fin3.form.companyWide')}</dd>
            <dt>{t('fin3.col.recordedBy')}</dt><dd>{row.recorded_by_name}</dd>
            {row.second_confirmer_name && (<><dt>{t('fin3.confirm.title')}</dt><dd>{t('fin3.detail.confirmedBy', undefined, { name: row.second_confirmer_name })}{row.second_confirm_note ? ` — ${row.second_confirm_note}` : ''}</dd></>)}
            {row.dual_override_reason && (<><dt>{t('fin3.confirm.title')}</dt><dd>{t('fin3.detail.override', undefined, { reason: row.dual_override_reason })}</dd></>)}
            {row.status === 'voided' && (<><dt>{t('fin3.void.btn')}</dt><dd>{t('fin3.detail.voidedBy', undefined, { name: row.voided_by_name || '' })} — {row.voided_reason}</dd></>)}
          </dl>
          {kind === 'expenses' && (
            <section aria-label={t('fin3.detail.receipts')} style={{ marginBottom: 14 }}>
              <h4 style={{ margin: '0 0 8px' }}>{t('fin3.detail.receipts')}</h4>
              <div className="f3-files">
                {(row.attachments || []).length === 0 && <div className="co-note">{t('fin3.detail.noReceipts')}</div>}
                {(row.attachments || []).map((a) => (
                  <div className="f3-file" key={a.id}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}><FileText size={15} aria-hidden="true" /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.original_filename}</span></span>
                    <Button variant="secondary" icon={ExternalLink} onClick={() => open(a)} style={{ padding: '4px 10px' }}>{t('fin3.detail.open')}</Button>
                  </div>
                ))}
              </div>
              {canWrite && row.status !== 'voided' && (
                <>
                  <input ref={fileRef} type="file" accept={ACCEPT} onChange={pick} hidden />
                  <Button variant="secondary" icon={Paperclip} style={{ marginTop: 8 }} disabled={addReceipt.isPending} onClick={() => fileRef.current?.click()}>{addReceipt.isPending ? t('common.working') : t('fin3.detail.addReceipt')}</Button>
                </>
              )}
            </section>
          )}
          <section style={{ marginBottom: 14 }}>
            <h4 style={{ margin: '0 0 8px' }}>{t('fin3.detail.entries')}</h4>
            {(row.ledger_entries || []).length === 0 ? <div className="co-note">—</div> : (
              <ul className="f3-tl">
                {row.ledger_entries.map((e) => (
                  <li key={e.id}>{fmtMoney(e.amount, e.currency)} · {fmtDay(e.entry_date)}<small>{t(`fin3.src.${e.source_type}`, e.source_type)}</small></li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4 style={{ margin: '0 0 8px' }}>{t('fin3.detail.timeline')}</h4>
            <ul className="f3-tl">
              {(row.timeline || []).map((it, i) => (
                <li key={i}><strong>{timelineLabel(t, it.action)}</strong><small>{it.actor_username || '—'} · {fmtStamp(it.created_at)}</small></li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </Modal>
  );
}
