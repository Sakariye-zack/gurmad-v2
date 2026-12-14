import React, { useEffect, useRef, useState } from 'react';
import { UserCheck, Search, MapPin, Phone, Check, X } from 'lucide-react';
import { PageHeader, Button, Modal, ErrorState, EmptyState, Pagination, useToast } from '../../components/ui/index.js';
import { usePendingCustomers, useApproveCustomer, useRejectCustomer } from '../../hooks/useCustomerRegistration.js';
import { useRoutesForGroup } from '../../hooks/useGroups.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import './pendingCustomers.css';

const PAGE_SIZE = 20;
const ERROR_KEYS = {
  FEE_REQUIRED: 'cr.pending.err.fee',
  NOT_PENDING: 'cr.pending.err.notPending',
  MAKER_CHECKER: 'cr.pending.err.makerChecker',
  FORBIDDEN: 'cr.pending.err.forbidden',
};

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB') : '');
const decisionError = (t, err) => t(ERROR_KEYS[err && err.code] || 'cr.pending.err.generic');

// Staff queue of customers registered by collectors: approve (optionally
// correcting the price / address / Sub Zone) or reject with a reason. The
// server decides what is in scope (cashier: his Sub Zones; gudoomiye: his
// district; admin: all) — this page only asks.
export default function PendingCustomersPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [tab, setTab] = useState('pending');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [approving, setApproving] = useState(null);
  const [rejecting, setRejecting] = useState(null);

  useEffect(() => {
    const id = setTimeout(() => { setDebounced(search); setPage(1); }, 300);
    return () => clearTimeout(id);
  }, [search]);

  const query = usePendingCustomers({ status: tab, page, pageSize: PAGE_SIZE, q: debounced });
  const rows = query.data?.data || [];
  const total = query.data?.meta?.total ?? 0;

  return (
    <div className="pc-page">
      <PageHeader icon={UserCheck} title={t('cr.pending.title')} subtitle={t('cr.pending.subtitle')} />
      <div className="pc-toolbar">
        <div role="tablist" aria-label={t('cr.pending.title')} className="pc-tabs">
          {['pending', 'rejected'].map((s) => (
            <button
              key={s} type="button" role="tab" aria-selected={tab === s}
              className={`pc-tab${tab === s ? ' is-active' : ''}`}
              onClick={() => { setTab(s); setPage(1); }}
            >
              {t(`cr.pending.tab.${s}`)}{tab === s && query.data ? <span className="pc-count">{total}</span> : null}
            </button>
          ))}
        </div>
        <label className="pc-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search" className="pc-input" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder={t('cr.pending.search')} aria-label={t('cr.pending.search')} maxLength={100}
          />
        </label>
      </div>

      {query.isLoading ? <PendingSkeleton />
        : query.isError ? <ErrorState message={t('cr.pending.loadFailed')} onRetry={() => query.refetch()} />
          : rows.length === 0 ? <EmptyState icon={UserCheck} title={t(tab === 'pending' ? 'cr.pending.empty' : 'cr.pending.emptyRejected')} />
            : (
              <>
                <ul className="pc-list" aria-live="polite">
                  {rows.map((r) => (
                    <PendingCard key={r.id} row={r} tab={tab} t={t} onApprove={() => setApproving(r)} onReject={() => setRejecting(r)} />
                  ))}
                </ul>
                <Pagination page={page} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} />
              </>
            )}

      {approving && (
        <ApproveModal
          row={approving} t={t} onClose={() => setApproving(null)}
          onDone={(name) => { setApproving(null); toast.success(t('cr.pending.approved', undefined, { name })); }}
        />
      )}
      {rejecting && (
        <RejectModal
          row={rejecting} t={t} onClose={() => setRejecting(null)}
          onDone={(name) => { setRejecting(null); toast.success(t('cr.pending.rejected', undefined, { name })); }}
        />
      )}
    </div>
  );
}

function PendingSkeleton() {
  return (
    <ul className="pc-list" aria-busy="true">
      {[0, 1, 2].map((i) => <li key={i} className="pc-card pc-skeleton" aria-hidden="true"><span /><span /><span /></li>)}
    </ul>
  );
}

function PendingCard({ row, tab, t, onApprove, onReject }) {
  const hasGps = row.lat !== null && row.lng !== null;
  const hasFee = row.fee !== null && Number(row.fee) > 0;
  return (
    <li className="pc-card">
      <div className="pc-main">
        <div className="pc-name">{row.name}{row.business_name ? ` — ${row.business_name}` : ''}</div>
        <div className="pc-meta">
          <span className="pc-line"><Phone size={13} aria-hidden="true" /><a href={`tel:${row.phone}`}>{row.phone}</a>{row.alternate_phone ? ` · ${row.alternate_phone}` : ''}</span>
          <span className="pc-line">{row.address_line}</span>
          <span className="pc-line pc-muted">{row.group_name} / {row.route_name}</span>
          <span className="pc-line pc-muted">{t('cr.pending.col.collector')}: {row.registered_by_name} · {fmtDate(row.created_at)}</span>
          {hasGps ? (
            <a className="pc-line pc-link" href={`https://www.google.com/maps?q=${row.lat},${row.lng}`} target="_blank" rel="noreferrer">
              <MapPin size={13} aria-hidden="true" />{t('cr.pending.hasGps')} ({Number(row.lat).toFixed(5)}, {Number(row.lng).toFixed(5)})
            </a>
          ) : <span className="pc-line pc-muted"><MapPin size={13} aria-hidden="true" />{t('cr.pending.noGps')}</span>}
          {tab === 'rejected' && row.rejection_reason && <span className="pc-line pc-danger">{t('cr.pending.rejectedReason', undefined, { reason: row.rejection_reason })}</span>}
        </div>
      </div>
      <div className="pc-side">
        <div className={`pc-fee${hasFee ? '' : ' pc-fee--none'}`}>
          <span className="pc-fee-k">{t('cr.pending.col.fee')}</span>
          <span className="pc-fee-v">{hasFee ? `${Number(row.fee)} ${row.fee_currency}` : t('cr.pending.noFee')}</span>
        </div>
        {tab === 'pending' && (
          <div className="pc-actions">
            <Button icon={Check} onClick={onApprove} style={{ minHeight: '44px' }}>{t('cr.pending.approve')}</Button>
            <Button variant="danger" icon={X} onClick={onReject} style={{ minHeight: '44px' }}>{t('cr.pending.reject')}</Button>
          </div>
        )}
      </div>
    </li>
  );
}

function ApproveModal({ row, t, onClose, onDone }) {
  const approve = useApproveCustomer();
  const routes = useRoutesForGroup(row.group_id);
  const busy = useRef(false);
  const [fee, setFee] = useState(row.fee !== null ? String(Number(row.fee)) : '');
  const [currency, setCurrency] = useState(row.fee_currency || 'USD');
  const [billing, setBilling] = useState(row.billing_type || (row.customer_type === 'commercial' ? 'daily' : 'monthly'));
  const [address, setAddress] = useState(row.address_line || '');
  const [routeId, setRouteId] = useState(String(row.route_id || ''));
  const [error, setError] = useState('');
  const [feeError, setFeeError] = useState('');

  const submit = async () => {
    if (busy.current) return;
    const n = Number(fee);
    if (!Number.isFinite(n) || n <= 0) { setFeeError(t('cr.pending.err.fee')); return; }
    setFeeError(''); setError('');
    const body = { fee: n, fee_currency: currency, billing_type: billing };
    if (address.trim() && address.trim() !== row.address_line) body.address_line = address.trim();
    if (routeId && Number(routeId) !== row.route_id) body.route_id = Number(routeId);
    busy.current = true;
    try {
      await approve.mutateAsync({ id: row.id, body });
      onDone(row.name);
    } catch (err) {
      setError(decisionError(t, err));
      if (err && err.code === 'NOT_PENDING') setTimeout(onClose, 1500);
    } finally {
      busy.current = false;
    }
  };

  return (
    <Modal
      open onClose={approve.isPending ? () => {} : onClose} title={t('cr.pending.reviewTitle', undefined, { name: row.name })} maxWidth="560px"
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={approve.isPending}>{t('common.cancel')}</Button>
          <Button onClick={submit} disabled={approve.isPending}>{approve.isPending ? t('common.working') : t('cr.pending.confirmApprove')}</Button>
        </>
      )}
    >
      <p className="pc-intro">{t('cr.pending.reviewIntro')}</p>
      <div className="pc-form">
        <label className="pc-field">
          <span>{t('cr.pending.fee')}</span>
          <input
            className="pc-input" inputMode="decimal" value={fee} onChange={(e) => { setFee(e.target.value); setFeeError(''); }}
            aria-invalid={feeError ? 'true' : 'false'} aria-describedby={feeError ? 'pc-fee-err' : undefined} autoFocus
          />
          {feeError && <small id="pc-fee-err" className="pc-err" role="alert">{feeError}</small>}
        </label>
        <label className="pc-field">
          <span>{t('cr.pending.feeCurrency')}</span>
          <select className="pc-input" value={currency} onChange={(e) => setCurrency(e.target.value)}>
            <option value="USD">USD</option>
            <option value="SLSH">SLSH</option>
          </select>
        </label>
        <label className="pc-field">
          <span>{t('cr.pending.billing')}</span>
          <select className="pc-input" value={billing} onChange={(e) => setBilling(e.target.value)}>
            <option value="monthly">{t('cr.pending.billing.monthly')}</option>
            <option value="daily">{t('cr.pending.billing.daily')}</option>
          </select>
        </label>
        <label className="pc-field">
          <span>{t('cr.pending.subzone')}</span>
          <select className="pc-input" value={routeId} onChange={(e) => setRouteId(e.target.value)} disabled={routes.isLoading}>
            <option value={String(row.route_id || '')}>{row.route_name} ({t('cr.pending.subzoneKeep')})</option>
            {(routes.data?.data || []).filter((r) => r.id !== row.route_id && r.status === 'active').map((r) => (
              <option key={r.id} value={String(r.id)}>{r.name || r.code}</option>
            ))}
          </select>
        </label>
        <label className="pc-field pc-field--wide">
          <span>{t('cr.pending.address')}</span>
          <input className="pc-input" value={address} onChange={(e) => setAddress(e.target.value)} maxLength={200} />
        </label>
      </div>
      {error && <div className="pc-banner" role="alert">{error}</div>}
    </Modal>
  );
}

function RejectModal({ row, t, onClose, onDone }) {
  const reject = useRejectCustomer();
  const busy = useRef(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [reasonError, setReasonError] = useState('');

  const submit = async () => {
    if (busy.current) return;
    const trimmed = reason.trim();
    if (trimmed.length < 5) { setReasonError(t('cr.pending.reasonShort')); return; }
    setReasonError(''); setError('');
    busy.current = true;
    try {
      await reject.mutateAsync({ id: row.id, body: { reason: trimmed } });
      onDone(row.name);
    } catch (err) {
      setError(decisionError(t, err));
      if (err && err.code === 'NOT_PENDING') setTimeout(onClose, 1500);
    } finally {
      busy.current = false;
    }
  };

  return (
    <Modal
      open onClose={reject.isPending ? () => {} : onClose} title={t('cr.pending.rejectTitle', undefined, { name: row.name })}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={reject.isPending}>{t('common.cancel')}</Button>
          <Button variant="danger" onClick={submit} disabled={reject.isPending}>{reject.isPending ? t('common.working') : t('cr.pending.confirmReject')}</Button>
        </>
      )}
    >
      <p className="pc-intro">{t('cr.pending.rejectIntro')}</p>
      <label className="pc-field pc-field--wide">
        <span>{t('cr.pending.reason')}</span>
        <textarea
          className="pc-input" rows={4} value={reason} maxLength={500} autoFocus
          onChange={(e) => { setReason(e.target.value); setReasonError(''); }}
          aria-invalid={reasonError ? 'true' : 'false'} aria-describedby={reasonError ? 'pc-reason-err' : undefined}
        />
        {reasonError && <small id="pc-reason-err" className="pc-err" role="alert">{reasonError}</small>}
      </label>
      {error && <div className="pc-banner" role="alert">{error}</div>}
    </Modal>
  );
}
