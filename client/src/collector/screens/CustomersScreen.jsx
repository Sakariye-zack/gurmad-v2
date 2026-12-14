import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { UserPlus, Users, WifiOff, RefreshCw, Pencil } from 'lucide-react';
import { Button, Modal, useToast } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useSyncQueueContext } from '../SyncQueueContext.jsx';
import { useMyCustomers, useEditMyCustomer } from '../hooks/useMyCustomers.js';
import { customerErrorKey } from '../lib/outcomeMessages.js';
import { isSettledCustomer } from '../lib/collectorStore.js';
import '../collectorMoney.css';
import './customerReg.css';

const FILTERS = ['all', 'pending', 'approved', 'rejected'];
const CHIP_CLASS = { pending: 'cm-chip--queued', approved: 'cm-chip--paid', rejected: 'cm-chip--danger' };
const bucket = (status) => (status === 'pending' ? 'pending' : status === 'rejected' ? 'rejected' : 'approved');

const EDIT_ERRORS = { NOT_EDITABLE: 'cr.err.notEditable', NO_CHANGE: 'cr.err.noChange', DUPLICATE_CUSTOMER: 'cr.err.duplicate', VALIDATION: 'cr.err.validation' };

// "My customers": what the collector registered in the field and what the
// cashier decided. Registrations still waiting on this phone are listed first.
export default function CustomersScreen() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const toast = useToast();
  const { entries } = useSyncQueueContext();
  const [filter, setFilter] = useState('all');
  const { rows, meta, loading, error, hasMore, loadMore, reload } = useMyCustomers(filter === 'all' ? '' : filter);
  const [editing, setEditing] = useState(null);

  const queued = entries.filter((e) => e.action_type === 'customer.register' && !isSettledCustomer(e));
  const counts = meta?.counts || null;

  return (
    <div>
      <div className="cm-card-head" style={{ marginBottom: 6 }}>
        <h2 className="cr-title" style={{ margin: 0 }}><Users size={20} aria-hidden="true" /> {t('cr.my.title')}</h2>
        <button type="button" className="cm-icon-btn" onClick={reload} aria-label={t('common.refresh')} disabled={loading}><RefreshCw size={16} aria-hidden="true" /></button>
      </div>
      <p className="cm-muted" style={{ marginTop: 0 }}>{t('cr.my.subtitle')}</p>
      <Button icon={UserPlus} onClick={() => navigate('/collector/customers/new')} style={{ width: '100%', minHeight: 48, justifyContent: 'center', marginBottom: 12 }}>{t('cr.my.add')}</Button>

      <div className="cr-filters" role="group" aria-label={t('cr.my.filterAria')}>
        {FILTERS.map((f) => (
          <button key={f} type="button" className="cr-filter" aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {t(`cr.chip.${f}`)}{counts && f !== 'all' ? ` (${counts[f]})` : ''}
          </button>
        ))}
      </div>

      {!navigator.onLine && <div className="cm-banner cm-banner--info" role="status"><WifiOff size={16} aria-hidden="true" /> {t('cr.offlineList')}</div>}
      {error === 'failed' && navigator.onLine && <div className="cm-banner cm-banner--warning" role="alert">{t('cr.loadFailed')} <button type="button" className="cr-link" onClick={reload}>{t('cr.retry')}</button></div>}

      {queued.length > 0 && filter !== 'approved' && filter !== 'rejected' && (
        <ul className="cr-list" style={{ marginBottom: 10 }} aria-label={t('cr.queued.title')}>
          {queued.map((e) => (
            <li key={e.action_uuid} className="cr-item">
              <div className="cr-item-head">
                <span className="cr-item-name">{e.name}</span>
                <span className="cm-chip cm-chip--queued">{t('cr.queued.title')}</span>
              </div>
              <span className="cm-muted">{t('cr.queued.sub')}</span>
            </li>
          ))}
        </ul>
      )}

      {loading && rows.length === 0 && <div aria-busy="true" aria-label={t('common.loading')}><div className="cm-skel" style={{ height: 84, marginBottom: 10 }} /><div className="cm-skel" style={{ height: 84 }} /></div>}

      {!loading && !error && rows.length === 0 && queued.length === 0 && (
        <div className="cm-card cm-muted" role="status" style={{ textAlign: 'center' }}>
          <strong style={{ display: 'block', color: 'var(--text)' }}>{t(filter === 'all' ? 'cr.empty.title' : 'cr.empty.filtered')}</strong>
          {filter === 'all' && t('cr.empty.subtitle')}
        </div>
      )}

      <ul className="cr-list">
        {rows.map((c) => {
          const b = bucket(c.status);
          const editable = b !== 'approved';
          return (
            <li key={c.id} className="cr-item">
              <div className="cr-item-head">
                <span className="cr-item-name">{c.name}{c.business_name ? ` — ${c.business_name}` : ''}</span>
                <span className={`cm-chip ${CHIP_CLASS[b]}`}>{t(`cr.status.${b}`)}</span>
              </div>
              <span className="cm-muted">{c.phone} · {c.customer_number}</span>
              <span className="cm-muted">{c.address_line}</span>
              {b === 'rejected' && c.rejection_reason && <div className="cr-reason">{t('cr.reason', undefined, { reason: c.rejection_reason })}</div>}
              {editable && (
                <div>
                  <Button variant="secondary" icon={Pencil} onClick={() => setEditing(c)} style={{ minHeight: 44 }}>{t(b === 'rejected' ? 'cr.fixResend' : 'cr.editPending')}</Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {hasMore && <Button variant="secondary" onClick={loadMore} disabled={loading} style={{ width: '100%', minHeight: 48, justifyContent: 'center', marginTop: 12 }}>{t('cr.loadMore')}</Button>}

      {editing && (
        <EditModal
          customer={editing} t={t} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); toast.success(t('cr.sent.title')); reload(); }}
        />
      )}
    </div>
  );
}

function EditModal({ customer, t, onClose, onSaved }) {
  const editCustomer = useEditMyCustomer();
  const [form, setForm] = useState({ name: customer.name || '', phone: customer.phone || '', address_line: customer.address_line || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => { setForm((f) => ({ ...f, [k]: e.target.value })); setError(''); };

  async function save() {
    if (busy) return;
    const body = {};
    if (form.name.trim() !== customer.name) body.name = form.name.trim();
    if (form.phone.trim() !== customer.phone) body.phone = form.phone.trim();
    if (form.address_line.trim() !== (customer.address_line || '')) body.address_line = form.address_line.trim();
    if (!Object.keys(body).length) { setError(t('cr.err.noChange')); return; }
    setBusy(true); setError('');
    try {
      await editCustomer(customer.id, body);
      onSaved();
    } catch (err) {
      setError(t(EDIT_ERRORS[err && err.code] || customerErrorKey(err && err.code)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open onClose={busy ? () => {} : onClose} title={t('cr.editPending')}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
          <Button onClick={save} disabled={busy}>{busy ? t('cr.form.sending') : t('cr.form.submit')}</Button>
        </>
      )}
    >
      <div className="cr-edit-form">
        <div className="cr-field"><label htmlFor="ce-name">{t('cr.form.name')}</label><input id="ce-name" className="cr-input" value={form.name} onChange={set('name')} maxLength={100} /></div>
        <div className="cr-field"><label htmlFor="ce-phone">{t('cr.form.phone')}</label><input id="ce-phone" className="cr-input" type="tel" inputMode="tel" value={form.phone} onChange={set('phone')} maxLength={20} /></div>
        <div className="cr-field"><label htmlFor="ce-addr">{t('cr.form.address')}</label><input id="ce-addr" className="cr-input" value={form.address_line} onChange={set('address_line')} maxLength={200} /></div>
        {error && <div className="cm-banner cm-banner--danger" role="alert">{error}</div>}
      </div>
    </Modal>
  );
}
