import React, { useState } from 'react';
import { HandCoins, RefreshCw, WifiOff, CheckCircle2, MessageSquareWarning } from 'lucide-react';
import { Button, Modal, useToast } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useHandovers, handoverErrorKey } from '../hooks/useHandovers.js';
import { fmtAmount, fmtPair } from '../lib/money.js';
import '../collectorMoney.css';

const METHODS = ['cash', 'edahab', 'zaad'];
const NOTE_MIN = 5;
const NOTE_MAX = 500;

// The collector's handovers: the amounts his cashier COUNTED, his answer
// (Confirm / Dispute, both behind a confirmation dialog) and the history.
// Online only — an answer is never queued.
export default function HandoversScreen() {
  const { t } = useI18n();
  const toast = useToast();
  const { data, loading, error, reload, acknowledge, dispute, withdrawDispute } = useHandovers();
  const [confirming, setConfirming] = useState(null); // handover being confirmed
  const [disputing, setDisputing] = useState(null);   // handover being disputed
  const [withdrawing, setWithdrawing] = useState(null); // dispute being withdrawn
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const online = navigator.onLine;
  const pending = data?.pending || [];
  const history = data?.history || [];

  const close = () => { setConfirming(null); setDisputing(null); setWithdrawing(null); setNote(''); setDialogError(''); };
  async function run(fn, successKey) {
    setBusy(true); setDialogError('');
    try {
      await fn();
      toast.success(t(successKey));
      close();
    } catch (err) {
      setDialogError(t(handoverErrorKey(err)));
      if (err?.code === 'AMOUNTS_CHANGED' || err?.code === 'NOT_PENDING') reload();
    } finally {
      setBusy(false);
    }
  }
  const noteLen = note.trim().length;

  return (
    <div>
      <div className="cm-card-head" style={{ marginBottom: 12 }}>
        <h2 style={{ margin: 0, fontSize: 20, display: 'flex', alignItems: 'center', gap: 8 }}><HandCoins size={20} aria-hidden="true" /> {t('ho.app.title')}</h2>
        <button type="button" className="cm-icon-btn" onClick={reload} aria-label={t('common.refresh')} disabled={loading}><RefreshCw size={16} aria-hidden="true" /></button>
      </div>

      {!online && <div className="cm-banner cm-banner--info" role="status"><WifiOff size={16} aria-hidden="true" /> {t('ho.app.offline')}</div>}
      {error === 'failed' && online && <div className="cm-banner cm-banner--warning" role="alert">{t('ho.app.failed')}</div>}
      {loading && !data && <div aria-busy="true" aria-label={t('common.loading')}><div className="cm-skel" style={{ height: 120, marginBottom: 12 }} /><div className="cm-skel" style={{ height: 80 }} /></div>}

      {data && pending.length === 0 && <div className="cm-card cm-muted" role="status" style={{ textAlign: 'center' }}>{t('ho.app.none')}</div>}

      {pending.map((h) => (
        <article key={h.id} className="cm-card" aria-labelledby={`ho-${h.id}`}>
          <div className="cm-card-head">
            <h3 id={`ho-${h.id}`} className="cm-card-title">{h.cashout_number}</h3>
            <span className={`cm-chip ${h.ack_status === 'disputed' ? 'cm-chip--danger' : 'cm-chip--due'}`}>{t(`ho.app.state.${h.ack_status}`)}</span>
          </div>
          <div className="cm-muted" style={{ marginBottom: 8 }}>{t('ho.app.receivedBy', undefined, { name: h.receiver_name || '—' })}</div>
          <div className="cm-total">{fmtPair({ USD: h.totals.USD.counted, SLSH: h.totals.SLSH.counted }, fmtAmount(0, 'USD'))}</div>
          <div className="cm-total-sub" style={{ marginBottom: 10 }}>{t('ho.app.counted')}</div>
          <Lines h={h} />
          {h.unapplied.length > 0 && (
            <div className="cm-banner cm-banner--info" style={{ marginTop: 8 }}>{t('ho.app.unapplied', undefined, { n: h.unapplied.length })}</div>
          )}
          {(h.shortage_usd > 0.004) && <div className="cm-banner cm-banner--warning" style={{ marginTop: 8 }}>{t('ho.app.shortage', undefined, { amt: fmtAmount(h.shortage_usd, 'USD') })}</div>}
          {h.ack_status === 'disputed' ? (
            <>
              <div className="cm-banner cm-banner--info" role="status" style={{ marginTop: 8 }}>
                <MessageSquareWarning size={16} aria-hidden="true" /> {t('ho.app.disputedWait')} {h.dispute_note ? `“${h.dispute_note}”` : ''}
              </div>
              <Button variant="secondary" style={{ width: '100%', minHeight: 48, marginTop: 10 }} disabled={!online} onClick={() => { setWithdrawing(h); setDialogError(''); }}>{t('ho.app.withdraw')}</Button>
            </>
          ) : h.ack_status !== 'pending' ? null : ( // already confirmed: nothing left to answer, only the manager's approval
            <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
              <Button variant="secondary" style={{ flex: 1, minHeight: 48 }} disabled={!online} onClick={() => { setDisputing(h); setNote(''); setDialogError(''); }}>{t('ho.app.dispute')}</Button>
              <Button style={{ flex: 1, minHeight: 48 }} icon={CheckCircle2} disabled={!online} onClick={() => { setConfirming(h); setDialogError(''); }}>{t('ho.app.confirm')}</Button>
            </div>
          )}
          {!online && <div className="cm-muted" style={{ marginTop: 8, fontSize: 12 }}>{t('ho.app.onlineOnly')}</div>}
        </article>
      ))}

      {history.length > 0 && (
        <section aria-labelledby="ho-history" style={{ marginTop: 20 }}>
          <h3 id="ho-history" className="cm-card-title" style={{ marginBottom: 8 }}>{t('ho.app.history')}</h3>
          {history.map((h) => (
            <div key={h.id} className="cm-row">
              <span className="cm-label">{h.cashout_number}<span className="cm-sub" style={{ display: 'block' }}>{(h.approved_at || h.acknowledged_at || h.created_at || '').slice(0, 10)} · {t('ho.app.receivedBy', undefined, { name: h.receiver_name || '—' })}</span></span>
              <span style={{ textAlign: 'right' }}>
                <span className="cm-amt" style={{ display: 'block' }}>{fmtPair({ USD: h.totals.USD.counted, SLSH: h.totals.SLSH.counted }, fmtAmount(0, 'USD'))}</span>
                <span className={`cm-chip ${h.status === 'approved' ? 'cm-chip--paid' : 'cm-chip--danger'}`}>{t(`ho.app.final.${h.status}`)}</span>
              </span>
            </div>
          ))}
        </section>
      )}

      <Modal open={!!confirming} onClose={busy ? () => {} : close} title={t('ho.app.confirmTitle')}
        footer={<>
          <Button variant="secondary" onClick={close} disabled={busy}>{t('common.cancel')}</Button>
          <Button onClick={() => run(() => acknowledge(confirming), 'ho.app.confirmed')} disabled={busy || !online}>{busy ? t('common.working') : t('ho.app.confirmYes')}</Button>
        </>}>
        {confirming && (<>
          <p style={{ marginTop: 0 }}>{t('ho.app.confirmBody', undefined, { amt: fmtPair({ USD: confirming.totals.USD.counted, SLSH: confirming.totals.SLSH.counted }, fmtAmount(0, 'USD')), name: confirming.receiver_name || '—' })}</p>
          {dialogError && <div className="cm-banner cm-banner--warning" role="alert">{dialogError}</div>}
        </>)}
      </Modal>

      <Modal open={!!withdrawing} onClose={busy ? () => {} : close} title={t('ho.app.withdrawTitle')}
        footer={<>
          <Button variant="secondary" onClick={close} disabled={busy}>{t('common.cancel')}</Button>
          <Button onClick={() => run(() => withdrawDispute(withdrawing), 'ho.app.withdrawn')} disabled={busy || !online}>{busy ? t('common.working') : t('ho.app.withdrawYes')}</Button>
        </>}>
        <p style={{ marginTop: 0 }}>{t('ho.app.withdrawBody')}</p>
        {dialogError && <div className="cm-banner cm-banner--warning" role="alert">{dialogError}</div>}
      </Modal>

      <Modal open={!!disputing} onClose={busy ? () => {} : close} title={t('ho.app.disputeTitle')}
        footer={<>
          <Button variant="secondary" onClick={close} disabled={busy}>{t('common.cancel')}</Button>
          <Button variant="danger" onClick={() => run(() => dispute(disputing, note.trim()), 'ho.app.disputed')} disabled={busy || !online || noteLen < NOTE_MIN || noteLen > NOTE_MAX}>{busy ? t('common.working') : t('ho.app.disputeYes')}</Button>
        </>}>
        {disputing && (<>
          <p style={{ marginTop: 0 }}>{t('ho.app.disputeBody')}</p>
          <div className="cm-field">
            <label htmlFor="ho-note">{t('ho.app.disputeNote')}</label>
            <textarea id="ho-note" className="cm-input" rows={3} maxLength={NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} aria-describedby="ho-note-hint" />
            <span id="ho-note-hint" className="cm-muted">{t('ho.app.disputeHint', undefined, { min: NOTE_MIN, max: NOTE_MAX })}</span>
          </div>
          {dialogError && <div className="cm-banner cm-banner--warning" role="alert">{dialogError}</div>}
        </>)}
      </Modal>
    </div>
  );
}

// Counted amount per currency and method (zero lines hidden).
function Lines({ h }) {
  const { t } = useI18n();
  const rows = [];
  for (const cur of ['USD', 'SLSH']) for (const m of METHODS) {
    const l = h.lines[cur][m];
    if (l.counted > 0 || l.expected > 0) rows.push({ cur, m, l });
  }
  return (
    <div>
      {rows.map(({ cur, m, l }) => (
        <div key={`${cur}${m}`} className="cm-row">
          <span className="cm-label">{t(m === 'zaad' ? 'cm.method.zaadAll' : `cm.method.${m}`)} · {cur}</span>
          <span className="cm-amt">{fmtAmount(l.counted, cur)}</span>
        </div>
      ))}
    </div>
  );
}
