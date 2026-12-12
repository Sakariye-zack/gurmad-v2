import React from 'react';
import { HandCoins, UserCheck, MessageSquareWarning, ShieldCheck, Inbox } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtDateTime } from './financeUtils.js';
import { fmtMoney } from './cashoutUtils.js';
import { Chip, Person } from './CashoutBits.jsx';

// Collector money chain, phase 2 — level-1 collector handover pieces shared
// by the Cashout list, the Cashout detail page and "My collectors". Colour is
// never the only signal: every chip carries its text label.
export const isLevel1 = (co) => Number(co && co.level) === 1;

const ACK_TONE = { pending: 'warning', acknowledged: 'success', disputed: 'danger' };

export function LevelChip({ cashout }) {
  const { t } = useI18n();
  if (!isLevel1(cashout)) return null;
  return <Chip tone="info" flat title={t('ho.level1Hint')}><HandCoins size={11} aria-hidden="true" /> {t('ho.level1')}</Chip>;
}

// Awaiting collector / Acknowledged / Disputed, and Approved once approved.
export function AckChip({ cashout }) {
  const { t } = useI18n();
  if (!isLevel1(cashout)) return null;
  if (cashout.status === 'approved') {
    return <Chip tone="success">{cashout.auto_approved ? t('ho.chip.autoApproved') : t('ho.chip.approved')}</Chip>;
  }
  if (cashout.status !== 'pending') return null;
  return <Chip tone={ACK_TONE[cashout.ack_status] || 'info'}>{t(`ho.chip.${cashout.ack_status}`, cashout.ack_status)}</Chip>;
}

// The handover facts on the detail page: who handed over, who received /
// counted it, the collector's answer, how it was approved, unapplied cash.
export function HandoverCard({ cashout }) {
  const { t } = useI18n();
  if (!isLevel1(cashout)) return null;
  const items = (cashout.breakdown && cashout.breakdown.unapplied && cashout.breakdown.unapplied.items) || [];
  let answer;
  if (cashout.ack_status === 'acknowledged') {
    answer = t('ho.ack.by', undefined, { name: cashout.acknowledged_by_name || cashout.acknowledged_by_username || `#${cashout.acknowledged_by}`, when: fmtDateTime(cashout.acknowledged_at) });
  } else if (cashout.ack_status === 'disputed') {
    answer = t('ho.ack.disputedAt', undefined, { when: fmtDateTime(cashout.disputed_at) });
  } else {
    answer = t('ho.ack.waiting');
  }
  return (
    <div className="co-card" aria-labelledby="ho-card-title">
      <div className="co-card-head">
        <h3 id="ho-card-title"><HandCoins size={16} color="var(--brand-ink)" aria-hidden="true" /> {t('ho.card.title')}</h3>
        <AckChip cashout={cashout} />
      </div>
      <div className="co-card-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <Person small name={cashout.cashier_name || cashout.cashier_username || `#${cashout.cashier_id}`} id={cashout.cashier_id} sub={t('ho.card.collector')} />
        <Person small name={cashout.receiver_name || cashout.receiver_username || `#${cashout.receiver_user_id}`} id={cashout.receiver_user_id} sub={t('ho.card.receiver')} />
        <dl className="co-dl">
          <dt><UserCheck size={13} aria-hidden="true" /> {t('ho.card.answer')}</dt>
          <dd>{answer}</dd>
          {cashout.ack_status === 'disputed' && cashout.dispute_note && (<>
            <dt><MessageSquareWarning size={13} aria-hidden="true" /> {t('ho.card.disputeNote')}</dt>
            <dd className="co-danger-box" style={{ margin: 0 }}>{cashout.dispute_note}</dd>
          </>)}
          {cashout.status === 'approved' && (<>
            <dt><ShieldCheck size={13} aria-hidden="true" /> {t('ho.card.approved')}</dt>
            <dd>{cashout.auto_approved
              ? t('ho.card.autoApproved', undefined, { when: fmtDateTime(cashout.approved_at) })
              : t('ho.card.approvedBy', undefined, { name: cashout.approved_by_name || cashout.approved_by_username || `#${cashout.approved_by}`, when: fmtDateTime(cashout.approved_at) })}</dd>
          </>)}
          {cashout.ack_override_reason && (<>
            <dt>{t('ho.card.override')}</dt>
            <dd>{cashout.ack_override_reason}{cashout.ack_override_by_name ? <span className="co-muted"> — {cashout.ack_override_by_name}</span> : null}</dd>
          </>)}
        </dl>
        {items.length > 0 && (
          <div>
            <div className="co-note" style={{ fontWeight: 700, marginBottom: '4px' }}><Inbox size={13} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> {t('ho.card.unapplied', undefined, { n: items.length })}</div>
            <ul className="co-list" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
              {items.map((i) => (
                <li key={i.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                  <span>#{i.id} · {i.customer_name || t('co2.ua.unknownCustomer')}</span>
                  <span className="co-money" style={{ fontWeight: 700 }}>{fmtMoney(i.amount, i.currency)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
