import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft, Share2, MessageCircle, Copy, CheckCircle2, Clock, AlertTriangle } from 'lucide-react';
import { Button, ErrorState, useToast } from '../../components/ui/index.js';
import { apiClient } from '../../lib/apiClient.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useSyncQueueContext } from '../SyncQueueContext.jsx';
import { paymentOutcomeMessage } from '../lib/outcomeMessages.js';
import { fmtAmount, DISPLAY_METHOD_KEYS, receiptText, targetLabel, localDateTime } from '../lib/money.js';
import '../collectorMoney.css';

// Receipt after a field payment.
//   /collector/receipt/:paymentId   — a recorded payment (server receipt,
//                                     only ever the collector's own: 404 else)
//   /collector/receipt/local/:uuid  — a queued payment from the encrypted
//                                     sync queue: shows "pending sync" until
//                                     the replay returns the server receipt.
// Share: Web Share API when available, a WhatsApp link, or copy as text.
export default function ReceiptScreen() {
  const { paymentId, uuid } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useI18n();
  const toast = useToast();
  const { user } = useAuth();
  const { entries } = useSyncQueueContext();
  const [serverReceipt, setServerReceipt] = useState(location.state?.receipt || null);
  const [loadState, setLoadState] = useState(paymentId && !location.state?.receipt ? 'loading' : 'idle');

  useEffect(() => {
    if (!paymentId || serverReceipt) return undefined;
    let cancelled = false;
    apiClient.get(`/v2/collection-sync/payments/${encodeURIComponent(paymentId)}/receipt`)
      .then((res) => { if (!cancelled) { setServerReceipt(res.data); setLoadState('idle'); } })
      .catch(() => { if (!cancelled) setLoadState('error'); });
    return () => { cancelled = true; };
  }, [paymentId, serverReceipt]);

  const entry = uuid ? entries.find((e) => e.action_uuid === uuid) : null;
  // A queued payment becomes a real receipt as soon as its replay is accepted.
  const receipt = serverReceipt || entry?.receipt || (entry ? {
    receipt_number: null,
    customer: { name: entry.customer_name },
    target: entry.debt_id ? { type: 'debt', debt_id: entry.debt_id, invoice_number: null } : { type: 'invoice', invoice_id: entry.invoice_id, invoice_number: null },
    target_label: entry.target_label,
    amount: entry.amount, currency: entry.currency, method: entry.method, reference_code: entry.reference_code,
    local_time: localDateTime(entry.captured_at), collector_name: user?.full_name || user?.username, status: 'queued',
  } : null);

  if (loadState === 'loading') {
    return (
      <div aria-busy="true">
        <div className="cm-skel" style={{ height: 24, width: '40%', marginBottom: 16 }} />
        <div className="cm-skel" style={{ height: 280, marginBottom: 16 }} />
        <div className="cm-skel" style={{ height: 52 }} />
      </div>
    );
  }
  if (loadState === 'error' || !receipt) {
    return <ErrorState message={t('cm.receipt.notFound')} onRetry={() => navigate('/collector')} />;
  }

  // P2-5: only a server receipt (with its R-number) is a receipt. A queued
  // entry is "NOT YET RECORDED" and can never be shared.
  const queued = !receipt.receipt_number;
  const msg = entry && queued ? paymentOutcomeMessage(entry) : null;
  const rejected = msg?.tone === 'danger';
  const canShare = !queued && receipt.status !== 'reversed';
  const text = receiptText({ ...receipt, target: receipt.target }, t);
  const tl = receipt.target_label || targetLabel(receipt.target, t);

  const share = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: receipt.receipt_number || t('cm.receipt.title'), text }); } catch { /* cancelled by the user */ }
    } else {
      await copy();
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('cm.receipt.copied'));
    } catch {
      toast.error(t('cm.receipt.copyFailed'));
    }
  };
  const whatsapp = `https://wa.me/?text=${encodeURIComponent(text)}`;

  return (
    <div>
      <button type="button" onClick={() => navigate('/collector')} className="cm-icon-btn" style={{ border: 'none', background: 'none', gap: 4, fontWeight: 700, marginBottom: 8 }}>
        <ChevronLeft size={18} aria-hidden="true" /> {t('collector.nav.home')}
      </button>

      {rejected ? (
        <div className="cm-banner cm-banner--danger" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{t(msg.key, msg.text)}{entry?.unapplied && <><br />{t('cm.unapplied.reported')}</>}</span>
        </div>
      ) : queued ? (
        <div className="cm-banner cm-banner--warning" role="status">
          <Clock size={16} aria-hidden="true" />
          <span><strong>{t('cm.receipt.notYetRecorded')}</strong><br />{t(msg?.key || 'cm.outcome.queued', msg?.text)}</span>
        </div>
      ) : (
        <div className="cm-banner cm-banner--success" role="status"><CheckCircle2 size={16} aria-hidden="true" /> {receipt.status === 'reversed' ? t('cm.receipt.reversed') : t('cm.outcome.recorded')}</div>
      )}

      <article className="cm-receipt" aria-label={t('cm.receipt.title')}>
        <header className="cm-receipt-head">
          {receipt.company_name && <div style={{ fontWeight: 800, fontSize: 15 }}>{receipt.company_name}</div>}
          <div className="cm-muted">{queued ? t('cm.receipt.notYetRecorded') : t('cm.receipt.title')}</div>
          <div className="cm-receipt-num">{receipt.receipt_number || t('cm.receipt.pendingNumber')}</div>
        </header>
        <div className="cm-receipt-amount">{fmtAmount(receipt.amount, receipt.currency)}</div>
        <div>
          <Line label={t('cm.receipt.customer')} value={`${receipt.customer?.name || ''}${receipt.customer?.customer_number ? ` · ${receipt.customer.customer_number}` : ''}`} />
          {tl && <Line label={t('cm.receipt.for')} value={tl} />}
          <Line label={t('cm.method')} value={t(DISPLAY_METHOD_KEYS[receipt.method] || 'cm.method.cash')} />
          {receipt.reference_code && <Line label={t('cm.receipt.reference')} value={receipt.reference_code} />}
          <Line label={t('cm.receipt.date')} value={receipt.local_time || ''} />
          <Line label={t('cm.receipt.collector')} value={receipt.collector_name || ''} />
          {receipt.remaining && <Line label={t('cm.receipt.remaining')} value={fmtAmount(receipt.remaining.amount, receipt.remaining.currency)} />}
        </div>
      </article>

      {canShare && (
        <div style={{ display: 'grid', gap: 10 }}>
          <Button icon={Share2} onClick={share} style={{ minHeight: 52, fontSize: 15 }}>{t('cm.receipt.share')}</Button>
          <div className="cm-grid2">
            <a href={whatsapp} target="_blank" rel="noopener noreferrer" className="cm-option" style={{ justifyContent: 'center', textDecoration: 'none' }}>
              <MessageCircle size={16} aria-hidden="true" /> WhatsApp
            </a>
            <button type="button" className="cm-option" style={{ justifyContent: 'center' }} onClick={copy}>
              <Copy size={16} aria-hidden="true" /> {t('cm.receipt.copy')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Line({ label, value }) {
  return (
    <div className="cm-row">
      <span className="cm-sub" style={{ fontSize: 13 }}>{label}</span>
      <span className="cm-label" style={{ textAlign: 'right' }}>{value}</span>
    </div>
  );
}
