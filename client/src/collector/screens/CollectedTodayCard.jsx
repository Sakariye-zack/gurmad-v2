import React, { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Banknote, HandCoins, RefreshCw, WifiOff } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useSyncQueueContext } from '../SyncQueueContext.jsx';
import { useMyCollections } from '../hooks/useMyCollections.js';
import { paymentOutcomeMessage } from '../lib/outcomeMessages.js';
import { fmtAmount, fmtPair, DISPLAY_METHOD_KEYS, localDateTime } from '../lib/money.js';
import '../collectorMoney.css';

const METHODS = ['cash', 'edahab', 'zaad'];

// Home: "Collected today" (per currency and method), "To hand over"
// (cash / electronic) and today's payments with their sync state. Server
// figures come from /my-collections (lib/moneyReceived on the server);
// payments still in the local queue are listed apart and are NOT in the
// server totals until they sync.
export default function CollectedTodayCard() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { entries } = useSyncQueueContext();
  const { data, loading, error, reload } = useMyCollections();
  const zero = fmtAmount(0, 'USD');

  const serverIds = new Set((data?.payments || []).map((p) => p.id));
  // Queued payments not (yet) in the server list: pending, rejected, or just
  // accepted before the list was reloaded.
  const localPending = entries.filter((e) => e.action_type === 'payment.record' && !(e.receipt && serverIds.has(e.receipt.payment_id)));
  // Reload the server figures whenever a queued payment gets accepted.
  const acceptedCount = entries.filter((e) => e.action_type === 'payment.record' && e.receipt).length;
  useEffect(() => { if (acceptedCount > 0) reload(); }, [acceptedCount, reload]);
  const totals = data?.totals;
  const hand = data?.to_hand_over;

  return (
    <section className="cm-card" aria-labelledby="cm-today-title">
      <div className="cm-card-head">
        <h3 id="cm-today-title" className="cm-card-title"><Banknote size={15} aria-hidden="true" /> {t('cm.today.title')}</h3>
        <button type="button" className="cm-icon-btn" onClick={reload} aria-label={t('common.refresh')} disabled={loading}>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>

      {loading && !data ? (
        <div aria-busy="true" aria-label={t('common.loading')}>
          <div className="cm-skel" style={{ height: 30, width: '60%', marginBottom: 12 }} />
          <div className="cm-grid2" style={{ marginBottom: 12 }}>
            <div className="cm-skel" style={{ height: 64 }} />
            <div className="cm-skel" style={{ height: 64 }} />
          </div>
          <div className="cm-skel" style={{ height: 44 }} />
        </div>
      ) : (
        <>
          {error && !data && (
            <div className={`cm-banner ${error === 'offline' ? 'cm-banner--info' : 'cm-banner--warning'}`} role="status">
              <WifiOff size={16} aria-hidden="true" /> {error === 'offline' ? t('cm.today.offline') : t('cm.today.failed')}
            </div>
          )}
          {totals && (
            <>
              <div className="cm-total">{fmtPair(totals.by_currency, zero)}</div>
              <div className="cm-total-sub" style={{ marginBottom: 12 }}>{t('cm.today.count', undefined, { n: totals.count })}</div>
              <div className="cm-grid2" style={{ marginBottom: 12 }}>
                {METHODS.map((m) => (
                  <div key={m} className="cm-stat">
                    <div className="k">{t(m === 'zaad' ? 'cm.method.zaadAll' : DISPLAY_METHOD_KEYS[m])}</div>
                    <div className="v">{fmtPair({ USD: totals.by_method.USD[m], SLSH: totals.by_method.SLSH[m] }, zero)}</div>
                  </div>
                ))}
              </div>
            </>
          )}
          {hand && (
            <div className="cm-card" style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)', marginBottom: 12, padding: 12 }}>
              <div className="cm-card-title" style={{ marginBottom: 8, color: 'var(--accent-ink)' }}><HandCoins size={15} aria-hidden="true" /> {t('cm.hand.title')}</div>
              <div className="cm-grid2">
                <div className="cm-stat" style={{ background: 'var(--surface)' }}>
                  <div className="k">{t('cm.hand.cash')}</div>
                  <div className="v">{fmtPair(hand.cash, zero)}</div>
                </div>
                <div className="cm-stat" style={{ background: 'var(--surface)' }}>
                  <div className="k">{t('cm.hand.electronic')}</div>
                  <div className="v">{fmtPair(hand.electronic, zero)}</div>
                </div>
              </div>
              {hand.electronic_unconfirmed?.count > 0 && (
                <div className="cm-muted" style={{ fontSize: 12, marginTop: 6, color: 'var(--warning)', fontWeight: 700 }}>
                  {t('cm.hand.unconfirmed', undefined, { n: hand.electronic_unconfirmed.count, amt: fmtPair(hand.electronic_unconfirmed, zero) })}
                </div>
              )}
              {hand.unapplied?.count > 0 && (
                <div className="cm-banner cm-banner--warning" style={{ marginTop: 8, marginBottom: 0 }}>
                  {t('cm.hand.unapplied', undefined, { n: hand.unapplied.count, amt: fmtPair(hand.unapplied.by_currency, zero) })}
                </div>
              )}
              <div className="cm-muted" style={{ fontSize: 12, marginTop: 6 }}>{t('cm.hand.hint')}</div>
            </div>
          )}

          <div>
            {localPending.map((e) => {
              const msg = paymentOutcomeMessage(e);
              return (
                <button key={e.action_uuid} type="button" className="cm-list-btn" onClick={() => navigate(`/collector/receipt/local/${e.action_uuid}`)}>
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: 'block', fontWeight: 700 }}>{e.customer_name}</span>
                    <span className="cm-muted" style={{ fontSize: 12 }}>{t(DISPLAY_METHOD_KEYS[e.method])} · {localDateTime(e.captured_at).slice(11)}</span>
                  </span>
                  <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                    <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtAmount(e.amount, e.currency)}</strong>
                    <span className={`cm-chip ${msg.tone === 'danger' ? 'cm-chip--danger' : msg.tone === 'success' ? 'cm-chip--paid' : 'cm-chip--queued'}`}>{t(msg.key, msg.text)}</span>
                  </span>
                </button>
              );
            })}
            {(data?.payments || []).map((p) => (
              <button key={p.id} type="button" className="cm-list-btn" onClick={() => navigate(`/collector/receipt/${p.id}`)}>
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 700 }}>{p.customer.name}</span>
                  <span className="cm-muted" style={{ fontSize: 12 }}>{p.receipt_number} · {t(DISPLAY_METHOD_KEYS[p.method] || 'cm.method.cash')} · {p.local_time}</span>
                </span>
                <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                  <strong style={{ fontVariantNumeric: 'tabular-nums', textDecoration: p.status === 'reversed' ? 'line-through' : 'none' }}>{fmtAmount(p.amount, p.currency)}</strong>
                  {p.status === 'reversed'
                    ? <span className="cm-chip cm-chip--danger">{t('cm.state.reversed')}</span>
                    : <span className="cm-chip cm-chip--paid">{p.sync_state === 'synced_offline' ? t('cm.state.syncedOffline') : t('cm.state.synced')}</span>}
                </span>
              </button>
            ))}
            {data && data.payments.length === 0 && localPending.length === 0 && (
              <div className="cm-muted" role="status" style={{ textAlign: 'center', padding: '8px 0' }}>{t('cm.today.none')}</div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
