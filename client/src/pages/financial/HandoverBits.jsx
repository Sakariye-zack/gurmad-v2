import React from 'react';
import { HandCoins, UserCheck, MessageSquareWarning, ShieldCheck, Inbox } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtDateTime } from './financeUtils.js';
import { fmtMoney, fmtPair } from './cashoutUtils.js';
import { Chip, Person } from './CashoutBits.jsx';

// Collector money chain, phase 2 — level-1 collector handover pieces shared
// by the Cashout list, the Cashout detail page and "My collectors". Colour is
// never the only signal: every chip carries its text label.
export const isLevel1 = (co) => Number(co && co.level) === 1;
// Phase 3: a level-2 cashout created under dual control (cashier acknowledges,
// a second finance officer confirms). Older level-2 rows are not.
export const isDual = (co) => Number(co && co.level) === 2 && co.dual_control === true;

const ACK_TONE = { pending: 'warning', acknowledged: 'success', disputed: 'danger' };

export function LevelChip({ cashout }) {
  const { t } = useI18n();
  if (isDual(cashout)) return <Chip tone="info" flat title={t('ho2.level2Hint')}><HandCoins size={11} aria-hidden="true" /> {t('ho2.level2')}</Chip>;
  if (!isLevel1(cashout)) return null;
  return <Chip tone="info" flat title={t('ho.level1Hint')}><HandCoins size={11} aria-hidden="true" /> {t('ho.level1')}</Chip>;
}

// Awaiting collector / Acknowledged / Disputed, and Approved once approved.
export function AckChip({ cashout, viewerId = null }) {
  const { t } = useI18n();
  if (isDual(cashout)) {
    if (cashout.status === 'approved') return <Chip tone="success">{cashout.auto_approved ? t('ho2.chip.autoApproved') : t('ho2.chip.approved')}</Chip>;
    if (cashout.status !== 'pending') return null;
    if (cashout.ack_status === 'disputed') return <Chip tone="danger">{t('ho2.chip.disputed')}</Chip>;
    if (cashout.ack_status === 'pending') {
      const mine = viewerId !== null && Number(cashout.cashier_id) === Number(viewerId);
      return <Chip tone="warning">{mine ? t('ho2.chip.awaitingMine') : t('ho2.chip.awaitingCashier')}</Chip>;
    }
    return cashout.second_confirmer_id
      ? <Chip tone="info">{t('ho2.chip.ready')}</Chip>
      : <Chip tone="warning">{t('ho2.chip.awaitingSecond')}</Chip>;
  }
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

// Handed-in collector handovers of a level-2 cashout (breakdown.handed_in).
export function HandedInList({ handedIn, compact = false }) {
  const { t } = useI18n();
  const items = (handedIn && handedIn.items) || [];
  if (!items.length) return null;
  const sum = (lines, cur) => ['cash', 'zaad', 'edahab'].reduce((a, m) => a + Number((lines[cur] && lines[cur][m]) || 0), 0);
  return (
    <div>
      {!compact && <div className="co-note" style={{ fontWeight: 700, marginBottom: '4px' }}><Inbox size={13} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> {t('ho2.card.handedIn', undefined, { n: items.length })}</div>}
      <ul className="co-list" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
        {items.map((i) => (
          <li key={i.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
            <span>{i.cashout_number} · {i.collector_name || `#${i.collector_id}`}</span>
            <span className="co-money" style={{ fontWeight: 700 }}>{fmtPair({ USD: sum(i.lines, 'USD'), SLSH: sum(i.lines, 'SLSH') })}</span>
          </li>
        ))}
      </ul>
      <div className="co-note" style={{ marginTop: '4px' }}>{t('ho2.form.handedInTotal')}: <b className="co-money">{fmtPair({ USD: handedIn.totals.USD.total, SLSH: handedIn.totals.SLSH.total })}</b></div>
    </div>
  );
}

// Level-2 facts on the detail page: the cashier who handed the money over,
// both finance officers, the cashier's answer, the second confirmation and
// how it was approved.
export function Level2Card({ cashout }) {
  const { t } = useI18n();
  if (!isDual(cashout)) return null;
  let answer;
  if (cashout.ack_status === 'acknowledged') {
    answer = t('ho.ack.by', undefined, { name: cashout.acknowledged_by_name || cashout.acknowledged_by_username || `#${cashout.acknowledged_by}`, when: fmtDateTime(cashout.acknowledged_at) });
  } else if (cashout.ack_status === 'disputed') {
    answer = t('ho.ack.disputedAt', undefined, { when: fmtDateTime(cashout.disputed_at) });
  } else {
    answer = t('ho2.card.cashierWaiting');
  }
  const second = cashout.second_confirmer_id
    ? t('ho2.card.secondBy', undefined, { name: cashout.second_confirmer_name || cashout.second_confirmer_username || `#${cashout.second_confirmer_id}`, when: fmtDateTime(cashout.second_confirmed_at) })
    : t('ho2.card.secondWaiting');
  return (
    <div className="co-card" aria-labelledby="ho2-card-title">
      <div className="co-card-head">
        <h3 id="ho2-card-title"><HandCoins size={16} color="var(--brand-ink)" aria-hidden="true" /> {t('ho2.card.title')}</h3>
        <AckChip cashout={cashout} />
      </div>
      <div className="co-card-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <Person small name={cashout.cashier_name || cashout.cashier_username || `#${cashout.cashier_id}`} id={cashout.cashier_id} sub={t('ho2.card.cashier')} />
        <Person small name={cashout.head_of_cashiers_name || cashout.head_of_cashiers_username || `#${cashout.head_of_cashiers_id}`} id={cashout.head_of_cashiers_id} sub={t('ho2.card.counter')} />
        <dl className="co-dl">
          <dt><UserCheck size={13} aria-hidden="true" /> {t('ho2.card.cashierAnswer')}</dt>
          <dd>{answer}</dd>
          {cashout.ack_status === 'disputed' && cashout.dispute_note && (<>
            <dt><MessageSquareWarning size={13} aria-hidden="true" /> {t('ho.card.disputeNote')}</dt>
            <dd className="co-danger-box" style={{ margin: 0 }}>{cashout.dispute_note}</dd>
          </>)}
          <dt><ShieldCheck size={13} aria-hidden="true" /> {t('ho2.card.secondAnswer')}</dt>
          <dd>{second}{cashout.second_confirm_note ? <span className="co-muted"> — {cashout.second_confirm_note}</span> : null}</dd>
          {cashout.dual_override_reason && (<>
            <dt>{t('ho2.card.secondSkipped')}</dt>
            <dd>{cashout.dual_override_reason}{cashout.dual_override_by_name ? <span className="co-muted"> — {cashout.dual_override_by_name}</span> : null}</dd>
          </>)}
          {cashout.ack_override_reason && (<>
            <dt>{t('ho.card.override')}</dt>
            <dd>{cashout.ack_override_reason}{cashout.ack_override_by_name ? <span className="co-muted"> — {cashout.ack_override_by_name}</span> : null}</dd>
          </>)}
          {cashout.status === 'approved' && (<>
            <dt><ShieldCheck size={13} aria-hidden="true" /> {t('ho.card.approved')}</dt>
            <dd>{cashout.auto_approved
              ? `${t('ho2.chip.autoApproved')} · ${fmtDateTime(cashout.approved_at)}`
              : t('ho.card.approvedBy', undefined, { name: cashout.approved_by_name || cashout.approved_by_username || `#${cashout.approved_by}`, when: fmtDateTime(cashout.approved_at) })}</dd>
          </>)}
        </dl>
        <HandedInList handedIn={cashout.breakdown && cashout.breakdown.handed_in} />
      </div>
    </div>
  );
}
